import { chromium } from 'file:///D:/dev-cache/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

async function main() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto('http://127.0.0.1:5173/app/match', { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  await page.click('button[data-buy="0"]');
  await page.waitForTimeout(300);
  await page.click('.bench-slot:not(.empty)');
  await page.waitForTimeout(300);
  await page.click('[data-decision-state="legal-target"]');
  await page.waitForTimeout(300);
  await page.click('[data-act="endshop"]');
  await page.waitForTimeout(1000);

  const arenaInfo = await page.evaluate(() => {
    const arena = document.querySelector('.arena');
    const hexField = document.querySelector('.hex-field');
    const combatHost = document.querySelector('.combat-scene-host');
    const combatScene = document.querySelector('.combat-scene');
    return {
      arenaRect: arena ? arena.getBoundingClientRect() : null,
      hexFieldRect: hexField ? hexField.getBoundingClientRect() : null,
      combatHostRect: combatHost ? combatHost.getBoundingClientRect() : null,
      combatSceneRect: combatScene ? combatScene.getBoundingClientRect() : null,
      hexFieldChildren: Array.from(hexField ? hexField.children : []).map(c => ({
        tag: c.tagName,
        class: c.className,
        rect: c.getBoundingClientRect()
      }))
    };
  });
  console.log('Arena layout info:', JSON.stringify(arenaInfo, null, 2));
  await browser.close();
}

main().catch(console.error);
