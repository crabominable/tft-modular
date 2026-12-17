/**
 * Scoped asset resolver for loader-validated pack files and pinned unit art metadata.
 *
 * Implements the authoritative TFT Modular unit art schema and asset contract:
 * - Accepts pack file bytes and pinned unit art metadata.
 * - Pinned art record strictly conforms to unit.schema.json:
 *   file, sha256, bytes, mime, width, height.
 * - Allowed unit art formats: .png (image/png), .webp (image/webp), .svg (image/svg+xml).
 * - Verifies path safety, MIME allowlist, size limits, byte length, dimensions (1:1, 256-1024),
 *   SVG sanitization, and SHA-256 hash before creating Blob Object URLs.
 * - Created URLs are tracked and revoked upon dispose().
 * - Avoids data URLs and remote fetch.
 * - Units without art return null, allowing procedural visual fallback.
 */

import {
  isSafePackPath,
  MAX_ASSET_BYTES,
  MAX_SPRITE_BYTES,
  MAX_SPRITE_DIMENSION,
  MAX_SPRITE_PIXELS,
} from "@tft/plugin-loader/browser";

export const MIN_ASSET_DIMENSION = 256;
export const MAX_ASSET_DIMENSION = 1024;

export const ALLOWED_ASSET_EXTS = [".png", ".webp", ".svg"] as const;
export type AllowedAssetExt = (typeof ALLOWED_ASSET_EXTS)[number];

