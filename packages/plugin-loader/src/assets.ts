import {
  ALLOWED_ASSET_EXTS,
  ASSET_MIME_BY_EXT,
  MAX_ASSET_DIMENSION,
  MAX_SPRITE_BYTES,
  MAX_SPRITE_DIMENSION,
  MAX_SPRITE_PIXELS,
  MIN_ASSET_DIMENSION,
} from "@tft/plugin-schema";
import { unzlibSync } from "fflate";

export type AssetMetadata = {
  mime: string;
  width: number;
  height: number;
};

export type AssetBytesResult =
  | { ok: true; mime: string; width: number; height: number }
  | { ok: false; error: string };

export type UnitArtLike = {
  id?: unknown;
  art_url?: unknown;
  art?: unknown;
};

export type ArtPinLike = {
  file?: unknown;
  sha256?: unknown;
  bytes?: unknown;
  mime?: unknown;
  width?: unknown;
  height?: unknown;
};

export type UnitSpriteLike = {
  id?: unknown;
  sprite?: unknown;
};

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function extensionOf(path: string): string {
  return path.slice(path.lastIndexOf(".")).toLowerCase();
}

function checkSquare(path: string, width: number, height: number): string | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return `AssetDimensionsUnknown: ${path} has unreadable dimensions`;
  }
  if (width !== height) {
    return `AssetNotSquare: ${path} must be 1:1, got ${width}x${height}`;
  }
  if (width < MIN_ASSET_DIMENSION || width > MAX_ASSET_DIMENSION) {
    return `AssetDimensionsOutOfRange: ${path} is ${width}x${height}; expected ${MIN_ASSET_DIMENSION}-${MAX_ASSET_DIMENSION}px square`;
  }
  return null;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! * 0x1000000 +
    bytes[offset + 1]! * 0x10000 +
    bytes[offset + 2]! * 0x100 +
    bytes[offset + 3]!
  );
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 33) return null;
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return null;
  }
  if (
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  return { width: readU32BE(bytes, 16), height: readU32BE(bytes, 20) };
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Full-body sprites must be real non-interlaced RGBA PNGs with transparency,
 * not an opaque portrait or a PNG that only advertises alpha in its header.
 */
function validateTransparentSprite(path: string, bytes: Uint8Array): AssetBytesResult {
  if (bytes.byteLength > MAX_SPRITE_BYTES) {
    return { ok: false, error: `SpriteTooLarge: ${path} exceeds ${MAX_SPRITE_BYTES} bytes` };
  }
  const dimensions = parsePngDimensions(bytes);
  if (!dimensions) return { ok: false, error: `AssetMimeMismatch: ${path} is not a decodable PNG` };
  const { width, height } = dimensions;
  if (width !== height || width < MIN_ASSET_DIMENSION || width > MAX_SPRITE_DIMENSION || width * height > MAX_SPRITE_PIXELS) {
    return { ok: false, error: `SpriteDimensionsOutOfRange: ${path} is ${width}x${height}; expected square ${MIN_ASSET_DIMENSION}-${MAX_SPRITE_DIMENSION}px and at most ${MAX_SPRITE_PIXELS} pixels` };
  }

  const idat: Uint8Array[] = [];
  let offset = 8;
  let headerSeen = false;
  let endSeen = false;
  while (offset + 12 <= bytes.byteLength) {
    const length = readU32BE(bytes, offset);
    const type = ascii(bytes, offset + 4, 4);
    const dataOffset = offset + 8;
    const next = dataOffset + length + 4;
    if (next > bytes.byteLength) return { ok: false, error: `InvalidSpritePng: truncated ${type} chunk in ${path}` };
    if (!headerSeen) {
      if (type !== "IHDR" || length !== 13) return { ok: false, error: `InvalidSpritePng: ${path} has no valid IHDR` };
      headerSeen = true;
      if (bytes[dataOffset + 8] !== 8 || bytes[dataOffset + 9] !== 6 || bytes[dataOffset + 10] !== 0 || bytes[dataOffset + 11] !== 0 || bytes[dataOffset + 12] !== 0) {
        return { ok: false, error: `InvalidSpritePng: ${path} must use non-interlaced 8-bit RGBA` };
      }
    } else if (type === "IDAT") {
      idat.push(bytes.subarray(dataOffset, dataOffset + length));
    } else if (type === "IEND") {
      endSeen = length === 0;
      break;
    }
    offset = next;
  }
  if (!headerSeen || !endSeen || idat.length === 0) {
    return { ok: false, error: `InvalidSpritePng: ${path} is missing image data or IEND` };
  }

  const compressedLength = idat.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  if (compressedLength === 0 || compressedLength > MAX_SPRITE_BYTES) {
    return { ok: false, error: `InvalidSpritePng: ${path} has invalid image data size` };
  }
  const compressed = new Uint8Array(compressedLength);
  let writeAt = 0;
  for (const chunk of idat) {
    compressed.set(chunk, writeAt);
    writeAt += chunk.byteLength;
  }

  try {
    const inflated = unzlibSync(compressed);
    const rowBytes = width * 4;
    if (inflated.byteLength !== (rowBytes + 1) * height) {
      return { ok: false, error: `InvalidSpritePng: ${path} has an unexpected decoded pixel length` };
    }
    const pixels = new Uint8Array(rowBytes * height);
    let hasTransparentPixel = false;
    let hasOpaquePixel = false;
    for (let y = 0; y < height; y++) {
      const sourceRow = y * (rowBytes + 1);
      const filter = inflated[sourceRow]!;
      if (filter > 4) return { ok: false, error: `InvalidSpritePng: ${path} uses an unknown row filter` };
      const targetRow = y * rowBytes;
      for (let x = 0; x < rowBytes; x++) {
        const left = x >= 4 ? pixels[targetRow + x - 4]! : 0;
        const above = y > 0 ? pixels[targetRow - rowBytes + x]! : 0;
        const upperLeft = y > 0 && x >= 4 ? pixels[targetRow - rowBytes + x - 4]! : 0;
        const predictor = filter === 0 ? 0
          : filter === 1 ? left
          : filter === 2 ? above
          : filter === 3 ? Math.floor((left + above) / 2)
          : paethPredictor(left, above, upperLeft);
        pixels[targetRow + x] = (inflated[sourceRow + 1 + x]! + predictor) & 0xff;
      }
      for (let x = 3; x < rowBytes; x += 4) {
        const alpha = pixels[targetRow + x]!;
        if (alpha === 0) hasTransparentPixel = true;
        if (alpha === 255) hasOpaquePixel = true;
      }
    }
    if (!hasTransparentPixel || !hasOpaquePixel) {
      return { ok: false, error: `SpriteNeedsTransparency: ${path} must contain both transparent and opaque pixels` };
    }
  } catch {
    return { ok: false, error: `InvalidSpritePng: ${path} image data could not be decoded` };
  }

  return { ok: true, mime: "image/png", width, height };
}

export function validateUnitSpriteReference(unit: UnitSpriteLike): string | null {
  if (unit.sprite === null || unit.sprite === undefined) return null;
  if (typeof unit.sprite !== "object" || Array.isArray(unit.sprite)) return `InvalidSpritePin: unit ${String(unit.id ?? "?")} sprite must be an object`;
  const pin = unit.sprite as Record<string, unknown>;
  const id = typeof unit.id === "string" ? unit.id : null;
  const expectedFile = id ? `assets/sprites/${id}.png` : null;
  if (typeof pin.file !== "string" || !/^assets\/sprites\/[a-z0-9_-]+\.png$/.test(pin.file) || (expectedFile && pin.file !== expectedFile)) {
    return `InvalidSpritePin: unit ${id ?? "?"} sprite file must be ${expectedFile ?? "assets/sprites/<unit-id>.png"}`;
  }
  if (typeof pin.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(pin.sha256)) return `InvalidSpritePin: unit ${id ?? "?"} sprite requires a lowercase SHA-256 hash`;
  if (!Number.isInteger(pin.bytes) || Number(pin.bytes) < 1 || Number(pin.bytes) > MAX_SPRITE_BYTES) return `InvalidSpritePin: unit ${id ?? "?"} sprite byte count is out of range`;
  if (pin.mime !== "image/png") return `InvalidSpritePin: unit ${id ?? "?"} sprite MIME must be image/png`;
  if (!Number.isInteger(pin.width) || !Number.isInteger(pin.height) || pin.width !== pin.height || Number(pin.width) < MIN_ASSET_DIMENSION || Number(pin.width) > MAX_SPRITE_DIMENSION || Number(pin.width) ** 2 > MAX_SPRITE_PIXELS) return `InvalidSpritePin: unit ${id ?? "?"} sprite dimensions are out of range`;
  if (typeof pin.scale !== "number" || pin.scale < 0.4 || pin.scale > 1.4) return `InvalidSpritePin: unit ${id ?? "?"} sprite scale must be between 0.4 and 1.4`;
  const anchor = pin.ground_anchor;
  if (!anchor || typeof anchor !== "object" || Array.isArray(anchor)) return `InvalidSpritePin: unit ${id ?? "?"} sprite requires a ground anchor`;
  const { x, y } = anchor as Record<string, unknown>;
  if (typeof x !== "number" || typeof y !== "number" || x < 0 || x > 1 || y < 0 || y > 1) return `InvalidSpritePin: unit ${id ?? "?"} ground anchor coordinates must be between 0 and 1`;
  return null;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i] ?? 0);
  return out;
}

function parseWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 16) return null;
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return null;
  const chunk = ascii(bytes, 12, 4);
  if (chunk === "VP8X" && bytes.byteLength >= 30) {
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return { width, height };
  }
  if (chunk === "VP8 " && bytes.byteLength >= 30) {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = bytes[26]! | ((bytes[27]! & 0x3f) << 8);
    const height = bytes[28]! | ((bytes[29]! & 0x3f) << 8);
    return { width, height };
  }
  if (chunk === "VP8L" && bytes.byteLength >= 25) {
    if (bytes[21] !== 0x2f) return null;
    const packed = bytes[22]! | (bytes[23]! << 8) | (bytes[24]! << 16) | (bytes[25]! << 24);
    return { width: 1 + (packed & 0x3fff), height: 1 + ((packed >> 14) & 0x3fff) };
  }
  return null;
}

function parseLength(value: string | null): number | null {
  if (!value) return null;
  const match = value.trim().match(/^([0-9]+(?:\.[0-9]+)?)(px)?$/);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? Math.round(parsed) : null;
}

function parseSvgDimensions(text: string): { width: number; height: number } | null {
  const openTag = text.match(/<svg\b[^>]*>/i)?.[0] ?? "";
  const width = parseLength(openTag.match(/\bwidth\s*=\s*["']([^"']*)["']/i)?.[1] ?? null);
  const height = parseLength(openTag.match(/\bheight\s*=\s*["']([^"']*)["']/i)?.[1] ?? null);
  if (width !== null && height !== null) return { width, height };
  const viewBox = openTag.match(/\bviewBox\s*=\s*["']([^"']*)["']/i)?.[1] ?? "";
  const parts = viewBox.trim().split(/[\s,]+/).map(Number);
  if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
    return { width: Math.round(parts[2]!), height: Math.round(parts[3]!) };
  }
  return null;
}

