import {
  LocalMultiplayerError,
  type LocalClientHandlers,
  type LocalCommand,
  type LocalServerMessage,
  type PlayerSeatId,
} from "./local-client.ts";
import { PublicAuthClient, type PublicMultiplayerConfig } from "./public-auth.ts";
import type { RemoteMatchTransport } from "./remote-transport.ts";

const PUBLIC_PROTOCOL_VERSION = 4;
const MAX_FRAME_BYTES = 64 * 1024;
const SAFE_MATCH_ID = /^[A-Za-z0-9_.:~-]{1,96}$/;
const PUBLIC_RULE_PROFILE_ID = "abu-legacy-v1";
const PUBLIC_RULE_PROFILE_DIGEST = "70b6f944483e41decd542510e168b3c62c385fcc87622ab0939a00e6ef6b97ec";
const LEGACY_PUBLIC_RULES_VERSION = "abu-public-8-v1";

export type PublicQueueStatus = {
  status: "idle" | "queued" | "matched";
  matchId: string | null;
  playerId: number | null;
  position: number | null;
};

export type PublicMatchVersions = {
  engineVersion: string;
  apiVersion: string;
  modHash: string;
};

export type VerifiedPublicMatchResult = {
  keyId: string;
  trustedKey: boolean;
  payload: {
    schema_version: number;
    match_id: string;
    engine_version: string;
    api_version: string;
    rules_version: string;
    profile_id?: string;
    profile_digest?: string;
    mod_hash: string;
    content_hash: string | null;
    final_state_hash: string;
    replay: unknown;
  };
};

export class PublicMultiplayerService {
  private readonly config: PublicMultiplayerConfig;
  private readonly auth: PublicAuthClient;
  private readonly fetchImpl: typeof fetch;

  constructor(
    config: PublicMultiplayerConfig,
    fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    this.config = config;
    this.auth = new PublicAuthClient(config, fetchImpl);
    this.fetchImpl = fetchImpl;
  }

  isAuthenticated(): boolean {
    return this.auth.isAuthenticated();
  }

  completeLoginFromRedirect(): Promise<boolean> {
    return this.auth.completeRedirect();
  }

  beginLogin(): Promise<never> {
    return this.auth.beginLogin();
  }

  logout(): void {
    this.auth.logout();
  }

  async queueStatus(): Promise<PublicQueueStatus> {
    const body = await this.request("/v1/queue", "GET");
    return parseQueueStatus(body);
  }

  async joinQueue(): Promise<PublicQueueStatus> {
    const body = await this.request("/v1/queue", "POST");
    return parseQueueStatus(body);
  }

  async leaveQueue(): Promise<void> {
    await this.request("/v1/queue", "DELETE");
  }

