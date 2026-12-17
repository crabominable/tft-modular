import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "file:///D:/dev-cache/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs";
import { loadPackFromDirectory, validatePluginBundle } from "../packages/plugin-loader/src/index.ts";
import { launchBrowser } from "./playwright-runtime.mjs";
import { createPlaywrightRecord } from "./playwright-records.mjs";

const VITE_URL = "http://127.0.0.1:5173";
const SERVER_URL = "http://127.0.0.1:8788";
const VIEWPORT = { width: 1280, height: 800 };
const RECORD_VIEWPORT = { id: 'desktop-standard', ...VIEWPORT };
let evidence;

async function jsonResponse(response) {
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`invalid JSON response: ${text.slice(0, 200)}`); }
  return { response, body };
}

async function waitForCombat(page) {
  await page.waitForFunction(() => {
    const phase = document.querySelector(".stage")?.getAttribute("data-combat-phase");
    return phase === "combat" || document.querySelector('.combat-scene[data-result-ready="true"]') !== null;
  });
}

async function buyAndPlace(page, label) {
  await page.locator('[data-buy]:not([disabled])').first().click();
  await page.waitForSelector(".bench-slot:not(.empty)");
  await page.locator(".bench-slot:not(.empty)").first().click();
  await page.waitForSelector('.hex-field [data-decision-state="legal-target"]');
  await page.locator('.hex-field [data-decision-state="legal-target"]').first().click();
  await page.waitForSelector('[data-act="endshop"]:not([disabled])');
  console.log(`[${label}] custom pack buy/place confirmed`);
}

async function assertPinnedPackUnitPlaced(page, label, pack) {
  const pinnedUnitIds = pack?.pack?.units
    ?.filter((unit) => unit.art && pack.files.has(unit.art.file))
    .map((unit) => unit.id) ?? [];
  if (pinnedUnitIds.length === 0) return;
  await page.waitForFunction((ids) => Array.from(document.querySelectorAll(".hex-field .hex-cell.filled img[data-unit-id]"))
    .some((image) => ids.includes(image.dataset.unitId ?? "") && image.complete && image.naturalWidth > 0), pinnedUnitIds, { timeout: 15000 });
  const placedIds = await page.locator(".hex-field .hex-cell.filled img[data-unit-id]").evaluateAll((images) =>
    images.map((image) => image.dataset.unitId).filter(Boolean));
  assert.ok(placedIds.some((unitId) => pinnedUnitIds.includes(unitId)), `${label} did not render a placed unit from the content-addressed pack`);
  console.log(`[${label}] rendered pinned Naruto unit art on the tactical board: ${placedIds.join(", ")}`);
}

async function assertPinnedPackArt(page, label, pack) {
  const pinned = pack?.pack?.units?.filter((unit) => unit.art && pack.files.has(unit.art.file)) ?? [];
  if (pinned.length === 0) return;
  const pinnedUnitIds = pinned.map((unit) => unit.id);
  await page.waitForFunction((ids) => Array.from(document.images).some((image) =>
    ids.includes(image.dataset.unitId ?? "") && image.src.startsWith("blob:") && image.complete && image.naturalWidth > 0), pinnedUnitIds, { timeout: 15000 });
  const rendered = await page.evaluate((ids) => Array.from(document.images)
    .filter((image) => ids.includes(image.dataset.unitId ?? "") && image.src.startsWith("blob:") && image.complete && image.naturalWidth > 0)
    .map((image) => ({ unitId: image.dataset.unitId, width: image.naturalWidth, height: image.naturalHeight })), pinnedUnitIds);
  assert.ok(rendered.length > 0, `${label} did not render Naruto art tied to a pinned unit definition`);
  assert.ok(rendered.every((image) => pinnedUnitIds.includes(image.unitId)), `${label} rendered art for a unit without a pinned asset`);
  console.log(`[${label}] rendered ${rendered.length} pinned Naruto artwork image(s): ${[...new Set(rendered.map((image) => image.unitId))].join(", ")}`);
}

