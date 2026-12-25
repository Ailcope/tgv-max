import { FreePlacesRepository } from "@/data/FreePlacesRepository";
import type { TgvmaxRepository } from "@/data/TgvmaxRepository";
import type { StationRepository } from "@/data/StationRepository";
import { bookingUrl } from "@/domain/booking";
import { heatLevel } from "@/domain/availability";
import { confirmDay } from "@/domain/liveJourneys";
import { trainWithinHours } from "@/domain/hours";
import type { DailyCounts, DaySeats, SeatsByDate, Train } from "@/domain/models";
import { fastestTrain, sortTrains, type TrainSort } from "@/domain/sorting";
import { isAlarming, tensionMessage, tensionOf } from "@/domain/tension";
import { addDays, frDate, frDateLong, iso, MONTHS, parseISO, today } from "@/lib/dates";
import { CALENDAR_LIVE_DAYS } from "@/config";
import { Latest } from "@/lib/latest";
import { isPinned, pinnedTrips, togglePinnedTrip, tripKey } from "@/lib/pinned";
import { prettyStation } from "@/lib/text";
import { hourFields, hourFilter, hoursNote } from "../components/hours";
import { StationPair } from "../components/StationPair";
import { DATASET_WINDOW, empty, errorState, loading, skeleton } from "../components/states";
import { alertBox } from "../components/tension";
import { reserveButton, trainRow } from "../components/trains";
import { button, clear, el, field, select } from "../dom";
import type { View } from "./View";

const WEEKDAYS = ["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"];
const LEGEND: [string, string][] = [
  ["0", "lvl0"],
  ["1 à 2", "lvl1"],
  ["3 à 5", "lvl2"],
  ["6 à 9", "lvl3"],
  ["10 et plus", "lvl4"],
];

/** 30-day availability heatmap for one origin/destination. */
export class CalendarView implements View {
  readonly id = "calendar";
  readonly label = "Calendrier";
  readonly emoji = "📅";
  readonly hint = "30 jours pour un trajet";
  readonly element: HTMLElement;
  onStateChange?: () => void;

  private readonly pair: StationPair;
  private readonly summary = el("div", { class: "summary" });
  private readonly grid = el("div", { class: "cal" });
  private readonly detail = el("div", { class: "detail" });
  /** Places restantes du dernier affichage, vide quand le relais est absent. */
  private seats: SeatsByDate = {};
  /**
   * Trains confirmés en direct, par date : seulement les jours « en direct » où
   * au moins un couple de gares a pu être vérifié. Une date présente ici prend
   * le pas sur le compte de l'open data.
   */
  private live: Record<string, Train[]> = {};
  /** Deux recherches peuvent se croiser : seule la dernière écrit à l'écran. */
  private readonly latest = new Latest();
  private readonly daySortSelect: HTMLSelectElement;
  private readonly minSeatsSelect: HTMLSelectElement;
  private readonly minSeatsField: HTMLElement;
  /** Les trains du jour ouvert, gardés pour refiltrer et réordonner sans requête. */
  private dayTrains: Train[] = [];
  private dayDate = "";
  /** Le jour ouvert est-il vérifié en direct ? */
  private dayLive = false;
  private readonly dayList = el("div", { class: "train-list" });
  private readonly daySub = el("span", { class: "detail-sub" });
  private readonly pins = el("div", { class: "chips pins" });

  constructor(
    private readonly repo: TgvmaxRepository,
    stations: StationRepository,
    private readonly freePlaces?: FreePlacesRepository,
  ) {
    this.pair = new StationPair(stations, {
      fromPlaceholder: "ex. Paris",
      toPlaceholder: "ex. Lyon",
      fromValue: "PARIS (intramuros)",
      toValue: "LYON (intramuros)",
      onChange: () => void this.run(),
    });
    this.daySortSelect = select(
      [
        ["departure", "Par heure de départ"],
        ["duration", "Par durée"],
      ],
      () => this.renderDayList(),
    );
    this.daySortSelect.classList.add("sel-sm");
    this.minSeatsSelect = select(
      [
        ["1", "au moins 1 place"],
        ["2", "au moins 2 places"],
        ["4", "au moins 4 places"],
      ],
      () => this.renderDayList(),
    );
    // Le champ n'a de sens que si le nombre de places est connu : sans relais,
    // il proposerait un filtre qui ne filtre rien.
    this.minSeatsField = field("Voyageurs", this.minSeatsSelect);
    if (!this.freePlaces?.enabled) this.minSeatsField.style.display = "none";

    const controls = el("div", { class: "controls" }, [
      ...this.pair.nodes,
      ...hourFields(),
      this.minSeatsField,
      button("Voir le calendrier", "btn-primary", () => void this.run()),
    ]);
    // La plage horaire est commune à tous les écrans : quand elle change
    // ailleurs, la journée ouverte ici doit suivre.
    hourFilter.subscribe(() => this.renderDayList());
    this.element = el("section", { class: "panel" }, [
      controls,
      this.pins,
      this.summary,
      this.legend(),
      this.grid,
      this.detail,
    ]);
    this.renderPins();
  }

