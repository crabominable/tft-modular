import type { PluginBundle } from "../types.ts";

export type LoadedBundle = {
  bundle: PluginBundle;
  fromCache: boolean;
};

export type BundleUrlLoader = (url: string) => Promise<LoadedBundle>;

export type MatchFactory<TMatch> = (
  plugin: Omit<PluginBundle, "modHash">,
  seed: bigint | number,
  modHash?: string,
) => Promise<TMatch>;

export type PreparedMatch<TMatch> = LoadedBundle & {
  match: TMatch;
};

/** Load and compile a bundle before exposing it to the running application. */
export async function loadMatchFromUrl<TMatch>(
  url: string,
  loadBundle: BundleUrlLoader,
  createMatch: MatchFactory<TMatch>,
  seed: bigint | number = 42n,
): Promise<PreparedMatch<TMatch>> {
  const loaded = await loadBundle(url);
  const { modHash: _modHash, ...plugin } = loaded.bundle;
  const match = await createMatch(plugin, seed, loaded.bundle.modHash);
  return { ...loaded, match };
}

export async function loadMatchFromFile<TMatch>(
  bundle: PluginBundle,
  createMatch: MatchFactory<TMatch>,
  seed: bigint | number = 42n,
): Promise<{ bundle: PluginBundle; match: TMatch }> {
  const { modHash: _modHash, ...plugin } = bundle;
  const match = await createMatch(plugin, seed, bundle.modHash);
  return { bundle, match };
}

/** Import-flow status shared by the Collections screen, including recoverable compatibility/cache states. */
export type ImportPhase = "idle" | "loading" | "validating" | "error" | "incompatible" | "cache-miss" | "cancelled" | "success";

export type ImportStatus = {
  phase: ImportPhase;
  message: string;
};

/** Preserve recovery semantics instead of collapsing every loader error into a generic error. */
export function importPhaseForError(error: unknown): Exclude<ImportPhase, "idle" | "loading" | "validating" | "success" | "cancelled"> {
  const message = error instanceof Error ? error.message : String(error);
  if (/IncompatibleApiVersion|unsupported api|API version/i.test(message)) return "incompatible";
  if (/CacheMiss/i.test(message)) return "cache-miss";
  return "error";
}

export function initialImportStatus(): ImportStatus {
  return { phase: "idle", message: "" };
}

/** Short human-readable summary of a validated bundle for success states. */
export function summarizeBundle(bundle: PluginBundle): {
  name: string;
  version: string;
  unitCount: number;
  traitCount: number;
  hash: string;
} {
  return {
    name: bundle.manifest.name,
    version: bundle.manifest.version,
    unitCount: bundle.units.length,
    traitCount: bundle.traits.length,
    hash: bundle.modHash ?? "local",
  };
}
