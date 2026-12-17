import type { ErrorObject } from "ajv";
import {
  validateAbilityFn,
  validateManifestFn,
  validateTraitFn,
  validateUnitFn,
} from "./validators.generated.js";
import { API_VERSION, MAX_ABILITIES, MAX_TRAITS, MAX_UNITS } from "./limits.ts";
import { hashCanonicalBundle } from "./hash.ts";
import { validateUnitArtReferences, validateUnitSpriteReference } from "./assets.ts";

type JsonValidator = ((data: unknown) => boolean) & {
  errors?: ErrorObject[] | null;
};

export type ValidationResult =
  | { ok: true; value: unknown }
  | { ok: false; errors: string[] };

function formatErrors(errors: ErrorObject[] | null | undefined): string[] {
  if (!errors || errors.length === 0) return ["validation failed"];
  return errors.map((e) => {
    const path = e.instancePath || "/";
    return `${path}: ${e.message ?? "invalid"}`;
  });
}

function run(validator: JsonValidator, data: unknown): ValidationResult {
  if (validator(data)) {
    return { ok: true, value: data };
  }
  return { ok: false, errors: formatErrors(validator.errors) };
}

export function validateManifestJson(data: unknown): ValidationResult {
  return run(validateManifestFn, data);
}

export function validateUnitJson(data: unknown): ValidationResult {
  return run(validateUnitFn, data);
}

export function validateTraitJson(data: unknown): ValidationResult {
  return run(validateTraitFn, data);
}

export function validateAbilityJson(data: unknown): ValidationResult {
  return run(validateAbilityFn, data);
}

export type PluginBundleLike = {
  manifest: Record<string, unknown>;
  units: unknown[];
  traits: unknown[];
  abilities: unknown[];
  modHash?: string;
};

export type ValidatedPluginBundle = Omit<PluginBundleLike, "modHash"> & {
  modHash: string;
};

export type PluginBundleValidationResult =
  | { ok: true; value: ValidatedPluginBundle; modHash: string }
  | { ok: false; errors: string[] };

export type PluginBundleValidationOptions = {
  expectedHash?: string;
  supportedApiVersions?: readonly string[];
};

/** Normalize an optional hash alias without ever treating malformed input as absent. */
export function normalizeExpectedHash(hash: unknown): string | undefined {
  if (hash === undefined) return undefined;
  if (typeof hash !== "string") {
    throw new Error("InvalidHash: expected hash must be a 64-character SHA-256 hex string");
  }
  const normalized = hash.trim().toLowerCase().replace(/^mod:/, "");
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error("InvalidHash: expected hash must be a 64-character SHA-256 hex string");
  }
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorResult(...errors: string[]): PluginBundleValidationResult {
  return { ok: false, errors };
}

function numericValuesAreFinite(value: unknown, path = "/"): string | null {
  if (typeof value === "number" && !Number.isFinite(value)) {
    return `${path}: number must be finite`;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const error = numericValuesAreFinite(value[i], `${path}${i}/`);
      if (error) return error;
    }
  } else if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      const error = numericValuesAreFinite(child, `${path}${key}/`);
      if (error) return error;
    }
  }
  return null;
}

function bundleLinksAreValid(bundle: PluginBundleLike): string | null {
  const traitIds = new Set(
    bundle.traits.map((trait) => (isRecord(trait) ? trait.id : undefined)),
  );
  const abilityIds = new Set(
    bundle.abilities.map((ability) => (isRecord(ability) ? ability.id : undefined)),
  );
  for (const unit of bundle.units) {
    if (!isRecord(unit)) continue;
    const traits = Array.isArray(unit.traits) ? unit.traits : [];
    for (const traitId of traits) {
      if (!traitIds.has(traitId)) {
        return `UnknownTrait: unit ${String(unit.id)} references missing trait '${String(traitId)}'`;
      }
    }
    if (unit.ability_id != null && unit.ability_id !== "" && !abilityIds.has(unit.ability_id)) {
      return `UnknownAbility: unit ${String(unit.id)} references missing ability '${String(unit.ability_id)}'`;
    }
  }
  return null;
}

function saneRangesAreValid(bundle: PluginBundleLike): string | null {
  for (const trait of bundle.traits) {
    if (!isRecord(trait) || !Array.isArray(trait.breakpoints)) continue;
    let previous = 0;
    for (const breakpoint of trait.breakpoints) {
      if (!isRecord(breakpoint) || typeof breakpoint.min_units !== "number") continue;
      if (breakpoint.min_units <= previous) {
        return `InvalidRange: trait ${String(trait.id)} breakpoints must be strictly increasing`;
      }
      previous = breakpoint.min_units;
    }
  }
  return null;
}

