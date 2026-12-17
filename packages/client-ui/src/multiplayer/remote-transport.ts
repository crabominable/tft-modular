import type {
  LocalClientHandlers,
  LocalCommand,
} from "./local-client.ts";

/** Small transport surface consumed by the snapshot-driven match UI. */
export type RemoteMatchTransport = {
  subscribe(handlers: LocalClientHandlers): () => void;
  latestSnapshot(): unknown;
  playerId(): number | null;
  serverSeq(): number;
  sendCommand(matchId: string, command: LocalCommand, expectedServerSeq: number, commandId?: string): string;
  resync(matchId: string, afterServerSeq: number): void;
  close(): void;
  isSpectator?(): boolean;
};
