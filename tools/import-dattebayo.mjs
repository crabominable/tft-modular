import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const DEFAULT_API = "https://dattebayo-api.onrender.com";
export const DEFAULT_OUTPUT = "sources/dattebayo/characters.catalog.json";
export const PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 100;
export const MAX_PAGES = 100;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_RECORDS = MAX_PAGES * MAX_PAGE_SIZE;
const RETRIES = 2;
const UNVERIFIED_LICENSE = "UNVERIFIED_THIRD_PARTY_REVIEW_REQUIRED";
const IMPORT_RESPONSIBLE = "local pack author; TFT Modular does not endorse L1 content";

const STARTER_UNITS = [
  { name: "Naruto Uzumaki", id: "naruto-uzumaki", cost: 1, traits: ["leaf", "tailed-beast"], ability: "rasengan", stats: { hp: 620, atk: 42, armor: 22, mr: 18, range: 2, attack_speed_milli: 780 } },
  { name: "Sasuke Uchiha", id: "sasuke-uchiha", cost: 2, traits: ["uchiha", "leaf"], ability: "chidori", stats: { hp: 680, atk: 55, armor: 24, mr: 22, range: 2, attack_speed_milli: 760 } },
  { name: "Sakura Haruno", id: "sakura-haruno", cost: 2, traits: ["leaf", "medical"], ability: "chakra-control", stats: { hp: 720, atk: 46, armor: 28, mr: 24, range: 1, attack_speed_milli: 820 } },
  { name: "Kakashi Hatake", id: "kakashi-hatake", cost: 3, traits: ["leaf", "sensor"], ability: "lightning-blade", stats: { hp: 760, atk: 64, armor: 30, mr: 28, range: 2, attack_speed_milli: 800 } },
  { name: "Shikamaru Nara", id: "shikamaru-nara", cost: 2, traits: ["leaf", "sensor"], ability: "shadow-possession", stats: { hp: 650, atk: 38, armor: 20, mr: 32, range: 3, attack_speed_milli: 900 } },
  { name: "Gaara", id: "gaara", cost: 3, traits: ["sand", "sensor"], ability: "sand-coffin", stats: { hp: 940, atk: 52, armor: 42, mr: 26, range: 2, attack_speed_milli: 880 } },
  { name: "Hinata Hyuga", id: "hinata-hyuga", cost: 1, traits: ["leaf", "sensor"], ability: "byakugan", stats: { hp: 600, atk: 39, armor: 20, mr: 24, range: 1, attack_speed_milli: 760 } },
  { name: "Rock Lee", id: "rock-lee", cost: 1, traits: ["leaf", "taijutsu"], ability: "primary-lotus", stats: { hp: 700, atk: 50, armor: 26, mr: 14, range: 1, attack_speed_milli: 720 } },
  { name: "Itachi Uchiha", id: "itachi-uchiha", cost: 4, traits: ["uchiha", "sensor"], ability: "amaterasu", stats: { hp: 820, atk: 76, armor: 26, mr: 38, range: 3, attack_speed_milli: 860 } },
  { name: "Jiraiya", id: "jiraiya", cost: 4, traits: ["leaf", "taijutsu"], ability: "toad-summoning", stats: { hp: 980, atk: 62, armor: 36, mr: 34, range: 2, attack_speed_milli: 920 } },
  { name: "Tsunade", id: "tsunade", cost: 4, traits: ["leaf", "medical"], ability: "creation-rebirth", stats: { hp: 900, atk: 58, armor: 34, mr: 36, range: 1, attack_speed_milli: 900 } },
  { name: "Might Guy", id: "might-guy", cost: 5, traits: ["leaf", "taijutsu"], ability: "eight-gates", stats: { hp: 1040, atk: 92, armor: 38, mr: 22, range: 1, attack_speed_milli: 740 } },
];

