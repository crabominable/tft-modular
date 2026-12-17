import test from "node:test";
import assert from "node:assert/strict";
import {
  LocalMultiplayerClient,
  LocalMultiplayerError,
  bytesToBase64,
  type LocalServerMessage,
  type LocalWebSocketLike,
} from "./local-client.ts";
import { PublicMultiplayerClient, PublicMultiplayerService } from "./public-client.ts";

class FakeSocket implements LocalWebSocketLike {
  static instances: FakeSocket[] = [];
  readonly sent: string[] = [];
  closeCalls = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  readonly url: string;

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  send(payload: string): void { this.sent.push(payload); }
  close(): void { this.closeCalls += 1; this.onclose?.(); }
  open(): void { this.onopen?.(); }
  receive(payload: string): void { this.onmessage?.({ data: payload }); }
}

class FakePublicSocket {
  static OPEN = 1;
  static instances: FakePublicSocket[] = [];
  readyState = 0;
  readonly sent: string[] = [];
  readonly url: string;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakePublicSocket.instances.push(this);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const wrapped = (event: unknown): void => {
      if (typeof listener === "function") listener(event as Event);
      else listener.handleEvent(event as Event);
    };
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), wrapped]);
  }

  send(payload: string): void { this.sent.push(payload); }
  close(): void { this.readyState = 3; this.emit("close", {} as Event); }
  open(): void { this.readyState = FakePublicSocket.OPEN; this.emit("open", {} as Event); }
  receive(data: string): void { this.emit("message", { data } as MessageEvent); }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function options(fetchImpl: typeof fetch = fetch) {
  return {
    baseUrl: "http://127.0.0.1:8787",
    identity: "alice",
    engineVersion: "0.1.0",
    apiVersion: "1.0.0",
    modHash: "a".repeat(64),
    fetchImpl,
    webSocketFactory: (url: string) => new FakeSocket(url),
  };
}

test("local transport creates a room with the required identity header and mod hash", async () => {
  let request: { url: string; init: RequestInit } | null = null;
  const hash = "a".repeat(64);
  const client = new LocalMultiplayerClient(options(async (url, init) => {
    request = { url, init: init ?? {} };
    return new Response(JSON.stringify({ room_id: "room-1", player_id: 0, opponent_id: "bob", status: "waiting", server_seq: 0, mod_hash: hash }), { status: 201 });
  }));

  assert.deepEqual(await client.createRoom("bob"), { roomId: "room-1", playerId: 0, opponentId: "bob", status: "waiting", serverSeq: 0, modHash: hash });
  assert.equal(request?.url, "http://127.0.0.1:8787/v1/rooms");
  assert.equal(request?.init.headers instanceof Headers ? request.init.headers.get("X-TFT-Test-Player") : (request?.init.headers as Record<string, string>)["X-TFT-Test-Player"], "alice");
  assert.equal(request?.init.body, JSON.stringify({ opponent_id: "bob", mod_hash: hash }));
});

test("local transport creates a room with custom bundle payload and fetches room view", async () => {
  let postRequest: { url: string; init: RequestInit } | null = null;
  let getRequest: { url: string; init: RequestInit } | null = null;
  const hash = "a".repeat(64);
  const fakeBundle = { manifest: { name: "Custom Pack" } };
  const client = new LocalMultiplayerClient(options(async (url, init) => {
    const method = init?.method ?? "GET";
    if (method === "POST") {
      postRequest = { url, init: init ?? {} };
      return new Response(JSON.stringify({ room_id: "room-custom", player_id: 0, opponent_id: "bob", status: "waiting", server_seq: 0, mod_hash: hash }), { status: 201 });
    }
    getRequest = { url, init: init ?? {} };
    return new Response(JSON.stringify({ room_id: "room-custom", player_id: 1, opponent_id: "alice", status: "waiting", server_seq: 0, mod_hash: hash, bundle: fakeBundle }), { status: 200 });
  }));

  const created = await client.createRoom("bob", fakeBundle);
  assert.equal(created.roomId, "room-custom");
  assert.equal(created.modHash, hash);
  assert.equal(postRequest?.init.body, JSON.stringify({ opponent_id: "bob", mod_hash: hash, bundle: fakeBundle }));

  const view = await client.getRoom("room-custom");
  assert.equal(view.roomId, "room-custom");
  assert.equal(view.playerId, 1);
  assert.equal(view.opponentId, "alice");
  assert.equal(view.modHash, hash);
  assert.deepEqual(view.bundle, fakeBundle);
  assert.equal(getRequest?.url, "http://127.0.0.1:8787/v1/rooms/room-custom");
});