/** Decode numeric/named char refs into a probe string so encoded payloads can't hide. */
function decodeCharRefs(text: string): string {
  const named: Record<string, string> = {
    colon: ":",
    tab: "\t",
    newline: "\n",
    lpar: "(",
    rpar: ")",
    semi: ";",
  };
  return text
    .replace(/&#x([0-9a-fA-F]+);?/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec: string) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/&(colon|tab|newline|lpar|rpar|semi);/gi, (m: string, n: string) => named[n.toLowerCase()] ?? m);
}

/** Collect every href/xlink:href/src value, quoted (either style) or unquoted. */
function collectRefValues(text: string): string[] {
  const out: string[] = [];
  const re = /(?:href|xlink:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

/**
 * Standalone game assets resolve nothing: only same-document fragments and
 * embedded raster (png/jpeg/webp base64) are allowed. Everything else —
 * http(s), protocol-relative, data:html/svg, javascript:, file:, relative
 * paths — is an external reference.
 */
function isAllowedRef(value: string): boolean {
  const v = value.trim();
  if (v === "" || v.startsWith("#")) return true;
  return /^data:image\/(png|jpeg|webp);base64,/i.test(v);
}

/** Collect every url(...) token body (fill, stroke, filter, style, ...). */
function collectUrlTokens(text: string): string[] {
  const out: string[] = [];
  const re = /url\(\s*([^)]*?)\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push((m[1] ?? "").trim().replace(/^["']|["']$/g, ""));
  return out;
}

const DANGEROUS_TAG_RE = /<\s*(?:[a-z_][\w.-]*:)?(script|handler|listener|foreignobject|iframe|embed|object|meta|base|link)\b/i;

function findSvgViolation(text: string): string | null {
  if (DANGEROUS_TAG_RE.test(text)) return "UnsafeSvg: active/foreign content elements are forbidden";
  // Probe raw + entity-decoded text so &#106;avascript: and friends can't hide.
  const probe = `${text}\n${decodeCharRefs(text)}`;
  if (/<\s*script[\s>]/i.test(probe)) return "UnsafeSvg: <script> is forbidden";
  if (/\son\w+\s*=/i.test(probe)) return "UnsafeSvg: inline event handlers are forbidden";
  if (/javascript\s*:/i.test(probe)) return "UnsafeSvg: javascript: URLs are forbidden";
  if (/vbscript\s*:/i.test(probe)) return "UnsafeSvg: vbscript: URLs are forbidden";
  // DTD / XXE surface: no document types, external subsets, or entity definitions.
  if (/<!\s*doctype/i.test(text)) return "UnsafeSvg: DOCTYPE declarations are forbidden";
  if (/<!\s*entity/i.test(text)) return "UnsafeSvg: ENTITY declarations are forbidden";
  if (/<!\s*(element|attlist|notation)/i.test(text)) return "UnsafeSvg: DTD declarations are forbidden";
  // Processing instructions: only the leading <?xml ...?> declaration is
  // tolerated; anything else (notably <?xml-stylesheet) can pull remote CSS.
  const withoutDecl = text.replace(/^\uFEFF?\s*<\?xml(\s[^?]*)?\?>\s?/, "");
  if (/<\?xml-stylesheet/i.test(withoutDecl)) return "UnsafeSvg: xml-stylesheet processing instructions are forbidden";
  if (/<\?/.test(withoutDecl)) return "UnsafeSvg: processing instructions are forbidden";
  // Every reference counts — not just the first, and any quote style.
  for (const ref of [...collectRefValues(text), ...collectRefValues(decodeCharRefs(text))]) {
    if (!isAllowedRef(ref)) return "UnsafeSvg: external references are forbidden";
  }
  // url(...) allows only same-document fragments; data:/http(s:)// others out.
  for (const token of collectUrlTokens(text)) {
    if (!token.startsWith("#")) return "UnsafeSvg: external references are forbidden";
  }
  if (/@import/i.test(probe)) return "UnsafeSvg: @import is forbidden";
  // Legacy executable-CSS vectors.
  if (/-moz-binding/i.test(probe)) return "UnsafeSvg: -moz-binding is forbidden";
  if (/expression\s*\(/i.test(probe)) return "UnsafeSvg: CSS expressions are forbidden";
  return null;
}

/**
 * Validate raw asset bytes against the asset contract: extension allowlist,
 * magic/MIME match, SVG sanitization, square 1:1 dimensions within bounds.
 */
export function validateAssetBytes(path: string, bytes: Uint8Array): AssetBytesResult {
  const ext = extensionOf(path);
  if (!(ALLOWED_ASSET_EXTS as readonly string[]).includes(ext)) {
    return { ok: false, error: `UnsupportedAssetType: ${path}` };
  }
  if (path.startsWith("assets/sprites/")) {
    if (ext !== ".png") return { ok: false, error: `UnsupportedSpriteType: ${path} full-body sprites must be PNG` };
    return validateTransparentSprite(path, bytes);
  }
  const expectedMime = ASSET_MIME_BY_EXT[ext] ?? "application/octet-stream";
  if (ext === ".png") {
    const dims = parsePngDimensions(bytes);
    if (!dims) return { ok: false, error: `AssetMimeMismatch: ${path} is not a decodable PNG` };
    const squareError = checkSquare(path, dims.width, dims.height);
    if (squareError) return { ok: false, error: squareError };
    return { ok: true, mime: expectedMime, width: dims.width, height: dims.height };
  }
  if (ext === ".webp") {
    const dims = parseWebpDimensions(bytes);
    if (!dims) return { ok: false, error: `AssetMimeMismatch: ${path} is not a decodable WebP` };
    const squareError = checkSquare(path, dims.width, dims.height);
    if (squareError) return { ok: false, error: squareError };
    return { ok: true, mime: expectedMime, width: dims.width, height: dims.height };
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, error: `AssetMimeMismatch: ${path} is not valid UTF-8 SVG` };
  }
  const stripped = text.replace(/^\uFEFF/, "").trimStart();
  if (!/^<svg[\s>]|^<\?xml[\s>]/.test(stripped)) {
    return { ok: false, error: `AssetMimeMismatch: ${path} is not a decodable SVG` };
  }
  const violation = findSvgViolation(text);
  if (violation) return { ok: false, error: `${violation} in ${path}` };
  const dims = parseSvgDimensions(text);
  if (!dims) return { ok: false, error: `AssetDimensionsUnknown: ${path} has unreadable dimensions` };
  const squareError = checkSquare(path, dims.width, dims.height);
  if (squareError) return { ok: false, error: squareError };
  return { ok: true, mime: expectedMime, width: dims.width, height: dims.height };
}

function isRemoteUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}

function isLocalAssetRef(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("assets/");
}

/**
 * Bundle-level art reference rule: any art_url (remote hotlink or local
 * assets/ path) must be accompanied by a pinned `art` record carrying
 * file bytes, MIME, dimensions and SHA-256. Units without art use the
 * procedural fallback and are always accepted.
 */
export function validateUnitArtReferences(unit: UnitArtLike): string | null {
  const id = typeof unit.id === "string" ? unit.id : "?";
  const pin = unit.art as ArtPinLike | null | undefined;
  if (pin === null || pin === undefined) {
    if (isRemoteUrl(unit.art_url)) {
      return `UnpinnedRemoteArt: unit ${id} references remote ${unit.art_url} without a pinned art record (file, sha256, bytes, mime, width, height); freeze the asset locally or drop art_url`;
    }
    if (isLocalAssetRef(unit.art_url)) {
      return `UnpinnedArt: unit ${id} references ${unit.art_url} without a pinned art record (file, sha256, bytes, mime, width, height)`;
    }
    return null;
  }
  if (typeof pin !== "object") return `InvalidArtPin: unit ${id} art must be an object`;
  if (typeof pin.file !== "string" || !/^assets\/[a-z0-9_\-/]+\.(png|webp|svg)$/.test(pin.file)) {
    return `InvalidArtPin: unit ${id} art.file must be an assets/ path`;
  }
  if (typeof pin.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(pin.sha256)) {
    return `InvalidArtPin: unit ${id} art.sha256 must be 64-char hex`;
  }
  if (!Number.isInteger(pin.bytes) || (pin.bytes as number) < 1) {
    return `InvalidArtPin: unit ${id} art.bytes must be a positive integer`;
  }
  if (pin.mime !== "image/png" && pin.mime !== "image/webp" && pin.mime !== "image/svg+xml") {
    return `InvalidArtPin: unit ${id} art.mime must be image/png, image/webp or image/svg+xml`;
  }
  if (!Number.isInteger(pin.width) || !Number.isInteger(pin.height)) {
    return `InvalidArtPin: unit ${id} art dimensions must be integers`;
  }
  const width = pin.width as number;
  const height = pin.height as number;
  if (width !== height) {
    return `AssetNotSquare: unit ${id} pinned art must be 1:1, got ${width}x${height}`;
  }
  if (width < MIN_ASSET_DIMENSION || width > MAX_ASSET_DIMENSION) {
    return `AssetDimensionsOutOfRange: unit ${id} pinned art is ${width}x${height}; expected ${MIN_ASSET_DIMENSION}-${MAX_ASSET_DIMENSION}px square`;
  }
  if (typeof unit.art_url === "string" && isLocalAssetRef(unit.art_url) && unit.art_url !== pin.file) {
    return `AssetPinMismatch: unit ${id} art_url ${unit.art_url} does not match pinned art.file ${pin.file}`;
  }
  return null;
}

/** SHA-256 hex over raw bytes via Web Crypto (browser + Node 20+). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("Web Crypto SHA-256 is required (crypto.subtle unavailable)");
  const view = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await subtle.digest("SHA-256", view);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