const STARTER_TRAITS = [
  { id: "leaf", name: "Hidden Leaf", breakpoints: [{ min_units: 2, modifiers: [{ stat: "atk", amount: 10 }] }, { min_units: 4, modifiers: [{ stat: "atk", amount: 24 }, { stat: "hp", amount: 90 }] }, { min_units: 6, modifiers: [{ stat: "atk", amount: 42 }, { stat: "hp", amount: 180 }] }] },
  { id: "uchiha", name: "Uchiha", breakpoints: [{ min_units: 2, modifiers: [{ stat: "mr", amount: 18 }] }, { min_units: 3, modifiers: [{ stat: "mr", amount: 34 }, { stat: "atk", amount: 18 }] }] },
  { id: "medical", name: "Medical Ninja", breakpoints: [{ min_units: 2, modifiers: [{ stat: "hp", amount: 100 }] }, { min_units: 3, modifiers: [{ stat: "hp", amount: 220 }, { stat: "mr", amount: 20 }] }] },
  { id: "taijutsu", name: "Taijutsu", breakpoints: [{ min_units: 2, modifiers: [{ stat: "atk", amount: 14 }] }, { min_units: 3, modifiers: [{ stat: "atk", amount: 32 }] }] },
  { id: "sensor", name: "Sensor", breakpoints: [{ min_units: 2, modifiers: [{ stat: "mr", amount: 16 }] }, { min_units: 4, modifiers: [{ stat: "mr", amount: 34 }, { stat: "armor", amount: 18 }] }] },
  { id: "sand", name: "Sand", breakpoints: [{ min_units: 2, modifiers: [{ stat: "armor", amount: 24 }] }, { min_units: 3, modifiers: [{ stat: "armor", amount: 48 }, { stat: "hp", amount: 120 }] }] },
  { id: "tailed-beast", name: "Tailed Beast", breakpoints: [{ min_units: 2, modifiers: [{ stat: "hp", amount: 160 }] }] },
];

const STARTER_ABILITIES = [
  { id: "rasengan", name: "Rasengan", mana_cost: 60, targeting: { type: "NEAREST_ENEMY", count: 1 }, effects: [{ type: "DAMAGE", amount: 155, scaling: "ATK" }] },
  { id: "chidori", name: "Chidori", mana_cost: 65, targeting: { type: "NEAREST_ENEMY", count: 1 }, effects: [{ type: "DAMAGE", amount: 180, scaling: "ATK" }, { type: "STUN", duration_ms: 700 }] },
  { id: "chakra-control", name: "Chakra Control", mana_cost: 60, targeting: { type: "SELF" }, effects: [{ type: "HEAL", amount: 240, scaling: "NONE" }] },
  { id: "lightning-blade", name: "Lightning Blade", mana_cost: 70, targeting: { type: "NEAREST_ENEMY", count: 1 }, effects: [{ type: "DAMAGE", amount: 230, scaling: "ATK" }] },
  { id: "shadow-possession", name: "Shadow Possession", mana_cost: 75, targeting: { type: "NEAREST_ENEMY", count: 1 }, effects: [{ type: "STUN", duration_ms: 1300 }, { type: "DAMAGE", amount: 85, scaling: "NONE" }] },
  { id: "sand-coffin", name: "Sand Coffin", mana_cost: 80, targeting: { type: "NEAREST_ENEMY", count: 1 }, effects: [{ type: "STUN", duration_ms: 1500 }, { type: "DAMAGE", amount: 125, scaling: "NONE" }] },
  { id: "byakugan", name: "Byakugan", mana_cost: 60, targeting: { type: "NEAREST_ENEMY", count: 1 }, effects: [{ type: "DAMAGE", amount: 145, scaling: "ATK" }] },
  { id: "primary-lotus", name: "Primary Lotus", mana_cost: 55, targeting: { type: "NEAREST_ENEMY", count: 1 }, effects: [{ type: "DAMAGE", amount: 175, scaling: "ATK" }] },
  { id: "amaterasu", name: "Amaterasu", mana_cost: 85, targeting: { type: "RANDOM_ENEMY", count: 1 }, effects: [{ type: "DAMAGE", amount: 320, scaling: "NONE" }] },
  { id: "toad-summoning", name: "Toad Summoning", mana_cost: 80, targeting: { type: "SELF" }, effects: [{ type: "SHIELD", amount: 360, duration_ms: 5000 }] },
  { id: "creation-rebirth", name: "Creation Rebirth", mana_cost: 90, targeting: { type: "SELF" }, effects: [{ type: "HEAL", amount: 420, scaling: "NONE" }] },
  { id: "eight-gates", name: "Eight Gates", mana_cost: 95, targeting: { type: "ALL_ENEMIES", count: 1 }, effects: [{ type: "DAMAGE", amount: 360, scaling: "ATK" }, { type: "STUN", duration_ms: 900 }] },
].map((ability) => ({ trigger: "ON_CAST", ...ability }));