test("local transport discovers the authoritative pack before opening a socket", async () => {
  const hash = "b".repeat(64);
  const client = new LocalMultiplayerClient({
    ...options(),
    modHash: "",
    fetchImpl: async () => new Response(JSON.stringify({
      room_id: "room-discovery",
      player_id: 1,
      opponent_id: "alice",
      status: "waiting",
      server_seq: 0,
      mod_hash: hash,
    }), { status: 200 }),
  });

  const room = await client.getRoom("room-discovery");
  assert.equal(room.modHash, hash);
  assert.throws(() => client.connect("room-discovery"), (error: unknown) => error instanceof LocalMultiplayerError && error.code === "invalid_mod_hash");
});

test("local transport rejects non-success or malformed room responses", async () => {
  const failing = new LocalMultiplayerClient(options(async () => new Response(JSON.stringify({ code: "room_capacity", message: "full", retryable: true }), { status: 409 })));
  await assert.rejects(failing.createRoom("bob"), (error: unknown) => error instanceof LocalMultiplayerError && error.code === "room_capacity");

  const malformed = new LocalMultiplayerClient(options(async () => new Response(JSON.stringify({ room_id: "room-1" }), { status: 201 })));
  await assert.rejects(malformed.createRoom("bob"), (error: unknown) => error instanceof LocalMultiplayerError && error.code === "invalid_response");
});

test("local transport sends hello and forwards validated authoritative messages", () => {
  FakeSocket.instances = [];
  const received: LocalServerMessage[] = [];
  const errors: LocalMultiplayerError[] = [];
  const client = new LocalMultiplayerClient(options(), { onMessage: (message) => received.push(message), onError: (error) => errors.push(error) });
  client.connect("room-1");
  const socket = FakeSocket.instances[0];
  assert.equal(socket.url, "ws://127.0.0.1:8787/v1/rooms/room-1/ws?identity=alice");
  socket.open();
  assert.deepEqual(JSON.parse(socket.sent[0]), { type: "hello", protocol_version: 2, client_id: "alice", engine_version: "0.1.0", api_version: "1.0.0", mod_hash: "a".repeat(64), resume_token: null });

  socket.receive(JSON.stringify({ type: "hello_accepted", protocol_version: 2, match_id: "room-1", player_id: 0, server_seq: 0, mod_hash: "a".repeat(64), engine_version: "0.1.0", api_version: "1.0.0" }));
  socket.receive(JSON.stringify({ type: "match_update", match_id: "room-1", server_seq: 1, accepted_command_id: "command-1", events: [], state_hash: "1", snapshot: {} }));
  socket.receive(JSON.stringify({ type: "resync_snapshot", match_id: "room-1", server_seq: 1, snapshot: {} }));
  socket.receive(JSON.stringify({ type: "error", code: "waiting_for_opponent", message: "wait", retryable: true }));
  socket.receive(JSON.stringify({ type: "match_ended", match_id: "room-1", server_seq: 2, winner_player: null, state_hash: "2" }));
  socket.receive(JSON.stringify({ type: "unknown" }));
  assert.equal(received.length, 5);
  assert.equal(errors[0]?.code, "invalid_message");
});

test("local transport exposes the latest server snapshot to a match surface", () => {
  FakeSocket.instances = [];
  const snapshots: unknown[] = [];
  const client = new LocalMultiplayerClient(options());
  client.subscribe({ onMessage: (message) => { if (message.type === "resync_snapshot") snapshots.push(message.snapshot); } });
  client.connect("room-1");
  const socket = FakeSocket.instances[0];
  socket.open();
  socket.receive(JSON.stringify({ type: "hello_accepted", protocol_version: 2, match_id: "room-1", player_id: 1, server_seq: 0, mod_hash: "a".repeat(64), engine_version: "0.1.0", api_version: "1.0.0" }));
  const snapshot = { phase: "shop", round: 1, players: [], state_hash: "0", winner_player: null };
  socket.receive(JSON.stringify({ type: "resync_snapshot", match_id: "room-1", server_seq: 0, snapshot }));
  assert.deepEqual(client.latestSnapshot(), snapshot);
  assert.deepEqual(snapshots, [snapshot]);
  assert.equal(client.playerId(), 1);
  assert.equal(client.serverSeq(), 0);
});

