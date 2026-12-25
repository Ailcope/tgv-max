import type { DaySource } from "@/domain/liveDates";
import { addDays, frDateFull, iso, today } from "@/lib/dates";
import { clear, el } from "../dom";

/** Ce qu'on sait d'une journée ; absent tant qu'elle n'a pas été vérifiée. */
export interface DayMark {
  trains: number;
  source: DaySource;
  /** L'export de la SNCF annonce-t-il des trains directs ce jour-là ? */
  listed: boolean;
}

const WEEKDAYS = ["lun.", "mar.", "mer.", "jeu.", "ven.", "sam.", "dim."];

/** Les jours réservables : aujourd'hui et les trente suivants. */
export const WINDOW_DAYS = 31;

export const windowDates = (from: Date = today()): string[] =>
  Array.from({ length: WINDOW_DAYS }, (_, i) => iso(addDays(from, i)));

/**
 * Les 31 jours réservables, une case par jour, avec le nombre de trains directs
 * qui ont une place MAX. Les cases se remplissent à mesure des vérifications.
 */
export class WindowCalendar {
  readonly element = el("div", { class: "cal" });
  private readonly cells = new Map<string, HTMLButtonElement>();

  constructor(private readonly onPick: (date: string) => void) {
    this.reset();
  }

  /** Remet toutes les cases en attente d'une vérification. */
  reset(): void {
    const start = today();
    const lead = (start.getDay() + 6) % 7; // la semaine commence le lundi
    this.cells.clear();
    const grid = el("div", { class: "cal-grid" }, [
      ...WEEKDAYS.map((d) => el("span", { class: "cal-dow", text: d })),
      ...Array.from({ length: lead }, () => el("span", {})),
    ]);
    windowDates(start).forEach((date, i) => {
      const d = addDays(start, i);
      // Le mois ne s'écrit qu'au premier jour affiché et au premier du mois.
      const withMonth = i === 0 || d.getDate() === 1;
      const cell = el(
        "button",
        {
          type: "button",
          class: "day is-pending",
          onclick: () => this.onPick(date),
        },
        [
          el("span", {
            class: withMonth ? "day-num has-month" : "day-num",
            text: withMonth
              ? `${d.getDate()}/${String(d.getMonth() + 1).padStart(2, "0")}`
              : String(d.getDate()),
          }),
          el("span", { class: "day-count" }),
        ],
      );
      cell.setAttribute("aria-label", frDateFull(date));
      this.cells.set(date, cell);
      grid.appendChild(cell);
    });
    clear(this.element).appendChild(grid);
  }

  mark(date: string, mark: DayMark): void {
    const cell = this.cells.get(date);
    if (!cell) return;
    cell.classList.remove("is-pending");
    cell.classList.toggle("has-trains", mark.trains > 0);
    cell.classList.toggle("is-open", mark.source === "open");
    const count = cell.querySelector(".day-count");
    // Le « ? » distingue « on ne sait pas » de « aucune place », sans la couleur.
    if (count)
      count.textContent = mark.trains ? String(mark.trains) : mark.source === "open" ? "?" : "";
    const what = mark.trains
      ? `${mark.trains} train${mark.trains > 1 ? "s" : ""} direct${mark.trains > 1 ? "s" : ""}`
      : mark.source === "open"
        ? "places inconnues"
        : mark.listed
          ? "aucune place en train direct"
          : "aucun train direct annoncé";
    const label = `${frDateFull(date)}, ${what}${mark.source === "open" ? ", non vérifié" : ""}`;
    cell.setAttribute("aria-label", label);
    cell.title = label;
  }

  select(date: string): void {
    for (const [d, cell] of this.cells) {
      if (d === date) cell.setAttribute("aria-current", "date");
      else cell.removeAttribute("aria-current");
    }
  }
}