function slug(value) {
  return String(value).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "unknown";
}

export function normalizeCharacter(character) {
  const name = typeof character?.name === "string" ? character.name.trim() : "Unknown character";
  const sourceId = String(character?.id ?? slug(name));
  const firstImage = Array.isArray(character?.images) ? character.images.find((image) => typeof image === "string") : undefined;
  const jutsu = Array.isArray(character?.jutsu) ? character.jutsu.filter((entry) => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean) : [];
  const natureType = Array.isArray(character?.natureType) ? character.natureType.filter((entry) => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean) : [];
  const rank = character?.rank;
  const findNestedText = (value) => {
    if (typeof value === "string") return value;
    if (!value || typeof value !== "object") return null;
    for (const child of Object.values(value)) {
      const found = findNestedText(child);
      if (found) return found;
    }
    return null;
  };
  const rankValue = findNestedText(rank);
  const clanValue = character?.personal?.clan ?? character?.clan;
  const affiliationValue = character?.personal?.affiliation ?? character?.affiliation;
  const asText = (value) => Array.isArray(value)
    ? value.filter((entry) => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean).join(", ") || null
    : typeof value === "string" ? value.trim() || null : null;
  return {
    id: slug(`${sourceId}-${name}`),
    sourceId,
    name,
    image: firstImage ?? null,
    jutsu: [...new Set(jutsu)].sort(),
    natureType: [...new Set(natureType)].sort(),
    rank: asText(rankValue),
    clan: asText(clanValue),
    affiliation: asText(affiliationValue),
  };
}

export function buildCatalog(records, metadata = {}) {
  const normalized = records.map(normalizeCharacter).sort((a, b) => a.id.localeCompare(b.id));
  const unique = normalized.filter((record, index, all) => index === all.findIndex((candidate) => candidate.id === record.id));
  return { schemaVersion: 1, source: { api: metadata.api ?? DEFAULT_API, collection: metadata.collection ?? "characters", fetchedAt: metadata.fetchedAt ?? new Date().toISOString(), pages: metadata.pages ?? 0 }, records: unique };
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  return value;
}

/** Semantic catalog identity deliberately excludes collection timestamps. */
export function hashCatalogSemantic(catalog) {
  const source = { ...catalog.source };
  delete source.fetchedAt;
  return createHash("sha256").update(JSON.stringify(stableValue({ ...catalog, source }))).digest("hex");
}

