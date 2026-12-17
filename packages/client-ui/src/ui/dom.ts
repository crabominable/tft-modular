/** Small DOM primitives used by UI renderers to keep untrusted mod data textual. */

export function setText<T extends { textContent: string | null }>(element: T, value: unknown): T {
  element.textContent = value == null ? "" : String(value);
  return element;
}

export function makeElement<K extends keyof HTMLElementTagNameMap>(
  documentRef: Document,
  tag: K,
  className?: string,
  text?: unknown,
): HTMLElementTagNameMap[K] {
  const element = documentRef.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) setText(element, text);
  return element;
}

/**
 * Runtime game styling escape hatch. Keep values finite and renderer-owned;
 * public/client surfaces must use classes or data attributes for CSP safety.
 */
export function setStyle(element: HTMLElement, values: Record<string, string>): void {
  for (const [property, value] of Object.entries(values)) element.style.setProperty(property, value);
}

export function append(parent: Node, ...children: Array<Node | null | undefined>): void {
  for (const child of children) if (child != null) parent.appendChild(child);
}

export function isActivationKey(key: string): boolean {
  return key === "Enter" || key === " ";
}

export function safeUrl(value: unknown, base = "http://localhost/"): string | null {
  if (typeof value !== "string" || value.trim() === "" || /\s/.test(value)) return null;
  if (/%(?![0-9a-f]{2})/i.test(value)) return null;

  const isAbsoluteHttpUrl = /^https?:\/\//i.test(value);
  const isRelativeAssetPath =
    (value.startsWith("/") && !value.startsWith("//")) ||
    value.startsWith("./") ||
    value.startsWith("../");
  if (!isAbsoluteHttpUrl && !isRelativeAssetPath) return null;
  if (isRelativeAssetPath && value.includes("\\")) return null;

  try {
    const url = new URL(value, base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export function setSafeUrlAttribute(
  element: { setAttribute: (name: string, value: string) => void },
  attribute: string,
  value: unknown,
  base?: string,
): boolean {
  const url = safeUrl(value, base);
  if (!url) return false;
  element.setAttribute(attribute, url);
  return true;
}

/**
 * Accept only same-origin Blob URLs created from bytes already verified by the
 * pack asset resolver. Generic mod URLs continue to use the stricter safeUrl.
 */
export function safeObjectUrl(value: unknown, base = "http://localhost/"): string | null {
  if (typeof value !== "string" || !/^blob:/i.test(value) || /\s/.test(value)) return null;

  try {
    const objectUrl = new URL(value);
    const sourceUrl = new URL(value.slice("blob:".length));
    const baseUrl = new URL(base);
    if (
      objectUrl.protocol !== "blob:" ||
      (sourceUrl.protocol !== "http:" && sourceUrl.protocol !== "https:") ||
      sourceUrl.origin !== baseUrl.origin ||
      objectUrl.origin !== baseUrl.origin ||
      sourceUrl.pathname === "/" ||
      sourceUrl.search !== "" ||
      sourceUrl.hash !== "" ||
      objectUrl.search !== "" ||
      objectUrl.hash !== "" ||
      sourceUrl.username !== "" ||
      sourceUrl.password !== ""
    ) return null;
    return objectUrl.href;
  } catch {
    return null;
  }
}

export function setSafeObjectUrlAttribute(
  element: { setAttribute: (name: string, value: string) => void },
  attribute: string,
  value: unknown,
  base?: string,
): boolean {
  const url = safeObjectUrl(value, base);
  if (!url) return false;
  element.setAttribute(attribute, url);
  return true;
}

export function restoreFocus(
  root: { querySelectorAll: (selector: string) => Iterable<{ getAttribute: (name: string) => string | null; focus: () => void }> },
  focusKey: string | null,
): void {
  if (!focusKey) return;
  for (const candidate of root.querySelectorAll("[data-focus-key]")) {
    if (candidate.getAttribute("data-focus-key") === focusKey) {
      candidate.focus();
      return;
    }
  }
}

function captureFocus(root: HTMLElement): string | null {
  const active = root.ownerDocument.activeElement;
  if (!active || typeof (active as Element).getAttribute !== "function" || !root.contains(active)) return null;
  return (active as Element).getAttribute("data-focus-key");
}

type ScrollPosition = { top: number; left: number };

function scrollKey(element: HTMLElement, index: number): string {
  return element.dataset?.scrollPreserve ?? element.id ?? `${element.tagName ?? "root"}:${index}`;
}

function captureScroll(root: HTMLElement): Map<string, ScrollPosition> {
  const positions = new Map<string, ScrollPosition>();
  const elements = [root, ...root.querySelectorAll<HTMLElement>("[data-scroll-preserve]")];
  elements.forEach((element, index) => {
    positions.set(scrollKey(element, index), { top: element.scrollTop, left: element.scrollLeft });
  });
  return positions;
}

function restoreScroll(root: HTMLElement, positions: Map<string, ScrollPosition>): void {
  const elements = [root, ...root.querySelectorAll<HTMLElement>("[data-scroll-preserve]")];
  elements.forEach((element, index) => {
    const position = positions.get(scrollKey(element, index));
    if (!position) return;
    element.scrollTop = position.top;
    element.scrollLeft = position.left;
  });
}

export function replaceChildrenPreservingFocus(
  root: HTMLElement,
  build: () => DocumentFragment,
): void {
  const focusKey = captureFocus(root);
  const scrollPositions = captureScroll(root);
  root.replaceChildren(build());
  restoreFocus(root, focusKey);
  restoreScroll(root, scrollPositions);
}
