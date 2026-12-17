import assert from "node:assert/strict";
import { chromium } from "file:///D:/dev-cache/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs";
import { launchBrowser } from "./playwright-runtime.mjs";

const BASE_URL = "http://127.0.0.1:5173";

async function run() {
  const browser = await launchBrowser(chromium, { headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });

  try {
    await page.goto(`${BASE_URL}/`, { waitUntil: "networkidle" });
    const menuToggle = page.locator(".public-menu-toggle");
    await menuToggle.click();
    assert.equal(await page.locator(".public-mobile-menu").getAttribute("hidden"), null, "public menu did not open");
    assert.equal(await page.locator(".public-menu-close").evaluate((element) => element === document.activeElement), true, "menu did not move focus to close");
    await page.keyboard.press("Escape");
    assert.equal(await menuToggle.getAttribute("aria-expanded"), "false", "Escape did not close public menu");
    assert.equal(await menuToggle.evaluate((element) => element === document.activeElement), true, "focus did not return to public menu toggle");

    const proofCards = page.locator(".landing-proof-card");
    await proofCards.nth(1).click();
    assert.equal(await proofCards.nth(1).getAttribute("aria-selected"), "true", "proof tab did not become selected");
    assert.match(await page.locator(".landing-proof-panel").textContent(), /A mesma coleção/);
    await proofCards.nth(1).focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await proofCards.nth(2).getAttribute("aria-selected"), "true", "proof tab keyboard navigation failed");

    await page.goto(`${BASE_URL}/app`, { waitUntil: "networkidle" });
    const mobileNav = page.locator(".client-mobile-nav");
    assert.equal(await mobileNav.isVisible(), true, "mobile client navigation is hidden");
    const more = page.locator("[data-mobile-more]");
    await more.click();
    assert.equal(await page.locator("#mobile-secondary-nav").getAttribute("hidden"), null, "secondary client navigation did not open");
    assert.equal(await page.locator("#mobile-secondary-nav a").first().evaluate((element) => element === document.activeElement), true, "secondary navigation did not receive focus");
    await page.keyboard.press("Escape");
    assert.equal(await more.getAttribute("aria-expanded"), "false", "Escape did not close secondary client navigation");
    assert.equal(await more.evaluate((element) => element === document.activeElement), true, "focus did not return to More control");
    assert.equal(errors.length, 0, `browser errors: ${errors.join(" | ")}`);
    console.log(JSON.stringify({ menuFocus: true, proofKeyboard: true, clientMoreFocus: true, browserErrors: errors }));
  } finally {
    await page.close();
    await browser.close();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