function normalizeName(value) {
  return String(value).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Build a playable, manually balanced starter pack while preserving API provenance. */
export function buildStarterPack(records, metadata = {}) {
  const catalog = records.map(normalizeCharacter);
  const byName = new Map(catalog.map((record) => [normalizeName(record.name), record]));
  const missing = STARTER_UNITS.filter((unit) => !byName.has(normalizeName(unit.name))).map((unit) => unit.name);
  if (missing.length > 0) throw new Error(`StarterPackMissingCharacters: ${missing.join(", ")}`);
  const units = STARTER_UNITS.map((unit) => {
    const source = byName.get(normalizeName(unit.name));
    const { art } = pinUnitArt({ unitId: unit.id, name: unit.name, cost: unit.cost });
    return { id: unit.id, name: unit.name, cost: unit.cost, traits: unit.traits, ability_id: unit.ability, stats: unit.stats, art_url: null, art };
  });
  const snapshotDate = metadata.snapshotDate ?? metadata.fetchedAt ?? new Date().toISOString();
  const sourceVersion = metadata.sourceVersion ?? "api-response-unversioned";
  const provenanceRecords = STARTER_UNITS.map((unit) => {
    const source = byName.get(normalizeName(unit.name));
    const { art } = pinUnitArt({ unitId: unit.id, name: unit.name, cost: unit.cost });
    const sourceRecord = { sourceId: source.sourceId, sourceName: source.name, sourceImage: source.image, sourceJutsu: source.jutsu, natureType: source.natureType, rank: source.rank, clan: source.clan, affiliation: source.affiliation };
    const sourceHash = createHash("sha256").update(JSON.stringify(stableValue(sourceRecord))).digest("hex");
    const sourceUrl = `${metadata.api ?? DEFAULT_API}/${metadata.collection ?? "characters"}/${source.sourceId}`;
    return {
      unitId: unit.id,
      sourceId: source.sourceId,
      sourceName: source.name,
      sourceImage: source.image,
      sourceJutsu: source.jutsu,
      sourceUrl,
      sourceDate: snapshotDate,
      sourceVersion,
      sourceHash,
      sourceHashScope: "normalized source API record fields retained by this importer",
      transformation: "source metadata normalized; gameplay balance authored independently",
      license: UNVERIFIED_LICENSE,
      responsible: IMPORT_RESPONSIBLE,
      reviewStatus: UNVERIFIED_LICENSE,
      source: {
        url: sourceUrl,
        snapshotDate,
        version: sourceVersion,
        sha256: sourceHash,
        hashScope: "normalized source API record fields retained by this importer",
        transformation: "source metadata normalized; gameplay balance authored independently",
        license: UNVERIFIED_LICENSE,
        responsible: IMPORT_RESPONSIBLE,
        reviewStatus: UNVERIFIED_LICENSE,
      },
      pinnedArt: {
        ...art,
        sourceUrl: null,
        sourceDate: snapshotDate,
        snapshotDate,
        version: "generated-svg-v1",
        hashScope: "exact UTF-8 bytes of the generated SVG file",
        transformation: "deterministic local SVG fallback generated from unit id/name/cost",
        license: "PROJECT_AUTHORED_LOCAL_ASSET",
        responsible: "TFT Modular project",
        reviewStatus: "APPROVED_INTERNAL",
      },
    };
  });
  return {
    manifest: { id: "naruto-shinobi", name: "Naruto Shinobi", version: "1.0.0", api_version: "1.0.0", description: "Starter collection built from Dattebayo character metadata; gameplay balance is authored for TFT Modular." },
    units,
    traits: STARTER_TRAITS,
    abilities: STARTER_ABILITIES,
    provenance: {
      layer: "L1",
      api: metadata.api ?? DEFAULT_API,
      collection: metadata.collection ?? "characters",
      fetchedAt: snapshotDate,
      snapshotDate,
      sourceVersion,
      sourceUrl: `${metadata.api ?? DEFAULT_API}/${metadata.collection ?? "characters"}`,
      hashScope: "source metadata and generated assets are documented per unit; gameplay semantics are authored separately",
      transformation: "API metadata normalized into a local fixture; no remote runtime dependencies",
      license: UNVERIFIED_LICENSE,
      responsible: IMPORT_RESPONSIBLE,
      reviewStatus: UNVERIFIED_LICENSE,
      assetPolicy: "local-reproducible-svg",
      records: provenanceRecords,
      note: "Images and source references come from the API. Costs, stats, traits and effects are manually authored and must be balanced independently. Runtime art is generated locally and reproducibly; source image URLs are catalog references only, never runtime dependencies. Review image and character licensing before publishing a public distribution.",
    },
  };
}

export const FROZEN_ART_SIZE = 512;

/** Curated background/foreground pairs for deterministic local unit art. */
const ART_PALETTES = [
  ["#1a1a2e", "#f0a35e"],
  ["#16213e", "#e94560"],
  ["#1b262c", "#bbe1fa"],
  ["#2d132c", "#ee4540"],
  ["#153243", "#eef0eb"],
  ["#284b63", "#d9d9d9"],
  ["#3c1642", "#b2ff9e"],
  ["#0b3954", "#bfd7ea"],
];

function hashString32(value) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function escapeXml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/**
 * Generate deterministic, offline, dependency-free unit art: a square 512x512
 * sanitized SVG (sRGB, no scripts, no event handlers, no external references).
 * Same input always yields the same bytes, so pins and hashes are reproducible.
 */
export function generateUnitArtSvg({ unitId, name, cost }) {
  const seed = hashString32(`${unitId}`);
  const [background, foreground] = ART_PALETTES[seed % ART_PALETTES.length];
  const initial = escapeXml(String(name).trim().charAt(0).toUpperCase() || "?");
  const pips = Math.max(1, Math.min(5, Number(cost) || 1));
  let pipRects = "";
  for (let index = 0; index < pips; index += 1) {
    pipRects += `<rect x="${196 + index * 28}" y="452" width="20" height="20" fill="${foreground}"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${FROZEN_ART_SIZE}" height="${FROZEN_ART_SIZE}" viewBox="0 0 ${FROZEN_ART_SIZE} ${FROZEN_ART_SIZE}"><rect width="${FROZEN_ART_SIZE}" height="${FROZEN_ART_SIZE}" fill="${background}"/><circle cx="256" cy="228" r="118" fill="${foreground}"/><text x="256" y="272" font-family="sans-serif" font-size="128" text-anchor="middle" fill="${background}">${initial}</text>${pipRects}</svg>`;
}

/** Pin reproducible local art for a unit: file path, bytes, MIME, dimensions, SHA-256. */
export function pinUnitArt({ unitId, name, cost }) {
  const svg = generateUnitArtSvg({ unitId, name, cost });
  const bytes = new TextEncoder().encode(svg);
  return {
    svg,
    art: {
      file: `assets/${unitId}.svg`,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.byteLength,
      mime: "image/svg+xml",
      width: FROZEN_ART_SIZE,
      height: FROZEN_ART_SIZE,
    },
  };
}

async function renameAtomic(staging, target) {
  const backup = `${target}.backup-${process.pid}-${Date.now()}`;
  let movedBackup = false;
  try {
    try {
      await fs.rename(target, backup);
      movedBackup = true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await fs.rename(staging, target);
    if (movedBackup) await fs.rm(backup, { recursive: true, force: true });
  } catch (error) {
    if (movedBackup) {
      try { await fs.rename(backup, target); } catch { /* preserve original failure */ }
    }
    throw error;
  }
}

async function validateWrittenStarterPack(pack, outputDir) {
  const manifest = JSON.parse(await fs.readFile(path.join(outputDir, "manifest.json"), "utf8"));
  if (manifest.id !== pack.manifest.id || pack.units.length !== STARTER_UNITS.length) throw new Error("GeneratedStarterPackInvalid: manifest or unit count mismatch");
  for (const unit of pack.units) {
    const bytes = await fs.readFile(path.join(outputDir, unit.art.file));
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== unit.art.sha256 || bytes.byteLength !== unit.art.bytes) throw new Error(`GeneratedStarterPackInvalid: asset pin mismatch for ${unit.id}`);
  }
  const provenance = JSON.parse(await fs.readFile(path.join(outputDir, "provenance.json"), "utf8"));
  if (provenance.layer !== "L1" || provenance.records.length !== pack.units.length || provenance.reviewStatus !== UNVERIFIED_LICENSE) throw new Error("GeneratedStarterPackInvalid: incomplete L1 provenance");
}

export async function writeStarterPack(pack, outputDir) {
  const absolute = path.resolve(outputDir);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  const staging = await fs.mkdtemp(`${absolute}.staging-`);
  try {
    await fs.mkdir(path.join(staging, "units"), { recursive: true });
    await fs.mkdir(path.join(staging, "traits"), { recursive: true });
    await fs.mkdir(path.join(staging, "abilities"), { recursive: true });
    await fs.mkdir(path.join(staging, "assets"), { recursive: true });
    await fs.writeFile(path.join(staging, "manifest.json"), `${JSON.stringify(pack.manifest, null, 2)}\n`, "utf8");
    for (const unit of pack.units) {
      await fs.writeFile(path.join(staging, "units", `${unit.id}.json`), `${JSON.stringify(unit, null, 2)}\n`, "utf8");
    const { svg, art } = pinUnitArt({ unitId: unit.id, name: unit.name, cost: unit.cost });
    const digest = createHash("sha256").update(new TextEncoder().encode(svg)).digest("hex");
    if (unit.art?.sha256 !== digest || unit.art?.bytes !== new TextEncoder().encode(svg).byteLength) {
      throw new Error(`StarterPackArtMismatch: regenerated art for ${unit.id} does not match its pin`);
    }
      await fs.writeFile(path.join(staging, art.file), svg, "utf8");
    }
    for (const trait of pack.traits) await fs.writeFile(path.join(staging, "traits", `${trait.id}.json`), `${JSON.stringify(trait, null, 2)}\n`, "utf8");
    for (const ability of pack.abilities) await fs.writeFile(path.join(staging, "abilities", `${ability.id}.json`), `${JSON.stringify(ability, null, 2)}\n`, "utf8");
    await fs.writeFile(path.join(staging, "README.md"), `# Naruto Shinobi\n\nStarter pack for TFT Modular generated from the Dattebayo API.\n\n- Layer: L1 local/community fixture\n- Source API: ${pack.provenance.api}\n- Collection: ${pack.provenance.collection}\n- Fetched at: ${pack.provenance.fetchedAt}\n- Source character IDs and image URLs: provenance.json\n- Gameplay balance is authored manually; source metadata is not used as an automatic stat generator.\n\nReview image and character licensing before publishing a public distribution.\n`, "utf8");
    await fs.writeFile(path.join(staging, "provenance.json"), `${JSON.stringify(pack.provenance, null, 2)}\n`, "utf8");
    await validateWrittenStarterPack(pack, staging);
    await renameAtomic(staging, absolute);
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

function assertResponseSize(bytes) {
  if (bytes > MAX_RESPONSE_BYTES) throw new Error(`ImportResponseTooLarge: response is ${bytes} bytes; maximum is ${MAX_RESPONSE_BYTES}`);
}

export function validatePageSize(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_PAGE_SIZE) throw new Error(`InvalidPageSize: expected an integer from 1 to ${MAX_PAGE_SIZE}`);
  return value;
}

function validatePages(value) {
  if (value === "all") return value;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_PAGES) throw new Error(`InvalidPageLimit: expected 'all' or an integer from 1 to ${MAX_PAGES}`);
  return value;
}

async function fetchJson(url) {
  let lastError;
  for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, { signal: controller.signal, headers: { accept: "application/json" } });
      if (!response.ok) throw new Error(`Dattebayo request failed: ${response.status} ${response.statusText}`);
      const bytes = await response.arrayBuffer();
      assertResponseSize(bytes.byteLength);
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch (error) {
      lastError = error;
      if (attempt < RETRIES) await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
    } finally { clearTimeout(timer); }
  }
  throw lastError;
}