  activate(): void {
    if (!this.grid.hasChildNodes()) void this.run();
  }

  /** Pre-fill from the command palette. */
  preset(origin: string, destination?: string): void {
    this.pair.set(origin, destination);
    void this.run();
  }

  /** Ce qui définit la recherche affichée : le trajet. */
  state(): Record<string, string> {
    return { from: this.pair.fromValue ?? "", to: this.pair.toValue ?? "" };
  }

  restore(params: Record<string, string>): void {
    this.pair.set(params.from, params.to);
    clear(this.grid); // vide la grille : `activate` relancera la recherche
  }

  private async run(): Promise<void> {
    const from = this.pair.fromValue;
    const to = this.pair.toValue;
    this.renderPins(); // l'étoile doit dire l'état du trajet affiché
    clear(this.detail);
    if (!from || !to) {
      this.latest.cancel();
      empty(this.summary, "Choisissez une gare de départ et d'arrivée.");
      clear(this.grid);
      return;
    }
    if (from === to) {
      this.latest.cancel();
      empty(this.summary, "Départ et arrivée identiques.", "Choisissez deux gares différentes.");
      clear(this.grid);
      return;
    }
    const isCurrent = this.latest.begin();
    skeleton(this.grid, "calendar");
    clear(this.summary);
    this.seats = {};
    this.live = {};
    this.onStateChange?.();
    try {
      const counts = await this.repo.dailyCounts(from, to);
      if (!isCurrent()) return; // une recherche plus récente est passée devant
      // La grille s'affiche tout de suite avec le nombre de trains ; les places
      // arrivent après, en second passage. Le calendrier n'attend pas après un
      // service tiers qui peut être lent, ou absent.
      this.renderCalendar(from, to, counts);
      // Le direct est lancé avant les places : il décide de la couleur des
      // trois prochains jours, c'est ce qu'on veut voir en premier.
      const livePromise = this.loadLive(from, to);
      const seats = await this.loadSeats(from, to, counts);
      if (seats && isCurrent()) {
        this.seats = seats;
        this.renderCalendar(from, to, counts);
      }
      const live = await livePromise;
      if (live && isCurrent()) {
        this.live = live;
        this.renderCalendar(from, to, counts);
      }
    } catch (e) {
      if (!isCurrent()) return;
      errorState(this.grid, `Impossible de récupérer les données (${(e as Error).message}).`);
    }
  }

  /**
   * Places restantes sur les journées qui ont au moins un train. Interroger les
   * journées vides ne rapporterait rien et triplerait le nombre d'appels.
   */
  private async loadSeats(
    from: string,
    to: string,
    counts: DailyCounts,
  ): Promise<SeatsByDate | null> {
    if (!this.freePlaces?.enabled) return null;
    const dates = Object.keys(counts).filter((d) => counts[d] > 0);
    if (!dates.length) return null;
    const pair = await this.repo.codePair(from, to).catch(() => null);
    if (!pair) return null;
    return this.freePlaces.range(pair[0], pair[1], dates);
  }

  /**
   * Les trains des jours « en direct », confirmés auprès du MAX Planner. Le jeu
   * ouvert retarde : un jour qu'il dit vide peut avoir des places, et l'inverse.
   * Une date n'est rendue que si au moins un couple de gares a été vérifié ;
   * sinon on garde ce que l'open data en disait.
   */
  private async loadLive(from: string, to: string): Promise<Record<string, Train[]> | null> {
    const relay = this.freePlaces;
    if (!relay?.enabled) return null;
    const dates = Array.from({ length: CALENDAR_LIVE_DAYS }, (_, i) => iso(addDays(today(), i)));
    const out: Record<string, Train[]> = {};
    await Promise.all(
      dates.map(async (date) => {
        try {
          const trains = await this.repo.trainsAny(from, to, date);
          const day = await confirmDay(
            trains,
            async (o, d) => (await relay.day(o, d, date))?.byTrain ?? null,
          );
          if (day.verified > 0) out[date] = day.trains;
        } catch {
          // Ce jour garde le compte de l'open data.
        }
      }),
    );
    return Object.keys(out).length ? out : null;
  }

