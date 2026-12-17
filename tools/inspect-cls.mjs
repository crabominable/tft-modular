import { chromium } from 'file:///D:/dev-cache/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';
import { launchBrowser } from './playwright-runtime.mjs';

const browser = await launchBrowser(chromium, { headless: true });
for (const target of [
  { path: '/docs', width: 1440, height: 900 },
  { path: '/app/lobby', width: 390, height: 844 },
]) {
  const page = await browser.newPage({ viewport: { width: target.width, height: target.height } });
  await page.addInitScript(() => {
    globalThis.__shifts = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.entryType !== 'layout-shift' || entry.hadRecentInput) continue;
        globalThis.__shifts.push({
          value: entry.value,
          start: Math.round(entry.startTime),
          sources: (entry.sources ?? []).map((source) => ({
            tag: source.node?.tagName ?? null,
            className: typeof source.node?.className === 'string' ? source.node.className : null,
            text: (source.node?.textContent ?? '').trim().slice(0, 80),
          })),
        });
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
  await page.goto(`http://127.0.0.1:5173${target.path}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);
  console.log(JSON.stringify({
    target,
    metrics: await page.evaluate(() => ({
      cls: Number((globalThis.__shifts ?? []).reduce((sum, entry) => sum + entry.value, 0).toFixed(4)),
      shifts: globalThis.__shifts,
    })),
  }));
  await page.close();
}
await browser.close();
