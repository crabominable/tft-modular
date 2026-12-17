import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadPackFromDirectory } from "../../plugin-loader/src/load-dir.ts";
import { loadBundleFromPackFiles } from "./modLoad.ts";

const narutoPackDir = fileURLToPath(new URL("../../../mods/naruto-shinobi/", import.meta.url));

async function loadNarutoPack() {
  const result = await loadPackFromDirectory(narutoPackDir);
  assert.equal(result.ok, true, result.ok ? undefined : result.error);
  if (!result.ok) throw new Error(result.error);
  assert.ok(result.contentHash, "Naruto's directory pack should have a content hash");
  return result;
}

test("validates and retains the Naruto pack files only when both advertised hashes match", async () => {
  const source = await loadNarutoPack();
  const result = await loadBundleFromPackFiles(source.files, source.contentHash!, source.modHash);

  assert.equal(result.contentHash, source.contentHash);
  assert.equal(result.semanticHash, source.modHash);
  assert.equal(result.bundle.modHash, source.modHash);
  assert.equal(result.bundle.manifest.id, source.pack.manifest.id);
  assert.ok(result.bundle.units.length > 0);
  assert.ok([...result.files.keys()].some((path) => path.startsWith("assets/")));
  assert.match(JSON.stringify(result.bundle.units), /"art"\s*:/);
});

test("rejects a room whose transmitted files differ from its advertised content hash", async () => {
  const source = await loadNarutoPack();
  const tampered = new Map(source.files);
  tampered.set("zz_tft_hash_probe.txt", new TextEncoder().encode("not in the advertised pack"));

  await assert.rejects(
    loadBundleFromPackFiles(tampered, source.contentHash!, source.modHash),
    /PackContentHashMismatch/,
  );
});

test("rejects a valid pack paired with a different semantic mod hash", async () => {
  const source = await loadNarutoPack();

  await assert.rejects(
    loadBundleFromPackFiles(source.files, source.contentHash!, "0".repeat(64)),
    /PackSemanticHashMismatch/,
  );
});
