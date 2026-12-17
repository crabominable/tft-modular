import { chromium } from 'file:///D:/dev-cache/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './playwright-runtime.mjs';

const BASE_URL = 'http://localhost:5173';
const MATCH_REPLAY_ONLY = process.argv.includes('--match-replay-only');
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_ROOT = resolve(REPO_ROOT, 'output', 'playwright', 'supplemental');
const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-');
const FINAL_OUTPUT_DIR = join(OUTPUT_ROOT, RUN_ID);
const OUTPUT_DIR = join(OUTPUT_ROOT, `.staging-${RUN_ID}`);

const stagingRelativePath = relative(OUTPUT_ROOT, OUTPUT_DIR);
if (isAbsolute(stagingRelativePath) || stagingRelativePath.startsWith('..')) {
  throw new Error('Playwright output staging directory escaped output/playwright.');
}
mkdirSync(OUTPUT_DIR, { recursive: true });

function evidencePath(filePath) {
  return relative(OUTPUT_DIR, filePath).split(sep).join('/');
}

async function elementWithData(page, selector, attribute, value) {
  for (const candidate of await page.$$(selector)) {
    if (await candidate.getAttribute(attribute) === value) return candidate;
  }
  return null;
}

function requireAudit(condition, message) {
  if (!condition) throw new Error(message);
}

