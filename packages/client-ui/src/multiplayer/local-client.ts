const MAX_FRAME_BYTES = 64 * 1024;
// A room upload is capped at 2 MiB by the server. GET /v1/rooms/:id adds a
// small authenticated-room envelope around that bundle, so leave headroom for
// the response without weakening the server-side upload limit.
const MAX_HTTP_BYTES = 75 * 1024 * 1024;
const PROTOCOL_VERSION = 2;
const SAFE_ID = /^[A-Za-z0-9_.:~-]{1,96}$/;
export const MAX_PACK_ENTRIES = 1024;
export const MAX_PACK_PATH_LENGTH = 512;
export const MAX_PACK_BYTES = 52_428_800;

export type LocalRoomStatus = "waiting" | "active" | "finished";
export type PlayerSeatId = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type LocalPackFilesInput =
  | Record<string, Uint8Array | string>
  | Map<string, Uint8Array | string>;

export type CreateRoomOptions = {
  bundle?: unknown;
  contentHash?: string;
  packFiles?: LocalPackFilesInput;
};

export type LocalCreatedRoom = {
  roomId: string;
  playerId: PlayerSeatId;
  opponentId: string;
  status: LocalRoomStatus;
  serverSeq: number;
  modHash: string;
  contentHash?: string;
};

export type LocalRoomView = {
  roomId: string;
  playerId: PlayerSeatId;
  opponentId: string;
  status: LocalRoomStatus;
  serverSeq: number;
  modHash: string;
  contentHash?: string;
  bundle?: unknown;
  packFiles?: Record<string, Uint8Array>;
};

export type LocalCommand =
  | { type: "buy_unit"; shop_index: number }
  | { type: "sell_unit"; unit_instance_id: number }
  | { type: "reroll" }
  | { type: "buy_exp" }
  | { type: "end_shop_phase" }
  | { type: "place_unit"; unit_instance_id: number; cell: [number, number] };

export type LocalServerMessage =
  | {
      type: "hello_accepted";
      protocol_version: number;
      match_id: string;
      player_id: PlayerSeatId;
      server_seq: number;
      mod_hash: string;
      engine_version: string;
      api_version: string;
      rule_profile_id?: string;
      rule_profile_digest?: string;
    }
  | {
      type: "match_update";
      match_id: string;
      server_seq: number;
      accepted_command_id: string | null;
      events: unknown[];
      state_hash: string;
      snapshot: unknown;
    }
  | { type: "resync_snapshot"; match_id: string; server_seq: number; snapshot: unknown }
  | { type: "error"; code: string; message: string; retryable: boolean }
  | { type: "match_ended"; match_id: string; server_seq: number; winner_player: PlayerSeatId | null; state_hash: string };

export type LocalWebSocketLike = {
  onopen: (() => void) | null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  send: (payload: string) => void;
  close: (code?: number, reason?: string) => void;
  readonly readyState?: number;
};

export type LocalClientHandlers = {
  onMessage?: (message: LocalServerMessage) => void;
  onError?: (error: LocalMultiplayerError) => void;
  onOpen?: () => void;
  onClose?: () => void;
};

export type LocalClientOptions = {
  baseUrl: string;
  identity: string;
  engineVersion: string;
  apiVersion: string;
  /** Optional until room discovery returns the authoritative pack hash. */
  modHash?: string;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string, protocols?: string | string[]) => LocalWebSocketLike;
};

export class LocalMultiplayerError extends Error {
  readonly code: string;
  readonly status: number | null;
  readonly retryable: boolean;