function duplicateIdError(items: unknown[], kind: string): string | null {
  const seen = new Set<unknown>();
  for (const item of items) {
    const id = isRecord(item) ? item.id : undefined;
    if (seen.has(id)) return `Duplicate${kind}Id: ${String(id)}`;
    seen.add(id);
  }
  return null;
}

/** Validate an assembled PluginBundle at any input/cache/engine boundary. */
export async function validatePluginBundle(
  data: unknown,
  options: PluginBundleValidationOptions = {},
): Promise<PluginBundleValidationResult> {
  if (!isRecord(data)) return errorResult("InvalidBundle: expected an object");
  const unknownKeys = Object.keys(data).filter(
    (key) => !["manifest", "units", "traits", "abilities", "modHash"].includes(key),
  );
  if (unknownKeys.length > 0) {
    return errorResult(`InvalidBundle: unknown field(s): ${unknownKeys.join(", ")}`);
  }
  if (!isRecord(data.manifest)) return errorResult("InvalidManifest: expected an object");
  const supported = options.supportedApiVersions ?? [API_VERSION];
  const apiVersion = data.manifest.api_version;
  if (typeof apiVersion !== "string" || !supported.includes(apiVersion)) {
    return errorResult(
      `IncompatibleApiVersion: '${String(apiVersion)}'; supported versions: ${supported.join(", ")}`,
    );
  }

  const manifestResult = validateManifestJson(data.manifest);
  if (!manifestResult.ok) {
    return errorResult(`InvalidManifest: ${manifestResult.errors.join("; ")}`);
  }
  const collections: Array<[
    string,
    "units" | "traits" | "abilities",
    unknown,
    (value: unknown) => ValidationResult,
    number,
  ]> = [
    ["Unit", "units", data.units, validateUnitJson, MAX_UNITS],
    ["Trait", "traits", data.traits, validateTraitJson, MAX_TRAITS],
    ["Ability", "abilities", data.abilities, validateAbilityJson, MAX_ABILITIES],
  ];
  const normalized: Record<string, unknown[]> = {};
  for (const [kind, key, value, validator, max] of collections) {
    if (!Array.isArray(value)) return errorResult(`Invalid${kind}s: expected an array`);
    if (value.length > max) return errorResult(`Too many ${kind.toLowerCase()}s: ${value.length} > ${max}`);
    const output: unknown[] = [];
    for (let index = 0; index < value.length; index++) {
      const result = validator(value[index]);
      if (!result.ok) return errorResult(`Invalid${kind} at index ${index}: ${result.errors.join("; ")}`);
      output.push(result.value);
    }
    normalized[key] = output;
  }

  const candidate = {
    manifest: manifestResult.value as Record<string, unknown>,
    units: normalized.units,
    traits: normalized.traits,
    abilities: normalized.abilities,
  } as PluginBundleLike;
  const finiteError = numericValuesAreFinite(candidate);
  if (finiteError) return errorResult(`InvalidRange: ${finiteError}`);
  const duplicateError = duplicateIdError(candidate.units, "Unit") ??
    duplicateIdError(candidate.traits, "Trait") ??
    duplicateIdError(candidate.abilities, "Ability");
  if (duplicateError) return errorResult(duplicateError);
  const linkError = bundleLinksAreValid(candidate);
  if (linkError) return errorResult(linkError);
  for (const unit of candidate.units) {
    const artError = validateUnitArtReferences((unit ?? {}) as { id?: unknown; art_url?: unknown; art?: unknown });
    if (artError) return errorResult(artError);
    const spriteError = validateUnitSpriteReference((unit ?? {}) as { id?: unknown; sprite?: unknown });
    if (spriteError) return errorResult(spriteError);
  }
  const rangeError = saneRangesAreValid(candidate);
  if (rangeError) return errorResult(rangeError);

  const modHash = await hashCanonicalBundle(candidate);
  if ("modHash" in data && typeof data.modHash !== "string") {
    return errorResult("InvalidHash: modHash must be a string");
  }
  const declaredHash = typeof data.modHash === "string" ? data.modHash.trim().toLowerCase() : "";
  if (declaredHash && !/^[0-9a-f]{64}$/.test(declaredHash)) {
    return errorResult(`InvalidHash: modHash must be a 64-character SHA-256 hex string`);
  }
  let expectedHash: string | undefined;
  try {
    expectedHash = normalizeExpectedHash(options.expectedHash);
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err));
  }
  if (expectedHash !== undefined && expectedHash !== modHash) {
    return errorResult(`HashMismatch: expected ${expectedHash}, got ${modHash}`);
  }
  if (declaredHash && declaredHash !== modHash) {
    return errorResult(`HashMismatch: declared ${declaredHash}, got ${modHash}`);
  }
  return { ok: true, value: { ...candidate, modHash }, modHash };
}
