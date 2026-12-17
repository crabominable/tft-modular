import { chromium } from 'file:///D:/dev-cache/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';
import { launchBrowser } from './playwright-runtime.mjs';
import { createPlaywrightRecord } from './playwright-records.mjs';

const VITE_URL = 'http://127.0.0.1:5173';
const SERVER_URL = 'http://127.0.0.1:8788';
const VIEWPORT = {
  width: Number(process.env.TFT_TEST_VIEWPORT_WIDTH ?? 1280),
  height: Number(process.env.TFT_TEST_VIEWPORT_HEIGHT ?? 800),
};
const RECORD_VIEWPORT = { id: VIEWPORT.width <= 800 ? 'compact-desktop' : 'desktop-standard', ...VIEWPORT };
let evidence;

async function requireHealthy(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
}

async function waitForStage(page, phase) {
  await page.waitForFunction((expected) => document.querySelector('.stage')?.getAttribute('data-combat-phase') === expected, phase);
}

async function waitForCombatPresentation(page) {
  try {
    await page.waitForFunction(() => {
      const phase = document.querySelector('.stage')?.getAttribute('data-combat-phase');
      return phase === 'combat' || document.querySelector('.combat-scene[data-result-ready="true"]') !== null;
    });
  } catch (error) {
    const diagnostic = await page.evaluate(() => ({
      stage: document.querySelector('.stage')?.getAttribute('data-combat-phase') ?? '',
      status: Array.from(document.querySelectorAll('[role="status"]')).map((element) => element.textContent ?? ''),
      decisions: Array.from(document.querySelectorAll('[data-act]')).map((button) => ({ action: button.getAttribute('data-act'), disabled: button.disabled, text: button.textContent })),
      shop: document.querySelector('.shop-dock')?.getAttribute('data-shop-decision') ?? '',
      resultReady: document.querySelector('.combat-scene')?.getAttribute('data-result-ready') ?? '',
    }));
    console.log(`[combat diagnostic] ${JSON.stringify(diagnostic)}`);
    throw error;
  }
}

async function buyAndPlace(page, label, traffic) {
  await page.waitForSelector('[data-buy]:not([disabled])');
  await page.locator('[data-buy]:not([disabled])').first().click();
  await page.waitForSelector('.bench-slot:not(.empty)').catch(async (error) => {
    const diagnostic = await page.evaluate(() => ({
      stage: document.querySelector('.stage')?.getAttribute('data-combat-phase') ?? '',
      status: document.querySelector('[role="status"]')?.textContent ?? '',
      statusState: document.querySelector('.status-rail')?.getAttribute('data-status-state') ?? '',
      gameState: document.querySelector('.remote-match-outlet')?.getAttribute('data-game-state') ?? '',
      buttons: Array.from(document.querySelectorAll('[data-buy]')).map((button) => ({ disabled: button.disabled, text: button.textContent })),
      bench: document.querySelector('.bench-row')?.textContent ?? '',
    }));
    console.log(`[${label}] bench diagnostic ${JSON.stringify({ diagnostic, traffic: traffic.slice(-12) })}`);
    throw error;
  });
  await page.locator('.bench-slot:not(.empty)').first().click();
  await page.waitForSelector('.hex-field [data-decision-state="legal-target"]');
  await page.locator('.hex-field [data-decision-state="legal-target"]').first().click();
  await page.waitForSelector('[data-act="endshop"]:not([disabled])').catch(async (error) => {
    const diagnostic = await page.evaluate(() => {
      const end = document.querySelector('[data-act="endshop"]');
      const box = end?.getBoundingClientRect();
      const dock = document.querySelector('.shop-dock');
      const dockBox = dock?.getBoundingClientRect();
      return {
        stage: document.querySelector('.stage')?.getAttribute('data-combat-phase') ?? '',
        status: document.querySelector('[role="status"]')?.textContent ?? '',
        gameState: document.querySelector('.remote-match-outlet')?.getAttribute('data-game-state') ?? '',
        shopDecision: document.querySelector('.shop-dock')?.getAttribute('data-shop-decision') ?? '',
        end: end ? { disabled: end.disabled, text: end.textContent, top: box?.top, bottom: box?.bottom, width: box?.width, height: box?.height } : null,
        dock: dock ? {
          top: dockBox.top,
          bottom: dockBox.bottom,
          height: dockBox.height,
          scrollHeight: dock.scrollHeight,
          clientHeight: dock.clientHeight,
        } : null,
      };
    });
    console.log(`[${label}] endshop diagnostic ${JSON.stringify({ diagnostic, traffic: traffic.slice(-12) })}`);
    throw error;
  });
  console.log(`[${label}] compra, seleção e posicionamento confirmados`);
}

