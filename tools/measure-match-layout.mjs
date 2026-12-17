import { chromium } from 'file:///D:/dev-cache/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';
import { launchBrowser } from './playwright-runtime.mjs';
import { createPlaywrightRecord } from './playwright-records.mjs';

const baseUrl = process.env.TFT_CLIENT_URL ?? 'http://127.0.0.1:5173';
const viewports = [
  { id: 'desktop', width: 1440, height: 900 },
  { id: 'compact-desktop', width: 800, height: 700 },
  { id: 'mobile', width: 390, height: 844 },
];
const selectors = [
  '.product-root',
  '.client-shell',
  '.client-main',
  '.match-outlet',
  '.game-shell',
  '.top-bar',
  '.arena',
  '.hex-field',
  '.shop-dock',
  '.shop-controls',
  '.shop-controls .btn-tft',
  '.shop-end',
  '.shop-end .btn-tft',
  '.onboarding-host',
  '.onboarding-panel',
  '.shop-row',
  '.shop-card',
];

const evidence = createPlaywrightRecord({ category: 'gameplay', screen: 'match', route: '/app/match', scenario: 'layout-measurement' });
const measurements = [];
const browser = await launchBrowser(chromium, { headless: true });

try {
  for (const viewport of viewports) {
    const page = await browser.newPage({ viewport });
    await page.goto(`${baseUrl}/app/match`, { waitUntil: 'networkidle', timeout: 15_000 });
    await page.waitForTimeout(700);
    const measurement = await page.evaluate((requestedSelectors) => {
      const result = {
        viewport: {
          width: innerWidth,
          height: innerHeight,
          scrollWidth: document.documentElement.scrollWidth,
          scrollHeight: document.documentElement.scrollHeight,
        },
        elements: {},
      };

      for (const selector of requestedSelectors) {
        const element = document.querySelector(selector);
        if (!element) {
          result.elements[selector] = null;
          continue;
        }

        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        result.elements[selector] = {
          x: Math.round(rect.x * 10) / 10,
          y: Math.round(rect.y * 10) / 10,
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
          display: style.display,
          position: style.position,
          gridTemplateAreas: style.gridTemplateAreas,
          overflow: style.overflow,
        };
      }

      return result;
    }, selectors);

    measurements.push(measurement);
    console.log(JSON.stringify(measurement));
    await evidence.screenshot(page, 'layout', { viewport, fullPage: false });
    await page.close();
  }
  evidence.finish({ status: 'PASS', measurements });
} catch (error) {
  evidence.finish({ status: 'FAIL', errors: [error.message], measurements });
  throw error;
} finally {
  await browser.close();
}
