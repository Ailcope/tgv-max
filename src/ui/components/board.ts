import { bookingUrl } from "@/domain/booking";
import { transferWaits, type Journey } from "@/domain/connections";
import type { Train } from "@/domain/models";
import { durationMinutes, formatDuration } from "@/domain/time";
import { weakestLeg } from "@/domain/seats";
import { prettyStation } from "@/lib/text";
import { clear, el, redraw, type Child } from "../dom";
import { transferLabel } from "./transferLabel";

/**
 * Le tableau de gare : bleu pour les départs, vert pour les arrivées, comme sur
 * les quais français. Tous les résultats du site s'y affichent.
 */
export interface Board {
  element: HTMLElement;
  /** Remplace les lignes du tableau. */
  rows(...rows: Child[]): void;
  /** Titre et complément (la date, le plus souvent). */
  title(text: string, aside?: string): void;
  /** Phrase sous le tableau : d'où viennent les données. */
  note(...content: Child[]): void;
  /** Départs (bleu) ou arrivées (vert). */
  kind(kind: "departures" | "arrivals"): void;
  /** Vrai pendant une recherche, annoncé aux lecteurs d'écran. */
  busy(on: boolean): void;
}

export function createBoard(): Board {
  const heading = el("h2", { class: "board-title" });
  const aside = el("span", { class: "board-aside" });
  const list = el("ul", { class: "board-rows" });
  const foot = el("p", { class: "board-note" });
  // Ce que dit le lecteur d'écran : le résultat, pas chaque étape de la recherche.
  const live = el("p", { class: "sr-only", role: "status" });
  let running = false;
  let queued = false;
  const announce = (): void => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      const message = list.querySelector(".row-message p")?.textContent;
      const count = list.querySelectorAll(":scope > li:not(.is-pending):not(.row-message)").length;
      const said = running
        ? "Recherche en cours…"
        : (message ?? `${count} résultat${count > 1 ? "s" : ""}.`);
      if (live.textContent !== said) live.textContent = said;
    });
  };
  const element = el("section", { class: "board", tabindex: "-1" }, [
    el("header", { class: "board-head" }, [heading, aside]),
    list,
    foot,
    live,
  ]);
  return {
    element,
    rows: (...rows) => {
      redraw(element, () => {
        clear(list).append(...rows.filter((r): r is Node | string => r != null));
      });
      announce();
    },
    title: (text, more = "") => {
      heading.textContent = text;
      aside.textContent = more;
    },
    note: (...content) => {
      redraw(element, () => {
        clear(foot).append(...content.filter((c): c is Node | string => c != null));
      });
    },
    kind: (kind) => element.classList.toggle("is-arrivals", kind === "arrivals"),
    busy: (on) => {
      running = on;
      element.setAttribute("aria-busy", String(on));
      announce();
    },
  };
}

/** Le train tel qu'un voyageur le nomme : « TGV 2801 », « Train de nuit 5771 ». */
export function trainLabel(t: Train): string {
  const axis = (t.axis || "").toUpperCase();
  const kind = axis.includes("NUIT")
    ? "Train de nuit"
    : axis.includes("OUIGO")
      ? "OUIGO"
      : axis.startsWith("IC")
        ? "Intercités"
        : "TGV";
  return `${kind} ${t.trainNo}`;
}

/** « 10 places », ou « place MAX » quand le nombre n'est pas connu. */
export function seatsText(seats: number | undefined): string {
  if (seats === undefined) return "place MAX";
  if (seats <= 0) return "complet";
  return `${seats} place${seats > 1 ? "s" : ""}`;
}

/** Sous ce seuil, le nombre de places est mis en avant : il faut se décider. */
const FEW_SEATS = 3;

function seatsCell(seats: number | undefined): HTMLElement {
  const few = seats !== undefined && seats > 0 && seats <= FEW_SEATS;
  return el("span", { class: `row-seats${few ? " is-few" : ""}`, text: seatsText(seats) });
}

