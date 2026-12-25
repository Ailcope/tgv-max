import type { StationRepository } from "@/data/StationRepository";
import { el, field } from "../dom";
import { StationPicker } from "./StationPicker";

export interface StationPairOptions {
  /** Appelée à chaque changement, quelle qu'en soit la cause. */
  onChange: () => void;
}

const SWAP_ICON =
  '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 4v15m0 0-4-4m4 4 4-4M16 20V5m0 0-4 4m4-4 4 4"/></svg>';

/** Le couple départ / arrivée, avec son bouton d'inversion. */
export class StationPair {
  readonly from: StationPicker;
  readonly to: StationPicker;
  readonly element: HTMLElement;

  constructor(
    stations: StationRepository,
    private readonly opts: StationPairOptions,
  ) {
    this.from = new StationPicker(stations, {
      placeholder: "Gare de départ",
      onSelect: () => opts.onChange(),
    });
    this.to = new StationPicker(stations, {
      placeholder: "Gare d'arrivée",
      onSelect: () => opts.onChange(),
    });
    this.element = el("div", { class: "pair" }, [
      field("Départ", this.from.element),
      field("Arrivée", this.to.element),
      el("button", {
        type: "button",
        class: "swap",
        title: "Inverser le départ et l'arrivée",
        "aria-label": "Inverser le départ et l'arrivée",
        html: SWAP_ICON,
        onclick: () => this.swap(),
      }),
    ]);
  }

  get fromValue(): string | null {
    return this.from.value;
  }

  get toValue(): string | null {
    return this.to.value;
  }

  /** Renseigne le couple sans prévenir personne (chargement d'un lien). */
  set(from?: string, to?: string): void {
    if (from) this.from.set(from);
    if (to) this.to.set(to);
  }

  /**
   * Échange les deux gares. Le passage par `clear()` compte : `set()` ne fait
   * rien pour une valeur vide, et l'ancienne gare resterait affichée.
   */
  swap(): void {
    const a = this.from.value;
    const b = this.to.value;
    this.from.clear();
    this.to.clear();
    if (b) this.from.set(b);
    if (a) this.to.set(a);
    this.opts.onChange();
  }
}
