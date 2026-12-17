import assert from 'node:assert/strict';
import { chromium } from 'file:///D:/dev-cache/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';
import { readFile } from 'node:fs/promises';
import { loadPackFromDirectory, validatePluginBundle } from '../packages/plugin-loader/src/index.ts';
import { launchBrowser } from './playwright-runtime.mjs';
import { createPlaywrightRecord } from './playwright-records.mjs';

const VITE_URL = 'http://127.0.0.1:5173';
const SERVER_URL = 'http://127.0.0.1:8788';
const BUNDLE_PATH = process.env.TFT_BROWSER_BUNDLE_PATH ?? '';
const PACK_DIR = process.env.TFT_BROWSER_PACK_DIR ?? '';
const PLAYTHROUGH = /^(1|true|yes)$/i.test(process.env.TFT_PRESENTATION_PLAYTHROUGH ?? '');
let evidence;
// The current desktop has a 1600px working width. Two 930px Chrome windows
// are automatically tiled down to ~800px by Windows, while an emulated 910px
// Playwright viewport keeps laying out the page as if the hidden width existed.
// Keep the windows inside the working area and let Chromium report its real
// client viewport so the <=960px responsive game layout is used.
const WINDOW_WIDTH = 780;
const WINDOW_HEIGHT = 853;
const WINDOW_GAP = 20;
const PLAYER_WINDOW = (left) => [
  `--window-position=${left},0`,
  `--window-size=${WINDOW_WIDTH},${WINDOW_HEIGHT}`,
  '--no-first-run',
  '--no-default-browser-check',
];

async function verifyServers() {
  console.log('[Multiplayer] Verificando servidores ativos...');
  const healthRes = await fetch(`${SERVER_URL}/health`).catch(() => null);
  if (!healthRes || !healthRes.ok) {
    throw new Error(`Servidor multiplayer não respondeu em ${SERVER_URL}/health`);
  }
  const viteRes = await fetch(VITE_URL).catch(() => null);
  if (!viteRes || !viteRes.ok) {
    throw new Error(`Servidor Vite não respondeu em ${VITE_URL}`);
  }
  console.log('[Multiplayer] Ambos os servidores estão online e respondendo 200 OK.');
}

