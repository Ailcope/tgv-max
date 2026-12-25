/** Tiny typed DOM helpers: a pragmatic alternative to a UI framework. */

export type Child = Node | string | null | undefined;

export interface ElAttrs {
  class?: string;
  /** Sets `textContent`. */
  text?: string | number;
  /** Sets `innerHTML` (use only with trusted content). */
  html?: string;
  [key: string]: unknown;
}

/** Create an element with attributes/handlers and children. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: ElAttrs = {},
  children: Child | Child[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = String(value);
    else if (key === "text") node.textContent = String(value);
    else if (key === "html") node.innerHTML = String(value);
    else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2), value as EventListener);
    } else node.setAttribute(key, String(value));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child == null) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

/** Remove all children of a node and return it. */
export function clear<T extends Element>(node: T): T {
  node.replaceChildren();
  return node;
}

/** A labelled form field: `<label class="f"><span class="f-lab">…</span>control</label>`. */
export function field(label: string, control: Node): HTMLLabelElement {
  return el("label", { class: "f" }, [el("span", { class: "f-lab", text: label }), control]);
}

/** A `<select>` bound to a change handler. */
export function select(
  options: [value: string, label: string][],
  onChange: () => void,
): HTMLSelectElement {
  const sel = el(
    "select",
    { class: "sel" },
    options.map(([value, label]) => el("option", { value, text: label })),
  );
  sel.addEventListener("change", onChange);
  return sel;
}

/** A `<button>` with the given class + click handler. */
export function button(
  label: string,
  className: string,
  onClick: (e: Event) => void,
): HTMLButtonElement {
  return el("button", { type: "button", class: className, text: label, onclick: onClick });
}

const FOCUSABLE = "a[href], button, summary";
const nameOf = (n: Element): string =>
  [n.tagName, n.getAttribute("href"), n.getAttribute("aria-label") ?? n.textContent].join("|");

/**
 * Redessine un bloc sans perdre le lecteur : le focus revient à l'élément
 * équivalent (sinon au bloc lui-même), et ce qui était déplié le reste.
 */
export function redraw(root: HTMLElement, update: () => void): void {
  const active = root.contains(document.activeElement) ? document.activeElement : null;
  const focused = active && nameOf(active);
  const unfolded = new Set(
    [...root.querySelectorAll("details[open] > summary")].map((s) => nameOf(s)),
  );
  update();
  if (unfolded.size) {
    for (const s of root.querySelectorAll("details > summary")) {
      if (unfolded.has(nameOf(s))) (s.parentElement as HTMLDetailsElement).open = true;
    }
  }
  if (!active || root.contains(active)) return;
  const twin = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].find(
    (n) => nameOf(n) === focused,
  );
  (twin ?? root).focus({ preventScroll: true });
}