async function assertMatchLayout(page, label, { requireShop = true } = {}) {
  const layout = await page.evaluate(() => {
    const rect = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        top: box.top,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
        gridArea: style.gridArea,
        fontSize: parseFloat(style.fontSize),
        fontWeight: parseInt(style.fontWeight, 10),
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
      };
    };
    const topBar = rect('.top-bar');
    const status = rect('.status-rail');
    const arena = rect('.arena');
    const shopRow = rect('.shop-row');
    const actions = Array.from(document.querySelectorAll('.shop-controls .btn-tft')).map((element) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        text: (element.textContent ?? '').trim(),
        height: box.height,
        fontSize: parseFloat(style.fontSize),
        fontWeight: parseInt(style.fontWeight, 10),
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
      };
    });
    return {
      rootOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      topBar,
      status,
      arena,
      shopRow,
      actions,
    };
  });
  const statusIsReserved = layout.topBar && layout.status && layout.arena
    && layout.topBar.bottom <= layout.status.top + 0.5
    && layout.topBar.scrollHeight <= layout.topBar.clientHeight + 1
    && layout.status.gridArea === 'utility'
    && layout.status.bottom <= layout.arena.top + 0.5;
  const shopRowIsContained = !layout.shopRow || layout.shopRow.scrollWidth <= layout.shopRow.clientWidth + 1;
  const actionsAreReadable = layout.actions.length === 2 && layout.actions.every((action) =>
    action.height >= 44
    && action.fontSize >= 13
    && action.fontWeight >= 700
    && action.scrollWidth <= action.clientWidth + 1
    && action.scrollHeight <= action.clientHeight + 1,
  );
  if (layout.rootOverflow || !statusIsReserved || (requireShop && (!shopRowIsContained || !actionsAreReadable))) {
    throw new Error(`[${label}] invalid match geometry: ${JSON.stringify(layout)}`);
  }
  return layout;
}

async function assertCombatLayout(page, label) {
  const layout = await page.evaluate(() => Array.from(document.querySelectorAll('.combat-unit-card')).map((card) => {
    const cardBox = card.getBoundingClientRect();
    const action = card.querySelector('.combat-unit-action')?.getBoundingClientRect();
    const float = card.querySelector('.combat-float-number')?.getBoundingClientRect();
    return {
      card: { top: cardBox.top, right: cardBox.right, bottom: cardBox.bottom, width: cardBox.width, height: cardBox.height },
      action: action ? { top: action.top, left: action.left, right: action.right, bottom: action.bottom, width: action.width, height: action.height } : null,
      float: float ? { top: float.top, left: float.left, right: float.right, bottom: float.bottom, width: float.width, height: float.height } : null,
      scrollWidth: card.scrollWidth,
      clientWidth: card.clientWidth,
      scrollHeight: card.scrollHeight,
      clientHeight: card.clientHeight,
    };
  }));
  const valid = layout.length > 0 && layout.every((unit) => {
    const actionFits = unit.action && unit.action.bottom <= unit.card.bottom + 0.5;
    const floatFits = !unit.float || (
      unit.float.right <= unit.card.right + 0.5
      && unit.float.bottom <= unit.card.bottom + 0.5
    );
    const feedbackOverlapsAction = Boolean(unit.float && unit.action
      && unit.float.left < unit.action.right - 0.5
      && unit.float.right > unit.action.left + 0.5
      && unit.float.top < unit.action.bottom - 0.5
      && unit.float.bottom > unit.action.top + 0.5);
    return actionFits && floatFits
      && !feedbackOverlapsAction
      && unit.scrollWidth <= unit.clientWidth + 1
      && unit.scrollHeight <= unit.clientHeight + 1;
  });
  if (!valid) throw new Error(`[${label}] invalid combat card geometry: ${JSON.stringify(layout)}`);
  return layout;
}

