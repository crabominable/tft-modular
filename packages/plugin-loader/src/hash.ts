function concat(chunks: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const c of chunks) len += c.byteLength;
  const out = new Uint8Array(len);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function canonicalize(value: unknown, isRoot = true): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item, false));
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(object)
      .filter((key) => !isRoot || key !== "modHash")
      .sort()
      .map((key) => [key, canonicalize(object[key], false)]),
  );
}

/**
 * Presentation-only unit metadata excluded from the semantic pack identity.
 * `modHash` covers gameplay/replay semantics; portrait art (`art`, `art_url`)
 * and in-world sprites (`sprite`) are validated and pinned separately. The
 * full file/content hash (`hashCanonicalPack`) still covers every pack file,
 * including these visual assets and descriptors.
 */
const PRESENTATION_UNIT_KEYS = new Set(["art", "art_url", "sprite"]);

/**
 * Project a PluginBundle to its semantic (gameplay) identity, omitting
 * presentation-only unit metadata (`art`, `art_url`, `sprite`). The client
 * removes all three before WASM; the Rust schema has no `sprite` field and
 * strips the supported art fields before its own hash check.
 */
export function projectBundleForHash(bundle: unknown): unknown {
  if (bundle === null || typeof bundle !== "object" || Array.isArray(bundle)) {
    return bundle;
  }
  const record = bundle as Record<string, unknown>;
  if (!Array.isArray(record.units)) return bundle;
  return {
    ...record,
    units: record.units.map((unit) => {
      if (unit === null || typeof unit !== "object" || Array.isArray(unit)) {
        return unit;
      }
      const projected: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(unit as Record<string, unknown>)) {
        if (!PRESENTATION_UNIT_KEYS.has(key)) projected[key] = value;
      }
      return projected;
    }),
  };
}
async function sha256(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto SHA-256 is required (crypto.subtle unavailable)");
  }
  const ab = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const digest = await subtle.digest("SHA-256", ab);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Canonical pack hash: sort paths UTF-8, SHA-256 over path\0len\0bytes concatenation.
 * Uses Web Crypto (browser + Node 20+).
 */
export async function hashCanonicalPack(
  files: Map<string, Uint8Array>,
): Promise<string> {
  const enc = new TextEncoder();
  const entries = [...files.entries()].map(([path, data]) => ({
    path,
    pathBytes: enc.encode(path),
    data,
  }));
  entries.sort((a, b) => {
    const length = Math.min(a.pathBytes.length, b.pathBytes.length);
    for (let i = 0; i < length; i++) {
      if (a.pathBytes[i] !== b.pathBytes[i]) return a.pathBytes[i]! - b.pathBytes[i]!;
    }
    if (a.pathBytes.length !== b.pathBytes.length) return a.pathBytes.length - b.pathBytes.length;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  const chunks: Uint8Array[] = [];
  for (const { pathBytes, data } of entries) {
    chunks.push(pathBytes);
    chunks.push(enc.encode("\0"));
    chunks.push(enc.encode(String(data.byteLength)));
    chunks.push(enc.encode("\0"));
    chunks.push(data);
  }
  const total = concat(chunks);

  return sha256(total);
}

/**
 * Hash the semantic PluginBundle representation, independent of JSON key order
 * or whitespace. Unit presentation metadata (`art`, `art_url`) is projected
 * out first, so display-only changes never alter the identity; the declared
 * `modHash` is excluded from the content.
 */
export async function hashCanonicalBundle(bundle: unknown): Promise<string> {
  const canonical = JSON.stringify(canonicalize(projectBundleForHash(bundle)));
  if (canonical === undefined) throw new Error("InvalidBundle: not JSON data");
  return sha256(new TextEncoder().encode(canonical));
}