function collectErrors(page, target) {
  page.on("pageerror", (error) => target.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") target.push(message.text()); });
}

async function main() {
  evidence = createPlaywrightRecord({ category: 'multiplayer', screen: 'match', route: '/app/match', scenario: 'any-pack-two-player', viewport: RECORD_VIEWPORT });
  const packDir = process.env.TFT_TEST_PACK_DIR;
  const loadedPack = packDir ? await loadPackFromDirectory(packDir) : null;
  if (loadedPack && !loadedPack.ok) throw new Error(`test pack is invalid: ${loadedPack.error}`);
  const rawBundle = loadedPack?.ok
    ? { ...loadedPack.pack, modHash: loadedPack.modHash }
    : JSON.parse(await readFile("packages/client-ui/public/reference-mod.json", "utf8"));
  const packName = rawBundle.manifest?.name ?? "Custom Frontier Test";
  const { modHash: _staleHash, ...bundleWithoutHash } = rawBundle;
  const customCandidate = {
    ...bundleWithoutHash,
    manifest: loadedPack?.ok
      ? rawBundle.manifest
      : { ...rawBundle.manifest, id: "custom_frontier_test", name: "Custom Frontier Test", version: "0.1.0" },
  };
  const validation = await validatePluginBundle(customCandidate);
  assert.equal(validation.ok, true, validation.ok ? "" : validation.errors.join("; "));
  const bundle = validation.value;
  const modHash = validation.modHash;
  const packFiles = loadedPack?.ok ? loadedPack.files : null;
  const contentHash = loadedPack?.ok ? loadedPack.contentHash : undefined;
  if (packFiles && contentHash) assert.match(contentHash, /^[a-f\d]{64}$/i);
  const packFilePayload = packFiles
    ? Object.fromEntries([...packFiles].map(([path, bytes]) => [path, Buffer.from(bytes).toString("base64")]))
    : undefined;

  const health = await fetch(`${SERVER_URL}/health`);
  assert.equal(health.ok, true, "local multiplayer server is not healthy");
  const createdResult = await jsonResponse(await fetch(`${SERVER_URL}/v1/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-TFT-Test-Player": "alice" },
    body: JSON.stringify({ opponent_id: "bob", mod_hash: modHash, bundle, ...(contentHash ? { content_hash: contentHash, pack_files: packFilePayload } : {}) }),
  }));
  assert.equal(createdResult.response.status, 201, JSON.stringify(createdResult.body));
  const roomId = createdResult.body.room_id;
  assert.match(roomId, /^[A-Za-z0-9_.:~-]{1,96}$/);
  assert.equal(createdResult.body.mod_hash, modHash);
  if (contentHash) assert.equal(createdResult.body.content_hash, contentHash);

  if (contentHash) {
    const joinedRoom = await jsonResponse(await fetch(`${SERVER_URL}/v1/rooms/${encodeURIComponent(roomId)}`, {
      headers: { "X-TFT-Test-Player": "bob" },
    }));
    assert.equal(joinedRoom.response.status, 200, JSON.stringify(joinedRoom.body));
    assert.equal(joinedRoom.body.content_hash, contentHash);
    assert.equal(joinedRoom.body.mod_hash, modHash);
    assert.deepEqual(Object.keys(joinedRoom.body.pack_files ?? {}).sort(), Object.keys(packFilePayload ?? {}).sort());
  }

  const mismatch = await jsonResponse(await fetch(`${SERVER_URL}/v1/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-TFT-Test-Player": "mallory" },
    body: JSON.stringify({ opponent_id: "eve", mod_hash: "0".repeat(64), bundle }),
  }));
  assert.equal(mismatch.response.status, 400);
  assert.equal(mismatch.body.code, "invalid_mod_hash");

  const browser = await launchBrowser(chromium, { headless: true });
  const contextAlice = await browser.newContext({ viewport: VIEWPORT });
  const contextBob = await browser.newContext({ viewport: VIEWPORT });
  const pageAlice = await contextAlice.newPage();
  const pageBob = await contextBob.newPage();
  const errors = { alice: [], bob: [] };
  collectErrors(pageAlice, errors.alice);
  collectErrors(pageBob, errors.bob);
  pageAlice.setDefaultTimeout(15000);
  pageBob.setDefaultTimeout(15000);

  try {
    const aliceUrl = `${VITE_URL}/app/lobby?mode=server&identity=alice&opponent=bob&room=${roomId}&server=${encodeURIComponent(SERVER_URL)}`;
    const bobUrl = `${VITE_URL}/app/lobby?mode=server&identity=bob&opponent=alice&room=${roomId}&server=${encodeURIComponent(SERVER_URL)}`;
    await Promise.all([pageAlice.goto(aliceUrl, { waitUntil: "domcontentloaded" }), pageBob.goto(bobUrl, { waitUntil: "domcontentloaded" })]);
    await Promise.all([pageAlice.locator("#connect-server-room").click(), pageBob.locator("#connect-server-room").click()]);
    await Promise.all([
      pageAlice.waitForSelector("#open-server-match:not([hidden])"),
      pageBob.waitForSelector("#open-server-match:not([hidden])"),
    ]);

    const bobStatus = await pageBob.locator("#server-lobby-status").textContent();
    assert.match(bobStatus ?? "", /conectada|sincronizado|segundo jogador/i);
    await Promise.all([pageAlice.locator("#open-server-match").click(), pageBob.locator("#open-server-match").click()]);
    await Promise.all([
      pageAlice.waitForSelector(".remote-match-outlet .game-shell"),
      pageBob.waitForSelector(".remote-match-outlet .game-shell"),
    ]);
    await Promise.all([
      pageAlice.waitForFunction(() => document.querySelector(".stage")?.getAttribute("data-combat-phase") === "shop"),
      pageBob.waitForFunction(() => document.querySelector(".stage")?.getAttribute("data-combat-phase") === "shop"),
    ]);
    await Promise.all([
      assertPinnedPackArt(pageAlice, "Alice", loadedPack?.ok ? loadedPack : null),
      assertPinnedPackArt(pageBob, "Bob", loadedPack?.ok ? loadedPack : null),
    ]);
    const matchText = await pageBob.locator(".game-shell").textContent() ?? "";
    const packUnitIsVisible = bundle.units.some((unit) => matchText.includes(unit.name) || matchText.includes(unit.id));
    assert.ok(matchText.includes(packName) || packUnitIsVisible, `negotiated pack content is not visible: ${packName}`);

    await Promise.all([buyAndPlace(pageAlice, "Alice"), buyAndPlace(pageBob, "Bob")]);
    await Promise.all([
      assertPinnedPackUnitPlaced(pageAlice, "Alice", loadedPack?.ok ? loadedPack : null),
      assertPinnedPackUnitPlaced(pageBob, "Bob", loadedPack?.ok ? loadedPack : null),
    ]);
    await Promise.all([
      evidence.screenshot(pageAlice, 'alice-planning', { viewport: RECORD_VIEWPORT, fullPage: true }),
      evidence.screenshot(pageBob, 'bob-planning', { viewport: RECORD_VIEWPORT, fullPage: true }),
    ]);
    await pageAlice.locator('[data-act="endshop"]:not([disabled])').click();
    await pageBob.locator('[data-act="endshop"]:not([disabled])').click();
    await Promise.all([waitForCombat(pageAlice), waitForCombat(pageBob)]);
    await Promise.all([pageAlice, pageBob].map((page) => page.locator(".combat-speed").selectOption("0.5")));
    await Promise.all([pageAlice.waitForSelector(".combat-log-entry"), pageBob.waitForSelector(".combat-log-entry")]);
    const states = await Promise.all([pageAlice, pageBob].map((page) => page.evaluate(() => ({
      remote: document.querySelector(".remote-match-outlet") !== null,
      phase: document.querySelector(".stage")?.getAttribute("data-combat-phase") ?? "",
      events: document.querySelectorAll(".combat-log-entry").length,
      resultReady: document.querySelector(".combat-scene")?.getAttribute("data-result-ready") === "true",
      reviewToggleVisible: document.querySelector(".combat-review-toggle") instanceof HTMLButtonElement && !document.querySelector(".combat-review-toggle").hidden,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    }))));
    assert.deepEqual(errors, { alice: [], bob: [] });
    for (const state of states) {
      assert.equal(state.remote, true);
      assert.ok(state.phase === "combat" || state.phase === "result");
      assert.ok(state.events > 0);
      assert.equal(state.resultReady, false, "combat evidence must be captured before the result state");
      assert.equal(state.reviewToggleVisible, false, "combat review should be offered only after the outcome is known");
      assert.equal(state.overflow, false);
    }
    await Promise.all([
      evidence.screenshot(pageAlice, 'alice-combat', { viewport: RECORD_VIEWPORT, fullPage: true }),
      evidence.screenshot(pageBob, 'bob-combat', { viewport: RECORD_VIEWPORT, fullPage: true }),
    ]);
    await Promise.all([pageAlice, pageBob].map((page) => page.locator('.combat-speed').selectOption('4')));
    await Promise.all([pageAlice, pageBob].map((page) => page.waitForFunction(
      () => document.querySelector('.combat-scene')?.getAttribute('data-result-ready') === 'true',
      undefined,
      { timeout: 30000 },
    )));
    const summaryStates = await Promise.all([pageAlice, pageBob].map((page) => page.evaluate(() => {
      const scene = document.querySelector(".combat-scene");
      const details = document.querySelector(".combat-details");
      const toggle = document.querySelector(".combat-review-toggle");
      return {
        resultReady: scene?.getAttribute("data-result-ready") === "true",
        collapsed: scene?.getAttribute("data-collapsed") === "true",
        detailsHidden: details instanceof HTMLElement && details.hidden,
        toggleVisible: toggle instanceof HTMLButtonElement && !toggle.hidden,
        toggleControls: toggle?.getAttribute("aria-controls") === details?.id,
        toggleLabel: toggle?.textContent?.trim() ?? "",
        toggleExpanded: toggle?.getAttribute("aria-expanded") ?? null,
      };
    })));
    assert.ok(summaryStates.every((state) => state.resultReady && state.collapsed && state.detailsHidden && state.toggleVisible && state.toggleControls && state.toggleLabel === "Ver combate" && state.toggleExpanded === "false"), `completed combat should keep a compact, accessible review control: ${JSON.stringify(summaryStates)}`);
    await Promise.all([pageAlice, pageBob].map((page) => page.locator(".combat-review-toggle").click()));
    const expandedStates = await Promise.all([pageAlice, pageBob].map((page) => page.evaluate(() => ({
      collapsed: document.querySelector(".combat-scene")?.getAttribute("data-collapsed"),
      detailsHidden: document.querySelector(".combat-details")?.hidden ?? null,
      toggleExpanded: document.querySelector(".combat-review-toggle")?.getAttribute("aria-expanded"),
      toggleLabel: document.querySelector(".combat-review-toggle")?.textContent?.trim(),
    }))));
    assert.ok(expandedStates.every((state) => state.collapsed === "false" && state.detailsHidden === false && state.toggleExpanded === "true" && state.toggleLabel === "Ocultar combate"), `combat history must reopen for review: ${JSON.stringify(expandedStates)}`);
    await Promise.all([pageAlice, pageBob].map((page) => page.locator(".combat-review-toggle").click()));
    const resultLayout = await Promise.all([pageAlice, pageBob].map((page) => page.evaluate(() => {
      const field = document.querySelector(".hex-field")?.getBoundingClientRect();
      const arena = document.querySelector(".arena")?.getBoundingClientRect();
      const scene = document.querySelector(".combat-scene")?.getBoundingClientRect();
      return {
        phase: document.querySelector(".stage")?.getAttribute("data-combat-phase"),
        resultReady: document.querySelector(".combat-scene")?.getAttribute("data-result-ready"),
        fieldHeight: field ? Math.round(field.height) : 0,
        arenaHeight: arena ? Math.round(arena.height) : 0,
        sceneHeight: scene ? Math.round(scene.height) : 0,
      };
    })));
    console.log(`[Layout after combat] ${JSON.stringify(resultLayout)}`);
    assert.ok(resultLayout.every((state) => state.fieldHeight >= 240), `completed combat is consuming the planning board: ${JSON.stringify(resultLayout)}`);
    await Promise.all([
      evidence.screenshot(pageAlice, 'alice-result', { viewport: RECORD_VIEWPORT, fullPage: true }),
      evidence.screenshot(pageBob, 'bob-result', { viewport: RECORD_VIEWPORT, fullPage: true }),
    ]);
    console.log(JSON.stringify({ source: packDir ?? "packages/client-ui/public/reference-mod.json", packName, roomId, modHash, states, errors }));
    evidence.finish({ status: 'PASS', result: { source: packDir ?? 'packages/client-ui/public/reference-mod.json', packName, roomId, modHash, states, errors } });
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  evidence?.finish({ status: 'FAIL', errors: [error.message] });
  console.error(error);
  process.exitCode = 1;
});
