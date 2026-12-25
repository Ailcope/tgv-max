import { el } from "../dom";

export interface Segmented<T extends string> {
  element: HTMLElement;
  value: T;
}

/** Deux ou trois choix exclusifs, tous visibles : mieux qu'un menu à ouvrir. */
export function segmented<T extends string>(
  label: string,
  options: [value: T, label: string][],
  initial: T,
  onChange: (value: T) => void,
): Segmented<T> {
  let current = initial;
  const buttons = options.map(([value, text]) =>
    el("button", {
      type: "button",
      text,
      "data-value": value,
      onclick: () => {
        if (value === current) return;
        set(value);
        onChange(value);
      },
    }),
  );
  const set = (value: T): void => {
    current = value;
    for (const b of buttons) b.setAttribute("aria-pressed", String(b.dataset.value === value));
  };
  set(initial);
  return {
    element: el("div", { class: "segmented", role: "group", "aria-label": label }, buttons),
    get value() {
      return current;
    },
    set value(v: T) {
      set(v);
    },
  };
}
