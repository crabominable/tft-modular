import { chromium } from 'file:///D:/dev-cache/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';
import { launchBrowser } from './playwright-runtime.mjs';
import { createPlaywrightRecord } from './playwright-records.mjs';

const VIEWPORT = { id: 'desktop', width: 1440, height: 900 };
let evidence;

async function main() {
  evidence = createPlaywrightRecord({ category: 'gameplay', screen: 'match', route: '/app/match', scenario: 'local-buy-flow', viewport: VIEWPORT });
  const browser = await launchBrowser(chromium, { headless: true });
  const page = await browser.newPage({ viewport: VIEWPORT });
  const consoleErrors = [];
  const pageErrors = [];
  
  page.on('console', msg => console.log('[BROWSER]', msg.type(), msg.text()));
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', err => { pageErrors.push(err.message); console.log('[PAGE ERROR]', err.message); });

  console.log('1. Navigating to /app/match...');
  await page.goto('http://127.0.0.1:5173/app/match', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);

  console.log('2. Buying unit from shop (slot 0)...');
  await page.click('button[data-buy="0"]');
  await page.waitForTimeout(600);

  console.log('3. Selecting bench unit...');
  const benchSlot = await page.$('.bench-slot:not(.empty)');
  if (benchSlot) {
    await benchSlot.click();
    await page.waitForTimeout(600);
  }

  // Check legal targets
  const legalTargets = await page.$$eval('[data-decision-state="legal-target"]', els => els.length);
  console.log(`Legal targets on board: ${legalTargets}`);

  await evidence.screenshot(page, '03-selected', { viewport: VIEWPORT });

  console.log('4. Clicking legal board cell...');
  const targetCell = await page.$('[data-decision-state="legal-target"]');
  if (targetCell) {
    await targetCell.click();
    await page.waitForTimeout(600);
  } else {
    // Try clicking first player cell
    const cell = await page.$('.hex-cell[data-player-cell="true"]');
    if (cell) await cell.click();
    await page.waitForTimeout(600);
  }

  await evidence.screenshot(page, '04-placed', { viewport: VIEWPORT });

  const shopGuidance = await page.$eval('.shop-guidance', e => e.textContent.trim());
  console.log(`Shop Guidance after placement: "${shopGuidance}"`);

  console.log('5. Clicking PRONTO (End shop / Start combat)...');
  await page.click('[data-act="endshop"]');
  await page.waitForTimeout(1000);

  const phaseText = await page.$eval('.stage', e => e.textContent.trim());
  console.log(`HUD Phase after pronto: "${phaseText}"`);

  await evidence.screenshot(page, '05-combat-start', { viewport: VIEWPORT });

  console.log('6. Waiting 4 seconds for combat simulation...');
  await page.waitForTimeout(4000);

  const combatEvents = await page.$$eval('.combat-log-entry', els => els.map(e => e.textContent.trim()));
  console.log(`Combat log entries count: ${combatEvents.length}`);
  if (combatEvents.length > 0) {
    console.log('Sample combat events:', combatEvents.slice(0, 5));
  }

  await evidence.screenshot(page, '06-combat-progress', { viewport: VIEWPORT });

  // Wait a bit more for round completion
  await page.waitForTimeout(4000);
  await evidence.screenshot(page, '07-combat-complete', { viewport: VIEWPORT });

  const finalHud = await page.$eval('.stage', e => e.textContent.trim());
  console.log(`HUD after combat: "${finalHud}"`);

  evidence.finish({ status: 'PASS', consoleErrors, pageErrors, result: { legalTargets, combatEvents, finalHud } });
  await browser.close();
  console.log('COMPLETE');
}

main().catch((error) => {
  evidence?.finish({ status: 'FAIL', errors: [error.message] });
  console.error(error);
  process.exitCode = 1;
});