async function assertBoardLayout(page, label) {
  const layout = await page.evaluate(() => Array.from(document.querySelectorAll('.board-side.player .hex-cell.filled')).map((cell) => {
      const cellBox = cell.getBoundingClientRect();
    const select = cell.querySelector('.hex-select')?.getBoundingClientRect();
    const cellStyle = getComputedStyle(cell);
    const selectElement = cell.querySelector('.hex-select');
    const selectStyle = selectElement ? getComputedStyle(selectElement) : null;
    const action = cell.querySelector('.unit-action')?.getBoundingClientRect();
    const chip = cell.querySelector('.unit-chip')?.getBoundingClientRect();
    const name = cell.querySelector('.unit-chip .name')?.getBoundingClientRect();
    const star = cell.querySelector('.unit-chip .unit-star')?.getBoundingClientRect();
    return {
      cell: { top: cellBox.top, right: cellBox.right, bottom: cellBox.bottom, width: cellBox.width, height: cellBox.height },
      select: select ? { top: select.top, right: select.right, bottom: select.bottom, width: select.width, height: select.height } : null,
      action: action ? { top: action.top, right: action.right, bottom: action.bottom, width: action.width, height: action.height } : null,
      cellComputed: { display: cellStyle.display, position: cellStyle.position, transform: cellStyle.transform, alignItems: cellStyle.alignItems, justifyContent: cellStyle.justifyContent, padding: cellStyle.padding },
      selectComputed: selectStyle ? { display: selectStyle.display, position: selectStyle.position, transform: selectStyle.transform, height: selectStyle.height, minHeight: selectStyle.minHeight, margin: selectStyle.margin, padding: selectStyle.padding } : null,
      chip: chip ? { top: chip.top, right: chip.right, bottom: chip.bottom, width: chip.width, height: chip.height } : null,
      name: name ? { top: name.top, right: name.right, bottom: name.bottom, width: name.width, height: name.height } : null,
      star: star ? { top: star.top, right: star.right, bottom: star.bottom, width: star.width, height: star.height } : null,
      scrollWidth: cell.scrollWidth,
      clientWidth: cell.clientWidth,
      scrollHeight: cell.scrollHeight,
      clientHeight: cell.clientHeight,
    };
  }));
  const valid = layout.length > 0 && layout.every((unit) => {
    const contentFits = unit.select && unit.chip && unit.name && unit.star
      && unit.select.top >= unit.cell.top - 0.5
      && unit.select.bottom <= unit.cell.bottom + 0.5
      && unit.action && unit.action.top >= unit.cell.top - 0.5
      && unit.action.bottom <= unit.cell.bottom + 0.5
      && unit.chip.bottom <= unit.cell.bottom + 0.5
      && unit.name.bottom <= unit.cell.bottom + 0.5
      && unit.star.bottom <= unit.cell.bottom + 0.5;
    return contentFits
      && unit.scrollWidth <= unit.clientWidth + 1
      && unit.scrollHeight <= unit.clientHeight + 1;
  });
  if (!valid) throw new Error(`[${label}] invalid board cell geometry: ${JSON.stringify(layout)}`);
  return layout;
}