export async function fetchCollection({ api = DEFAULT_API, collection = "characters", pages = "all", pageSize = PAGE_SIZE, fetcher = fetchJson } = {}) {
  validatePageSize(pageSize);
  validatePages(pages);
  const records = [];
  let page = 1;
  let totalPages = 1;
  do {
    const url = new URL(`/${collection}`, api);
    url.searchParams.set("page", String(page));
    url.searchParams.set("limit", String(pageSize));
    const payload = await fetcher(url.href);
    const encodedPayload = JSON.stringify(payload);
    assertResponseSize(Buffer.byteLength(encodedPayload, "utf8"));
    if (!payload || typeof payload !== "object") throw new Error(`InvalidImportResponse: expected an object for page ${page}`);
    const pageRecords = Array.isArray(payload[collection]) ? payload[collection] : [];
    records.push(...pageRecords);
    if (records.length > MAX_RECORDS) throw new Error(`ImportRecordLimitExceeded: maximum is ${MAX_RECORDS} records`);
    const total = Number(payload?.total ?? 0);
    if (Number.isFinite(total) && total > MAX_RECORDS) throw new Error(`ImportRecordLimitExceeded: source reports ${total} records; maximum is ${MAX_RECORDS}`);
    totalPages = total > 0 ? Math.ceil(total / pageSize) : pageRecords.length < pageSize ? page : page + 1;
    page += 1;
    if (page <= totalPages && (pages === "all" || page <= pages) && page > MAX_PAGES) throw new Error(`ImportPageLimitExceeded: maximum is ${MAX_PAGES} pages`);
  } while (page <= totalPages && page <= MAX_PAGES && (pages === "all" || page - 1 <= Number(pages)));
  if (page - 1 > MAX_PAGES) throw new Error(`ImportPageLimitExceeded: maximum is ${MAX_PAGES} pages`);
  return { records, pages: page - 1 };
}

