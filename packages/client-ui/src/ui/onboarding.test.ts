import test from "node:test";
import assert from "node:assert/strict";
import {
  GameFlowMachine,
  OnboardingController,
  ONBOARDING_STEPS,
  deriveGameState,
  type OnboardingStorage,
} from "./onboarding.ts";

class MemoryStorage implements OnboardingStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

test("derives the explicit game state with loading and errors taking precedence", () => {
  assert.equal(deriveGameState({ phase: "shop" }), "shop");
  assert.equal(deriveGameState({ phase: "combat" }), "combat");
  assert.equal(deriveGameState({ phase: "match_end" }), "result");
  assert.equal(deriveGameState({ phase: "shop", modLoading: true }), "mod-loading");
  assert.equal(deriveGameState({ phase: "combat", error: "falha" }), "error");
  assert.equal(deriveGameState({ phase: null }), "boot");
});

test("transitions mod load failure through retry and fallback, then restarts after result", () => {
  const flow = new GameFlowMachine();
  assert.equal(flow.state, "boot");
  assert.equal(flow.dispatch({ type: "load-start" }), "mod-loading");
  assert.equal(flow.dispatch({ type: "load-failed", message: "rede" }), "error");
  assert.equal(flow.error, "rede");
  assert.equal(flow.dispatch({ type: "retry" }), "mod-loading");
  assert.equal(flow.dispatch({ type: "load-succeeded" }), "shop");
  assert.equal(flow.dispatch({ type: "enter-combat" }), "combat");
  assert.equal(flow.dispatch({ type: "match-ended" }), "result");
  assert.equal(flow.dispatch({ type: "restart" }), "shop");
  assert.equal(flow.error, null);

  assert.equal(flow.dispatch({ type: "load-start" }), "mod-loading");
  assert.equal(flow.dispatch({ type: "load-fallback" }), "shop");
});

test("persists onboarding dismissal, supports reopen, and advances the four actions", () => {
  const storage = new MemoryStorage();
  const first = new OnboardingController(storage);
  assert.equal(first.snapshot().visible, true);
  assert.equal(first.snapshot().current?.id, "buy");

  first.complete("buy");
  first.complete("place");
  assert.equal(first.snapshot().current?.id, "end-shop");
  first.dismiss();
  assert.equal(first.snapshot().visible, false);

  const reopened = new OnboardingController(storage);
  assert.equal(reopened.snapshot().visible, false);
  reopened.reopen();
  assert.equal(reopened.snapshot().visible, true);
  assert.equal(reopened.snapshot().current?.id, "end-shop");
  reopened.complete("end-shop");
  reopened.complete("result");
  assert.equal(reopened.snapshot().completed.length, ONBOARDING_STEPS.length);
  assert.equal(reopened.snapshot().visible, false);
  reopened.reopen();
  assert.equal(reopened.snapshot().current, null);
  assert.equal(reopened.snapshot().visible, true);
});

test("ignores corrupt storage and reset starts a new first session without throwing", () => {
  const storage = new MemoryStorage();
  storage.setItem("tft-modular:onboarding:v1", "not-json");
  const controller = new OnboardingController(storage);
  assert.equal(controller.snapshot().current?.id, "buy");
  controller.complete("buy");
  controller.reset();
  assert.equal(controller.snapshot().current?.id, "buy");
  assert.equal(controller.snapshot().dismissed, false);
});

test("rehydrates only a sequential onboarding prefix", () => {
  const storage = new MemoryStorage();
  storage.setItem("tft-modular:onboarding:v1", JSON.stringify({ version: 1, dismissed: false, completed: ["place", "buy", "result", "end-shop"] }));
  const controller = new OnboardingController(storage);
  assert.deepEqual(controller.snapshot().completed, []);
  assert.equal(controller.snapshot().current?.id, "buy");
});

test("invalid actions and out-of-order completion do not corrupt progress", () => {
  const storage = new MemoryStorage();
  const controller = new OnboardingController(storage);
  controller.complete("result");
  assert.equal(controller.snapshot().completed.length, 0);
  assert.equal(controller.snapshot().current?.id, "buy");
  controller.complete("buy");
  assert.equal(controller.snapshot().completed.length, 1);
});