  constructor(code: string, message: string, status: number | null = null, retryable = false) {
    super(message);
    this.name = "LocalMultiplayerError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

type RoomResponse = {
  room_id: string;
  player_id: number;
  opponent_id: string;
  status: LocalRoomStatus;
  server_seq: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(value: Record<string, unknown>, field: string): string | null {
  return typeof value[field] === "string" ? value[field] as string : null;
}

function finiteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPlayerSeatId(value: unknown): value is PlayerSeatId {
  return finiteInteger(value) && value <= 7;
}

function requiredSequence(value: unknown): number {
  if (!finiteInteger(value)) throw new LocalMultiplayerError("invalid_sequence", "server sequence must be a non-negative safe integer");
  return value;
}

function requiredId(value: unknown, field: string): string {
  if (typeof value !== "string" || !SAFE_ID.test(value)) throw new LocalMultiplayerError("invalid_response", `${field} is invalid`);
  return value;
}

function normalizeBaseUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new LocalMultiplayerError("invalid_base_url", "local server URL is invalid"); }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (!loopback || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new LocalMultiplayerError("invalid_base_url", "local server URL must use loopback HTTP(S)");
  }
  url.pathname = url.pathname.replace(/\/$/, "");
  url.search = "";
  url.hash = "";
  return url;
}

function bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function createClientInstanceId(): string {
  const randomUuid = globalThis.crypto?.randomUUID;
  if (typeof randomUuid === "function") return randomUuid.call(globalThis.crypto).replaceAll("-", "");
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function isSafePackPath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.length > MAX_PACK_PATH_LENGTH) return false;
  if (path.includes("\\") || path.startsWith("/") || path.includes("\0")) return false;
  if (/^[a-zA-Z]:/.test(path)) return false;

  const segments = path.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") return false;
  }
  return true;
}

export function validateContentHash(hash: string): string {
  if (!hash || typeof hash !== "string" || !/^[a-f0-9]{64}$/i.test(hash)) {
    throw new LocalMultiplayerError(
      "invalid_content_hash",
      "content hash must be a 64-character hexadecimal SHA-256",
    );
  }
  return hash.toLowerCase();
}

const BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function bytesToBase64(data: Uint8Array): string {
  let binary = "";
  const chunkSize = 8192;
  for (let i = 0; i < data.length; i += chunkSize) {
    const chunk = data.subarray(i, Math.min(i + chunkSize, data.length));
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const trimmed = b64.trim();
  if (trimmed === "") return new Uint8Array(0);
  if (!BASE64_REGEX.test(trimmed)) {
    throw new LocalMultiplayerError("invalid_pack_files", "invalid base64 content in pack files");
  }
  const binary = atob(trimmed);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodePackFiles(input: LocalPackFilesInput): Record<string, string> {
  if (!input || (!isRecord(input) && !(input instanceof Map)) || Array.isArray(input)) {
    throw new LocalMultiplayerError("invalid_pack_files", "pack_files must be an object or Map");
  }
  const entries: [string, Uint8Array | string][] =
    input instanceof Map ? Array.from(input.entries()) : Object.entries(input);

  if (entries.length === 0 || entries.length > MAX_PACK_ENTRIES) {
    throw new LocalMultiplayerError(
      "invalid_pack_files",
      `invalid pack entries count: ${entries.length}`,
    );
  }

  const encoded: Record<string, string> = {};
  let totalDecodedBytes = 0;

  for (const [path, content] of entries) {
    if (!isSafePackPath(path)) {
      throw new LocalMultiplayerError(
        "invalid_pack_files",
        `unsafe pack path: ${path}`,
      );
    }
    if (typeof content === "string") {
      const decoded = base64ToBytes(content);
      totalDecodedBytes += decoded.byteLength;
      if (totalDecodedBytes > MAX_PACK_BYTES) {
        throw new LocalMultiplayerError(
          "invalid_pack_files",
          `pack decoded bytes exceed limit: ${totalDecodedBytes} > ${MAX_PACK_BYTES}`,
        );
      }
      encoded[path] = content.trim();
    } else if (content instanceof Uint8Array) {
      totalDecodedBytes += content.byteLength;
      if (totalDecodedBytes > MAX_PACK_BYTES) {
        throw new LocalMultiplayerError(
          "invalid_pack_files",
          `pack decoded bytes exceed limit: ${totalDecodedBytes} > ${MAX_PACK_BYTES}`,
        );
      }
      encoded[path] = bytesToBase64(content);
    } else {
      throw new LocalMultiplayerError(
        "invalid_pack_files",
        `invalid pack file value for ${path}`,
      );
    }
  }

  return encoded;
}

function decodePackFiles(raw: unknown): Record<string, Uint8Array> {
  if (!isRecord(raw)) {
    throw new LocalMultiplayerError(
      "invalid_response",
      "pack_files is not an object",
    );
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_PACK_ENTRIES) {
    throw new LocalMultiplayerError(
      "invalid_response",
      `too many pack entries: ${entries.length} > ${MAX_PACK_ENTRIES}`,
    );
  }
  const decoded: Record<string, Uint8Array> = {};
  let totalDecodedBytes = 0;

  for (const [path, content] of entries) {
    if (!isSafePackPath(path)) {
      throw new LocalMultiplayerError(
        "invalid_response",
        `unsafe pack path in server response: ${path}`,
      );
    }
    if (typeof content !== "string") {
      throw new LocalMultiplayerError(
        "invalid_response",
        `invalid pack file value for ${path}`,
      );
    }
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(content);
    } catch {
      throw new LocalMultiplayerError(
        "invalid_response",
        `invalid base64 in pack file ${path}`,
      );
    }
    totalDecodedBytes += bytes.byteLength;
    if (totalDecodedBytes > MAX_PACK_BYTES) {
      throw new LocalMultiplayerError(
        "invalid_response",
        `pack decoded bytes exceed limit: ${totalDecodedBytes} > ${MAX_PACK_BYTES}`,
      );
    }
    decoded[path] = bytes;
  }
  return decoded;
}

function parseRoom(value: unknown): LocalCreatedRoom {
  if (!isRecord(value) || !SAFE_ID.test(String(value.room_id ?? "")) || !SAFE_ID.test(String(value.opponent_id ?? "")) ||
      !isPlayerSeatId(value.player_id) ||
      (value.status !== "waiting" && value.status !== "active" && value.status !== "finished") || !finiteInteger(value.server_seq) ||
      typeof value.mod_hash !== "string" || !/^[a-f\d]{64}$/i.test(value.mod_hash)) {
    throw new LocalMultiplayerError("invalid_response", "server room response is invalid");
  }
  let contentHash: string | undefined;
  if ("content_hash" in value && value.content_hash !== undefined && value.content_hash !== null) {
    contentHash = validateContentHash(String(value.content_hash));
  }
  return {
    roomId: value.room_id as string,
    playerId: value.player_id,
    opponentId: value.opponent_id as string,
    status: value.status,
    serverSeq: value.server_seq,
    modHash: value.mod_hash as string,
    ...(contentHash ? { contentHash } : {}),
  };
}

function parseRoomView(value: unknown): LocalRoomView {
  if (!isRecord(value) || !SAFE_ID.test(String(value.room_id ?? "")) || !SAFE_ID.test(String(value.opponent_id ?? "")) ||
      !isPlayerSeatId(value.player_id) ||
      (value.status !== "waiting" && value.status !== "active" && value.status !== "finished") || !finiteInteger(value.server_seq) ||
      typeof value.mod_hash !== "string" || !/^[a-f\d]{64}$/i.test(value.mod_hash)) {
    throw new LocalMultiplayerError("invalid_response", "server room response is invalid");
  }
  let contentHash: string | undefined;
  if ("content_hash" in value && value.content_hash !== undefined && value.content_hash !== null) {
    contentHash = validateContentHash(String(value.content_hash));
  }
  let packFiles: Record<string, Uint8Array> | undefined;
  if ("pack_files" in value && value.pack_files !== undefined && value.pack_files !== null) {
    packFiles = decodePackFiles(value.pack_files);
  }
  return {
    roomId: value.room_id as string,
    playerId: value.player_id,
    opponentId: value.opponent_id as string,
    status: value.status,
    serverSeq: value.server_seq,
    modHash: value.mod_hash as string,
    ...(contentHash ? { contentHash } : {}),
    bundle: "bundle" in value ? value.bundle : undefined,
    ...(packFiles ? { packFiles } : {}),
  };
}

function requiredModHash(value: string | undefined): string {
  if (!value || !/^[a-f\d]{64}$/i.test(value)) {
    throw new LocalMultiplayerError("invalid_mod_hash", "mod hash is required before creating or joining a match");
  }
  return value;
}

function parseServerMessage(value: unknown): LocalServerMessage {
  if (!isRecord(value) || typeof value.type !== "string") throw new LocalMultiplayerError("invalid_message", "server message is not an object with a type");
  const matchId = stringField(value, "match_id");
  if (value.type === "hello_accepted" && matchId && value.protocol_version === PROTOCOL_VERSION && isPlayerSeatId(value.player_id) && finiteInteger(value.server_seq) && stringField(value, "mod_hash") && stringField(value, "engine_version") && stringField(value, "api_version")) {
    return value as unknown as LocalServerMessage;
  }
  if (value.type === "match_update" && matchId && finiteInteger(value.server_seq) && (value.accepted_command_id === null || typeof value.accepted_command_id === "string") && Array.isArray(value.events) && typeof value.state_hash === "string" && /^\d+$/.test(value.state_hash)) {
    return value as unknown as LocalServerMessage;
  }
  if (value.type === "resync_snapshot" && matchId && finiteInteger(value.server_seq) && "snapshot" in value) {
    return value as unknown as LocalServerMessage;
  }
  if (value.type === "error" && stringField(value, "code") && stringField(value, "message") && typeof value.retryable === "boolean") {
    return value as unknown as LocalServerMessage;
  }
  if (value.type === "match_ended" && matchId && finiteInteger(value.server_seq) && (value.winner_player === null || isPlayerSeatId(value.winner_player)) && typeof value.state_hash === "string" && /^\d+$/.test(value.state_hash)) {
    return value as unknown as LocalServerMessage;
  }
  throw new LocalMultiplayerError("invalid_message", "server message does not match the local protocol");
}

export class LocalMultiplayerClient {
  private readonly baseUrl: URL;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string, protocols?: string | string[]) => LocalWebSocketLike;
  private readonly options: LocalClientOptions;
  private readonly clientInstanceId = createClientInstanceId();
  private readonly subscribers = new Set<LocalClientHandlers>();
  private socket: LocalWebSocketLike | null = null;
  private commandSequence = 0;
  private closed = false;
  private currentSnapshot: unknown = null;
  private currentPlayerId: PlayerSeatId | null = null;
  private currentServerSeq = 0;

  constructor(options: LocalClientOptions, handlers: LocalClientHandlers = {}) {
    requiredId(options.identity, "identity");
    if (options.modHash !== undefined && options.modHash !== "") {
      requiredId(options.modHash, "mod_hash");
      requiredModHash(options.modHash);
    }
    this.options = options;
    this.subscribers.add(handlers);
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.webSocketFactory = options.webSocketFactory ?? ((url: string, protocols?: string | string[]) => new WebSocket(url, protocols) as unknown as LocalWebSocketLike);
  }

  /** Subscribe another surface without replacing the lobby's connection status handlers. */
  subscribe(handlers: LocalClientHandlers): () => void {
    this.subscribers.add(handlers);
    return () => this.subscribers.delete(handlers);
  }

  latestSnapshot(): unknown { return this.currentSnapshot; }
  playerId(): PlayerSeatId | null { return this.currentPlayerId; }
  serverSeq(): number { return this.currentServerSeq; }

  async createRoom(opponentId: string, options: CreateRoomOptions): Promise<LocalCreatedRoom>;
  async createRoom(opponentId: string, bundle?: unknown, contentHash?: string, packFiles?: LocalPackFilesInput): Promise<LocalCreatedRoom>;
  async createRoom(
    opponentId: string,
    bundleOrOptions?: unknown | CreateRoomOptions,
    maybeContentHash?: string,
    maybePackFiles?: LocalPackFilesInput,
  ): Promise<LocalCreatedRoom> {
    requiredId(opponentId, "opponent_id");
    const modHash = requiredModHash(this.options.modHash);

    let bundle: unknown = undefined;
    let contentHash: string | undefined = maybeContentHash;
    let packFiles: LocalPackFilesInput | undefined = maybePackFiles;

    if (isRecord(bundleOrOptions)) {
      if ("contentHash" in bundleOrOptions || "packFiles" in bundleOrOptions) {
        bundle = bundleOrOptions.bundle;
        contentHash = bundleOrOptions.contentHash as string | undefined;
        packFiles = bundleOrOptions.packFiles as LocalPackFilesInput | undefined;
      } else if ("bundle" in bundleOrOptions && !("manifest" in bundleOrOptions)) {
        bundle = bundleOrOptions.bundle;
      } else {
        bundle = bundleOrOptions;
      }
    } else {
      bundle = bundleOrOptions;
    }

    if (contentHash !== undefined && packFiles === undefined) {
      throw new LocalMultiplayerError(
        "invalid_pack_files",
        "pack_files is required when content_hash is provided",
      );
    }
    if (contentHash === undefined && packFiles !== undefined) {
      throw new LocalMultiplayerError(
        "invalid_content_hash",
        "content_hash is required when pack_files is provided",
      );
    }

    const payload: Record<string, unknown> = {
      opponent_id: opponentId,
      mod_hash: modHash,
    };
    if (bundle !== undefined) {
      payload.bundle = bundle;
    }
    if (contentHash !== undefined) {
      payload.content_hash = validateContentHash(contentHash);
    }
    if (packFiles !== undefined) {
      payload.pack_files = encodePackFiles(packFiles);
    }
    const response = await this.fetchImpl(new URL("/v1/rooms", this.baseUrl).toString(), {
      method: "POST",
      headers: { "content-type": "application/json", "X-TFT-Test-Player": this.options.identity },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    if (bytes(text) > MAX_HTTP_BYTES) throw new LocalMultiplayerError("response_too_large", "server response exceeds the local protocol limit", response.status, false);
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new LocalMultiplayerError("invalid_response", "server response is not valid JSON", response.status, false); }
    if (!response.ok) {
      const error = isRecord(parsed) ? parsed : {};
      throw new LocalMultiplayerError(stringField(error, "code") ?? `http_${response.status}`, stringField(error, "message") ?? "local server request failed", response.status, error.retryable === true);
    }
    return parseRoom(parsed);
  }

  async getRoom(roomId: string): Promise<LocalRoomView> {
    requiredId(roomId, "room_id");
    const response = await this.fetchImpl(new URL(`/v1/rooms/${encodeURIComponent(roomId)}`, this.baseUrl).toString(), {
      method: "GET",
      headers: { "X-TFT-Test-Player": this.options.identity },
    });
    const text = await response.text();
    if (bytes(text) > MAX_HTTP_BYTES) throw new LocalMultiplayerError("response_too_large", "server response exceeds the local protocol limit", response.status, false);
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new LocalMultiplayerError("invalid_response", "server response is not valid JSON", response.status, false); }
    if (!response.ok) {
      const error = isRecord(parsed) ? parsed : {};
      throw new LocalMultiplayerError(stringField(error, "code") ?? `http_${response.status}`, stringField(error, "message") ?? "local server request failed", response.status, error.retryable === true);
    }
    return parseRoomView(parsed);
  }

  connect(roomId: string): void {
    requiredId(roomId, "room_id");
    const modHash = requiredModHash(this.options.modHash);
    this.close();
    this.closed = false;
    this.currentSnapshot = null;
    this.currentPlayerId = null;
    this.currentServerSeq = 0;
    const protocol = this.baseUrl.protocol === "https:" ? "wss:" : "ws:";
    const url = new URL(`/v1/rooms/${encodeURIComponent(roomId)}/ws`, this.baseUrl);
    url.protocol = protocol;
    url.searchParams.set("identity", this.options.identity);
    // Browser WebSocket cannot set the custom identity header. The loopback query
    // and the first versioned hello frame carry the test identity instead; avoid
    // advertising a subprotocol because native browsers require the server to
    // echo a selected protocol during the upgrade response.
    const socket = this.webSocketFactory(url.toString());
    this.socket = socket;
    socket.onopen = () => {
      this.sendRaw({ type: "hello", protocol_version: PROTOCOL_VERSION, client_id: this.options.identity, engine_version: this.options.engineVersion, api_version: this.options.apiVersion, mod_hash: modHash, resume_token: null });
      this.emit("onOpen");
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== "string" || bytes(event.data) > MAX_FRAME_BYTES) {
        this.report(new LocalMultiplayerError("invalid_message", "server frame is invalid or too large"));
        this.close();
        return;
      }
      try {
        const message = parseServerMessage(JSON.parse(event.data));
        const isSnapshot = message.type === "resync_snapshot" || message.type === "match_update";
        if (isSnapshot && message.server_seq < this.currentServerSeq) return;
        // A socket can interleave a broadcast with the direct resync response
        // caused by another seat's command. Never let an older frame rewind
        // the authoritative cursor used by the next command.
        if ("server_seq" in message && message.server_seq >= this.currentServerSeq) {
          this.currentServerSeq = message.server_seq;
        }
        if (message.type === "hello_accepted") this.currentPlayerId = message.player_id;
        if (message.type === "resync_snapshot" || message.type === "match_update") this.currentSnapshot = message.snapshot;
        this.emit("onMessage", message);
      } catch (error) { this.report(error instanceof LocalMultiplayerError ? error : new LocalMultiplayerError("invalid_message", "server message is invalid")); this.close(); }
    };
    socket.onerror = () => this.report(new LocalMultiplayerError("socket_error", "local multiplayer socket failed", null, true));
    socket.onclose = () => { if (this.socket === socket) this.socket = null; this.emit("onClose"); };
  }

  sendCommand(roomId: string, command: LocalCommand, expectedServerSeq: number, commandId?: string): string {
    const stableCommandId = commandId === undefined
      ? `client-${this.clientInstanceId}-${(this.commandSequence += 1).toString(36)}`
      : requiredId(commandId, "command_id");
    this.sendRaw({ type: "command", match_id: requiredId(roomId, "match_id"), command_id: stableCommandId, expected_server_seq: requiredSequence(expectedServerSeq), command });
    return stableCommandId;
  }

  resync(roomId: string, afterServerSeq: number): void { this.sendRaw({ type: "resync", match_id: requiredId(roomId, "match_id"), after_server_seq: requiredSequence(afterServerSeq) }); }
  ack(roomId: string, serverSeq: number): void { this.sendRaw({ type: "ack", match_id: requiredId(roomId, "match_id"), server_seq: requiredSequence(serverSeq) }); }
  leave(roomId: string): void { this.sendRaw({ type: "leave", match_id: requiredId(roomId, "match_id") }); }

  close(): void {
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    this.closed = true;
    socket.close(1000, "client closed");
  }

  private sendRaw(message: Record<string, unknown>): void {
    const socket = this.socket;
    if (this.closed || !socket || (socket.readyState !== undefined && socket.readyState !== 1)) throw new LocalMultiplayerError("not_connected", "local multiplayer socket is not open", null, true);
    const payload = JSON.stringify(message);
    if (bytes(payload) > MAX_FRAME_BYTES) throw new LocalMultiplayerError("frame_too_large", "client frame exceeds the local protocol limit");
    socket.send(payload);
  }

  private emit<K extends keyof LocalClientHandlers>(key: K, value?: Parameters<NonNullable<LocalClientHandlers[K]>>[0]): void {
    for (const subscriber of this.subscribers) {
      const handler = subscriber[key] as ((argument?: unknown) => void) | undefined;
      if (handler) handler(value);
    }
  }

  private report(error: LocalMultiplayerError): void { this.emit("onError", error); }
}