async function assertCombatBoardLayout(page, label) {
  const layout = await page.evaluate(() => Array.from(document.querySelectorAll('.hex-field[data-game-phase="combat"] .hex-cell.filled, .hex-field[data-game-phase="combat"] .hex-cell.enemy-filled')).map((cell) => {
    const cellBox = cell.getBoundingClientRect();
    const chip = cell.querySelector('.unit-chip')?.getBoundingClientRect();
    const portrait = cell.querySelector('.unit-chip .portrait')?.getBoundingClientRect();
    const name = cell.querySelector('.unit-chip .name')?.getBoundingClientRect();
    const star = cell.querySelector('.unit-chip .unit-star')?.getBoundingClientRect();
    return {
      cell: { top: cellBox.top, right: cellBox.right, bottom: cellBox.bottom, width: cellBox.width, height: cellBox.height },
      chip: chip ? { top: chip.top, right: chip.right, bottom: chip.bottom, width: chip.width, height: chip.height } : null,
      portrait: portrait ? { top: portrait.top, right: portrait.right, bottom: portrait.bottom, width: portrait.width, height: portrait.height } : null,
      name: name ? { top: name.top, right: name.right, bottom: name.bottom, width: name.width, height: name.height } : null,
      star: star ? { top: star.top, right: star.right, bottom: star.bottom, width: star.width, height: star.height } : null,
      overflow: { scrollWidth: cell.scrollWidth, clientWidth: cell.clientWidth, scrollHeight: cell.scrollHeight, clientHeight: cell.clientHeight },
    };
  }));
  const valid = layout.length > 0 && layout.every((unit) => {
    const contained = (box) => box
      && box.top >= unit.cell.top - 0.5
      && box.right <= unit.cell.right + 0.5
      && box.bottom <= unit.cell.bottom + 0.5;
    return contained(unit.chip)
      && contained(unit.portrait)
      && contained(unit.star)
      && contained(unit.name)
      && unit.overflow.scrollWidth <= unit.overflow.clientWidth + 1
      && unit.overflow.scrollHeight <= unit.overflow.clientHeight + 1;
  });
  if (!valid) throw new Error(`[${label}] invalid combat board cell geometry: ${JSON.stringify(layout)}`);
  return layout;
}

