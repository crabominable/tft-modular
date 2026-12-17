import { existsSync } from "node:fs";

const WINDOWS_CHROME_PATHS = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
];

export function resolveBrowserExecutable() {
  const candidates = [process.env.TFT_CHROME_PATH, process.env.CHROME_PATH, ...WINDOWS_CHROME_PATHS].filter(Boolean);
  const executablePath = candidates.find((candidate) => existsSync(candidate));
  if (!executablePath) {
    throw new Error(`No supported Chromium executable found. Checked: ${candidates.join(", ")}`);
  }
  return executablePath;
}

export function launchBrowser(chromium, options = {}) {
  return chromium.launch({ executablePath: resolveBrowserExecutable(), ...options });
}