function timeCell(departure: string, arrival: string, nextDay: boolean): HTMLElement {
  return el("span", { class: "row-time" }, [
    el("b", { text: departure }),
    el("span", {}, [arrival, nextDay ? el("abbr", { title: "le lendemain", text: "+1" }) : null]),
  ]);
}

function bookLink(t: Train, date: string): HTMLElement {
  return el("a", {
    class: "row-book",
    href: bookingUrl(t.origin, t.destination, date),
    target: "_blank",
    rel: "noopener",
    text: "Réserver",
    "aria-label":
      `Réserver ${prettyStation(t.origin)} vers ${prettyStation(t.destination)} ` +
      `de ${t.departure} sur SNCF Connect`,
  });
}

/** Une ligne pour un train direct. `what` remplace le mot « Direct ». */
export function trainRow(t: Train, date: string, what = "Direct"): HTMLElement {
  const nextDay = t.arrival < t.departure;
  return el("li", { class: "row" }, [
    el("div", { class: "row-main" }, [
      timeCell(t.departure, t.arrival, nextDay),
      el("span", { class: "row-what" }, [
        el("b", { text: what }),
        el("small", {
          text: `${formatDuration(durationMinutes(t.departure, t.arrival))}, ${trainLabel(t)}`,
        }),
      ]),
      seatsCell(t.seats),
      bookLink(t, date),
    ]),
  ]);
}

/**
 * Une ligne pour un trajet. Un direct se lit et se réserve d'un coup ; une
 * correspondance se déplie, parce que chaque train s'y réserve séparément.
 */
export function journeyRow(j: Journey, date: string, direct = "Direct"): HTMLElement {
  if (!j.transfers) return trainRow(j.legs[0], date, direct);
  const waits = transferWaits(j);
  const via = j.legs.slice(1).map((l) => prettyStation(l.origin));
  const legs = j.legs.flatMap((t, i) => {
    const row = trainRow(t, date, `${prettyStation(t.origin)} → ${prettyStation(t.destination)}`);
    if (!i) return [row];
    const wait = transferLabel(j.legs[i - 1].destination, t.origin, formatDuration(waits[i - 1]));
    return [
      el("li", { class: `row-wait${wait.changesStation ? " is-walk" : ""}`, text: wait.text }),
      row,
    ];
  });
  return el("li", { class: "row" }, [
    el("details", {}, [
      el("summary", { class: "row-main" }, [
        timeCell(j.departure, j.arrival, j.arrivesNextDay),
        el("span", { class: "row-what" }, [
          el("b", { text: `Via ${via.join(" et ")}` }),
          el("small", {
            text: `${formatDuration(j.totalMinutes)}, ${j.transfers} changement${j.transfers > 1 ? "s" : ""}`,
          }),
        ]),
        seatsCell(weakestLeg(j.legs.map((l) => l.seats))),
        el("span", { class: "row-more", text: "Détail" }),
      ]),
      el("ul", { class: "row-legs" }, legs),
    ]),
  ]);
}

/** Lignes en attente, à la hauteur des vraies : la page ne saute pas. */
export function pendingRows(count = 3): HTMLElement[] {
  return Array.from({ length: count }, () =>
    el("li", { class: "row is-pending", "aria-hidden": "true" }, [
      el("div", { class: "row-main" }, [
        el("span", { class: "row-time" }, [
          el("b", { text: "--:--" }),
          el("span", { text: "--:--" }),
        ]),
        el("span", { class: "row-what" }, [el("b", { text: " " })]),
      ]),
    ]),
  );
}

/** Ligne pleine largeur : absence de résultat, erreur, ou invitation à agir. */
export function messageRow(
  message: string,
  why?: string,
  action?: { label: string; onClick: () => void },
): HTMLElement {
  return el("li", { class: "row row-message" }, [
    el("p", { text: message }),
    why ? el("p", { class: "row-why", text: why }) : null,
    action
      ? el("button", {
          type: "button",
          class: "btn-board",
          text: action.label,
          onclick: action.onClick,
        })
      : null,
  ]);
}
