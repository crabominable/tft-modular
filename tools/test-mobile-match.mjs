import { chromium } from 'file:///D:/dev-cache/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';
import { launchBrowser } from './playwright-runtime.mjs';
import { createPlaywrightRecord } from './playwright-records.mjs';

const VIEWPORT = { id: 'mobile', width: 390, height: 844 };
let evidence;

async function main() {
  evidence = createPlaywrightRecord({ category: 'gameplay', screen: 'match', route: '/app/match', scenario: 'mobile-buy-place-combat', viewport: VIEWPORT });
  const browser = await launchBrowser(chromium, { headless: true });
  try {
  const page = await browser.newPage({ viewport: VIEWPORT });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', (error) => errors.push(error.message));
  
  await page.goto('http://127.0.0.1:5173/app/match', { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  await evidence.screenshot(page, '01-initial', { viewport: VIEWPORT });

  // Buy
  const buy = await page.$('[data-buy]');
  if (!buy) throw new Error('Mobile flow: buy action missing');
  await buy.click();
  await page.waitForTimeout(400);

  // Select bench
  await page.click('.bench-slot:not(.empty)');
  await page.waitForTimeout(400);
  await evidence.screenshot(page, '02-selected', { viewport: VIEWPORT });

  // Place
  const legalTargets = [];
  for (const candidate of await page.$$('[data-decision-state]')) {
    if (await candidate.getAttribute('data-decision-state') === 'legal-target') legalTargets.push(candidate);
  }
  if (legalTargets.length === 0) throw new Error('Mobile flow: legal placement target missing');
  await legalTargets[0].click();
  await page.waitForTimeout(400);
  await evidence.screenshot(page, '03-placed', { viewport: VIEWPORT });

  // Ready / Combat
  let endShop = null;
  for (const candidate of await page.$$('[data-act]')) {
    if (await candidate.getAttribute('data-act') === 'endshop') { endShop = candidate; break; }
  }
  if (!endShop) throw new Error('Mobile flow: ready action missing');
  await endShop.click();
  await page.waitForTimeout(1000);
  await evidence.screenshot(page, '04-combat', { viewport: VIEWPORT });

  const state = await page.evaluate(() => ({
    phase: document.querySelector('.stage')?.getAttribute('data-combat-phase') ?? '',
    events: document.querySelectorAll('.combat-log-entry').length,
    rootOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    sellVisible: Array.from(document.querySelectorAll('.hex-field .unit-actions')).some((element) => {
      const style = getComputedStyle(element); return style.display !== 'none' && element.getClientRects().length > 0;
    }),
  }));
  if (state.phase !== 'combat') throw new Error(`Mobile flow: expected combat phase, got ${state.phase || 'missing'}`);
  if (state.events === 0) throw new Error('Mobile flow: combat log is empty');
  if (state.rootOverflow) throw new Error('Mobile flow: horizontal page overflow detected');
  if (state.sellVisible) throw new Error('Mobile flow: sell action remained visible during combat');
  if (errors.length) throw new Error(`Mobile flow browser errors: ${errors.join(' | ')}`);
  evidence.finish({ status: 'PASS', errors, result: state });
  console.log(JSON.stringify({ state, errors }));

  } finally {
    await browser.close();
  }
  console.log('MOBILE FLOW FINISHED');
}

main().catch((error) => {
  evidence?.finish({ status: 'FAIL', errors: [error.message] });
  console.error(error);
  process.exitCode = 1;
});