test("local transport ignores an older snapshot that arrives after a newer broadcast", () => {
  FakeSocket.instances = [];
  const received: LocalServerMessage[] = [];
  const client = new LocalMultiplayerClient(options(), { onMessage: (message) => received.push(message) });
  client.connect("room-1");
  const socket = FakeSocket.instances[0];
  socket.open();
  socket.receive(JSON.stringify({ type: "hello_accepted", protocol_version: 2, match_id: "room-1", player_id: 0, server_seq: 0, mod_hash: "a".repeat(64), engine_version: "0.1.0", api_version: "1.0.0" }));
  const latest = { phase: "shop", round: 2, players: [], state_hash: "2", winner_player: null };
  socket.receive(JSON.stringify({ type: "match_update", match_id: "room-1", server_seq: 2, accepted_command_id: "command-2", events: [], state_hash: "2", snapshot: latest }));
  socket.receive(JSON.stringify({ type: "resync_snapshot", match_id: "room-1", server_seq: 1, snapshot: { phase: "shop", round: 1, players: [], state_hash: "1", winner_player: null } }));
  assert.deepEqual(client.latestSnapshot(), latest);
  assert.equal(client.serverSeq(), 2);
  assert.equal(received.length, 2);
});

test("local transport generates unique command IDs and closes idempotently", () => {
  FakeSocket.instances = [];
  const client = new LocalMultiplayerClient(options());
  client.connect("room-1");
  const socket = FakeSocket.instances[0];
  socket.open();
  const first = client.sendCommand("room-1", { type: "reroll" }, 0);
  const second = client.sendCommand("room-1", { type: "buy_exp" }, 0);
  assert.notEqual(first, second);
  assert.equal(JSON.parse(socket.sent[1]).command.type, "reroll");
  assert.equal(JSON.parse(socket.sent[2]).command.type, "buy_exp");
  client.resync("room-1", 2);
  client.ack("room-1", 2);
  client.leave("room-1");
  client.close();
  client.close();
  assert.equal(socket.closeCalls, 1);
  assert.equal(JSON.parse(socket.sent[3]).type, "resync");
  assert.equal(JSON.parse(socket.sent[4]).type, "ack");
  assert.equal(JSON.parse(socket.sent[5]).type, "leave");
});

test("local transport reuses an explicit command ID when recovering a pending action", () => {
  FakeSocket.instances = [];
  const client = new LocalMultiplayerClient(options());
  client.connect("room-1");
  const socket = FakeSocket.instances[0];
  socket.open();

  const commandId = client.sendCommand("room-1", { type: "buy_exp" }, 12, "public-original-command");

  assert.equal(commandId, "public-original-command");
  assert.equal(JSON.parse(socket.sent[1]).command_id, "public-original-command");
  assert.equal(JSON.parse(socket.sent[1]).expected_server_seq, 12);
});

