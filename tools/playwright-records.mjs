import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_ROOT = resolve(PROJECT_ROOT, 'output', 'playwright', 'supplemental');

function safeSegment(value) {
  const segment = String(value).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!segment) throw new Error(`Invalid Playwright record path segment: ${value}`);
  return segment;
}

export function createPlaywrightRecord({ category, screen, route, scenario, viewport = null }) {
  const startedAt = new Date().toISOString();
  const runId = `${startedAt.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const recordDirectory = resolve(OUTPUT_ROOT, runId, safeSegment(category), safeSegment(screen), safeSegment(scenario));
  const recordRelative = relative(OUTPUT_ROOT, recordDirectory);
  if (recordRelative.startsWith('..') || resolve(OUTPUT_ROOT, recordRelative) !== recordDirectory) {
    throw new Error('Playwright supplemental record path escaped its output root.');
  }

  const recordPath = join(recordDirectory, 'record.json');
  const captures = [];
  let finished = false;
  const writeRecord = (details = {}) => {
    mkdirSync(recordDirectory, { recursive: true });
    writeFileSync(recordPath, JSON.stringify({
      schemaVersion: 1,
      runId,
      startedAt,
      category: safeSegment(category),
      screen: { id: safeSegment(screen), route },
      scenario: safeSegment(scenario),
      viewport,
      captures,
      ...details,
    }, null, 2), 'utf8');
  };

  const onExit = () => {
    if (!finished) {
      try {
        writeRecord({ status: process.exitCode ? 'FAIL' : 'INCOMPLETE', completedAt: new Date().toISOString() });
      } catch {
        // Preserve the original process result if the record cannot be flushed.
      }
    }
  };
  process.on('exit', onExit);
  writeRecord({ status: 'IN_PROGRESS' });

  return {
    runId,
    async screenshot(page, name, { viewport: captureViewport = viewport, fullPage = false } = {}) {
      const viewportId = captureViewport?.id
        ?? (captureViewport?.width && captureViewport?.height ? `${captureViewport.width}x${captureViewport.height}` : 'unspecified');
      const filePath = join(recordDirectory, 'screenshots', safeSegment(viewportId), `${safeSegment(name)}.png`);
      const fileRelative = relative(recordDirectory, filePath);
      if (fileRelative.startsWith('..')) throw new Error('Screenshot path escaped its Playwright record directory.');
      mkdirSync(dirname(filePath), { recursive: true });
      await page.screenshot({ path: filePath, fullPage });
      const projectRelative = relative(PROJECT_ROOT, filePath).split(sep).join('/');
      captures.push({ name: safeSegment(name), viewport: captureViewport, path: projectRelative });
      writeRecord({ status: 'IN_PROGRESS' });
      return projectRelative;
    },
    finish(details = {}) {
      finished = true;
      process.off('exit', onExit);
      writeRecord({ completedAt: new Date().toISOString(), status: 'PASS', ...details });
      return relative(PROJECT_ROOT, recordPath).split(sep).join('/');
    },
  };
}