async function writeAtomicFile(target, text, validate) {
  const absolute = path.resolve(target);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  const staging = `${absolute}.staging-${process.pid}-${Date.now()}`;
  try {
    await fs.writeFile(staging, text, "utf8");
    if (validate) await validate(await fs.readFile(staging, "utf8"));
    await renameAtomic(staging, absolute);
  } finally {
    await fs.rm(staging, { force: true }).catch(() => {});
  }
}

export async function writeCatalog(catalog, output) {
  const text = `${JSON.stringify(catalog, null, 2)}\n`;
  await writeAtomicFile(output, text, async (staged) => {
    const parsed = JSON.parse(staged);
    if (!Array.isArray(parsed.records) || !parsed.source || !parsed.source.api || !parsed.source.collection) throw new Error("GeneratedCatalogInvalid: missing source or records");
  });
}

function parseArgs(argv) {
  const options = { api: DEFAULT_API, collection: "characters", pages: "all", output: DEFAULT_OUTPUT, pageSize: PAGE_SIZE, starterPack: false, outputDir: "mods/naruto-shinobi" };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--api") options.api = argv[++index] ?? options.api;
    else if (argument === "--collection") options.collection = argv[++index] ?? options.collection;
    else if (argument === "--pages") {
      const rawPages = argv[++index] ?? options.pages;
      options.pages = rawPages === "all" ? rawPages : Number(rawPages);
    }
    else if (argument === "--output") options.output = argv[++index] ?? options.output;
    else if (argument === "--page-size") options.pageSize = Number(argv[++index] ?? options.pageSize);
    else if (argument === "--starter-pack") options.starterPack = true;
    else if (argument === "--output-dir") options.outputDir = argv[++index] ?? options.outputDir;
    else if (argument === "--help" || argument === "-h") return null;
    else throw new Error(`Unknown option: ${argument}`);
  }
  return options;
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  if (!options) { console.log("Usage: node tools/import-dattebayo.mjs [--starter-pack] [--collection characters] [--pages all|N] [--page-size N] [--output path] [--output-dir path] [--api URL]"); }
  else {
    fetchCollection(options).then(async ({ records, pages }) => {
      const metadata = { api: options.api, collection: options.collection, pages, fetchedAt: new Date().toISOString() };
      if (options.starterPack) {
        const pack = buildStarterPack(records, metadata);
        await writeStarterPack(pack, path.resolve(options.outputDir));
        console.log(`Wrote starter pack ${options.outputDir}: ${pack.units.length} units, ${pack.traits.length} traits, ${pack.abilities.length} abilities from ${pages} page(s)`);
        return;
      }
      const catalog = buildCatalog(records, metadata);
      await writeCatalog(catalog, options.output);
      console.log(`Wrote ${options.output}: ${catalog.records.length} records from ${pages} page(s)`);
    }).catch((error) => { console.error(`import-dattebayo failed: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });
  }
}