test("public transport keeps the latest snapshot while acknowledging an older idempotent retry", async () => {
  FakePublicSocket.instances = [];
  const nativeWebSocket = globalThis.WebSocket;
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: FakePublicSocket });
  try {
    const messages: LocalServerMessage[] = [];
    const client = new PublicMultiplayerClient(
      "match-42",
      { engineVersion: "engine-1", apiVersion: "api-1", modHash: "a".repeat(64) },
      "one-time-ticket",
      "wss://abu.test/v1/matches/match-42/ws",
      { onMessage: (message) => messages.push(message) },
    );
    const opened = client.open();
    const socket = FakePublicSocket.instances[0];
    socket.open();
    socket.receive(JSON.stringify({
      type: "hello_accepted",
      protocol_version: 4,
      match_id: "match-42",
      role: { type: "player", player_id: 4 },
      server_seq: 10,
      mod_hash: "a".repeat(64),
      engine_version: "engine-1",
      api_version: "api-1",
    }));
    await opened;

    const latest = { phase: "shop", round: 4, players: [], state_hash: "12", winner_player: null };
    socket.receive(JSON.stringify({ type: "resync_snapshot", match_id: "match-42", server_seq: 12, snapshot: { snapshot: latest } }));
    const commandId = client.sendCommand("match-42", { type: "reroll" }, 12, "public-original-command");
    assert.equal(commandId, "public-original-command");
    assert.equal(JSON.parse(socket.sent[2] ?? "{}").command_id, "public-original-command");

    const older = { phase: "shop", round: 3, players: [], state_hash: "11", winner_player: null };
    socket.receive(JSON.stringify({
      type: "match_update",
      match_id: "match-42",
      server_seq: 11,
      accepted_command_id: commandId,
      events: [],
      state_hash: "11",
      snapshot: { snapshot: older },
    }));
    socket.receive(JSON.stringify({ type: "resync_snapshot", match_id: "match-42", server_seq: 11, snapshot: { snapshot: older } }));

    assert.equal(client.serverSeq(), 12);
    assert.deepEqual(client.latestSnapshot(), latest);
    assert.equal(messages.at(-1)?.type, "match_update");
    assert.equal(messages.filter((message) => message.type === "match_update").length, 1);
    client.close();
  } finally {
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: nativeWebSocket });
  }
});

test("local transport keeps simultaneous seats command IDs distinct", () => {
  FakeSocket.instances = [];
  const originalNow = Date.now;
  Date.now = () => 1_700_000_000_000;
  try {
    const alice = new LocalMultiplayerClient(options());
    const bob = new LocalMultiplayerClient({ ...options(), identity: "bob" });
    alice.connect("room-1");
    bob.connect("room-1");
    const aliceSocket = FakeSocket.instances[0];
    const bobSocket = FakeSocket.instances[1];
    aliceSocket.open();
    bobSocket.open();

    const aliceCommand = alice.sendCommand("room-1", { type: "reroll" }, 0);
    const bobCommand = bob.sendCommand("room-1", { type: "reroll" }, 0);

    assert.notEqual(aliceCommand, bobCommand);
    assert.match(aliceCommand, /^client-[A-Za-z0-9]+-/);
    assert.match(bobCommand, /^client-[A-Za-z0-9]+-/);
  } finally {
    Date.now = originalNow;
  }
});

test("local transport stays loopback-only and rejects invalid command sequences", () => {
  assert.throws(() => new LocalMultiplayerClient({ ...options(), baseUrl: "http://192.168.1.20:8787" }), (error: unknown) => error instanceof LocalMultiplayerError && error.code === "invalid_base_url");

  FakeSocket.instances = [];
  const client = new LocalMultiplayerClient(options());
  client.connect("room-1");
  const socket = FakeSocket.instances[0];
  socket.open();
  assert.throws(() => client.sendCommand("room-1", { type: "reroll" }, Number.NaN), (error: unknown) => error instanceof LocalMultiplayerError && error.code === "invalid_sequence");
});

test("local transport creates room with distribution envelope and decodes pack files in getRoom", async () => {
  let postRequest: { url: string; init: RequestInit } | null = null;
  const hash = "a".repeat(64);
  const contentHash = "c".repeat(64);
  const manifestBytes = new TextEncoder().encode('{"id":"test"}');
  const assetBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  const client = new LocalMultiplayerClient(options(async (url, init) => {
    const method = init?.method ?? "GET";
    if (method === "POST") {
      postRequest = { url, init: init ?? {} };
      return new Response(JSON.stringify({
        room_id: "room-envelope",
        player_id: 0,
        opponent_id: "bob",
        status: "waiting",
        server_seq: 0,
        mod_hash: hash,
        content_hash: contentHash,
      }), { status: 201 });
    }
    return new Response(JSON.stringify({
      room_id: "room-envelope",
      player_id: 1,
      opponent_id: "alice",
      status: "waiting",
      server_seq: 0,
      mod_hash: hash,
      content_hash: contentHash,
      pack_files: {
        "manifest.json": bytesToBase64(manifestBytes),
        "assets/icon.png": bytesToBase64(assetBytes),
      },
    }), { status: 200 });
  }));

  const created = await client.createRoom("bob", {
    contentHash,
    packFiles: {
      "manifest.json": manifestBytes,
      "assets/icon.png": assetBytes,
    },
  });

  assert.equal(created.roomId, "room-envelope");
  assert.equal(created.modHash, hash);
  assert.equal(created.contentHash, contentHash);

  const postBody = JSON.parse(postRequest?.init.body as string);
  assert.equal(postBody.opponent_id, "bob");
  assert.equal(postBody.mod_hash, hash);
  assert.equal(postBody.content_hash, contentHash);
  assert.equal(postBody.pack_files["manifest.json"], bytesToBase64(manifestBytes));
  assert.equal(postBody.pack_files["assets/icon.png"], bytesToBase64(assetBytes));

  const view = await client.getRoom("room-envelope");
  assert.equal(view.roomId, "room-envelope");
  assert.equal(view.contentHash, contentHash);
  assert.ok(view.packFiles);
  assert.deepEqual(view.packFiles["manifest.json"], manifestBytes);
  assert.deepEqual(view.packFiles["assets/icon.png"], assetBytes);
});