export const ASSET_MIME_BY_EXT: Record<AllowedAssetExt, string> = {
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

/**
 * Authoritative pinned unit art record matching unit.schema.json.
 * Required properties: file, sha256, bytes, mime, width, height.
 */
export interface PinnedUnitArt {
  /** Relative asset file path matching ^assets\/[a-z0-9_\-\/]+\.(png|webp|svg)$ */
  file: string;
  /** 64-character SHA-256 hex string over file bytes */
  sha256: string;
  /** Byte size (1..8388608) */
  bytes: number;
  /** MIME type ("image/png" | "image/webp" | "image/svg+xml") */
  mime: "image/png" | "image/webp" | "image/svg+xml" | string;
  /** Pixel width (256..1024, must equal height) */
  width: number;
  /** Pixel height (256..1024, must equal width) */
  height: number;
}

/** Transparent full-body in-world figure; separate from the unit portrait. */
export interface PinnedUnitSprite {
  file: string;
  sha256: string;
  bytes: number;
  mime: "image/png";
  width: number;
  height: number;
  scale: number;
  ground_anchor: { x: number; y: number };
}

/**
 * Unit reference accepted by resolve(unit).
 * Accepts unit ID string, UnitDef object with art/art_url, or PinnedUnitArt record.
 */
export type UnitRef =
  | string
  | {
      id?: string;
      def_id?: string;
      name?: string;
      art_url?: string | null;
      art?: PinnedUnitArt | null;
      sprite?: PinnedUnitSprite | null;
      [key: string]: unknown;
    }
  | PinnedUnitArt
  | PinnedUnitSprite;

export type PinnedMetadataInput =
  | Map<string, PinnedUnitArt>
  | Record<string, PinnedUnitArt>;

export type PinnedSpriteMetadataInput =
  | Map<string, PinnedUnitSprite>
  | Record<string, PinnedUnitSprite>;

export interface ScopedAssetResolverOptions {
  files: Map<string, Uint8Array> | Record<string, Uint8Array>;
  metadata?: PinnedMetadataInput;
  spriteMetadata?: PinnedSpriteMetadataInput;
}

/**
 * Standard synchronous SHA-256 implementation (FIPS 180-2).
 * Operates on Uint8Array across all environments without external dependencies.
 */
export function computeSha256(bytes: Uint8Array): string {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const l = bytes.byteLength;
  const bitLen = l * 8;
  const padLen = l % 64 < 56 ? 56 - (l % 64) : 120 - (l % 64);
  const totalLen = l + padLen + 8;
  const padded = new Uint8Array(totalLen);
  padded.set(bytes);
  padded[l] = 0x80;

  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  view.setBigUint64(totalLen - 8, BigInt(bitLen), false);

  const w = new Uint32Array(64);
  for (let i = 0; i < totalLen; i += 64) {
    for (let t = 0; t < 16; t++) {
      w[t] = view.getUint32(i + t * 4, false);
    }
    for (let t = 16; t < 64; t++) {
      const s0 =
        ((w[t - 15]! >>> 7) | (w[t - 15]! << 25)) ^
        ((w[t - 15]! >>> 18) | (w[t - 15]! << 14)) ^
        (w[t - 15]! >>> 3);
      const s1 =
        ((w[t - 2]! >>> 17) | (w[t - 2]! << 15)) ^
        ((w[t - 2]! >>> 19) | (w[t - 2]! << 13)) ^
        (w[t - 2]! >>> 10);
      w[t] = (w[t - 16]! + s0 + w[t - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let t = 0; t < 64; t++) {
      const S1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[t]! + w[t]!) >>> 0;
      const S0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((x) => x.toString(16).padStart(8, "0"))
    .join("");
}

const DANGEROUS_TAG_RE =
  /<\s*(?:[a-z_][\w.-]*:)?(script|handler|listener|foreignobject|iframe|embed|object|meta|base|link)\b/i;

function collectRefValues(text: string): string[] {
  const out: string[] = [];
  const re = /(?:href|xlink:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return out;
}

function collectUrlTokens(text: string): string[] {
  const out: string[] = [];
  const re = /url\(\s*([^)]*?)\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push((m[1] ?? "").trim().replace(/^["']|["']$/g, ""));
  }
  return out;
}

function isAllowedRef(value: string): boolean {
  const v = value.trim();
  if (v === "" || v.startsWith("#")) return true;
  return /^data:image\/(png|jpeg|webp);base64,/i.test(v);
}

/**
 * Sanitization check for SVG asset contents per docs/asset-contract.md:
 * Bans <script>, inline on* handlers, javascript: URIs, <foreignObject>, @import, external href/src/url() refs.
 */
export function checkSvgSafety(bytes: Uint8Array): string | null {
  const text = new TextDecoder("utf-8").decode(bytes);
  if (DANGEROUS_TAG_RE.test(text)) {
    return "UnsafeSvg: active/foreign content elements are forbidden";
  }
  if (/<\s*script[\s>]/i.test(text)) {
    return "UnsafeSvg: <script> is forbidden";
  }
  if (/\son[a-z0-9_-]+\s*=/i.test(text)) {
    return "UnsafeSvg: inline event handlers are forbidden";
  }
  if (/javascript\s*:/i.test(text) || /vbscript\s*:/i.test(text)) {
    return "UnsafeSvg: script URLs are forbidden";
  }
  if (/<!\s*(doctype|entity|element|attlist|notation)/i.test(text)) {
    return "UnsafeSvg: DTD declarations are forbidden";
  }
  for (const ref of collectRefValues(text)) {
    if (!isAllowedRef(ref)) {
      return "UnsafeSvg: external references are forbidden";
    }
  }
  for (const token of collectUrlTokens(text)) {
    if (!token.startsWith("#")) {
      return "UnsafeSvg: external references are forbidden";
    }
  }
  if (/@import/i.test(text)) {
    return "UnsafeSvg: @import is forbidden";
  }
  return null;
}

export type AssetVerificationResult =
  | { ok: true; bytes: Uint8Array; filePath: string; mime: string }
  | { ok: false; error: string };

export class ScopedAssetResolver {
  private files: Map<string, Uint8Array>;
  private metadataMap: Map<string, PinnedUnitArt> = new Map();
  private spriteMetadataMap: Map<string, PinnedUnitSprite> = new Map();
  private resolvedUrls: Map<string, string> = new Map();
  private createdUrls: Set<string> = new Set();
  private errors: Map<string, string> = new Map();
  private disposed = false;

  constructor(
    filesOrOptions:
      | Map<string, Uint8Array>
      | Record<string, Uint8Array>
      | ScopedAssetResolverOptions,
    metadata?: PinnedMetadataInput,
    spriteMetadata?: PinnedSpriteMetadataInput,
  ) {
    if (
      filesOrOptions &&
      typeof filesOrOptions === "object" &&
      "files" in filesOrOptions &&
      !(filesOrOptions instanceof Map)
    ) {
      const opts = filesOrOptions as ScopedAssetResolverOptions;
      this.files = this.normalizeFiles(opts.files);
      this.initMetadata(opts.metadata);
      this.initSpriteMetadata(opts.spriteMetadata);
    } else {
      this.files = this.normalizeFiles(
        filesOrOptions as Map<string, Uint8Array> | Record<string, Uint8Array>,
      );
      this.initMetadata(metadata);
      this.initSpriteMetadata(spriteMetadata);
    }
  }

  private normalizeFiles(
    input?: Map<string, Uint8Array> | Record<string, Uint8Array>,
  ): Map<string, Uint8Array> {
    if (!input) return new Map();
    if (input instanceof Map) {
      return new Map(input);
    }
    return new Map(Object.entries(input));
  }

  private registerPin(key: string, pin: PinnedUnitArt): void {
    this.metadataMap.set(key, pin);
    if (pin.file) this.metadataMap.set(pin.file, pin);
  }

  private initMetadata(metadata?: PinnedMetadataInput): void {
    if (!metadata) return;
    if (metadata instanceof Map) {
      for (const [k, v] of metadata.entries()) {
        this.registerPin(k, v);
      }
    } else {
      for (const [k, v] of Object.entries(metadata)) {
        this.registerPin(k, v);
      }
    }
  }

  private registerSpritePin(key: string, pin: PinnedUnitSprite): void {
    this.spriteMetadataMap.set(key, pin);
    if (pin.file) this.spriteMetadataMap.set(pin.file, pin);
  }

  private initSpriteMetadata(metadata?: PinnedSpriteMetadataInput): void {
    if (!metadata) return;
    if (metadata instanceof Map) {
      for (const [key, pin] of metadata.entries()) this.registerSpritePin(key, pin);
    } else {
      for (const [key, pin] of Object.entries(metadata)) this.registerSpritePin(key, pin);
    }
  }

  private extractMetadata(unit: UnitRef): PinnedUnitArt | null {
    if (!unit) return null;
    if (typeof unit === "string") {
      return this.metadataMap.get(unit) ?? null;
    }
    if (typeof unit === "object") {
      // Check if unit is itself a PinnedUnitArt object
      if (
        "file" in unit &&
        "sha256" in unit &&
        "mime" in unit &&
        "bytes" in unit &&
        "width" in unit &&
        "height" in unit
      ) {
        return unit as PinnedUnitArt;
      }

      // Check unit.art
      if ("art" in unit && unit.art && typeof unit.art === "object") {
        return unit.art as PinnedUnitArt;
      }

      // Check unit.art_url pointing to local assets/
      if (
        "art_url" in unit &&
        typeof unit.art_url === "string" &&
        unit.art_url.startsWith("assets/")
      ) {
        if (this.metadataMap.has(unit.art_url)) {
          return this.metadataMap.get(unit.art_url) ?? null;
        }
      }

      // Check unit.id or unit.def_id
      if ("id" in unit && typeof unit.id === "string" && this.metadataMap.has(unit.id)) {
        return this.metadataMap.get(unit.id) ?? null;
      }
      if ("def_id" in unit && typeof unit.def_id === "string" && this.metadataMap.has(unit.def_id)) {
        return this.metadataMap.get(unit.def_id) ?? null;
      }
    }
    return null;
  }

  private extractSpriteMetadata(unit: UnitRef): PinnedUnitSprite | null {
    if (!unit) return null;
    if (typeof unit === "string") return this.spriteMetadataMap.get(unit) ?? null;
    if (typeof unit !== "object") return null;
    if ("file" in unit && "sha256" in unit && "ground_anchor" in unit && "scale" in unit) {
      return unit as PinnedUnitSprite;
    }
    if ("sprite" in unit && unit.sprite && typeof unit.sprite === "object") {
      return unit.sprite as PinnedUnitSprite;
    }
    if ("id" in unit && typeof unit.id === "string" && this.spriteMetadataMap.has(unit.id)) {
      return this.spriteMetadataMap.get(unit.id) ?? null;
    }
    if ("def_id" in unit && typeof unit.def_id === "string" && this.spriteMetadataMap.has(unit.def_id)) {
      return this.spriteMetadataMap.get(unit.def_id) ?? null;
    }
    return null;
  }

  /**
   * Verifies path safety, MIME allowlist (.png, .webp, .svg), size limits,
   * byte length, 1:1 square dimensions (256-1024), SVG sanitization, and SHA-256 hash.
   */
  public verify(unit: UnitRef): AssetVerificationResult {
    if (this.disposed) {
      return { ok: false, error: "Disposed: resolver has been disposed" };
    }

    const meta = this.extractMetadata(unit);
    if (!meta) {
      return { ok: false, error: "MissingArtMetadata: no metadata found for unit" };
    }

    const filePath = meta.file;
    if (!filePath || typeof filePath !== "string") {
      return { ok: false, error: "InvalidArtPin: missing file path" };
    }

    const sha256 = meta.sha256;
    if (!sha256 || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) {
      return { ok: false, error: `InvalidArtPin: expected 64-char hex sha256, got '${sha256}'` };
    }

    const mime = meta.mime;
    if (!mime || typeof mime !== "string") {
      return { ok: false, error: "InvalidArtPin: missing MIME type" };
    }

    // 1. Path safety verification
    if (!isSafePackPath(filePath)) {
      return { ok: false, error: `UnsafePath: path '${filePath}' is not a safe pack path` };
    }

    const lastDot = filePath.lastIndexOf(".");
    const ext = (lastDot !== -1 ? filePath.slice(lastDot).toLowerCase() : "") as AllowedAssetExt;
    const isAllowedExt = (ALLOWED_ASSET_EXTS as readonly string[]).includes(ext);
    if (!isAllowedExt) {
      return {
        ok: false,
        error: `UnsupportedAssetType: extension '${ext}' is not supported for unit art; expected ${ALLOWED_ASSET_EXTS.join(", ")}`,
      };
    }

    const expectedMime = ASSET_MIME_BY_EXT[ext];
    if (!expectedMime || expectedMime.toLowerCase() !== mime.toLowerCase()) {
      return {
        ok: false,
        error: `UnsupportedAssetType: MIME '${mime}' does not match expected '${expectedMime}' for extension '${ext}'`,
      };
    }

    // 2. Authoritative dimensions verification (must be integers, 1:1 square, 256..1024)
    const { width, height } = meta;
    if (!Number.isInteger(width) || !Number.isInteger(height)) {
      return { ok: false, error: `InvalidArtPin: dimensions must be integers, got ${width}x${height}` };
    }
    if (width !== height) {
      return { ok: false, error: `AssetNotSquare: pinned art must be 1:1, got ${width}x${height}` };
    }
    if (width < MIN_ASSET_DIMENSION || width > MAX_ASSET_DIMENSION) {
      return {
        ok: false,
        error: `AssetDimensionsOutOfRange: pinned art is ${width}x${height}; expected ${MIN_ASSET_DIMENSION}-${MAX_ASSET_DIMENSION}px square`,
      };
    }

    // 3. File presence in loader-validated pack files
    const fileBytes = this.files.get(filePath);
    if (!fileBytes) {
      return { ok: false, error: `MissingAssetFile: file '${filePath}' not found in pack` };
    }

    // 4. Bytes verification
    if (fileBytes.byteLength > MAX_ASSET_BYTES) {
      return {
        ok: false,
        error: `AssetTooLarge: file '${filePath}' (${fileBytes.byteLength} bytes) exceeds MAX_ASSET_BYTES (${MAX_ASSET_BYTES})`,
      };
    }

    if (!Number.isInteger(meta.bytes) || meta.bytes <= 0 || fileBytes.byteLength !== meta.bytes) {
      return {
        ok: false,
        error: `BytesMismatch: file '${filePath}' expected ${meta.bytes} bytes but got ${fileBytes.byteLength}`,
      };
    }

    // 5. SVG content safety
    if (ext === ".svg") {
      const svgError = checkSvgSafety(fileBytes);
      if (svgError) {
        return { ok: false, error: `${svgError} in '${filePath}'` };
      }
    }

    // 6. SHA-256 hash verification
    const computedHash = computeSha256(fileBytes);
    if (computedHash.toLowerCase() !== sha256.toLowerCase().trim()) {
      return {
        ok: false,
        error: `HashMismatch: file '${filePath}' expected SHA-256 '${sha256}' but got '${computedHash}'`,
      };
    }

    return { ok: true, bytes: fileBytes, filePath, mime };
  }

  /** Verifies the isolated RGBA sprite pin before any image URL is created. */
  public verifySprite(unit: UnitRef): AssetVerificationResult {
    if (this.disposed) return { ok: false, error: "Disposed: resolver has been disposed" };
    const meta = this.extractSpriteMetadata(unit);
    if (!meta) return { ok: false, error: "MissingSpriteMetadata: no sprite pin found for unit" };
    const { file: filePath, sha256, bytes, mime, width, height, scale, ground_anchor: anchor } = meta;
    if (typeof filePath !== "string" || !/^assets\/sprites\/[a-z0-9_-]+\.png$/.test(filePath) || !isSafePackPath(filePath)) {
      return { ok: false, error: "UnsafeSpritePath: sprite path must stay within assets/sprites and use PNG" };
    }
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) {
      return { ok: false, error: "InvalidSpritePin: expected a 64-character SHA-256 hash" };
    }
    if (mime !== "image/png") return { ok: false, error: "InvalidSpritePin: sprite MIME must be image/png" };
    if (!Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_SPRITE_BYTES) {
      return { ok: false, error: `InvalidSpritePin: sprite byte count must be within ${MAX_SPRITE_BYTES}` };
    }
    if (!Number.isInteger(width) || width !== height || width < MIN_ASSET_DIMENSION || width > MAX_SPRITE_DIMENSION || width * height > MAX_SPRITE_PIXELS) {
      return { ok: false, error: `InvalidSpritePin: dimensions must be square and no larger than ${MAX_SPRITE_DIMENSION}px` };
    }
    if (!Number.isFinite(scale) || scale < 0.4 || scale > 1.4 || !anchor ||
      !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y) || anchor.x < 0 || anchor.x > 1 || anchor.y < 0 || anchor.y > 1) {
      return { ok: false, error: "InvalidSpritePin: scale or ground anchor is out of range" };
    }

    const fileBytes = this.files.get(filePath);
    if (!fileBytes) return { ok: false, error: `MissingSpriteFile: '${filePath}' not found in pack` };
    if (fileBytes.byteLength !== bytes) return { ok: false, error: `SpriteBytesMismatch: expected ${bytes} bytes but got ${fileBytes.byteLength}` };
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (fileBytes.byteLength < 33 || signature.some((value, index) => fileBytes[index] !== value) ||
      fileBytes[12] !== 0x49 || fileBytes[13] !== 0x48 || fileBytes[14] !== 0x44 || fileBytes[15] !== 0x52) {
      return { ok: false, error: `InvalidSpritePng: '${filePath}' has no valid PNG header` };
    }
    const readU32 = (offset: number) => fileBytes[offset]! * 0x1000000 + fileBytes[offset + 1]! * 0x10000 + fileBytes[offset + 2]! * 0x100 + fileBytes[offset + 3]!;
    if (readU32(16) !== width || readU32(20) !== height || fileBytes[24] !== 8 || fileBytes[25] !== 6 || fileBytes[28] !== 0) {
      return { ok: false, error: `InvalidSpritePng: '${filePath}' must match its 8-bit RGBA pin` };
    }
    const computedHash = computeSha256(fileBytes);
    if (computedHash.toLowerCase() !== sha256.toLowerCase()) {
      return { ok: false, error: `SpriteHashMismatch: '${filePath}' does not match its SHA-256 pin` };
    }
    return { ok: true, bytes: fileBytes, filePath, mime };
  }

  /**
   * Resolves a unit to a scoped Blob Object URL (blob:...).
   * Returns null if missing or invalid, enabling graceful fallback to procedural visuals.
   */
  public resolve(unit: UnitRef): string | null {
    if (this.disposed) return null;

    const meta = this.extractMetadata(unit);
    if (!meta) return null;

    const filePath = meta.file;
    if (!filePath) return null;

    const existing = this.resolvedUrls.get(filePath);
    if (existing) {
      return existing;
    }

    const check = this.verify(unit);
    if (!check.ok) {
      this.errors.set(filePath, check.error);
      return null;
    }

    // Create object URL scoped to this resolver instance
    const buffer = check.bytes.buffer.slice(
      check.bytes.byteOffset,
      check.bytes.byteOffset + check.bytes.byteLength,
    ) as ArrayBuffer;
    const blob = new Blob([buffer], { type: check.mime });
    const url = URL.createObjectURL(blob);

    this.createdUrls.add(url);
    this.resolvedUrls.set(filePath, url);
    return url;
  }

  /** Resolves the in-world sprite while keeping URL lifetime scoped to this resolver. */
  public resolveSprite(unit: UnitRef): string | null {
    if (this.disposed) return null;
    const meta = this.extractSpriteMetadata(unit);
    if (!meta?.file) return null;
    const existing = this.resolvedUrls.get(meta.file);
    if (existing) return existing;
    const check = this.verifySprite(unit);
    if (!check.ok) {
      this.errors.set(meta.file, check.error);
      return null;
    }
    const buffer = check.bytes.buffer.slice(check.bytes.byteOffset, check.bytes.byteOffset + check.bytes.byteLength) as ArrayBuffer;
    const url = URL.createObjectURL(new Blob([buffer], { type: check.mime }));
    this.createdUrls.add(url);
    this.resolvedUrls.set(meta.file, url);
    return url;
  }

  /**
   * Resolves a unit or throws a typed Error if verification fails or resolver is disposed.
   */
  public resolveOrThrow(unit: UnitRef): string {
    if (this.disposed) {
      throw new Error("Disposed: ScopedAssetResolver has been disposed");
    }

    const meta = this.extractMetadata(unit);
    if (!meta) {
      throw new Error("MissingArtMetadata: no metadata found for unit");
    }

    const check = this.verify(unit);
    if (!check.ok) {
      throw new Error(check.error);
    }

    const filePath = meta.file;
    const url = this.resolve(unit);
    if (!url) {
      throw new Error(this.errors.get(filePath) ?? "Failed to resolve asset");
    }
    return url;
  }

  /**
   * Revokes all created Object URLs and cleans up internal caches.
   * Safe to call multiple times (idempotent).
   */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const url of this.createdUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Safe ignore
      }
    }

    this.createdUrls.clear();
    this.resolvedUrls.clear();
    this.metadataMap.clear();
    this.spriteMetadataMap.clear();
    this.errors.clear();
  }
}

/**
 * Factory helper to create a ScopedAssetResolver.
 */
export function createScopedAssetResolver(
  filesOrOptions:
    | Map<string, Uint8Array>
    | Record<string, Uint8Array>
    | ScopedAssetResolverOptions,
  metadata?: PinnedMetadataInput,
): ScopedAssetResolver {
  return new ScopedAssetResolver(filesOrOptions, metadata);
}