  /** Comptes de l'open data, remplacés par le direct sur les jours vérifiés. */
  private withLive(counts: DailyCounts): DailyCounts {
    const merged: DailyCounts = { ...counts };
    for (const [date, trains] of Object.entries(this.live)) {
      if (trains.length) merged[date] = trains.length;
      else delete merged[date];
    }
    return merged;
  }

  private renderCalendar(from: string, to: string, openCounts: DailyCounts): void {
    const counts = this.withLive(openCounts);
    const start = today();
    const keys = Object.keys(counts);
    let end = addDays(start, 30);
    for (const k of keys) {
      const d = parseISO(k);
      if (d > end) end = d;
    }
    const days = keys.length;
    const trains = keys.reduce((sum, k) => sum + counts[k], 0);

    clear(this.summary).appendChild(
      el("div", {
        class: "sum-line",
        html:
          `<b>${prettyStation(from)}</b> → <b>${prettyStation(to)}</b> · ` +
          (days
            ? `<span class="ok">${days} jour${days > 1 ? "s" : ""}</span> avec place MAX · ${trains} trajet${trains > 1 ? "s" : ""} au total`
            : `<span class="ko">aucune place MAX</span> sur la fenêtre disponible`),
      }),
    );

    clear(this.grid);
    const head = el(
      "div",
      { class: "cal-head" },
      WEEKDAYS.map((d) => el("span", { text: d })),
    );
    this.grid.appendChild(head);

    const body = el("div", { class: "cal-grid" });
    let d = addDays(start, -((start.getDay() + 6) % 7)); // Monday of the current week
    for (let i = 0; i < 42; i += 1) {
      const ds = iso(d);
      const inWindow = d >= start && d <= end;
      const n = counts[ds] ?? 0;
      const level = inWindow ? heatLevel(n) : "x";
      // Le nombre de places, quand on l'a. La tension est donnée par le train le
      // plus juste de la journée : un total confortable réparti sur dix trains
      // ne console pas si celui qui vous arrange n'a plus que deux places.
      const day = inWindow && n ? this.seats[ds] : undefined;
      const tension = day ? tensionOf(day.minSeats) : "unknown";
      const cell = el(
        "div",
        {
          class:
            `cell lvl${level}${inWindow ? "" : " out"}${n ? " has" : ""}${ds in this.live ? " cell-live" : ""}` +
            (isAlarming(tension) ? ` cell-${tension}` : ""),
          title: inWindow ? cellTitle(ds, n, day, ds in this.live) : "",
        },
        [
          d.getDate() === 1 ? el("span", { class: "cell-mon", text: MONTHS[d.getMonth()] }) : null,
          el("span", { class: "cell-num", text: String(d.getDate()) }),
          n ? el("span", { class: "cell-n", text: String(n) }) : null,
          day ? el("span", { class: "cell-seats", text: `${day.seats} pl.` }) : null,
          ds in this.live ? el("span", { class: "cell-direct", text: "en direct" }) : null,
        ],
      );
      if (inWindow && n)
        cell.addEventListener("click", () => void this.showDay(from, to, ds, cell));
      body.appendChild(cell);
      d = addDays(d, 1);
    }
    this.grid.appendChild(body);
    // Une grille entièrement vide n'est pas forcément une absence de trains :
    // ce peut être une fenêtre pas encore ouverte à la vente. Le dire évite de
    // conclure trop vite que le site s'est trompé.
    if (!days) this.grid.appendChild(el("p", { class: "state-why", text: DATASET_WINDOW }));
  }