test("local transport encodes and decodes large files without spreading byte arrays", async () => {
  const hash = "a".repeat(64);
  const contentHash = "d".repeat(64);
  // 128 KiB of data - would crash if spread via String.fromCharCode(...bytes)
  const largeBytes = new Uint8Array(128 * 1024);
  for (let i = 0; i < largeBytes.length; i++) {
    largeBytes[i] = i % 256;
  }
  const largeBase64 = bytesToBase64(largeBytes);

  let recordedBody: string | null = null;
  const client = new LocalMultiplayerClient(options(async (_url, init) => {
    const method = init?.method ?? "GET";
    if (method === "POST") {
      recordedBody = init?.body as string;
      return new Response(JSON.stringify({
        room_id: "room-large",
        player_id: 0,
        opponent_id: "bob",
        status: "waiting",
        server_seq: 0,
        mod_hash: hash,
        content_hash: contentHash,
      }), { status: 201 });
    }
    return new Response(JSON.stringify({
      room_id: "room-large",
      player_id: 1,
      opponent_id: "alice",
      status: "waiting",
      server_seq: 0,
      mod_hash: hash,
      content_hash: contentHash,
      pack_files: {
        "assets/large.png": largeBase64,
      },
    }), { status: 200 });
  }));

  // Must not throw RangeError (stack overflow from spreading)
  const created = await client.createRoom("bob", {
    contentHash,
    packFiles: { "assets/large.png": largeBytes },
  });
  assert.equal(created.roomId, "room-large");
  assert.ok(recordedBody);
  const parsed = JSON.parse(recordedBody);
  assert.equal(parsed.pack_files["assets/large.png"], largeBase64);

  const view = await client.getRoom("room-large");
  assert.deepEqual(view.packFiles?.["assets/large.png"], largeBytes);
});

test("local transport validates content_hash syntax fail-closed", async () => {
  const client = new LocalMultiplayerClient(options(async () => new Response("{}", { status: 200 })));
  const dummyPack = { "manifest.json": new Uint8Array([1]) };

  for (const badHash of ["short", "g".repeat(64), "x".repeat(64), "with space"]) {
    await assert.rejects(
      async () => client.createRoom("bob", { contentHash: badHash, packFiles: dummyPack }),
      (err: unknown) => err instanceof LocalMultiplayerError && err.code === "invalid_content_hash"
    );
  }
});

test("local transport validates safe paths and bounds in pack_files fail-closed", async () => {
  const client = new LocalMultiplayerClient(options(async () => new Response("{}", { status: 200 })));
  const contentHash = "c".repeat(64);

  const unsafePaths = [
    "../secret.json",
    "/absolute.json",
    "a//b.json",
    "a/./b.json",
    "c:/windows.ini",
    "a\\b.json",
    "",
  ];

  for (const path of unsafePaths) {
    await assert.rejects(
      async () => client.createRoom("bob", {
        contentHash,
        packFiles: { [path]: new Uint8Array([1]) },
      }),
      (err: unknown) => err instanceof LocalMultiplayerError && err.code === "invalid_pack_files",
      `expected rejection for path: ${path}`
    );
  }

  await assert.rejects(
    async () => client.createRoom("bob", { contentHash, packFiles: {} }),
    (err: unknown) => err instanceof LocalMultiplayerError && err.code === "invalid_pack_files"
  );

  // Excess entries (> 1024)
  const tooMany: Record<string, Uint8Array> = {};
  for (let i = 0; i < 1025; i++) {
    tooMany[`file_${i}.json`] = new Uint8Array([1]);
  }
  await assert.rejects(
    async () => client.createRoom("bob", { contentHash, packFiles: tooMany }),
    (err: unknown) => err instanceof LocalMultiplayerError && err.code === "invalid_pack_files"
  );
});

