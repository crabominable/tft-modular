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

  const cells = await page.evaluate(() => {
    const allCells = Array.from(document.querySelectorAll('.hex-cell'));
    return allCells.map((c, i) => ({
      i,
      parent: c.parentElement?.className,
      class: c.className,
      rect: c.getBoundingClientRect(),
      text: c.textContent.trim().replace(/\s+/g, ' ')
    }));
  });
  console.log('Board cells:', JSON.stringify(cells, null, 2));

  // Check if there are any animations or transforms currently active
  const transforms = await page.evaluate(() => {
    const animated = Array.from(document.querySelectorAll('.hex-cell, .unit-card, .motion-unit, [data-instance-id]'));
    return animated.map(el => ({
      class: el.className,
      transform: window.getComputedStyle(el).transform,
      opacity: window.getComputedStyle(el).opacity
    }));
  });
  console.log('Animated elements:', JSON.stringify(transforms, null, 2));

  await browser.close();
}

main().catch(console.error);
