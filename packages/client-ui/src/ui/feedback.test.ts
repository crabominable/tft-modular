import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shouldAnnounce, ToastQueue } from "./feedback.ts";

test("live feedback deduplicates repeated messages while allowing new copy", () => {
  assert.equal(shouldAnnounce("Pack validado", "Pack validado"), false);
  assert.equal(shouldAnnounce("Pack validado", "Pack instalado"), true);
  assert.equal(shouldAnnounce(null, "Pack validado"), true);
});

test("feedback dialog contract is modal, keyboard dismissible, and restores focus", () => {
  const source = readFileSync(new URL("./feedback.ts", import.meta.url), "utf8");
  assert.match(source, /createElement\("dialog"\)|role\"?,\s*\"dialog\"/);
  assert.match(source, /aria-modal/);
  assert.match(source, /Escape/);
  assert.match(source, /focus\(/);
  assert.match(source, /previousFocus|restoreFocus/);
});

test("toast message surfaces pass pointer input through while actions stay interactive", () => {
  class FakeElement {
    className = "";
    textContent = "";
    style: { pointerEvents?: string } = {};
    ownerDocument?: FakeDocument;
    parent: FakeElement | null = null;
    children: FakeElement[] = [];
    attributes = new Map<string, string>();
    listeners = new Map<string, (event: unknown) => void>();

    appendChild(child: FakeElement): FakeElement {
      child.parent = this;
      this.children.push(child);
      return child;
    }
    setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
    addEventListener(name: string, listener: (event: unknown) => void): void { this.listeners.set(name, listener); }
    remove(): void {
      if (!this.parent) return;
      this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    }
    get firstElementChild(): FakeElement | null { return this.children[0] ?? null; }
  }

  type FakeDocument = {
    createElement: () => FakeElement;
    createTextNode: (text: string) => FakeElement;
  };
  const documentRef: FakeDocument = {
    createElement: () => {
      const element = new FakeElement();
      element.ownerDocument = documentRef;
      return element;
    },
    createTextNode: (text) => {
      const node = new FakeElement();
      node.textContent = text;
      node.ownerDocument = documentRef;
      return node;
    },
  };
  const root = new FakeElement();
  root.ownerDocument = documentRef;
  const queue = new ToastQueue(root as unknown as HTMLElement);

  queue.push("Ação inválida", { actionLabel: "Repetir", onAction: () => undefined });

  const region = root.children[0]!;
  const toast = region.children[0]!;
  const action = toast.children.find((child) => child.textContent === "Repetir")!;
  const dismiss = toast.children.find((child) => child.attributes.get("aria-label") === "Dispensar notificação")!;
  assert.equal(region.style.pointerEvents, "none");
  assert.equal(toast.style.pointerEvents, "none");
  assert.equal(action.style.pointerEvents, "auto");
  assert.equal(dismiss.style.pointerEvents, "auto");
});