test("local transport enforces content_hash and pack_files as an atomic pair", async () => {
  const client = new LocalMultiplayerClient(options(async () => new Response("{}", { status: 200 })));
  const contentHash = "c".repeat(64);
  const packFiles = { "manifest.json": new Uint8Array([1, 2, 3]) };

  await assert.rejects(
    async () => client.createRoom("bob", { contentHash }),
    (err: unknown) => err instanceof LocalMultiplayerError && err.code === "invalid_pack_files"
  );
  await assert.rejects(
    async () => client.createRoom("bob", { packFiles }),
    (err: unknown) => err instanceof LocalMultiplayerError && err.code === "invalid_content_hash"
  );

  let called = false;
  const legacyClient = new LocalMultiplayerClient(options(async () => {
    called = true;
    return new Response(JSON.stringify({
      room_id: "room-legacy",
      player_id: 0,
      opponent_id: "bob",
      status: "waiting",
      server_seq: 0,
      mod_hash: "a".repeat(64),
    }), { status: 201 });
  }));
  const room = await legacyClient.createRoom("bob");
  assert.equal(room.roomId, "room-legacy");
  assert.equal(called, true);
});

test("signed public results accept the pinned profile and reject a signed profile mismatch", async () => {
  const originalStorage = globalThis.sessionStorage;
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    },
  });
  storage.set("abu.public-auth.session.v1", JSON.stringify({ accessToken: "test-token", expiresAt: Date.now() + 60_000 }));
  try {
    const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
    const publicKeyHex = [...publicKey].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const fingerprint = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKey));
    const keyId = `abu-ed25519-${[...fingerprint.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    const toHex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const basePayload = {
      schema_version: 2,
      match_id: "match-1",
      engine_version: "0.1.0",
      api_version: "1.0.0",
      rules_version: "abu-legacy-v1",
      profile_id: "abu-legacy-v1",
      profile_digest: "70b6f944483e41decd542510e168b3c62c385fcc87622ab0939a00e6ef6b97ec",
      seed: 7,
      mod_hash: "a".repeat(64),
      content_hash: null,
      final_state_hash: "123",
      replay: {
        schema_version: 3,
        profile_id: "abu-legacy-v1",
        profile_digest: "70b6f944483e41decd542510e168b3c62c385fcc87622ab0939a00e6ef6b97ec",
      },
    };
    const verifyPayload = async (payload: typeof basePayload) => {
      const bytes = new TextEncoder().encode(JSON.stringify(payload));
      const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, bytes));
      const service = new PublicMultiplayerService({
        apiBaseUrl: "https://public.example",
        issuer: "https://issuer.example",
        clientId: "abu-client",
        resultPublicKeyHex: publicKeyHex,
        scopes: ["openid"],
      }, async () => new Response(JSON.stringify({
        key_id: keyId,
        public_key_hex: publicKeyHex,
        payload_hex: toHex(bytes),
        signature_hex: toHex(signature),
      }), { status: 200 }));
      return service.matchResult("match-1");
    };

    const verified = await verifyPayload(basePayload);
    assert.equal(verified.payload.profile_id, "abu-legacy-v1");
    await assert.rejects(
      verifyPayload({ ...basePayload, profile_digest: "0".repeat(64) }),
      (error: unknown) => error instanceof LocalMultiplayerError && error.code === "invalid_result_profile",
    );
    await assert.rejects(
      verifyPayload({ ...basePayload, replay: { ...basePayload.replay, profile_id: "other-profile" } }),
      (error: unknown) => error instanceof LocalMultiplayerError && error.code === "invalid_result_profile",
    );
  } finally {
    if (originalStorage === undefined) delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    else Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: originalStorage });
  }
});