async function main() {
  evidence = createPlaywrightRecord({ category: 'multiplayer', screen: 'match', route: '/app/match', scenario: 'remote-two-player', viewport: RECORD_VIEWPORT });
  await requireHealthy(`${SERVER_URL}/health`);
  await requireHealthy(VITE_URL);

  const browserAlice = await launchBrowser(chromium, { headless: true });
  const browserBob = await launchBrowser(chromium, { headless: true });
  const contextAlice = await browserAlice.newContext({ viewport: VIEWPORT });
  const contextBob = await browserBob.newContext({ viewport: VIEWPORT });
  const pageAlice = await contextAlice.newPage();
  const pageBob = await contextBob.newPage();
  const browserErrors = { alice: [], bob: [] };
  const traffic = { alice: [], bob: [] };
  const trackTraffic = (page, player) => {
    const summarize = (payload) => {
      if (typeof payload === 'string') return payload.slice(0, 500);
      try { return JSON.stringify(payload).slice(0, 500); } catch { return String(payload); }
    };
    page.on('websocket', (socket) => {
      socket.on('framesent', (payload) => traffic[player].push({ direction: 'sent', payload: summarize(payload) }));
      socket.on('framereceived', (payload) => traffic[player].push({ direction: 'received', payload: summarize(payload) }));
    });
  };
  trackTraffic(pageAlice, 'alice');
  trackTraffic(pageBob, 'bob');
  pageAlice.on('pageerror', (error) => browserErrors.alice.push(error.message));
  pageBob.on('pageerror', (error) => browserErrors.bob.push(error.message));
  pageAlice.on('console', (message) => { if (message.type() === 'error') browserErrors.alice.push(message.text()); });
  pageBob.on('console', (message) => { if (message.type() === 'error') browserErrors.bob.push(message.text()); });

  try {
    pageAlice.setDefaultTimeout(10000);
    pageBob.setDefaultTimeout(10000);
    await Promise.all([
      pageAlice.goto(`${VITE_URL}/app/lobby?mode=server&player=alice&opponent=bob&server=${encodeURIComponent(SERVER_URL)}`, { waitUntil: 'domcontentloaded' }),
      pageBob.goto(`${VITE_URL}/app/lobby?mode=server&player=bob&opponent=alice&server=${encodeURIComponent(SERVER_URL)}`, { waitUntil: 'domcontentloaded' }),
    ]);

    await pageAlice.locator('#create-server-room').click();
    await pageAlice.waitForFunction(() => (document.querySelector('#lobby-server-room')?.value ?? '').trim().length > 0);
    const roomId = await pageAlice.locator('#lobby-server-room').inputValue();
    if (!roomId) throw new Error('Alice did not receive a room id');

    await pageBob.locator('#lobby-server-room').fill(roomId);
    await pageBob.locator('#connect-server-room').click();
    await Promise.all([
      pageAlice.waitForSelector('#open-server-match:not([hidden])'),
      pageBob.waitForSelector('#open-server-match:not([hidden])'),
    ]);
    await Promise.all([
      pageAlice.locator('#open-server-match').click(),
      pageBob.locator('#open-server-match').click(),
    ]);
    await Promise.all([
      pageAlice.waitForSelector('.remote-match-outlet .game-shell'),
      pageBob.waitForSelector('.remote-match-outlet .game-shell'),
    ]);
    await Promise.all([waitForStage(pageAlice, 'shop'), waitForStage(pageBob, 'shop')]);
    await Promise.all([
      assertMatchLayout(pageAlice, 'Alice'),
      assertMatchLayout(pageBob, 'Bob'),
    ]);
    await Promise.all([
      evidence.screenshot(pageAlice, 'alice-shop', { viewport: RECORD_VIEWPORT, fullPage: true }),
      evidence.screenshot(pageBob, 'bob-shop', { viewport: RECORD_VIEWPORT, fullPage: true }),
    ]);

    await Promise.all([buyAndPlace(pageAlice, 'Alice', traffic.alice), buyAndPlace(pageBob, 'Bob', traffic.bob)]);
    await Promise.all([
      assertBoardLayout(pageAlice, 'Alice'),
      assertBoardLayout(pageBob, 'Bob'),
    ]);
    await pageAlice.locator('[data-act="endshop"]:not([disabled])').click();
    await pageAlice.waitForFunction(() => document.querySelector('[data-act="endshop"]')?.hasAttribute('disabled') === true);
    await pageBob.locator('[data-act="endshop"]:not([disabled])').click();
    await Promise.all([waitForCombatPresentation(pageAlice), waitForCombatPresentation(pageBob)]);
    await Promise.all([
      pageAlice.waitForSelector('.combat-log-entry'),
      pageBob.waitForSelector('.combat-log-entry'),
    ]);
    await Promise.all([
      assertMatchLayout(pageAlice, 'Alice combat', { requireShop: false }),
      assertMatchLayout(pageBob, 'Bob combat', { requireShop: false }),
    ]);
    await Promise.all([
      assertCombatBoardLayout(pageAlice, 'Alice'),
      assertCombatBoardLayout(pageBob, 'Bob'),
    ]);
    await Promise.all([
      assertCombatLayout(pageAlice, 'Alice'),
      assertCombatLayout(pageBob, 'Bob'),
    ]);
    await evidence.screenshot(pageAlice, 'alice-combat', { viewport: RECORD_VIEWPORT, fullPage: true });
    await evidence.screenshot(pageBob, 'bob-combat', { viewport: RECORD_VIEWPORT, fullPage: true });

    const state = await Promise.all([pageAlice, pageBob].map(async (page) => page.evaluate(() => ({
      phase: document.querySelector('.stage')?.getAttribute('data-combat-phase') ?? '',
      events: document.querySelectorAll('.combat-log-entry').length,
      remote: document.querySelector('.remote-match-outlet') !== null,
      combatReady: document.querySelector('.combat-scene[data-result-ready="true"]') !== null,
      rootOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      sellVisible: Array.from(document.querySelectorAll('.hex-field .unit-actions')).some((element) => {
        const style = getComputedStyle(element);
        return style.display !== 'none' && element.getClientRects().length > 0;
      }),
    }))));
    if (browserErrors.alice.length || browserErrors.bob.length) throw new Error(`browser errors: ${JSON.stringify(browserErrors)}`);
    for (const [index, player] of state.entries()) {
      if (!player.remote || (player.phase !== 'combat' && !player.combatReady) || player.events === 0 || player.rootOverflow || (player.phase === 'combat' && player.sellVisible)) {
        throw new Error(`invalid remote combat state for player ${index + 1}: ${JSON.stringify(player)}`);
      }
    }
    console.log(JSON.stringify({ roomId, state, browserErrors }));
    evidence.finish({ status: 'PASS', result: { roomId, state, browserErrors } });
  } finally {
    await Promise.allSettled([browserAlice.close(), browserBob.close()]);
  }
}

main().catch((error) => {
  evidence?.finish({ status: 'FAIL', errors: [error.message] });
  console.error(error);
  process.exitCode = 1;
});