  private async showDay(from: string, to: string, date: string, cell: HTMLElement): Promise<void> {
    // NB : ne pas réutiliser la classe "sel" (déjà prise par les <select> du thème).
    this.grid.querySelectorAll(".cell.selected").forEach((c) => c.classList.remove("selected"));
    cell.classList.add("selected");
    loading(this.detail, `Trajets du ${frDate(date)}…`);
    try {
      // Un jour vérifié en direct montre ses trains confirmés, déjà munis de
      // leurs places ; les autres viennent de l'open data.
      const confirmed = this.live[date];
      const day = this.seats[date] ?? null;
      this.dayTrains =
        confirmed ?? FreePlacesRepository.attach(await this.repo.trains(from, to, date), day);
      this.dayLive = Boolean(confirmed);
      this.dayDate = date;
      clear(this.detail);
      this.detail.appendChild(
        el("div", { class: "detail-head" }, [
          el("h3", { text: frDateLong(date) }),
          this.daySub,
          this.daySortSelect,
          reserveButton("Réserver sur SNCF Connect ↗", bookingUrl(from, to, date)),
        ]),
      );
      const tension = day ? tensionOf(day.minSeats) : "unknown";
      if (day && isAlarming(tension)) {
        this.detail.appendChild(
          alertBox(
            tension,
            `${tensionMessage(tension, day.minSeats)} ` +
              `Le train le plus juste de la journée n'a plus que ${day.minSeats} place(s).`,
          ),
        );
      }
      this.detail.appendChild(this.dayList);
      this.renderDayList();
      this.detail.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (e) {
      errorState(this.detail, (e as Error).message);
    }
  }

  /**
   * (Re)dessine la liste du jour ouvert : plage horaire, nombre de places
   * demandé, puis ordre choisi.
   *
   * Rien de tout cela ne relance de requête, les trains du jour sont déjà là.
   * Ce qui est écarté est compté et dit, sinon une liste vidée par un réglage
   * se lirait comme une absence de place. Le trajet le plus court est désigné
   * parmi ceux qui restent, dans les deux ordres.
   *
   * Un train dont le nombre de places est inconnu reste affiché : le MAX
   * Planner et le jeu de données ouvert ne recensent pas exactement les mêmes
   * circulations, et « inconnu » ne veut pas dire « complet ». Le filtre écarte
   * ce qu'on sait insuffisant, jamais ce qu'on ignore.
   */
  private renderDayList(): void {
    if (!this.dayDate) return;
    const min = Number(this.minSeatsSelect.value);
    const inHours = this.dayTrains.filter((t) => trainWithinHours(t, hourFilter.value));
    const kept = inHours.filter((t) => t.seats === undefined || t.seats >= min);
    const short = inHours.length - kept.length;
    this.daySub.textContent =
      `${kept.length} trajet(s) avec place MAX` +
      (this.dayLive ? " · en direct" : "") +
      hoursNote(this.dayTrains.length - inHours.length) +
      (short ? ` · ${short} sous ${min} place${min > 1 ? "s" : ""}` : "");
    const fastest = kept.length > 1 ? fastestTrain(kept) : null;
    const order = this.daySortSelect.value as TrainSort;
    clear(this.dayList).append(
      ...sortTrains(kept, order).map((t) => trainRow(t, false, t === fastest)),
    );
  }

  /**
   * La barre des trajets épinglés : un bouton par trajet retenu, plus celui
   * qui épingle ou retire le trajet affiché.
   *
   * Elle est redessinée à chaque changement de trajet, parce que l'étoile doit
   * dire l'état du trajet affiché, pas celui d'il y a deux recherches.
   */
  private renderPins(): void {
    const trip = { from: this.pair.fromValue ?? "", to: this.pair.toValue ?? "" };
    const list = pinnedTrips();
    const pinned = isPinned(list, trip);
    clear(this.pins);
    for (const t of list) {
      if (tripKey(t) === tripKey(trip)) continue; // celui-ci est déjà à l'écran
      this.pins.appendChild(
        button(`${prettyStation(t.from)} → ${prettyStation(t.to)}`, "chip", () => {
          this.pair.set(t.from, t.to);
          void this.run();
        }),
      );
    }
    if (trip.from && trip.to && trip.from !== trip.to) {
      const label = pinned ? "★ Épinglé" : "☆ Épingler ce trajet";
      const star = button(label, `chip chip-pin${pinned ? " on" : ""}`, () => {
        togglePinnedTrip(trip);
        this.renderPins();
      });
      star.title = pinned ? "Retirer des trajets épinglés" : "Garder ce trajet sous la main";
      this.pins.appendChild(star);
    }
  }

  private legend(): HTMLElement {
    const lg = el("div", { class: "legend" }, [
      el("span", { class: "lg-lab", text: "Places MAX :" }),
    ]);
    for (const [text, cls] of LEGEND) {
      lg.appendChild(
        el("span", { class: "lg-item" }, [
          el("span", { class: `lg-sw ${cls}` }),
          el("span", { text }),
        ]),
      );
    }
    return lg;
  }
}

/** Infobulle d'une case : date, trains, et places restantes quand on les a. */
function cellTitle(date: string, trains: number, day?: DaySeats, live = false): string {
  const head = frDateLong(date) + (live ? " · vérifié en direct" : "");
  if (!trains) return `${head} · aucune place`;
  const base = `${head} · ${trains} trajet(s) MAX`;
  if (!day) return base;
  return (
    `${base} · ${day.seats} place(s) restantes` +
    (day.trains > 1 ? `, dont ${day.minSeats} sur le train le plus juste` : "")
  );
}
