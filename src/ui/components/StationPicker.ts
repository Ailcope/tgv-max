import type { StationRepository } from "@/data/StationRepository";
import type { Station } from "@/domain/models";
import { recentStations, rememberStation } from "@/lib/recent";
import { prettyStation } from "@/lib/text";
import { clear, el } from "../dom";
import { countryName } from "./countries";

export interface StationPickerOptions {
  placeholder?: string;
  /** Gare de départ, choisie sans déclencher `onSelect`. */
  value?: string;
  onSelect?: (station: Station) => void;
}

let nextId = 0;

/**
 * Champ de recherche de gare, utilisable au clavier et par un lecteur d'écran
 * (motif « combobox »). La recherche est déléguée à {@link StationRepository}.
 */
export class StationPicker {
  readonly element: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly menu: HTMLElement;
  private readonly menuId = `gares-${(nextId += 1)}`;
  private results: Station[] = [];
  /** Les lignes cliquables du menu, intitulés de section exclus. */
  private rows: HTMLElement[] = [];
  private active = -1;
  private selected: Station | null = null;
  /** La gare d'avant la saisie en cours, rendue si l'on renonce. */
  private previous: Station | null = null;

  constructor(
    private readonly repo: StationRepository,
    private readonly opts: StationPickerOptions = {},
  ) {
    this.input = el("input", {
      class: "picker-input",
      type: "text",
      placeholder: opts.placeholder ?? "Gare",
      autocomplete: "off",
      autocapitalize: "off",
      spellcheck: "false",
      role: "combobox",
      "aria-autocomplete": "list",
      "aria-expanded": "false",
      "aria-controls": this.menuId,
    });
    this.menu = el("div", { class: "picker-menu", id: this.menuId, role: "listbox" });
    this.menu.hidden = true;
    this.element = el("div", { class: "picker" }, [this.input, this.menu]);
    this.wire();
    if (opts.value) this.set(opts.value);
  }

  /** Nom brut SNCF de la gare choisie (pour les requêtes), ou `null`. */
  get value(): string | null {
    return this.selected?.name ?? null;
  }

  /** Choisit une gare par son nom, sans déclencher `onSelect` ; inconnue, le champ se vide. */
  set(name: string): void {
    this.selected = this.repo.get(name) ?? null;
    this.previous = this.selected;
    this.input.value = this.selected ? prettyStation(this.selected.name) : "";
  }

  clear(): void {
    this.selected = null;
    this.previous = null;
    this.input.value = "";
  }

  private choose(s: Station): void {
    const changed = this.previous?.name !== s.name;
    this.selected = s;
    this.previous = s;
    this.input.value = prettyStation(s.name);
    this.close();
    rememberStation(s.name);
    if (changed) this.opts.onSelect?.(s);
  }

  private close(): void {
    this.menu.hidden = true;
    this.active = -1;
    this.input.setAttribute("aria-expanded", "false");
    this.input.removeAttribute("aria-activedescendant");
  }

  /**
   * Ce que propose le menu. Champ vide ou gare déjà choisie : les dernières
   * gares d'abord, puis les plus fréquentées. Dès qu'on tape, la recherche.
   */
  private suggest(): void {
    const typed = this.selected ? "" : this.input.value.trim();
    const found = this.repo.search(typed);
    if (typed) {
      this.render(found);
      return;
    }
    const recent = recentStations()
      .map((name) => this.repo.get(name))
      .filter((s): s is Station => Boolean(s));
    this.render(
      found.filter((s) => !recent.some((r) => r.name === s.name)),
      recent,
    );
  }

  private render(list: Station[], recent: Station[] = []): void {
    // Les récentes d'abord : la navigation au clavier suit ce même ordre.
    this.results = [...recent, ...list];
    this.rows = [];
    this.active = -1;
    clear(this.menu);
    if (!this.results.length) {
      this.menu.appendChild(
        el("p", { class: "picker-none", text: "Aucune gare à ce nom dans les données MAX." }),
      );
    }
    if (recent.length) this.heading("Vos dernières gares");
    recent.forEach((s) => this.addRow(s));
    if (recent.length && list.length) this.heading("Toutes les gares");
    list.forEach((s) => this.addRow(s));
    this.menu.hidden = false;
    this.input.setAttribute("aria-expanded", "true");
  }

  private heading(text: string): void {
    this.menu.appendChild(el("div", { class: "picker-head", role: "presentation", text }));
  }

  /** Ajoute une ligne de gare et l'enregistre pour la navigation au clavier. */
  private addRow(s: Station): void {
    const i = this.rows.length;
    const country = countryName(s.country);
    const row = el(
      "div",
      { class: "picker-opt", role: "option", id: `${this.menuId}-${i}`, "aria-selected": "false" },
      [
        el("span", { text: prettyStation(s.name) }),
        country ? el("small", { text: country }) : null,
      ],
    );
    row.addEventListener("mousedown", (e) => {
      e.preventDefault();
      this.choose(s);
      this.input.blur();
    });
    row.addEventListener("mouseenter", () => this.setActive(i));
    this.rows.push(row);
    this.menu.appendChild(row);
  }

  private setActive(i: number): void {
    this.active = i;
    this.rows.forEach((row, j) => row.setAttribute("aria-selected", String(j === i)));
    const row = this.rows[i];
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });
    this.input.setAttribute("aria-activedescendant", row.id);
  }

  /** À la sortie du champ : gare exacte, sinon première proposition, sinon celle d'avant. */
  private commitFree(): void {
    if (this.selected) return;
    const raw = this.input.value.trim();
    const match = raw ? (this.repo.get(raw) ?? this.repo.search(raw)[0]) : undefined;
    if (match) this.choose(match);
    else this.revert();
  }

  /** Renonce à la saisie : l'écran montre toujours les résultats de cette gare-là. */
  private revert(): void {
    this.selected = this.previous;
    this.input.value = this.previous ? prettyStation(this.previous.name) : "";
  }

  private wire(): void {
    this.input.addEventListener("input", () => {
      this.selected = null;
      this.suggest();
    });
    this.input.addEventListener("focus", () => {
      // Tout est sélectionné : taper remplace la gare au lieu de s'y ajouter.
      this.input.select();
      this.suggest();
    });
    this.input.addEventListener("blur", () => {
      this.commitFree();
      this.close();
    });
    this.input.addEventListener("keydown", (e) => {
      if (this.menu.hidden) {
        if (e.key === "ArrowDown") this.suggest();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        this.setActive(Math.max(0, Math.min(this.active + step, this.results.length - 1)));
      } else if (e.key === "Enter") {
        e.preventDefault();
        const s = this.results[this.active];
        if (s) this.choose(s);
        else this.commitFree();
        this.close();
      } else if (e.key === "Escape") {
        this.revert();
        this.close();
      }
    });
  }
}
