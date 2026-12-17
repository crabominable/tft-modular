import { chromium } from 'file:///D:/dev-cache/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './playwright-runtime.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-');
const OUTPUT_DIR = join(REPO_ROOT, 'output', 'playwright', 'supplemental', RUN_ID, 'public', 'landing');
const BASE_URL = process.env.ABU_PLAYWRIGHT_URL ?? 'http://localhost:5173';
const viewports = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'tablet-portrait', width: 768, height: 1024 },
  { name: 'mobile', width: 390, height: 844 },
  { name: 'phone-narrow', width: 375, height: 812 },
];
const motionModes = [
  { name: 'normal', value: 'no-preference' },
  { name: 'reduced-motion', value: 'reduce' },
];

function writeJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function main() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const browser = await launchBrowser(chromium, { headless: true });
  const results = [];

  try {
    for (const viewport of viewports) {
      for (const motion of motionModes) {
        const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height } });
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
        await page.emulateMedia({ reducedMotion: motion.value });
        await page.goto(BASE_URL, { waitUntil: 'networkidle' });
        await page.waitForSelector('[data-portal-illustration] .landing-portal-artwork');
        await page.waitForTimeout(900);

        const dom = await page.evaluate(() => {
          const stage = document.querySelector('[data-portal-illustration]');
          const art = stage?.querySelector('.landing-portal-artwork');
          const hero = document.querySelector('.landing-hero');
          const title = hero?.querySelector('h1');
          const cta = hero?.querySelector('.button-primary');
          const css = art ? getComputedStyle(art) : null;
          const rect = (element) => {
            if (!element) return null;
            const value = element.getBoundingClientRect();
            return { x: Math.round(value.x), y: Math.round(value.y), width: Math.round(value.width), height: Math.round(value.height) };
          };
          return {
            title: title?.innerText ?? '',
            cta: cta?.innerText ?? '',
            stageLabel: stage?.getAttribute('aria-label') ?? '',
            imagePath: art?.getAttribute('src') ?? '',
            imageLoaded: Boolean(art && art.complete && art.naturalWidth > 0),
            animationName: css?.animationName ?? '',
            animationDuration: css?.animationDuration ?? '',
            animationIterationCount: css?.animationIterationCount ?? '',
            horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
            portalVisibleInFirstViewport: Boolean(stage && stage.getBoundingClientRect().top < window.innerHeight && stage.getBoundingClientRect().bottom > 0),
            ctaVisibleInFirstViewport: Boolean(cta && cta.getBoundingClientRect().top < window.innerHeight && cta.getBoundingClientRect().bottom > 0),
            hero: rect(hero),
            copy: rect(hero?.querySelector('.hero-copy') ?? null),
            stage: rect(stage),
          };
        });
        const findings = [];
        if (!dom.title) findings.push('hero heading missing');
        if (!dom.cta) findings.push('primary call to action missing');
        if (!dom.stageLabel) findings.push('portal illustration has no accessible label');
        if (dom.imagePath !== '/assets/abu-portal-observatory-hero.webp') findings.push('generated portal artwork path is incorrect');
        if (!dom.imageLoaded) findings.push('portal artwork did not load');
        if (motion.name === 'normal') {
          if (!dom.animationName || dom.animationName === 'none') findings.push('portal animation missing');
          if (dom.animationDuration !== '9s' || dom.animationIterationCount !== 'infinite') findings.push('portal breathing is not 9s and infinite in normal motion preference');
        } else if (dom.animationName !== 'none') {
          findings.push('portal animation should be disabled for reduced motion');
        }
        if (!dom.portalVisibleInFirstViewport) findings.push('portal artwork is below the opening viewport');
        if (!dom.ctaVisibleInFirstViewport) findings.push('primary call to action is below the opening viewport');
        if (dom.horizontalOverflow) findings.push('page overflows viewport horizontally');
        if (errors.length) findings.push('browser console or page errors present');

        const directory = join(OUTPUT_DIR, viewport.name, motion.name);
        mkdirSync(directory, { recursive: true });
        const screenshotPath = join(directory, 'full-page.png');
        await page.screenshot({ path: screenshotPath, fullPage: true });
        const record = {
          schemaVersion: 1,
          runId: RUN_ID,
          capturedAt: new Date().toISOString(),
          category: 'public',
          page: 'landing',
          route: '/',
          viewport,
          motion: motion.name,
          dom,
          errors,
          findings,
          screenshot: relative(OUTPUT_DIR, screenshotPath).replaceAll('\\', '/'),
        };
        writeJson(join(directory, 'record.json'), record);
        results.push(record);
        console.log(`${findings.length ? 'FAIL' : 'PASS'} ${viewport.name}/${motion.name}: ${dom.animationName}/${dom.animationDuration}/${dom.animationIterationCount}; ${dom.imageLoaded ? 'artwork loaded' : 'artwork missing'}${findings.length ? `; ${findings.join(', ')}` : ''}`);
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }

  const index = {
    schemaVersion: 1,
    runId: RUN_ID,
    route: '/',
    category: 'public',
    page: 'landing',
    baseUrl: BASE_URL,
    cases: results,
    summary: {
      total: results.length,
      passed: results.filter((record) => record.findings.length === 0).length,
      failed: results.filter((record) => record.findings.length > 0).length,
    },
  };
  writeJson(join(OUTPUT_DIR, 'index.json'), index);
  console.log(`Landing audit records: ${relative(REPO_ROOT, OUTPUT_DIR).replaceAll('\\', '/')}/index.json`);
  if (index.summary.failed) process.exitCode = 1;
}

await main();
