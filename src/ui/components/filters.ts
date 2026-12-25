import { el } from "../dom";

/** Un réglage du volet : son champ, et s'il écarte des résultats en ce moment. */
export interface FilterField {
  element: HTMLElement;
  active: () => boolean;
}

export interface Filters {
  element: HTMLElement;
  /** À appeler quand un réglage change : met à jour le compteur du volet. */
  refresh(): void;
}

/**
 * Les réglages secondaires, repliés. Le volet dit combien sont actifs : un filtre
 * oublié qui vide la liste ne doit pas se lire comme une absence de places.
 */
export function createFilters(fields: FilterField[]): Filters {
  const count = el("span", { class: "filters-count" });
  const element = el("details", { class: "filters" }, [
    el("summary", {}, ["Filtres", count]),
    el(
      "div",
      { class: "filters-body" },
      fields.map((f) => f.element),
    ),
  ]);
  const refresh = (): void => {
    const active = fields.filter((f) => f.active()).length;
    count.textContent = active ? String(active) : "";
    count.hidden = !active;
  };
  refresh();
  return { element, refresh };
}
