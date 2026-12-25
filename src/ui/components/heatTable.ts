import { buildHeatmap, countStations, heatLevel, type StationDateCount } from "@/domain/heatmap";
import { DOWS, frDateFull, isWeekend, parseISO } from "@/lib/dates";
import { prettyStation } from "@/lib/text";
import { clear, el } from "../dom";

/** Au-delà, le tableau devient un annuaire. */
const ROWS = 40;

/** Les gares croisées avec les 31 jours, d'après le jeu ouvert. */
export class HeatTable {
  readonly element = el("div", { class: "heat" });

  constructor(private readonly onPick: (station: string, date: string) => void) {}

  loading(): void {
    clear(this.element).append(
      el("p", { class: "cal-note", role: "status", text: "Comptage des 31 jours…" }),
    );
  }

  error(message: string): void {
    clear(this.element).append(
      el("p", {
        class: "cal-note",
        role: "alert",
        text: `Les données SNCF ne répondent pas (${message}).`,
      }),
    );
  }

  render(counts: StationDateCount[], dates: string[], heading: string): void {
    const rows = buildHeatmap(counts, dates, ROWS);
    clear(this.element);
    if (!rows.length) {
      this.element.append(
        el("p", {
          class: "cal-note",
          text: "L'export de la SNCF n'annonce aucune place depuis cette gare.",
        }),
      );
      return;
    }
    const total = countStations(counts, dates);
    const table = el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { scope: "col", text: heading }),
          ...dates.map((d) =>
            el(
              "th",
              { scope: "col", class: isWeekend(d) ? "is-weekend" : "", title: frDateFull(d) },
              [
                el("span", { text: DOWS[parseISO(d).getDay()].slice(0, 1) }),
                String(parseISO(d).getDate()),
              ],
            ),
          ),
        ]),
      ]),
      el(
        "tbody",
        {},
        rows.map((row) =>
          el("tr", {}, [
            el("th", { scope: "row", text: prettyStation(row.station) }),
            ...dates.map((d) => {
              const n = row.byDate[d] ?? 0;
              if (!n) return el("td", {});
              const label = `${prettyStation(row.station)}, ${frDateFull(d)}, ${n} train${n > 1 ? "s" : ""}`;
              return el("td", {}, [
                el("button", {
                  type: "button",
                  class: `heat-${heatLevel(n)}`,
                  text: String(n),
                  title: label,
                  "aria-label": label,
                  onclick: () => this.onPick(row.station, d),
                }),
              ]);
            }),
          ]),
        ),
      ),
    ]);
    this.element.append(
      el(
        "div",
        {
          class: "heat-scroll",
          tabindex: "0",
          role: "region",
          "aria-label": "Places par gare et par jour",
        },
        [table],
      ),
      el("p", {
        class: "cal-note",
        text:
          (total > rows.length
            ? `Les ${rows.length} gares les mieux servies, sur ${total}. `
            : "") +
          "Nombre de trains d'après l'export SNCF du matin, qui oublie beaucoup de places. Touchez une case pour vérifier le trajet en direct.",
      }),
    );
  }
}