async function runAudit() {
  const browser = await launchBrowser(chromium, { headless: true });
  const report = {
    schemaVersion: 1,
    runId: RUN_ID,
    timestamp: new Date().toISOString(),
    routes: [],
    landingAnimations: [],
    gameFlow: null,
    matchReplayFlow: null,
    eightPlayerFlow: null,
    performance: { sampleCount: 0, warnings: [], metrics: [] },
    summary: { passed: 0, warnings: 0, errors: 0 }
  };

  const routesToTest = [
    { path: '/', name: 'landing', category: 'public' },
    { path: '/docs', name: 'docs', category: 'public' },
    { path: '/docs/getting-started', name: 'docs-getting-started', category: 'public' },
    { path: '/docs/unknown-page', name: 'docs-not-found', category: 'public' },
    { path: '/totally-unknown', name: 'global-not-found', category: 'public' },
    { path: '/app', name: 'app-home', category: 'client' },
    { path: '/app/onboarding', name: 'onboarding', category: 'client' },
    { path: '/app/play', name: 'play', category: 'gameplay' },
    { path: '/app/collections', name: 'collections', category: 'client' },
    { path: '/app/collections/unknown', name: 'collection-not-found', category: 'client' },
    { path: '/app/workshop', name: 'workshop', category: 'client' },
    { path: '/app/lobby', name: 'lobby', category: 'gameplay' },
    { path: '/app/lobby?mode=server&identity=alice&opponent=bob', name: 'lobby-server', category: 'gameplay' },
    { path: '/app/match', name: 'match', category: 'gameplay' },
    { path: '/app/result/unknown', name: 'result-not-found', category: 'gameplay' },
    { path: '/app/replays', name: 'replays', category: 'replays' },
    { path: '/app/replays/unknown', name: 'replay-not-found', category: 'replays' },
    { path: '/app/profile', name: 'profile', category: 'client' },
    { path: '/app/settings', name: 'settings', category: 'client' }
  ];

  const viewports = [
    { width: 1440, height: 900, name: 'desktop', touch: false },
    { width: 1024, height: 768, name: 'tablet-landscape', touch: false },
    { width: 800, height: 700, name: 'compact-desktop', touch: false },
    { width: 768, height: 1024, name: 'tablet-portrait', touch: true },
    { width: 390, height: 844, name: 'mobile', touch: true },
    { width: 1280, height: 900, name: 'desktop-standard', touch: false },
    { width: 375, height: 812, name: 'phone-narrow', touch: true }
  ];
  const motionModes = [
    { name: 'normal', reducedMotion: null },
    { name: 'reduced-motion', reducedMotion: 'reduce' }
  ];

  if (!MATCH_REPLAY_ONLY) for (const vp of viewports) {
    for (const motion of motionModes) {
      console.log(`AUDIT_BATCH ${vp.name} ${motion.name}`);
      for (const r of routesToTest) {
        const caseDirectory = join(OUTPUT_DIR, 'screens', r.category, r.name, vp.name, motion.name);
        mkdirSync(caseDirectory, { recursive: true });
        const screenshotPath = join(caseDirectory, 'screenshot.png');
        const screenshot = evidencePath(screenshotPath);
        const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
        if (motion.reducedMotion) await page.emulateMedia({ reducedMotion: motion.reducedMotion });
      await page.addInitScript(() => {
        const metrics = { cls: 0, fcp: null, lcp: null };
        globalThis.__tftPerformance = metrics;
        if (typeof PerformanceObserver === 'undefined') return;
        try {
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              if (entry.entryType === 'layout-shift' && !entry.hadRecentInput) metrics.cls += entry.value;
              if (entry.entryType === 'largest-contentful-paint') metrics.lcp = entry.startTime;
            }
          }).observe({ type: 'layout-shift', buffered: true });
          new PerformanceObserver((list) => {
            const entry = list.getEntries().find((candidate) => candidate.name === 'first-contentful-paint');
            if (entry) metrics.fcp = entry.startTime;
          }).observe({ type: 'paint', buffered: true });
          new PerformanceObserver((list) => {
            const entries = list.getEntries();
            const latest = entries[entries.length - 1];
            if (latest) metrics.lcp = latest.startTime;
          }).observe({ type: 'largest-contentful-paint', buffered: true });
        } catch {
          // Unsupported observers leave the metric null instead of failing the UI audit.
        }
      });
      const consoleErrors = [];
      const pageErrors = [];
      const networkFailures = [];

      page.on('console', msg => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });

      page.on('pageerror', error => pageErrors.push(error.message));

      page.on('requestfailed', req => {
        networkFailures.push(`${req.method()} ${req.url()} (${req.failure()?.errorText})`);
      });

      let status = 'PASS';
      let hasOverflow = false;
      let smallTargets = [];
      let screenshotCaptured = false;

      try {
        await page.goto(`${BASE_URL}${r.path}`, { waitUntil: 'networkidle', timeout: 15000 });
        await page.waitForTimeout(600); // allow client-side hydration / WASM init

      const layout = await page.evaluate(() => {
          const docEl = document.documentElement;
          const body = document.body;
          // Opponent cards keep their minimum readable width and form a swipe rail on phones.
          const allowedHorizontalScroll = ['.shop-row', '.bench-row', '.replay-controls', '.foes-panel'];
          const allowedVerticalScroll = ['.match-outlet .arena'];
          const clientBody = document.querySelector('.client-root .client-body');
          const clientScrollAudit = (() => {
            if (!clientBody || !window.matchMedia('(max-width: 640px)').matches) return null;

            const dock = document.querySelector('.client-root .client-sidebar');
            if (!dock) return { intentional: true, ok: false, reason: 'mobile navigation dock missing' };

            const previousScrollTop = clientBody.scrollTop;
            const bodyRect = clientBody.getBoundingClientRect();
            const dockRect = dock.getBoundingClientRect();
            clientBody.scrollTop = clientBody.scrollHeight;

            const contentRect = clientBody.querySelector('.client-content')?.getBoundingClientRect();
            const focusableSelector = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
            const lastFocusable = Array.from(clientBody.querySelectorAll(focusableSelector))
              .filter((element) => !element.closest('[hidden], [aria-hidden="true"]'))
              .filter((element) => !element.closest('details:not([open])'))
              .filter((element) => {
                const rect = element.getBoundingClientRect();
                const style = getComputedStyle(element);
                return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden';
              })
              .at(-1);
            const lastFocusableRect = lastFocusable?.getBoundingClientRect();
            const maxScrollTop = Math.max(0, clientBody.scrollHeight - clientBody.clientHeight);
            const reachedScrollEnd = Math.abs(clientBody.scrollTop - maxScrollTop) <= 1;
            const dockSeparated = dockRect.top >= bodyRect.bottom - 1;
            const contentEndReachable = !contentRect || (contentRect.bottom <= bodyRect.bottom + 1 && contentRect.bottom >= bodyRect.top - 1);
            const lastFocusableReachable = !lastFocusableRect || (lastFocusableRect.bottom <= bodyRect.bottom + 1 && lastFocusableRect.top >= bodyRect.top - 1);

            clientBody.scrollTop = previousScrollTop;

            return {
              intentional: true,
              ok: reachedScrollEnd && dockSeparated && contentEndReachable && lastFocusableReachable,
              reachedScrollEnd,
              dockSeparated,
              contentEndReachable,
              lastFocusableReachable,
              maxScrollTop: Math.round(maxScrollTop),
            };
          })();
          const overflowContainers = Array.from(document.querySelectorAll('*'))
            .filter((element) => {
              const style = getComputedStyle(element);
              return element.clientWidth > 0
                && element.scrollWidth > element.clientWidth + 1
                && (style.overflowX === 'auto' || style.overflowX === 'scroll')
                && !allowedHorizontalScroll.some((selector) => element.matches(selector));
            })
            .map((element) => `${element.tagName.toLowerCase()}.${String(element.className).slice(0, 36)}`)
            .slice(0, 10);
          const verticalOverflowContainers = Array.from(document.querySelectorAll('*'))
            .filter((element) => {
              const style = getComputedStyle(element);
              return element.clientHeight > 0
                && element.scrollHeight > element.clientHeight + 1
                && element !== docEl
                && element !== body
                && (style.overflowY === 'auto' || style.overflowY === 'scroll')
                && !allowedVerticalScroll.some((selector) => element.matches(selector))
                && !(clientScrollAudit?.intentional && element === clientBody);
            })
            .map((element) => `${element.tagName.toLowerCase()}.${String(element.className).slice(0, 36)}`)
            .slice(0, 10);
          const visibleNavigation = ['.client-nav', '.client-mobile-nav']
            .filter((selector) => {
              const element = document.querySelector(selector);
              return element && getComputedStyle(element).display !== 'none' && element.getClientRects().length > 0;
            });
          const landingHeroCta = document.querySelector('.landing-hero .hero-actions .button-primary');
          const landingHeroCtaRect = landingHeroCta?.getBoundingClientRect();
          const landingStage = document.querySelector('.landing-hero .landing-stage');
          const landingStageRect = landingStage?.getBoundingClientRect();
          const landingPortalOrbit = document.querySelector('.landing-portal-orbit.orbit-a');
          const landingPortalAnimation = landingPortalOrbit
            ? (() => {
              const style = getComputedStyle(landingPortalOrbit);
              return {
                name: style.animationName,
                duration: style.animationDuration,
                playState: style.animationPlayState,
              };
            })()
            : null;
          return {
            hasOverflow: docEl.scrollWidth > docEl.clientWidth + 1 || body.scrollWidth > body.clientWidth + 1,
            rootHeightMismatch: docEl.scrollHeight + 1 < body.scrollHeight,
            overflowContainers,
            verticalOverflowContainers,
            visibleNavigation,
            clientScrollAudit,
            landingHeroCtaWithinFirstViewport: landingHeroCtaRect
              ? landingHeroCtaRect.top >= 0 && landingHeroCtaRect.bottom <= window.innerHeight + 1
              : null,
            landingPortalStageWithinFirstViewport: landingStageRect
              ? landingStageRect.bottom > 0 && landingStageRect.top < window.innerHeight * 0.65 && landingStageRect.right > 0 && landingStageRect.left < window.innerWidth
              : null,
            landingPortalAnimation,
          };
        });
        hasOverflow = layout.hasOverflow;

        const performanceMetrics = await page.evaluate(() => {
          const state = globalThis.__tftPerformance ?? { cls: null, fcp: null, lcp: null };
          const navigation = performance.getEntriesByType('navigation')[0];
          const paint = performance.getEntriesByName('first-contentful-paint')[0];
          return {
            cls: typeof state.cls === 'number' ? Number(state.cls.toFixed(4)) : null,
            fcp: typeof state.fcp === 'number' ? Math.round(state.fcp) : paint ? Math.round(paint.startTime) : null,
            lcp: typeof state.lcp === 'number' ? Math.round(state.lcp) : null,
            ttfb: navigation ? Math.round(navigation.responseStart) : null,
          };
        });
        const performanceWarnings = [];
        if (performanceMetrics.cls !== null && performanceMetrics.cls > 0.25) performanceWarnings.push(`CLS ${performanceMetrics.cls} > 0.25`);
        if (performanceMetrics.fcp !== null && performanceMetrics.fcp > 3000) performanceWarnings.push(`FCP ${performanceMetrics.fcp}ms > 3000ms`);
        if (performanceMetrics.lcp !== null && performanceMetrics.lcp > 4000) performanceWarnings.push(`LCP ${performanceMetrics.lcp}ms > 4000ms`);
        report.performance.sampleCount += 1;
        report.performance.metrics.push({ route: r.path, viewport: `${vp.name}/${motion.name}`, ...performanceMetrics });
        for (const warning of performanceWarnings) {
          report.performance.warnings.push({ route: r.path, viewport: vp.name, warning });
          report.summary.warnings += 1;
        }

        // Check small touch targets on mobile
        if (vp.touch) {
          smallTargets = await page.evaluate(() => {
            const interactives = Array.from(document.querySelectorAll('button, a, input, select, [role="button"], [role="tab"], .interactive'));
            const violations = [];
            for (const el of interactives) {
              const rect = el.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) {
                // Product interaction contracts require a real 44px touch target.
                if (rect.width < 44 || rect.height < 44) {
                  const tag = el.tagName.toLowerCase();
                  const text = (el.textContent || '').trim().slice(0, 30);
                  const cls = el.className || '';
                  violations.push(`${tag}.${cls.slice(0, 30)} ("${text}"): ${Math.round(rect.width)}x${Math.round(rect.height)}px`);
                }
              }
            }
            return violations.slice(0, 10);
          });
        }

        await page.screenshot({ path: screenshotPath, fullPage: false });
        screenshotCaptured = true;

        const isClientRoute = r.path.startsWith('/app');
        // The match surface intentionally replaces the library shell with its
        // own tactical top bar and exit affordance.
        const expectsClientNavigation = isClientRoute && r.path !== '/app/match';
        const navigationIssue = expectsClientNavigation && layout.visibleNavigation.length !== 1;
        const landingAnimationProblems = [];
        if (r.path === '/') {
          const animation = layout.landingPortalAnimation;
          if (!animation || animation.name === 'none' || Number.parseFloat(animation.duration) <= 0 || animation.playState !== 'running') {
            landingAnimationProblems.push('landing portal decorative animation is not running');
          }
          const previousMotion = report.landingAnimations.find((sample) => sample.viewport === vp.name && sample.motion !== motion.name);
          if (previousMotion && (
            previousMotion.animation?.name !== animation?.name
            || previousMotion.animation?.duration !== animation?.duration
            || previousMotion.animation?.playState !== animation?.playState
          )) {
            landingAnimationProblems.push(`landing portal animation differs between ${previousMotion.motion} and ${motion.name}`);
          }
          report.landingAnimations.push({
            viewport: vp.name,
            motion: motion.name,
            prefersReducedMotion: motion.reducedMotion === 'reduce',
            animation,
          });
        }
        const layoutProblems = [
          ...(layout.hasOverflow ? ['root horizontal overflow'] : []),
          ...(layout.rootHeightMismatch ? ['body content is clipped by html height'] : []),
          ...(layout.overflowContainers.length > 0 ? [`unexpected nested horizontal scroll: ${layout.overflowContainers.join(', ')}`] : []),
          ...(layout.verticalOverflowContainers.length > 0 ? [`unexpected nested vertical scroll: ${layout.verticalOverflowContainers.join(', ')}`] : []),
          ...(layout.clientScrollAudit && !layout.clientScrollAudit.ok ? ['mobile client scroll does not reach its content end above the navigation dock'] : []),
          ...(r.path === '/' && layout.landingHeroCtaWithinFirstViewport === false ? ['landing primary action is below the first viewport'] : []),
          ...(r.path === '/' && layout.landingPortalStageWithinFirstViewport === false ? ['landing portal artwork starts below the first viewport'] : []),
          ...landingAnimationProblems,
          ...(navigationIssue ? [`expected one client navigation surface, found ${layout.visibleNavigation.length}`] : []),
        ];
        if (consoleErrors.length > 0 || pageErrors.length > 0 || networkFailures.length > 0 || layoutProblems.length > 0 || smallTargets.length > 0) {
          status = 'FAIL';
          report.summary.errors++;
        } else {
          report.summary.passed++;
        }

        report.routes.push({
          screen: r.name,
          category: r.category,
          route: r.path,
          viewport: { id: vp.name, width: vp.width, height: vp.height },
          motion: { id: motion.name, prefersReducedMotion: motion.reducedMotion === 'reduce' },
          status,
          hasOverflow,
          clientScrollAudit: layout.clientScrollAudit,
          landingHeroCtaWithinFirstViewport: layout.landingHeroCtaWithinFirstViewport,
          landingPortalStageWithinFirstViewport: layout.landingPortalStageWithinFirstViewport,
          landingPortalAnimation: layout.landingPortalAnimation,
          layoutProblems,
          consoleErrors,
          pageErrors,
          networkFailures,
          smallTargetsCount: smallTargets.length,
          smallTargetsSample: smallTargets,
          performance: performanceMetrics,
          performanceWarnings,
          evidence: { screenshot }
        });

      } catch (err) {
        report.summary.errors++;
        report.routes.push({
          screen: r.name,
          category: r.category,
          route: r.path,
          viewport: { id: vp.name, width: vp.width, height: vp.height },
          motion: { id: motion.name, prefersReducedMotion: motion.reducedMotion === 'reduce' },
          status: 'EXCEPTION',
          error: err.message,
          evidence: { screenshot: screenshotCaptured ? screenshot : null }
        });
      } finally {
        await page.close();
        }
      }
    }
  }

  // Next, run a strict local Match Interactive Flow.
  console.log('--- Testing Match Interactive E2E Flow ---');
  const matchPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const matchLogs = { steps: [], warnings: [], errors: [], failedRequests: [] };
  const matchFlowScreenshots = [];
  const matchReplayScreenshots = [];
  async function captureMatchFlowScreenshot(name) {
    const relativePath = `flows/local-match/${name}.png`;
    const screenshotPath = join(OUTPUT_DIR, relativePath);
    mkdirSync(dirname(screenshotPath), { recursive: true });
    await matchPage.screenshot({ path: screenshotPath });
    matchFlowScreenshots.push(relativePath);
  }
  async function captureMatchReplayScreenshot(screen, viewport) {
    const relativePath = `flows/match-end-replay/${screen}/${viewport.id}.png`;
    const screenshotPath = join(OUTPUT_DIR, relativePath);
    mkdirSync(dirname(screenshotPath), { recursive: true });
    await matchPage.screenshot({ path: screenshotPath, fullPage: true });
    matchReplayScreenshots.push({ screen, viewport, path: relativePath });
  }
  async function auditMatchTargets(stage, requiredNames) {
    const targets = await matchPage.evaluate(() => {
      const selectors = [
        ['match-exit', '.match-exit'],
        ['buy', '[data-buy]'],
        ['bench-unit', '.bench-slot[data-id]'],
        ['placement-target', '.board-side.player .hex-cell[data-decision-state="legal-target"] > button.hex-select'],
        ['ready', 'button[data-act="endshop"]'],
      ];
      return selectors.flatMap(([name, selector]) => [...document.querySelectorAll(selector)]
        .filter(element => {
          const style = getComputedStyle(element);
          return element.getClientRects().length > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        })
        .map(element => {
          const rect = element.getBoundingClientRect();
          return { name, width: Math.round(rect.width * 10) / 10, height: Math.round(rect.height * 10) / 10 };
        }));
    });
    const missing = requiredNames.filter(name => !targets.some(target => target.name === name));
    const undersized = targets.filter(target => target.width < 44 || target.height < 44);
    requireAudit(missing.length === 0, `${stage} is missing primary controls: ${missing.join(', ')}`);
    requireAudit(undersized.length === 0, `${stage} has primary controls below 44px: ${JSON.stringify(undersized)}`);
    matchLogs.steps.push({ step: `targets-${stage}`, action: 'Measured visible match controls against the 44px target floor', targets });
    return targets;
  }

  matchPage.on('console', msg => {
    if (msg.type() === 'error') matchLogs.errors.push(msg.text());
    if (msg.type() === 'warning') matchLogs.warnings.push(msg.text());
  });
  matchPage.on('pageerror', error => matchLogs.errors.push(error.message));
  matchPage.on('requestfailed', request => matchLogs.failedRequests.push(`${request.method()} ${request.url()} (${request.failure()?.errorText})`));

  try {
    await matchPage.goto(`${BASE_URL}/app/match`, { waitUntil: 'networkidle', timeout: 15000 });
    await matchPage.waitForSelector('[data-buy]', { timeout: 10000 });
    await matchPage.waitForTimeout(500);
    await captureMatchFlowScreenshot('01-initial-match');
    matchLogs.steps.push({ step: 1, action: 'Loaded /app/match', title: await matchPage.title() });
    await auditMatchTargets('initial-desktop', ['match-exit', 'buy']);

    const initialHudText = await matchPage.$eval('.stage', element => element.textContent.trim());
    requireAudit(initialHudText.length > 0, 'initial HUD is empty');
    requireAudit(await matchPage.$('.phase-action-rail') !== null, 'phase action rail is missing');
    matchLogs.steps.push({ step: 2, action: 'Verified initial HUD and action rail', content: initialHudText });

    const buyButton = await elementWithData(matchPage, '[data-buy]', 'data-buy', '0');
    requireAudit(buyButton !== null, 'shop buy action for slot 0 is missing');
    await buyButton.focus();
    await buyButton.press('Enter');
    await matchPage.waitForTimeout(350);
    await captureMatchFlowScreenshot('02-after-buy');
    matchLogs.steps.push({ step: 3, action: 'Bought unit in shop' });

    const benchSlot = await matchPage.$('.bench-slot:not(.empty)');
    requireAudit(benchSlot !== null, 'bought unit did not reach the bench');
    await benchSlot.focus();
    await benchSlot.press('Enter');
    await matchPage.waitForTimeout(350);
    await captureMatchFlowScreenshot('03-unit-selected');
    matchLogs.steps.push({ step: 4, action: 'Selected unit on bench' });

    const legalTargets = [];
    for (const element of await matchPage.$$('[data-decision-state]')) {
      if (await element.getAttribute('data-decision-state') === 'legal-target') legalTargets.push(element);
    }
    requireAudit(legalTargets.length > 0, 'no legal placement target was rendered');
    matchLogs.steps.push({ step: 5, action: 'Verified legal placement targets', count: legalTargets.length });
    await auditMatchTargets('placement-desktop', ['match-exit', 'buy', 'bench-unit', 'placement-target']);
    await matchPage.setViewportSize({ width: 390, height: 844 });
    await auditMatchTargets('placement-mobile', ['match-exit', 'buy', 'bench-unit', 'placement-target']);
    await matchPage.setViewportSize({ width: 1440, height: 900 });

    const placementButton = await matchPage.$('.board-side.player .hex-cell[data-decision-state="legal-target"] > button.hex-select');
    requireAudit(placementButton !== null, 'legal placement target does not expose a keyboard-operable button');
    await placementButton.focus();
    await placementButton.press('Enter');
    await matchPage.waitForTimeout(350);
    await captureMatchFlowScreenshot('04-after-placement');
    matchLogs.steps.push({ step: 6, action: 'Placed unit on tactical hex board' });

    const shopDecision = await matchPage.$eval('.shop-dock', element => element.getAttribute('data-shop-decision'));
    requireAudit(shopDecision === 'ready', `shop decision after placement was ${shopDecision ?? 'missing'}, expected ready`);
    matchLogs.steps.push({ step: 7, action: 'Verified shop CTA state update', decision: shopDecision });

    const readyButton = await elementWithData(matchPage, '[data-act]', 'data-act', 'endshop');
    requireAudit(readyButton !== null, 'ready/end-shop action is missing');
    await auditMatchTargets('ready-desktop', ['match-exit', 'buy', 'ready']);
    await matchPage.setViewportSize({ width: 390, height: 844 });
    await auditMatchTargets('ready-mobile', ['match-exit', 'buy', 'ready']);
    await matchPage.setViewportSize({ width: 1440, height: 900 });
    await readyButton.focus();
    await readyButton.press('Enter');
    await matchPage.waitForTimeout(1000);
    await captureMatchFlowScreenshot('05-combat-started');

    let combatPhase = '';
    for (let attempt = 0; attempt < 12; attempt += 1) {
      combatPhase = await matchPage.$eval('.stage', element => element.getAttribute('data-combat-phase') ?? '');
      if (combatPhase === 'combat') break;
      await matchPage.waitForTimeout(250);
    }
    requireAudit(combatPhase === 'combat', `match did not enter combat phase (actual: ${combatPhase || 'missing'})`);
    matchLogs.steps.push({ step: 8, action: 'Confirmed round and entered combat' });
    matchLogs.steps.push({ step: 9, action: 'Verified combat presentation active', text: await matchPage.$eval('.phase-action-rail', element => element.textContent.trim()) });

    await matchPage.waitForTimeout(2500);
    await captureMatchFlowScreenshot('06-combat-progress');
    const combatState = await matchPage.evaluate(() => {
      const smallTargets = [];
      for (const element of document.querySelectorAll('button, a, input, select, [role="button"], [role="tab"]')) {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && (rect.width < 44 || rect.height < 44)) {
          smallTargets.push(`${element.tagName.toLowerCase()}: ${Math.round(rect.width)}x${Math.round(rect.height)}`);
        }
      }
      return {
        combatEvents: document.querySelectorAll('.combat-log-entry').length,
        rail: document.querySelector('.phase-action-rail')?.textContent?.trim() ?? '',
        rootOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        smallTargets,
      };
    });
    requireAudit(combatState.combatEvents > 0, 'combat entered without visible combat log events');
    requireAudit(!combatState.rootOverflow, 'match created horizontal page overflow');
    requireAudit(combatState.smallTargets.length === 0, `match has sub-44px targets: ${combatState.smallTargets.join(', ')}`);
    matchLogs.steps.push({ step: 10, action: 'Verified combat events recorded and log rendered', count: combatState.combatEvents, rail: combatState.rail });

    // Continue the deterministic local duel through the engine's real MatchEnd.
    let completedRounds = 1;
    let phase = await matchPage.$eval('.stage', element => element.getAttribute('data-combat-phase') ?? '');
    for (let attempt = 0; attempt < 12 && phase !== 'match_end'; attempt += 1) {
      await matchPage.waitForFunction(() => {
        const current = document.querySelector('.stage')?.getAttribute('data-combat-phase');
        return current === 'shop' || current === 'match_end' || document.querySelector('[data-result-panel]') !== null;
      }, null, { timeout: 60000 });
      phase = await matchPage.$eval('.stage', element => element.getAttribute('data-combat-phase') ?? '');
      if (phase === 'match_end' || await matchPage.$('[data-result-panel]')) {
        phase = 'match_end';
        break;
      }
      requireAudit(phase === 'shop', `unexpected phase before next round: ${phase || 'missing'}`);
      const nextReady = await elementWithData(matchPage, '[data-act]', 'data-act', 'endshop');
      requireAudit(nextReady !== null && !(await nextReady.isDisabled()), 'next-round Ready action is missing or disabled');
      await nextReady.click();
      await matchPage.waitForFunction(() => {
        const current = document.querySelector('.stage')?.getAttribute('data-combat-phase');
        return current === 'combat' || current === 'match_end' || document.querySelector('[data-result-panel]') !== null;
      }, null, { timeout: 15000 });
      if (await matchPage.$('[data-result-panel]')) {
        phase = 'match_end';
        break;
      }
      completedRounds += 1;
    }
    requireAudit(phase === 'match_end' || await matchPage.$('[data-result-panel]') !== null, `local match did not reach MatchEnd after ${completedRounds} rounds (phase: ${phase || 'missing'})`);
    await matchPage.waitForSelector('.match-result-panel[data-result-panel="true"]', { timeout: 10000 });
    const matchEnd = await matchPage.$eval('.match-result-panel[data-result-panel="true"]', element => ({
      result: element.getAttribute('data-result') ?? '',
      title: element.querySelector('h2')?.textContent?.trim() ?? '',
      phase: document.querySelector('.stage')?.getAttribute('data-combat-phase') ?? '',
    }));
    requireAudit(['victory', 'defeat', 'draw'].includes(matchEnd.result), `MatchEnd panel has invalid result: ${matchEnd.result || 'missing'}`);
    await captureMatchReplayScreenshot('match-end', { id: 'desktop', width: 1440, height: 900 });
    matchLogs.steps.push({ step: 11, action: 'Reached the engine MatchEnd and rendered its result panel', rounds: completedRounds, ...matchEnd });

    const resultButton = await matchPage.$('.match-result-panel button.button-secondary');
    requireAudit(resultButton !== null, 'MatchEnd result action is missing');
    await resultButton.click();
    await matchPage.waitForURL(/\/app\/result\/[^/]+$/);
    await matchPage.waitForSelector('.result-screen[data-result-state="ready"]', { timeout: 15000 });
    const resultRoute = new URL(matchPage.url()).pathname;
    const resultState = await matchPage.$eval('.result-screen[data-result-state="ready"]', element => ({
      matchId: element.getAttribute('data-match-id') ?? '',
      replayId: element.getAttribute('data-replay-id') ?? '',
      winner: element.querySelector('[data-winner]')?.textContent?.trim() ?? '',
      replayValidated: element.querySelector('[data-replay-validated]')?.getAttribute('data-replay-validated') ?? '',
    }));
    const matchId = resultState.matchId;
    requireAudit(Boolean(matchId) && resultState.replayId === matchId, 'result route did not resolve the actual completed match and its replay');
    requireAudit(resultRoute === `/app/result/${encodeURIComponent(matchId)}`, `result route mismatch: ${resultRoute}`);
    await captureMatchReplayScreenshot('result', { id: 'desktop', width: 1440, height: 900 });
    matchLogs.steps.push({ step: 12, action: 'Opened the ready result route from MatchEnd', route: resultRoute, ...resultState });

    await matchPage.locator('[data-result-review]').click();
    await matchPage.waitForURL(/\/app\/replays\/[^/]+$/);
    await matchPage.waitForSelector('.replay-detail-screen[data-replay-state="ready"][data-payload-resolved="true"]', { timeout: 15000 });
    const replayRoute = new URL(matchPage.url()).pathname;
    const replayState = await matchPage.$eval('.replay-detail-screen[data-replay-state="ready"]', element => ({
      replayId: element.getAttribute('data-replay-id') ?? '',
      result: element.querySelector('.tag')?.textContent?.trim() ?? '',
      title: element.querySelector('h2')?.textContent?.trim() ?? '',
      payloadResolved: element.getAttribute('data-payload-resolved') === 'true',
    }));
    requireAudit(replayRoute === `/app/replays/${encodeURIComponent(matchId)}`, `replay route mismatch: ${replayRoute}`);
    requireAudit(replayState.replayId === matchId && replayState.payloadResolved, 'replay detail did not resolve the exact completed match payload');
    await captureMatchReplayScreenshot('replay-detail', { id: 'desktop', width: 1440, height: 900 });
    matchLogs.steps.push({ step: 13, action: 'Opened the ready replay detail from the result route', route: replayRoute, ...replayState });

    await matchPage.setViewportSize({ width: 390, height: 844 });
    await matchPage.goto(`${BASE_URL}${resultRoute}`, { waitUntil: 'networkidle', timeout: 15000 });
    await matchPage.waitForSelector('.result-screen[data-result-state="ready"]', { timeout: 15000 });
    requireAudit(await matchPage.$eval('.result-screen[data-result-state="ready"]', element => element.getAttribute('data-match-id')) === matchId, 'mobile result route did not retain the completed match');
    await captureMatchReplayScreenshot('result', { id: 'mobile', width: 390, height: 844 });
    await matchPage.locator('[data-result-review]').click();
    await matchPage.waitForURL(/\/app\/replays\/[^/]+$/);
    await matchPage.waitForSelector('.replay-detail-screen[data-replay-state="ready"][data-payload-resolved="true"]', { timeout: 15000 });
    requireAudit(await matchPage.$eval('.replay-detail-screen[data-replay-state="ready"]', element => element.getAttribute('data-replay-id')) === matchId, 'mobile replay detail did not retain the completed match');
    await captureMatchReplayScreenshot('replay-detail', { id: 'mobile', width: 390, height: 844 });
    const mobileLayout = await matchPage.evaluate(() => ({
      route: location.pathname,
      viewport: { width: innerWidth, height: innerHeight },
      rootOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      state: document.querySelector('[data-replay-state]')?.getAttribute('data-replay-state') ?? '',
    }));
    requireAudit(!mobileLayout.rootOverflow, 'mobile replay detail has horizontal page overflow');
    matchLogs.steps.push({ step: 14, action: 'Captured ready result and replay detail at 390px mobile width', ...mobileLayout });
    requireAudit(matchLogs.errors.length === 0, `local result/replay browser errors: ${matchLogs.errors.join('; ')}`);
    requireAudit(matchLogs.failedRequests.length === 0, `local result/replay failed requests: ${matchLogs.failedRequests.join('; ')}`);

    report.gameFlow = { success: true, logs: matchLogs, screenshots: matchFlowScreenshots };
    report.matchReplayFlow = {
      success: true,
      matchId,
      matchEnd,
      completedRounds,
      resultRoute,
      result: resultState,
      replayRoute,
      replay: replayState,
      screenshots: matchReplayScreenshots,
      warnings: matchLogs.warnings,
      errors: matchLogs.errors,
      failedRequests: matchLogs.failedRequests,
    };
  } catch (err) {
    report.summary.errors++;
    matchLogs.errors.push(err.message);
    report.gameFlow = { success: false, error: err.message, logs: matchLogs, screenshots: matchFlowScreenshots };
    report.matchReplayFlow = {
      success: false,
      error: err.message,
      screenshots: matchReplayScreenshots,
      warnings: matchLogs.warnings,
      errors: matchLogs.errors,
      failedRequests: matchLogs.failedRequests,
    };
  } finally {
    await matchPage.close();
  }

  // Capture and exercise the newly shipped local eight-seat Arena.
  if (!MATCH_REPLAY_ONLY) {
  console.log('--- Capturing Eight-Seat Arena Flow ---');
  const eightPlayerPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const eightPlayerLogs = { steps: [], errors: [] };
  const eightPlayerScreenshots = [];
  async function captureEightPlayerScreenshot(name) {
    const relativePath = `flows/eight-player-local/${name}.png`;
    const screenshotPath = join(OUTPUT_DIR, relativePath);
    mkdirSync(dirname(screenshotPath), { recursive: true });
    await eightPlayerPage.screenshot({ path: screenshotPath });
    eightPlayerScreenshots.push(relativePath);
  }

  eightPlayerPage.on('console', msg => {
    if (msg.type() === 'error') eightPlayerLogs.errors.push(msg.text());
  });
  eightPlayerPage.on('pageerror', error => eightPlayerLogs.errors.push(error.message));

  try {
    await eightPlayerPage.goto(`${BASE_URL}/app/lobby`, { waitUntil: 'networkidle', timeout: 15000 });
    await eightPlayerPage.waitForSelector('#lobby-format', { timeout: 10000 });
    await eightPlayerPage.selectOption('#lobby-format', 'eight_player');
    await eightPlayerPage.click('#start-local-match');
    await eightPlayerPage.waitForSelector('.foes-panel.eight-player .foe-card', { timeout: 15000 });
    await eightPlayerPage.waitForTimeout(400);
    const seatCount = await eightPlayerPage.$$('.foes-panel.eight-player .foe-card');
    requireAudit(seatCount.length === 8, `eight-seat Arena rendered ${seatCount.length} players`);
    await captureEightPlayerScreenshot('01-eight-seat-lobby');
    eightPlayerLogs.steps.push({ step: 1, action: 'Started a local eight-seat Arena', seats: seatCount.length });

    const buyButtons = await eightPlayerPage.$$('[data-buy]');
    let buyButton = null;
    for (const candidate of buyButtons) {
      if (!(await candidate.isDisabled())) {
        buyButton = candidate;
        break;
      }
    }
    requireAudit(buyButton !== null, 'eight-seat match has no available shop purchase');
    await buyButton.click();
    await eightPlayerPage.waitForTimeout(350);
    const benchSlot = await eightPlayerPage.$('.bench-slot:not(.empty)');
    requireAudit(benchSlot !== null, 'eight-seat purchase did not reach the bench');
    await benchSlot.click();
    const legalTargets = [];
    for (const element of await eightPlayerPage.$$('[data-decision-state]')) {
      if (await element.getAttribute('data-decision-state') === 'legal-target') legalTargets.push(element);
    }
    requireAudit(legalTargets.length > 0, 'eight-seat board has no legal placement target');
    await legalTargets[0].click();
    await eightPlayerPage.waitForTimeout(350);
    await captureEightPlayerScreenshot('02-eight-seat-planning');

    const readyButton = await elementWithData(eightPlayerPage, '[data-act]', 'data-act', 'endshop');
    requireAudit(readyButton !== null, 'eight-seat ready action is missing');
    await readyButton.click();
    await eightPlayerPage.waitForFunction(
      () => document.querySelector('.stage')?.getAttribute('data-combat-phase') === 'combat',
      null,
      { timeout: 10000 },
    );
    await eightPlayerPage.waitForTimeout(500);
    await captureEightPlayerScreenshot('03-eight-seat-combat');
    const eightPlayerState = await eightPlayerPage.evaluate(() => ({
      opponents: document.querySelectorAll('.foes-panel.eight-player .foe-card').length,
      opponentLabel: document.querySelector('.board-label.enemy')?.textContent?.trim() ?? '',
      rootOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      errors: [],
    }));
    requireAudit(eightPlayerState.opponents === 8, 'eight-seat scoreboard changed its seat count during combat');
    requireAudit(/^Jogador [1-8]$/.test(eightPlayerState.opponentLabel), `scheduled opponent label is invalid: ${eightPlayerState.opponentLabel}`);
    requireAudit(!eightPlayerState.rootOverflow, 'eight-seat match created horizontal page overflow');
    requireAudit(eightPlayerLogs.errors.length === 0, `eight-seat browser errors: ${eightPlayerLogs.errors.join('; ')}`);
    eightPlayerLogs.steps.push({ step: 2, action: 'Bought, placed and readied a unit; deterministic round combat started', opponent: eightPlayerState.opponentLabel });
    await eightPlayerPage.setViewportSize({ width: 390, height: 844 });
    await eightPlayerPage.waitForTimeout(300);
    await captureEightPlayerScreenshot('04-eight-seat-mobile');
    const mobileState = await eightPlayerPage.evaluate(() => ({
      rootOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      scoreboardWidth: document.querySelector('.foes-panel')?.clientWidth ?? 0,
      scoreboardContentWidth: document.querySelector('.foes-panel')?.scrollWidth ?? 0,
      playerCards: document.querySelectorAll('.foes-panel.eight-player .foe-card').length,
      toolbar: (() => {
        const summaryElement = document.querySelector('.combat-summary');
        const summary = summaryElement?.getBoundingClientRect();
        const buttons = [...document.querySelectorAll('.combat-controls button')].filter(button => {
          const rect = button.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
        return {
          summaryOutsideViewport: summary ? summary.left < 0 || summary.right > window.innerWidth : true,
          summaryWidth: summary?.width ?? 0,
          controlsOutside: summary ? buttons.filter(button => {
            const rect = button.getBoundingClientRect();
            return rect.left < summary.left - 1 || rect.right > summary.right + 1;
          }).map(button => button.textContent?.trim() ?? '') : ['missing combat summary'],
          undersizedTargets: buttons.filter(button => {
            const rect = button.getBoundingClientRect();
            return rect.width < 44 || rect.height < 44;
          }).map(button => `${Math.round(button.getBoundingClientRect().width)}x${Math.round(button.getBoundingClientRect().height)}`),
        };
      })(),
    }));
    requireAudit(!mobileState.rootOverflow, 'eight-seat mobile layout created horizontal page overflow');
    requireAudit(mobileState.playerCards === 8, 'eight-seat mobile scoreboard lost player cards');
    requireAudit(!mobileState.toolbar.summaryOutsideViewport, 'mobile combat toolbar is not fully inside the viewport');
    requireAudit(mobileState.toolbar.controlsOutside.length === 0, `mobile combat controls extend outside the toolbar: ${mobileState.toolbar.controlsOutside.join(', ')}`);
    requireAudit(mobileState.toolbar.undersizedTargets.length === 0, `mobile combat controls have sub-44px targets: ${mobileState.toolbar.undersizedTargets.join(', ')}`);
    eightPlayerLogs.steps.push({ step: 3, action: 'Captured 390px mobile combat layout with a horizontally scrollable eight-seat roster', ...mobileState });
    report.eightPlayerFlow = { success: true, logs: eightPlayerLogs, screenshots: eightPlayerScreenshots };
  } catch (err) {
    report.summary.errors++;
    eightPlayerLogs.errors.push(err.message);
    report.eightPlayerFlow = { success: false, error: err.message, logs: eightPlayerLogs, screenshots: eightPlayerScreenshots };
  } finally {
    await eightPlayerPage.close();
  }
  }

  await browser.close();

  const generatedAt = report.timestamp;
  const includedRoutes = MATCH_REPLAY_ONLY ? [] : routesToTest;
  const screens = includedRoutes.map((route) => {
    const cases = report.routes.filter((result) => result.screen === route.name);
    const summary = {
      cases: cases.length,
      passed: cases.filter((result) => result.status === 'PASS').length,
      warnings: cases.reduce((total, result) => total + (result.performanceWarnings?.length ?? 0), 0),
      errors: cases.filter((result) => result.status !== 'PASS').length,
    };
    const recordPath = `screens/${route.category}/${route.name}/record.json`;
    const screenRecord = {
      schemaVersion: 1,
      runId: RUN_ID,
      generatedAt,
      category: route.category,
      screen: { id: route.name, route: route.path },
      summary,
      cases,
    };
    writeFileSync(join(OUTPUT_DIR, recordPath), JSON.stringify(screenRecord, null, 2), 'utf8');
    return { id: route.name, route: route.path, category: route.category, summary, record: recordPath };
  });

  const categoryIds = [...new Set(includedRoutes.map((route) => route.category))];
  const categories = categoryIds.map((id) => {
    const categoryScreens = screens.filter((screen) => screen.category === id);
    const indexPath = `screens/${id}/index.json`;
    writeFileSync(join(OUTPUT_DIR, indexPath), JSON.stringify({
      schemaVersion: 1,
      runId: RUN_ID,
      generatedAt,
      category: id,
      screens: categoryScreens,
    }, null, 2), 'utf8');
    return { id, screenCount: categoryScreens.length, index: indexPath };
  });

  const flowRecordPath = 'flows/local-match/record.json';
  mkdirSync(dirname(join(OUTPUT_DIR, flowRecordPath)), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, flowRecordPath), JSON.stringify({
    schemaVersion: 1,
    runId: RUN_ID,
    generatedAt,
    id: 'local-match',
    category: 'gameplay',
    route: '/app/match',
    ...report.gameFlow,
  }, null, 2), 'utf8');

  let eightPlayerFlowRecordPath = null;
  if (!MATCH_REPLAY_ONLY) {
    eightPlayerFlowRecordPath = 'flows/eight-player-local/record.json';
  mkdirSync(dirname(join(OUTPUT_DIR, eightPlayerFlowRecordPath)), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, eightPlayerFlowRecordPath), JSON.stringify({
    schemaVersion: 1,
    runId: RUN_ID,
    generatedAt,
    id: 'eight-player-local',
    category: 'gameplay',
    route: '/app/lobby → /app/match (Arena · 8 assentos)',
    ...report.eightPlayerFlow,
  }, null, 2), 'utf8');

  }

  const matchReplayFlowRecordPath = 'flows/match-end-replay/record.json';
  mkdirSync(dirname(join(OUTPUT_DIR, matchReplayFlowRecordPath)), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, matchReplayFlowRecordPath), JSON.stringify({
    schemaVersion: 1,
    runId: RUN_ID,
    generatedAt,
    id: 'match-end-replay',
    category: 'gameplay',
    startRoute: '/app/match',
    ...report.matchReplayFlow,
  }, null, 2), 'utf8');

  const flowsPassed = [
    report.gameFlow?.success === true,
    report.matchReplayFlow?.success === true,
    !MATCH_REPLAY_ONLY && report.eightPlayerFlow?.success === true,
  ].filter(Boolean).length;
  const summary = {
    passed: report.summary.passed + flowsPassed,
    routePassed: report.summary.passed,
    flowsPassed,
    warnings: report.summary.warnings,
    errors: report.summary.errors,
  };

  const index = {
    schemaVersion: 1,
    runId: RUN_ID,
    mode: MATCH_REPLAY_ONLY ? 'match-replay-only' : 'full-supplemental-audit',
    generatedAt,
    baseUrl: BASE_URL,
    coverage: {
      screenCount: includedRoutes.length,
      viewportCount: MATCH_REPLAY_ONLY ? 2 : viewports.length,
      viewports: MATCH_REPLAY_ONLY
        ? [{ id: 'desktop', width: 1440, height: 900 }, { id: 'mobile', width: 390, height: 844 }]
        : viewports.map(({ name, width, height }) => ({ id: name, width, height })),
      motionModes: MATCH_REPLAY_ONLY ? [] : motionModes.map(({ name, reducedMotion }) => ({ id: name, prefersReducedMotion: reducedMotion === 'reduce' })),
      caseCount: report.routes.length,
    },
    summary,
    categories,
    screens,
    flows: [
      { id: 'local-match', route: '/app/match', success: report.gameFlow?.success === true, record: flowRecordPath },
      { id: 'match-end-replay', route: '/app/match -> /app/result/:id -> /app/replays/:id', success: report.matchReplayFlow?.success === true, record: matchReplayFlowRecordPath },
      { id: 'eight-player-local', route: '/app/lobby → /app/match', success: MATCH_REPLAY_ONLY ? null : report.eightPlayerFlow?.success === true, record: eightPlayerFlowRecordPath },
    ],
  };
  if (MATCH_REPLAY_ONLY) index.flows = index.flows.filter((flow) => flow.id !== 'eight-player-local');
  writeFileSync(join(OUTPUT_DIR, 'index.json'), JSON.stringify(index, null, 2), 'utf8');

  if (existsSync(FINAL_OUTPUT_DIR)) {
    throw new Error(`Refusing to overwrite an existing Playwright run: ${FINAL_OUTPUT_DIR}`);
  }
  renameSync(OUTPUT_DIR, FINAL_OUTPUT_DIR);
  const indexPath = relative(REPO_ROOT, join(FINAL_OUTPUT_DIR, 'index.json')).split(sep).join('/');
  console.log(JSON.stringify({
    event: 'PLAYWRIGHT_AUDIT_COMPLETE',
    runId: RUN_ID,
    index: indexPath,
    summary,
    gameFlowPassed: report.gameFlow?.success === true,
    matchReplayFlowPassed: report.matchReplayFlow?.success === true,
    eightPlayerFlowPassed: MATCH_REPLAY_ONLY ? null : report.eightPlayerFlow?.success === true,
  }, null, 2));
  if (report.summary.errors > 0 || report.gameFlow?.success !== true || report.matchReplayFlow?.success !== true || (!MATCH_REPLAY_ONLY && report.eightPlayerFlow?.success !== true)) process.exitCode = 1;
}

runAudit().catch(err => {
  const stagingRelativePath = relative(OUTPUT_ROOT, OUTPUT_DIR);
  if (!isAbsolute(stagingRelativePath) && !stagingRelativePath.startsWith('..')) {
    rmSync(OUTPUT_DIR, { recursive: true, force: true });
  }
  console.error('Audit failed with error:', err);
  process.exit(1);
});