  async matchResult(matchId: string): Promise<VerifiedPublicMatchResult> {
    requiredMatchId(matchId);
    const response = await this.request(`/v1/matches/${encodeURIComponent(matchId)}/result`, "GET", 2_200_000);
    const body = asRecord(response);
    const keyId = recordString(body, "key_id");
    const publicKeyHex = recordString(body, "public_key_hex").toLowerCase();
    const payloadHex = recordString(body, "payload_hex");
    const signatureHex = recordString(body, "signature_hex");
    const publicKeyBytes = decodeHex(publicKeyHex, 32, "chave pública");
    const payloadBytes = decodeHex(payloadHex, 1_100_000, "payload assinado");
    const signatureBytes = decodeHex(signatureHex, 64, "assinatura");
    if (publicKeyBytes.length !== 32 || signatureBytes.length !== 64) {
      throw new LocalMultiplayerError("invalid_result_signature", "o tamanho da chave ou assinatura Ed25519 é inválido");
    }
    const publicKeyBuffer = toArrayBuffer(publicKeyBytes);
    const payloadBuffer = toArrayBuffer(payloadBytes);
    const signatureBuffer = toArrayBuffer(signatureBytes);
    const fingerprint = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKeyBuffer));
    const expectedKeyId = `abu-ed25519-${toHex(fingerprint.slice(0, 8))}`;
    if (keyId !== expectedKeyId) throw new LocalMultiplayerError("invalid_result_key", "a impressão digital da chave do resultado não corresponde");
    const pinnedKey = this.config.resultPublicKeyHex?.toLowerCase();
    if (pinnedKey && pinnedKey !== publicKeyHex) {
      throw new LocalMultiplayerError("untrusted_result_key", "a chave do resultado difere da chave publicada para este ambiente");
    }
    let signatureValid = false;
    try {
      const verificationKey = await crypto.subtle.importKey("raw", publicKeyBuffer, { name: "Ed25519" }, false, ["verify"]);
      signatureValid = await crypto.subtle.verify({ name: "Ed25519" }, verificationKey, signatureBuffer, payloadBuffer);
    } catch {
      throw new LocalMultiplayerError("signature_verification_unavailable", "este navegador não consegue verificar assinaturas Ed25519");
    }
    if (!signatureValid) throw new LocalMultiplayerError("invalid_result_signature", "a assinatura Ed25519 do resultado é inválida");
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes)); } catch {
      throw new LocalMultiplayerError("invalid_result_payload", "o payload assinado do resultado não é JSON UTF-8 válido");
    }
    const payload = asRecord(parsed);
    if (
      !payload
      || (payload.schema_version !== 1 && payload.schema_version !== 2)
      || typeof payload.match_id !== "string"
      || payload.match_id.toLowerCase() !== matchId.toLowerCase()
      || typeof payload.engine_version !== "string"
      || typeof payload.api_version !== "string"
      || typeof payload.rules_version !== "string"
      || typeof payload.mod_hash !== "string"
      || !/^[0-9a-f]{64}$/i.test(payload.mod_hash)
      || (payload.content_hash !== null && (typeof payload.content_hash !== "string" || !/^[0-9a-f]{64}$/i.test(payload.content_hash)))
      || typeof payload.final_state_hash !== "string"
      || !/^[0-9]+$/.test(payload.final_state_hash)
      || typeof payload.seed !== "number"
      || !Number.isInteger(payload.seed)
      || payload.seed < 0
      || !Object.hasOwn(payload, "replay")
    ) {
      throw new LocalMultiplayerError("invalid_result_payload", "o conteúdo assinado não corresponde ao contrato de resultado ABU");
    }
    if (payload.schema_version === 1) {
      if (payload.rules_version !== LEGACY_PUBLIC_RULES_VERSION
        || Object.hasOwn(payload, "profile_id")
        || Object.hasOwn(payload, "profile_digest")) {
        throw new LocalMultiplayerError("invalid_result_profile", "invalid legacy public result profile");
      }
    } else if (
      payload.rules_version !== PUBLIC_RULE_PROFILE_ID
      || payload.profile_id !== PUBLIC_RULE_PROFILE_ID
      || payload.profile_digest !== PUBLIC_RULE_PROFILE_DIGEST
    ) {
      throw new LocalMultiplayerError("invalid_result_profile", "public result rule profile does not match the validated version");
    } else {
      const replay = asRecord(payload.replay);
      if (
        replay?.schema_version !== 3
        || replay.profile_id !== PUBLIC_RULE_PROFILE_ID
        || replay.profile_digest !== PUBLIC_RULE_PROFILE_DIGEST
      ) {
        throw new LocalMultiplayerError("invalid_result_profile", "signed replay rule profile does not match the result");
      }
    }
    return {
      keyId,
      trustedKey: pinnedKey !== undefined,
      payload: payload as VerifiedPublicMatchResult["payload"],
    };
  }

  async connectMatch(
    matchId: string,
    versions: PublicMatchVersions,
    options: { spectator?: boolean; handlers?: LocalClientHandlers } = {},
  ): Promise<PublicMultiplayerClient> {
    requiredMatchId(matchId);
    const route = options.spectator
      ? "/v1/matches/" + encodeURIComponent(matchId) + "/spectators/ticket"
      : "/v1/matches/" + encodeURIComponent(matchId) + "/ticket";
    const ticketBody = await this.request(route, "POST");
    const ticket = recordString(ticketBody, "ticket");
    const returnedMatch = recordString(ticketBody, "match_id");
    const websocketPath = recordString(ticketBody, "websocket_path");
    if (returnedMatch !== matchId || ticket.length < 32 || ticket.length > 96 || !websocketPath.startsWith("/v1/matches/")) {
      throw new LocalMultiplayerError("invalid_ticket", "o servidor retornou um ticket inválido");
    }
    const websocketUrl = new URL(websocketPath, this.config.apiBaseUrl);
    if (websocketUrl.protocol !== "https:" || websocketUrl.origin !== new URL(this.config.apiBaseUrl).origin) {
      throw new LocalMultiplayerError("invalid_websocket_url", "o servidor retornou um endereço WSS inválido");
    }
    websocketUrl.protocol = "wss:";
    const client = new PublicMultiplayerClient(
      matchId,
      versions,
      ticket,
      websocketUrl.toString(),
      options.handlers ?? {},
    );
    try {
      await client.open();
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  private async request(path: string, method: string, maxResponseBytes = 1024 * 1024): Promise<unknown> {
    const token = await this.auth.accessToken();
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(path, this.config.apiBaseUrl), {
        method,
        headers: { authorization: "Bearer " + token },
        credentials: "omit",
        cache: "no-store",
      });
    } catch {
      throw new LocalMultiplayerError("network_error", "não foi possível acessar o serviço público", null, true);
    }
    const length = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(length) && length > maxResponseBytes) {
      throw new LocalMultiplayerError("response_too_large", "a resposta do serviço público excedeu o limite");
    }
    let body: unknown = null;
    try {
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > maxResponseBytes) {
        throw new LocalMultiplayerError("response_too_large", "a resposta do serviço público excedeu o limite");
      }
      body = JSON.parse(text) as unknown;
    } catch (error) {
      if (error instanceof LocalMultiplayerError) throw error;
      if (response.ok) throw new LocalMultiplayerError("invalid_response", "o serviço público retornou JSON inválido");
    }
    if (!response.ok) {
      const error = asRecord(body);
      const message = typeof error?.message === "string" ? error.message : "a solicitação ao serviço público falhou";
      const code = typeof error?.code === "string" ? error.code : "public_request_failed";
      throw new LocalMultiplayerError(code, message, response.status, response.status >= 500 || response.status === 429);
    }
    return body;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function decodeHex(value: string, maxBytes: number, field: string): Uint8Array {
  if (!value || value.length % 2 !== 0 || value.length / 2 > maxBytes || !/^[0-9a-f]+$/i.test(value)) {
    throw new LocalMultiplayerError("invalid_result_payload", `${field} possui codificação hexadecimal inválida`);
  }
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function recordString(value: unknown, field: string): string {
  const record = asRecord(value);
  const result = record?.[field];
  if (typeof result !== "string") {
    throw new LocalMultiplayerError("invalid_response", "resposta pública sem " + field);
  }
  return result;
}

function requiredMatchId(value: string): string {
  if (!SAFE_MATCH_ID.test(value)) {
    throw new LocalMultiplayerError("invalid_match_id", "identificador de partida inválido");
  }
  return value;
}

function requiredCommandId(value: string): string {
  if (!SAFE_MATCH_ID.test(value)) {
    throw new LocalMultiplayerError("invalid_command_id", "identificador de comando inválido");
  }
  return value;
}

function parseQueueStatus(value: unknown): PublicQueueStatus {
  const record = asRecord(value);
  const status = record?.status;
  const matchId = record?.match_id;
  const playerId = record?.player_id;
  const position = record?.position;
  if (status !== "idle" && status !== "queued" && status !== "matched") {
    throw new LocalMultiplayerError("invalid_response", "status da fila pública inválido");
  }
  if (matchId !== null && matchId !== undefined && typeof matchId !== "string") {
    throw new LocalMultiplayerError("invalid_response", "match_id da fila pública inválido");
  }
  if (playerId !== null && playerId !== undefined && (!Number.isSafeInteger(playerId) || Number(playerId) < 0 || Number(playerId) > 7)) {
    throw new LocalMultiplayerError("invalid_response", "player_id da fila pública inválido");
  }
  if (position !== null && position !== undefined && (!Number.isSafeInteger(position) || Number(position) < 1)) {
    throw new LocalMultiplayerError("invalid_response", "posição da fila pública inválida");
  }
  return {
    status,
    matchId: typeof matchId === "string" ? requiredMatchId(matchId) : null,
    playerId: typeof playerId === "number" ? playerId : null,
    position: typeof position === "number" ? position : null,
  };
}

export class PublicMultiplayerClient implements RemoteMatchTransport {
  private readonly socket: WebSocket;
  private readonly matchId: string;
  private readonly versions: PublicMatchVersions;
  private readonly ticket: string;
  private readonly subscribers = new Set<LocalClientHandlers>();
  private currentSnapshot: unknown = null;
  private currentPlayerId: number | null = null;
  private currentSeq = 0;
  private spectator = false;
  private openPromise: Promise<void> | null = null;
  private resolveOpen: (() => void) | null = null;
  private rejectOpen: ((error: Error) => void) | null = null;
  private closed = false;
  private closeNotified = false;
  private openTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    matchId: string,
    versions: PublicMatchVersions,
    ticket: string,
    url: string,
    initialHandlers: LocalClientHandlers,
  ) {
    this.matchId = matchId;
    this.versions = versions;
    this.ticket = ticket;
    this.subscribers.add(initialHandlers);
    this.socket = new WebSocket(url);
    this.socket.addEventListener("open", this.onOpen);
    this.socket.addEventListener("message", this.onMessage);
    this.socket.addEventListener("error", this.onError);
    this.socket.addEventListener("close", this.onClose);
  }

  open(): Promise<void> {
    if (this.openPromise) return this.openPromise;
    this.openPromise = new Promise<void>((resolve, reject) => {
      this.resolveOpen = resolve;
      this.rejectOpen = reject;
    });
    this.openTimer = setTimeout(() => {
      this.failOpen(new LocalMultiplayerError("handshake_timeout", "o servidor público não concluiu o handshake", null, true));
    }, 10_000);
    return this.openPromise;
  }

  subscribe(handlers: LocalClientHandlers): () => void {
    this.subscribers.add(handlers);
    queueMicrotask(() => {
      if (this.spectator || this.currentPlayerId !== null) {
        handlers.onMessage?.({
          type: "hello_accepted",
          protocol_version: 2,
          match_id: this.matchId,
          player_id: (this.currentPlayerId ?? 0) as PlayerSeatId,
          server_seq: this.currentSeq,
          mod_hash: this.versions.modHash,
          engine_version: this.versions.engineVersion,
          api_version: this.versions.apiVersion,
        });
      }
      if (this.currentSnapshot !== null) {
        handlers.onMessage?.({
          type: "resync_snapshot",
          match_id: this.matchId,
          server_seq: this.currentSeq,
          snapshot: this.currentSnapshot,
        });
      }
    });
    return () => this.subscribers.delete(handlers);
  }

  latestSnapshot(): unknown {
    return this.currentSnapshot;
  }

  playerId(): number | null {
    return this.currentPlayerId;
  }

  serverSeq(): number {
    return this.currentSeq;
  }

  isSpectator(): boolean {
    return this.spectator;
  }

  sendCommand(matchId: string, command: LocalCommand, expectedServerSeq: number, requestedCommandId?: string): string {
    if (this.spectator) throw new LocalMultiplayerError("spectator_read_only", "espectadores não podem enviar comandos");
    this.assertMatch(matchId);
    const commandId = requestedCommandId === undefined
      ? "public-" + crypto.randomUUID()
      : requiredCommandId(requestedCommandId);
    this.sendRaw({
      type: "command",
      match_id: matchId,
      command_id: commandId,
      expected_server_seq: expectedServerSeq,
      command,
    });
    return commandId;
  }

  resync(matchId: string, afterServerSeq: number): void {
    this.assertMatch(matchId);
    this.sendRaw({ type: "resync", match_id: matchId, after_server_seq: afterServerSeq });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.socket.readyState === WebSocket.OPEN) {
      try { this.sendRaw({ type: "leave", match_id: this.matchId }); } catch { /* close remains authoritative */ }
    }
    this.socket.close(1000, "client left public match");
  }

  private readonly onOpen = (): void => {
    try {
      this.socket.send(JSON.stringify({ type: "authenticate", ticket: this.ticket }));
      this.socket.send(JSON.stringify({
        type: "hello",
        protocol_version: PUBLIC_PROTOCOL_VERSION,
        engine_version: this.versions.engineVersion,
        api_version: this.versions.apiVersion,
        mod_hash: this.versions.modHash,
      }));
    } catch {
      this.failOpen(new LocalMultiplayerError("socket_error", "não foi possível iniciar o socket público", null, true));
    }
  };

  private readonly onMessage = (event: MessageEvent): void => {
    if (typeof event.data !== "string" || new TextEncoder().encode(event.data).length > MAX_FRAME_BYTES) {
      this.report(new LocalMultiplayerError("invalid_message", "mensagem pública inválida"));
      this.close();
      return;
    }
    let raw: unknown;
    try { raw = JSON.parse(event.data); } catch {
      this.report(new LocalMultiplayerError("invalid_message", "mensagem pública contém JSON inválido"));
      this.close();
      return;
    }
    const record = asRecord(raw);
    if (!record) {
      this.report(new LocalMultiplayerError("invalid_message", "mensagem pública deve ser um objeto JSON"));
      this.close();
      return;
    }
    const type = record?.type;
    try {
      if (type === "hello_accepted") {
        const matchId = recordString(record, "match_id");
        if (
          matchId !== this.matchId
          || record.protocol_version !== PUBLIC_PROTOCOL_VERSION
          || recordString(record, "engine_version") !== this.versions.engineVersion
          || recordString(record, "api_version") !== this.versions.apiVersion
          || recordString(record, "mod_hash") !== this.versions.modHash
        ) {
          throw new LocalMultiplayerError("incompatible_hello", "handshake público incompatível");
        }
        const profileId = record.rule_profile_id;
        const profileDigest = record.rule_profile_digest;
        if (
          (profileId === undefined) !== (profileDigest === undefined)
          || (profileId !== undefined && (typeof profileId !== "string" || !/^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/.test(profileId)))
          || (profileDigest !== undefined && (typeof profileDigest !== "string" || !/^[a-f\d]{64}$/i.test(profileDigest)))
        ) {
          throw new LocalMultiplayerError("invalid_profile_metadata", "public rule profile metadata is invalid");
        }
        const profileFields = typeof profileId === "string" && typeof profileDigest === "string"
          ? { rule_profile_id: profileId, rule_profile_digest: profileDigest }
          : {};
        const role = asRecord(record.role);
        if (role?.type === "player" && Number.isSafeInteger(role.player_id) && Number(role.player_id) >= 0 && Number(role.player_id) <= 7) {
          this.currentPlayerId = Number(role.player_id);
          this.spectator = false;
        } else if (role?.type === "spectator" && Number.isSafeInteger(role.spectator_id) && Number(role.spectator_id) >= 0 && Number(role.spectator_id) <= 1) {
          this.currentPlayerId = null;
          this.spectator = true;
        } else {
          throw new LocalMultiplayerError("invalid_role", "servidor retornou um papel inválido");
        }
        this.currentSeq = safeSequence(record.server_seq);
        this.emit({
          type: "hello_accepted",
          protocol_version: 2,
          match_id: this.matchId,
          player_id: (this.currentPlayerId ?? 0) as PlayerSeatId,
          server_seq: this.currentSeq,
          mod_hash: recordString(record, "mod_hash"),
          engine_version: recordString(record, "engine_version"),
          api_version: recordString(record, "api_version"),
          ...profileFields,
        });
        this.resolveOpen?.();
        this.resolveOpen = null;
        this.rejectOpen = null;
        if (this.openTimer) clearTimeout(this.openTimer);
        this.openTimer = null;
        return;
      }
      if (type === "match_update" || type === "resync_snapshot") {
        if (recordString(record, "match_id") !== this.matchId) throw new LocalMultiplayerError("match_mismatch", "atualização de outra partida");
        const seq = safeSequence(record.server_seq);
        const envelope = asRecord(record.snapshot);
        const snapshot = envelope?.snapshot;
        if (!snapshot || typeof snapshot !== "object") throw new LocalMultiplayerError("invalid_snapshot", "snapshot público incompleto");
        const snapshotRecord = asRecord(snapshot);
        const snapshotHash = snapshotRecord?.state_hash;
        if (type === "match_update" && record.state_hash !== snapshotHash) {
          throw new LocalMultiplayerError("snapshot_hash_mismatch", "hash e snapshot públicos não correspondem");
        }
        const staleSnapshot = seq < this.currentSeq;
        if (!staleSnapshot) {
          this.currentSeq = seq;
          this.currentSnapshot = snapshot;
        }
        if (type === "match_update") {
          // An idempotent retry can return the original, older command result.
          // Deliver its acknowledgement without rewinding authoritative state.
          this.emit({
            type: "match_update",
            match_id: this.matchId,
            server_seq: seq,
            accepted_command_id: typeof record.accepted_command_id === "string" ? record.accepted_command_id : null,
            events: Array.isArray(record.events) ? record.events : [],
            state_hash: recordString(record, "state_hash"),
            snapshot,
          });
        } else {
          if (staleSnapshot) return;
          this.emit({ type: "resync_snapshot", match_id: this.matchId, server_seq: seq, snapshot });
        }
        return;
      }
      if (type === "match_ended") {
        this.currentSeq = safeSequence(record.server_seq);
        const winner = record.winner_player;
        if (winner !== null && winner !== undefined && (!Number.isSafeInteger(winner) || Number(winner) < 0 || Number(winner) > 7)) {
          throw new LocalMultiplayerError("invalid_winner", "vencedor informado pelo servidor é inválido");
        }
        this.emit({
          type: "match_ended",
          match_id: this.matchId,
          server_seq: this.currentSeq,
          winner_player: winner === null || winner === undefined ? null : Number(winner) as PlayerSeatId,
          state_hash: recordString(record, "state_hash"),
        });
        return;
      }
      if (type === "error") {
        const message = {
          type: "error" as const,
          code: typeof record?.code === "string" ? record.code : "public_error",
          message: typeof record?.message === "string" ? record.message : "o servidor público retornou um erro",
          retryable: record?.retryable === true,
        };
        this.emit(message);
        if (this.rejectOpen && message.code !== "spectator_delay_pending") {
          this.failOpen(new LocalMultiplayerError(message.code, message.message, null, message.retryable));
        }
        return;
      }
      throw new LocalMultiplayerError("unknown_message", "tipo de mensagem pública desconhecido");
    } catch (error) {
      const normalized = error instanceof LocalMultiplayerError
        ? error
        : new LocalMultiplayerError("invalid_message", "mensagem pública fora do contrato");
      this.report(normalized);
      this.failOpen(normalized);
    }
  };

  private readonly onError = (): void => {
    const error = new LocalMultiplayerError("socket_error", "socket público falhou", null, true);
    this.report(error);
    this.failOpen(error);
  };

  private readonly onClose = (): void => {
    this.closed = true;
    if (!this.closeNotified) {
      this.closeNotified = true;
      this.emitClose();
    }
    this.failOpen(new LocalMultiplayerError("socket_closed", "socket público foi encerrado", null, true));
  };

  private assertMatch(matchId: string): void {
    if (matchId !== this.matchId) throw new LocalMultiplayerError("match_mismatch", "a ação pertence a outra partida");
  }

  private sendRaw(message: Record<string, unknown>): void {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      throw new LocalMultiplayerError("not_connected", "socket público não está conectado", null, true);
    }
    const payload = JSON.stringify(message);
    if (new TextEncoder().encode(payload).length > MAX_FRAME_BYTES) {
      throw new LocalMultiplayerError("frame_too_large", "mensagem pública excede o limite");
    }
    this.socket.send(payload);
  }

  private emit(message: LocalServerMessage): void {
    for (const handlers of this.subscribers) handlers.onMessage?.(message);
  }

  private report(error: LocalMultiplayerError): void {
    for (const handlers of this.subscribers) handlers.onError?.(error);
  }

  private emitClose(): void {
    for (const handlers of this.subscribers) handlers.onClose?.();
  }

  private failOpen(error: Error): void {
    const reject = this.rejectOpen;
    this.rejectOpen = null;
    this.resolveOpen = null;
    if (this.openTimer) clearTimeout(this.openTimer);
    this.openTimer = null;
    reject?.(error);
  }
}

function safeSequence(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new LocalMultiplayerError("invalid_sequence", "sequência pública inválida");
  }
  return Number(value);
}