async function createRoomFromBundle() {
  let bundle;
  let modHash;
  let contentHash;
  let packFiles;
  let pinnedUnitIds = [];
  let packName;
  if (PACK_DIR) {
    const loaded = await loadPackFromDirectory(PACK_DIR);
    if (!loaded.ok) throw new Error(`Could not validate browser pack: ${loaded.error}`);
    const candidate = { ...loaded.pack, modHash: loaded.modHash };
    const { modHash: _staleHash, ...bundleWithoutHash } = candidate;
    const validation = await validatePluginBundle(bundleWithoutHash);
    if (!validation.ok) throw new Error(`Could not validate browser bundle: ${validation.errors.join('; ')}`);
    assert.equal(validation.modHash, loaded.modHash, 'pack and bundle semantic hashes must match');
    bundle = validation.value;
    modHash = validation.modHash;
    contentHash = loaded.contentHash;
    packFiles = Object.fromEntries([...loaded.files].map(([path, bytes]) => [path, Buffer.from(bytes).toString('base64')]));
    pinnedUnitIds = loaded.pack.units.filter((unit) => unit.art && loaded.files.has(unit.art.file)).map((unit) => unit.id);
    packName = bundle.manifest?.name ?? PACK_DIR;
  } else {
    if (!BUNDLE_PATH) throw new Error('Set TFT_BROWSER_PACK_DIR or TFT_BROWSER_BUNDLE_PATH to pre-create a pack room.');
    try {
      bundle = JSON.parse(await readFile(BUNDLE_PATH, 'utf8'));
    } catch (error) {
      throw new Error(`Could not read browser bundle: ${error instanceof Error ? error.message : String(error)}`);
    }
    modHash = bundle?.modHash;
    packName = bundle.manifest?.name ?? 'custom pack';
  }
  if (typeof modHash !== 'string' || !/^[a-f\d]{64}$/i.test(modHash)) {
    throw new Error('Browser pack must contain a valid SHA-256 modHash.');
  }
  const response = await fetch(`${SERVER_URL}/v1/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-TFT-Test-Player': 'alice' },
    body: JSON.stringify({
      opponent_id: 'bob',
      mod_hash: modHash,
      bundle,
      ...(contentHash ? { content_hash: contentHash, pack_files: packFiles } : {}),
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.room_id !== 'string') {
    throw new Error(`Server rejected browser bundle (${response.status}): ${JSON.stringify(body)}`);
  }
  assert.equal(body.mod_hash, modHash);
  if (contentHash) assert.equal(body.content_hash, contentHash);
  console.log(`[Pairing] Pre-created room with ${packName} (mod ${modHash.slice(0, 8)}${contentHash ? `, content ${contentHash.slice(0, 8)}` : ''}).`);
  return { roomId: body.room_id, bundle, packName, modHash, contentHash, pinnedUnitIds };
}

async function assertVisiblePackArt(page, label, pinnedUnitIds) {
  if (pinnedUnitIds.length === 0) return [];
  await page.waitForFunction((ids) => Array.from(document.images).some((image) =>
    ids.includes(image.dataset.unitId ?? '') && image.src.startsWith('blob:') && image.complete && image.naturalWidth > 0), pinnedUnitIds, { timeout: 20000 });
  const rendered = await page.evaluate((ids) => Array.from(document.images)
    .filter((image) => ids.includes(image.dataset.unitId ?? '') && image.src.startsWith('blob:') && image.complete && image.naturalWidth > 0)
    .map((image) => ({ unitId: image.dataset.unitId, width: image.naturalWidth, height: image.naturalHeight })), pinnedUnitIds);
  assert.ok(rendered.length > 0, `${label} did not render a pinned pack portrait`);
  return rendered;
}

async function playPlanningPhase(page, label) {
  await page.locator('[data-buy]:not([disabled])').first().click();
  await page.waitForSelector('.bench-slot:not(.empty)');
  await page.locator('.bench-slot:not(.empty)').first().click();
  await page.waitForSelector('.hex-field [data-decision-state="legal-target"]');
  await page.locator('.hex-field [data-decision-state="legal-target"]').first().click();
  await page.waitForSelector('[data-act="endshop"]:not([disabled])');
  console.log(`[${label}] comprou e posicionou uma unidade da coleção.`);
}

async function readServerSequence(page) {
  return page.evaluate(() => {
    const message = document.querySelector('.status-rail-message')?.textContent ?? '';
    const sequence = message.match(/\d+/);
    return sequence ? Number(sequence[0]) : -1;
  });
}

async function waitForServerSequence(page, minimum) {
  await page.waitForFunction((expected) => {
    const message = document.querySelector('.status-rail-message')?.textContent ?? '';
    const sequence = message.match(/\d+/);
    return sequence !== null && Number(sequence[0]) >= expected;
  }, minimum, { timeout: 20000 });
}

async function playRound(page1, page2) {
  // Commands share one authoritative sequence. Finish each seat's plan in
  // order so simultaneous browser clicks cannot race with a sequence update.
  await playPlanningPhase(page1, 'Alice');
  await playPlanningPhase(page2, 'Bob');

  const aliceSequence = await readServerSequence(page1);
  await page1.locator('[data-act="endshop"]:not([disabled])').click();
  await page1.waitForFunction((previous) => {
    const message = document.querySelector('.status-rail-message')?.textContent ?? '';
    const sequence = message.match(/\d+/);
    return sequence !== null && Number(sequence[0]) > previous;
  }, aliceSequence, { timeout: 20000 });
  const afterAlice = await readServerSequence(page1);
  await waitForServerSequence(page2, afterAlice);

  const bobSequence = await readServerSequence(page2);
  await page2.locator('[data-act="endshop"]:not([disabled])').click();
  await page2.waitForFunction((previous) => {
    const message = document.querySelector('.status-rail-message')?.textContent ?? '';
    const sequence = message.match(/\d+/);
    return sequence !== null && Number(sequence[0]) > previous;
  }, bobSequence, { timeout: 20000 });
  const afterBob = await readServerSequence(page2);
  await Promise.all([waitForServerSequence(page1, afterBob), waitForServerSequence(page2, afterBob)]);
  await Promise.all([page1, page2].map((page) => page.waitForFunction(() => {
    const phase = document.querySelector('.stage')?.getAttribute('data-combat-phase');
    return phase === 'combat' || phase === 'result';
  }, undefined, { timeout: 20000 })));
  await Promise.all([page1, page2].map((page) => page.waitForFunction(
    () => document.querySelectorAll('.combat-log-entry').length > 0,
    undefined,
    { timeout: 20000 },
  )));
  await Promise.all([page1, page2].map((page) => page.locator('.combat-speed').selectOption('4')));
  await Promise.all([page1, page2].map((page) => page.waitForFunction(
    () => document.querySelector('.combat-scene')?.getAttribute('data-result-ready') === 'true',
    undefined,
    { timeout: 30000 },
  )));
}

async function main() {
  const recordViewport = { id: 'compact-desktop', width: WINDOW_WIDTH, height: WINDOW_HEIGHT };
  evidence = createPlaywrightRecord({ category: 'multiplayer', screen: 'match', route: '/app/match', scenario: 'presentation-two-player', viewport: recordViewport });
  await verifyServers();
  const pack = PACK_DIR || BUNDLE_PATH ? await createRoomFromBundle() : null;
  const precreatedRoom = pack?.roomId ?? '';

  console.log('[Player 1] Abrindo janela Chrome para Alice (Jogador 1)...');
  const b1 = await launchBrowser(chromium, {
    headless: false,
    args: PLAYER_WINDOW(0)
  });
  // Use each browser's default context. Creating a secondary context makes
  // Chromium keep the Playwright page behind --no-startup-window on Windows,
  // which reports a healthy page but leaves no user-visible browser window.
  // A null viewport is deliberate: CSS must see the actual visible client
  // width, not a larger emulated viewport that gets clipped by the window.
  const page1 = await b1.newPage({ viewport: null });
  const roomQuery = precreatedRoom ? `&room=${encodeURIComponent(precreatedRoom)}` : '';
  await page1.goto(`${VITE_URL}/app/lobby?mode=server&player=alice&opponent=bob&server=${SERVER_URL}${roomQuery}`);
  console.log('[Player 1] Página do lobby carregada para Alice.');

  console.log('[Player 2] Abrindo janela Chrome para Bob (Jogador 2)...');
  const b2 = await launchBrowser(chromium, {
    headless: false,
    args: PLAYER_WINDOW(WINDOW_WIDTH + WINDOW_GAP)
  });
  const page2 = await b2.newPage({ viewport: null });
  await page2.goto(`${VITE_URL}/app/lobby?mode=server&player=bob&opponent=alice&server=${SERVER_URL}${roomQuery}`);
  console.log('[Player 2] Página do lobby carregada para Bob.');

  // Passo de pareamento automático para conveniência dos jogadores
  let roomCode = precreatedRoom;
  if (roomCode) {
    console.log('[Pairing] Alice e Bob conectando ao bundle selecionado...');
    await Promise.all([page1.click('#connect-server-room'), page2.click('#connect-server-room')]);
  } else {
  console.log('[Pairing] Alice criando sala no servidor local...');
  await page1.waitForSelector('#create-server-room', { state: 'visible' });
  await page1.click('#create-server-room');

  // Esperar o código da sala ser preenchido no input de Alice
  await page1.waitForFunction(() => {
    const el = document.querySelector('#lobby-server-room');
    return el && el.value.trim().length > 0;
  }, { timeout: 10000 });

  roomCode = await page1.$eval('#lobby-server-room', (el) => el.value.trim());
  console.log(`[Pairing] Código da sala gerado com sucesso: ${roomCode}`);

  // Inserir o código da sala na janela do Bob e conectar
  console.log('[Pairing] Bob conectando à sala...');
  await page2.waitForSelector('#lobby-server-room', { state: 'visible' });
  await page2.fill('#lobby-server-room', roomCode);
  await page2.click('#connect-server-room');
  }

  // Aguardar ambas as salas receberem o snapshot sincronizado
  console.log('[Pairing] Aguardando sincronização de estado autoritativo...');
  await Promise.all([
    page1.waitForSelector('#open-server-match:not([hidden])', { timeout: 10000 }),
    page2.waitForSelector('#open-server-match:not([hidden])', { timeout: 10000 })
  ]);
  console.log('[Pairing] Ambas as abas sincronizadas com o servidor local.');

  // Abrir a partida autoritativa para ambos os jogadores
  console.log('[Match] Abrindo arena autoritativa para ambos os jogadores...');
  await Promise.all([
    page1.click('#open-server-match'),
    page2.click('#open-server-match')
  ]);

  // Aguardar a arena carregar em ambas as janelas
  await Promise.all([
    page1.waitForSelector('.game-shell', { timeout: 10000 }),
    page2.waitForSelector('.game-shell', { timeout: 10000 })
  ]);
  await Promise.all([
    page1.waitForFunction(() => document.querySelector('.stage')?.getAttribute('data-combat-phase') === 'shop', undefined, { timeout: 15000 }),
    page2.waitForFunction(() => document.querySelector('.stage')?.getAttribute('data-combat-phase') === 'shop', undefined, { timeout: 15000 }),
  ]);

  const artResults = pack
    ? await Promise.all([assertVisiblePackArt(page1, 'Alice', pack.pinnedUnitIds), assertVisiblePackArt(page2, 'Bob', pack.pinnedUnitIds)])
    : [[], []];
  const screenshotPaths = await Promise.all([
    evidence.screenshot(page1, 'alice-planning', { viewport: recordViewport }),
    evidence.screenshot(page2, 'bob-planning', { viewport: recordViewport }),
  ]);
  if (PLAYTHROUGH) await playRound(page1, page2);
  screenshotPaths.push(...await Promise.all([
    evidence.screenshot(page1, 'alice-after-round', { viewport: recordViewport }),
    evidence.screenshot(page2, 'bob-after-round', { viewport: recordViewport }),
  ]));

  console.log('===============================================================');
  console.log('SUCESSO: 2 Navegadores Chrome abertos e pareados na mesma partida!');
  console.log(' - Janela Esquerda: Jogador 1 (Alice)');
  console.log(' - Janela Direita: Jogador 2 (Bob)');
  console.log(' - Servidor Multiplayer: http://127.0.0.1:8788');
  if (pack) console.log(` - Pack: ${pack.packName}; mod_hash: ${pack.modHash}; content_hash: ${pack.contentHash ?? 'sem pacote de assets'}`);
  if (PLAYTHROUGH) console.log(' - Playthrough: compra, posicionamento, pronto e log de combate confirmados nos dois clientes.');
  evidence.finish({ status: PLAYTHROUGH ? 'PASS' : 'CAPTURED', roomCode, playthrough: PLAYTHROUGH, pack: pack ? { name: pack.packName, modHash: pack.modHash, contentHash: pack.contentHash } : null, artResults });
  console.log(` - Capturas: ${screenshotPaths.join(' | ')}`);
  if (artResults.some((result) => result.length > 0)) console.log(` - Arte local validada: Alice ${artResults[0].length}; Bob ${artResults[1].length} imagem(ns).`);
  console.log(` - Código da Sala: ${roomCode}`);
  console.log('As duas janelas estão ativas na área de trabalho para você jogar.');
  console.log('===============================================================');

  // Manter o processo vivo enquanto os navegadores estiverem abertos
  await new Promise((resolve) => {
    let closed = 0;
    const onDisconn = () => {
      closed++;
      if (closed >= 2) resolve();
    };
    b1.on('disconnected', onDisconn);
    b2.on('disconnected', onDisconn);
  });

  console.log('[Multiplayer] Sessão finalizada pelo usuário.');
}

main().catch((err) => {
  evidence?.finish({ status: 'FAIL', errors: [err.message] });
  console.error('[Multiplayer Error]:', err);
  process.exit(1);
});
