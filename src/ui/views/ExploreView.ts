import type { FreePlacesRepository } from "@/data/FreePlacesRepository";
import type { StationRepository } from "@/data/StationRepository";
import type { TgvmaxRepository } from "@/data/TgvmaxRepository";
import { stillToCome, trainWithinHours } from "@/domain/hours";
import type { DayAvailability } from "@/domain/liveDates";
import { confirmDay } from "@/domain/liveJourneys";
import type { Train } from "@/domain/models";
import { fastestMinutes, groupByStation, type StationGroup } from "@/domain/stationGroups";
import { formatDuration } from "@/domain/time";
import { addDays, frDateFull, iso, isStale, nextSaturday, today } from "@/lib/dates";
import { Latest } from "@/lib/latest";
import { pref, setPref } from "@/lib/prefs";
import { prettyStation } from "@/lib/text";
import { createBoard, messageRow, pendingRows, trainRow } from "../components/board";
import { createFilters } from "../components/filters";
import { HeatTable } from "../components/heatTable";
import { hourFields, hourFilter } from "../components/hours";
import { rememberedSelect } from "../components/options";
import { segmented } from "../components/segmented";
import { copyLinkButton } from "../components/share";
import { StationPicker } from "../components/StationPicker";
import { windowDates } from "../components/windowCalendar";
import { button, clear, el, field } from "../dom";
import type { StationMap } from "../map/StationMap";
import type { View } from "./View";

type Mode = "from" | "to";
type Display = "liste" | "carte" | "mois";

/** Gares vérifiées d'office en arrivant à l'écran ; au-delà, à l'ouverture. */
const AUTO_CHECKS = 12;

/** « Où partir » : depuis (ou vers) une gare, tout ce qui est possible. */
export class ExploreView implements View {
  readonly id = "explorer";
  readonly label = "Où partir";
  readonly element: HTMLElement;
  onStateChange?: () => void;
  /** Ouvre l'écran Trajet sur un couple de gares, câblé par la racine. */
  onPick?: (from: string, to: string, date: string) => void;

  private readonly picker: StationPicker;
  private readonly stationLabel = el("span", { class: "f-lab", text: "Départ" });
  private readonly dateInput: HTMLInputElement;
  private readonly dateRow: HTMLElement;
  private readonly mode;
  private readonly display;
  private readonly sortSelect: HTMLSelectElement;
  private readonly durSelect: HTMLSelectElement;
  private readonly filters;
  private readonly board = createBoard();
  private readonly mapHost = el("div", { class: "map" });
  private readonly mapNote = el("p", { class: "cal-note" });
  private readonly mapBox = el("div", { class: "map-box" }, [this.mapHost, this.mapNote]);
  private readonly heat = new HeatTable((station, date) => this.open(station, date));
  private map?: StationMap;

  private groups: StationGroup[] = [];
  private checked = new Map<string, DayAvailability>();
  private rows = new Map<string, GroupRow>();
  private budget = AUTO_CHECKS;
  private observer?: IntersectionObserver;
  /** Gares dont la vérification est en cours. */
  private checking = new Set<string>();
  private loadedKey = "";
  private loading = false;
  private loadedAt = 0;
  /** Change quand l'écran est quitté : arrête ses vérifications. */
  private visit = 0;
  /** Le lien ouvert désigne une gare absente du catalogue. */
  private unknownStation = false;
  private readonly latest = new Latest();

  constructor(
    private readonly repo: TgvmaxRepository,
    private readonly stations: StationRepository,
    private readonly freePlaces: FreePlacesRepository,
  ) {
    this.picker = new StationPicker(stations, {
      placeholder: "Gare",
      onSelect: (s) => {
        setPref("explorer.gare", s.name);
        void this.run();
      },
    });
    this.mode = segmented<Mode>(
      "Sens",
      [
        ["from", "Partir de"],
        ["to", "Aller à"],
      ],
      pref("ouAller.mode", "from", ["from", "to"]) as Mode,
      (value) => {
        setPref("ouAller.mode", value);
        void this.run();
      },
    );
    this.display = segmented<Display>(
      "Affichage",
      [
        ["liste", "Liste"],
        ["carte", "Carte"],
        ["mois", "31 jours"],
      ],
      "liste",
      () => void this.run(),
    );
    const last = addDays(today(), 30);
    this.dateInput = el("input", {
      type: "date",
      min: iso(today()),
      max: iso(last),
      value: iso(nextSaturday()),
    });
    this.dateInput.addEventListener("change", () => void this.run());
    this.dateRow = el("div", { class: "date-row" }, [
      field("Date", this.dateInput),
      el("div", { class: "chips" }, [
        button("Aujourd'hui", "chip", () => this.setDate(today())),
        button("Demain", "chip", () => this.setDate(addDays(today(), 1))),
        button("Samedi", "chip", () => this.setDate(nextSaturday())),
      ]),
    ]);
    this.sortSelect = rememberedSelect(
      "ouAller.tri",
      [
        ["trains", "Plus de trains"],
        ["dur", "Trajet le plus court"],
        ["pop", "Gares les plus fréquentées"],
        ["confid", "Gares les moins fréquentées"],
        ["abc", "De A à Z"],
      ],
      "trains",
      () => this.renderList(),
    );
    this.durSelect = rememberedSelect(
      "ouAller.duree",
      [
        ["0", "Peu importe"],
        ["120", "2 h au plus"],
        ["180", "3 h au plus"],
        ["240", "4 h au plus"],
        ["360", "6 h au plus"],
      ],
      "0",
      () => this.renderList(),
    );
    const [after, before] = hourFields();
    this.filters = createFilters([
      { element: field("Trier par", this.sortSelect), active: () => false },
      {
        element: field("Durée", this.durSelect),
        active: () => this.durSelect.value !== "0",
      },
      { element: after, active: () => hourFilter.value.after > 0 },
      { element: before, active: () => hourFilter.value.before > 0 },
    ]);
    hourFilter.subscribe(() => this.renderList());

    this.element = el("section", { class: "view view-explore" }, [
      el("div", { class: "side" }, [
        el("div", { class: "search" }, [
          this.mode.element,
          el("label", { class: "f" }, [this.stationLabel, this.picker.element]),
          this.dateRow,
        ]),
        this.display.element,
        this.filters.element,
      ]),
      el("div", { class: "main" }, [this.board.element, this.mapBox, this.heat.element]),
    ]);
    this.layout();
    this.idle();
  }

  activate(): void {
    if (!this.picker.value && !this.unknownStation) this.picker.set(pref("explorer.gare", ""));
    if (this.loadedKey && isStale(this.loadedAt)) this.loadedKey = "";
    void this.run();
  }

  deactivate(): void {
    this.visit += 1;
  }

  state(): Record<string, string> {
    return {
      mode: this.mode.value,
      station: this.picker.value ?? "",
      date: this.display.value === "mois" ? "" : this.dateInput.value,
      vue: this.display.value,
    };
  }

  restore(params: Record<string, string>): void {
    if (params.mode === "from" || params.mode === "to") this.mode.value = params.mode;
    if (params.station) this.picker.set(params.station);
    this.unknownStation = Boolean(params.station && !this.picker.value);
    if (windowDates().includes(params.date)) this.dateInput.value = params.date;
    if (params.vue === "liste" || params.vue === "carte" || params.vue === "mois") {
      this.display.value = params.vue;
    }
  }

  private setDate(d: Date): void {
    this.dateInput.value = iso(d);
    void this.run();
  }

  private open(station: string, date: string): void {
    const here = this.picker.value;
    if (!here) return;
    if (this.mode.value === "from") this.onPick?.(here, station, date);
    else this.onPick?.(station, here, date);
  }

  /** Montre l'affichage choisi et accorde les libellés au sens. */
  private layout(): void {
    const to = this.mode.value === "to";
    const display = this.display.value;
    this.stationLabel.textContent = to ? "Arrivée" : "Départ";
    this.board.kind(to ? "arrivals" : "departures");
    this.board.element.hidden = display !== "liste";
    this.mapBox.hidden = display !== "carte";
    this.heat.element.hidden = display !== "mois";
    this.dateRow.hidden = display === "mois";
    this.filters.element.hidden = display !== "liste";
  }

  /** Un message prend la place de l'affichage choisi, carte et tableau compris. */
  private say(message: string, why?: string, onRetry?: () => void): void {
    this.board.element.hidden = false;
    this.mapBox.hidden = true;
    this.heat.element.hidden = true;
    this.board.busy(false);
    this.board.rows(messageRow(message, why, onRetry && { label: "Réessayer", onClick: onRetry }));
    this.board.note();
  }

  private idle(): void {
    this.latest.cancel();
    this.loadedKey = "";
    this.loading = false;
    this.board.title(this.mode.value === "to" ? "Arrivées" : "Départs");
    this.say(
      this.unknownStation
        ? "La gare de ce lien n'existe pas dans les données MAX. Choisissez-la à nouveau."
        : this.mode.value === "to"
          ? "Choisissez une gare pour voir d'où l'on peut y venir."
          : "Choisissez une gare pour voir où elle mène.",
    );
  }

  private refresh(): void {
    this.freePlaces.retryNow();
    this.loadedKey = "";
    void this.run();
  }

  private async run(): Promise<void> {
    this.layout();
    this.filters.refresh();
    this.onStateChange?.();
    const station = this.picker.value;
    const date = this.dateInput.value;
    if (!station) return this.idle();
    this.unknownStation = false;
    if (this.display.value === "mois") return this.runMonth(station);
    const title =
      this.mode.value === "to"
        ? `Arrivées à ${prettyStation(station)}`
        : `Départs de ${prettyStation(station)}`;
    if (!windowDates().includes(date)) {
      this.latest.cancel();
      this.loadedKey = "";
      this.board.title(title);
      this.say("Choisissez une date dans les 31 prochains jours.");
      return;
    }

    const key = [this.mode.value, station, date].join("|");
    if (key === this.loadedKey) {
      if (this.loading) return;
      this.observeRest();
      if (this.display.value === "carte") await this.drawMap(station);
      return;
    }
    const isCurrent = this.latest.begin();
    this.loadedKey = key;
    this.loadedAt = Date.now();
    this.loading = true;
    this.groups = [];
    this.checked = new Map();
    this.checking = new Set();
    this.budget = AUTO_CHECKS;
    this.board.title(title, frDateFull(date));
    this.board.busy(true);
    this.board.rows(...pendingRows(6));
    this.board.note("Chargement des trains du jour…");
    this.mapNote.textContent = "Chargement des trains du jour…";
    try {
      const trains = stillToCome(await this.repo.stationTrainsAny(station, this.mode.value, date));
      if (!isCurrent()) return;
      this.groups = groupByStation(trains, this.mode.value);
    } catch (e) {
      if (!isCurrent()) return;
      this.loadedKey = "";
      this.loading = false;
      this.say("Les données SNCF ne répondent pas.", (e as Error).message, () => this.refresh());
      return;
    }
    this.loading = false;
    this.renderList();
    if (this.display.value === "carte") await this.drawMap(station);
  }

  private async runMonth(station: string): Promise<void> {
    const isCurrent = this.latest.begin();
    this.loadedKey = "";
    this.loading = false;
    this.heat.loading();
    try {
      const counts = await this.repo.countsByStationAndDate(station, this.mode.value);
      if (!isCurrent()) return;
      this.heat.render(
        counts,
        windowDates(),
        this.mode.value === "to" ? "Gare de départ" : "Destination",
      );
    } catch (e) {
      if (!isCurrent()) return;
      this.board.title("31 jours");
      this.say("Les données SNCF ne répondent pas.", (e as Error).message, () => void this.run());
    }
  }

  /** Les gares à montrer : filtres horaires et de durée, puis tri choisi. */
  private visible(): StationGroup[] {
    const max = Number(this.durSelect.value);
    const list = this.groups.flatMap((g) => {
      const trains = g.trains.filter((t) => trainWithinHours(t, hourFilter.value));
      if (!trains.length || (max && fastestMinutes(trains) > max)) return [];
      return [{ ...g, trains }];
    });
    const freq = (g: StationGroup): number => this.stations.get(g.station)?.ridership ?? 0;
    switch (this.sortSelect.value) {
      case "dur":
        return list.sort((a, b) => fastestMinutes(a.trains) - fastestMinutes(b.trains));
      case "pop":
        return list.sort((a, b) => freq(b) - freq(a));
      case "confid":
        return list.sort((a, b) => (freq(a) || Infinity) - (freq(b) || Infinity));
      case "abc":
        return list.sort((a, b) =>
          prettyStation(a.station).localeCompare(prettyStation(b.station), "fr"),
        );
      default:
        return list;
    }
  }

  private renderList(): void {
    this.filters.refresh();
    if (!this.loadedKey || this.loading) return;
    this.observer?.disconnect();
    this.rows = new Map();
    this.board.busy(false);
    const list = this.visible();
    if (!list.length) {
      this.board.rows(
        messageRow(
          this.groups.length
            ? "Vos filtres écartent toutes les gares."
            : `Aucun train ouvert aux abonnés MAX ce jour-là ${this.mode.value === "to" ? "vers" : "depuis"} cette gare.`,
        ),
      );
      this.board.note("");
      return;
    }
    this.observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting || this.budget <= 0) continue;
        this.observer?.unobserve(e.target);
        const station = (e.target as HTMLElement).dataset.station;
        const group = station ? list.find((g) => g.station === station) : undefined;
        if (!group || this.checked.has(group.station)) continue;
        this.budget -= 1;
        void this.check(group);
      }
    });
    for (const g of list) {
      const row = new GroupRow(g, this.dateInput.value, {
        onOpen: () => void this.check(g),
        onTrip: () => this.open(g.station, this.dateInput.value),
      });
      const known = this.checked.get(g.station);
      if (known) row.show(known);
      this.rows.set(g.station, row);
      this.observer.observe(row.element);
    }
    this.board.rows(...[...this.rows.values()].map((r) => r.element));
    this.board.note(
      `${list.length} gare${list.length > 1 ? "s" : ""}. Les places se vérifient en direct à mesure que vous descendez ; ouvrez une gare pour voir ses trains. `,
      button("Actualiser", "link", () => this.refresh()),
      copyLinkButton(),
    );
  }

  /** Au retour sur l'écran, reprend les vérifications interrompues. */
  private observeRest(): void {
    for (const [station, row] of this.rows) {
      if (this.checked.has(station)) continue;
      this.observer?.unobserve(row.element);
      this.observer?.observe(row.element);
    }
  }

  /** Vérifie en direct les trains d'une gare ; seule une réponse complète est retenue. */
  private async check(group: StationGroup): Promise<void> {
    const { station } = group;
    const { checking, loadedKey: key, visit } = this;
    if (this.checked.has(station) || checking.has(station)) return;
    checking.add(station);
    const date = this.dateInput.value;
    this.rows.get(station)?.busy();
    const full = this.groups.find((g) => g.station === station)?.trains ?? group.trains;
    const wanted = (): boolean => key === this.loadedKey && visit === this.visit;
    const day = await confirmDay(
      full,
      async (o, d) => (await this.freePlaces.day(o, d, date, wanted))?.byTrain ?? null,
    );
    checking.delete(station);
    if (key !== this.loadedKey) return; // une autre recherche a pris la place
    const result: DayAvailability = {
      trains: day.trains,
      source: day.verified === day.pairs ? "live" : "open",
    };
    if (result.source === "live") this.checked.set(station, result);
    else if (visit !== this.visit) {
      this.budget += 1; // interrompue, pas ratée : elle reprendra au retour
      this.rows.get(station)?.reset();
      return;
    }
    this.rows.get(station)?.show(result);
    this.map?.mark(station, result);
  }

  /** La carte n'est chargée (avec Leaflet) que si on l'ouvre. */
  private async drawMap(station: string): Promise<void> {
    if (!this.map) {
      try {
        const { StationMap: Ctor } = await import("../map/StationMap");
        this.map ??= new Ctor(this.mapHost, this.stations);
        this.map.onPick = (s) => this.open(s, this.dateInput.value);
      } catch {
        if (this.display.value !== "carte") return;
        this.loadedKey = ""; // le message efface la liste : elle sera à refaire
        this.say(
          "La carte n'a pas pu se charger.",
          "Vérifiez votre connexion, ou passez à la liste.",
          () => void this.run(),
        );
        return;
      }
    }
    this.map.draw(station, this.groups, this.checked);
    const to = this.mode.value === "to";
    this.mapNote.textContent = this.groups.length
      ? `${this.groups.length} gares reliées ${to ? "à" : "depuis"} ${prettyStation(station)} le ${frDateFull(this.dateInput.value)}. Bleu plein : des places annoncées. Touchez une gare pour vérifier ses trains.`
      : "Aucun train ouvert aux abonnés MAX ce jour-là.";
  }
}

/** Une gare du tableau, dépliable sur ses trains. */
class GroupRow {
  readonly element: HTMLElement;
  private readonly status = el("span", { class: "row-seats" });
  private readonly body = el("ul", { class: "row-legs" });

  constructor(
    private readonly group: StationGroup,
    private readonly date: string,
    private readonly on: { onOpen: () => void; onTrip: () => void },
  ) {
    const details = el("details", {}, [
      el("summary", { class: "row-main row-station" }, [
        el("span", { class: "row-what" }, [
          el("b", { text: prettyStation(group.station) }),
          el("small", {
            text: `${group.trains.length} train${group.trains.length > 1 ? "s" : ""}, dès ${formatDuration(fastestMinutes(group.trains))}`,
          }),
        ]),
        this.status,
        el("span", { class: "row-more", text: "Trains" }),
      ]),
      this.body,
    ]);
    details.addEventListener("toggle", () => {
      if (details.open) this.on.onOpen();
    });
    this.element = el("li", { class: "row", "data-station": group.station }, [details]);
    this.reset();
  }

  /** Avant toute vérification : ce que dit le jeu ouvert. */
  reset(): void {
    this.status.classList.remove("is-busy");
    this.status.textContent = this.group.open ? "des places" : "à vérifier";
    this.fill(null);
  }

  busy(): void {
    this.status.textContent = "vérification…";
    this.status.classList.add("is-busy");
  }

  show(day: DayAvailability): void {
    const hours = new Set(this.group.trains.map(trainKey));
    const trains = day.trains.filter((t) => hours.has(trainKey(t)));
    this.status.classList.remove("is-busy");
    this.element.classList.toggle("is-full", !trains.length && day.source === "live");
    const count = `${trains.length} train${trains.length > 1 ? "s" : ""}`;
    this.status.textContent =
      day.source === "open"
        ? trains.length
          ? `${count} à confirmer`
          : "non vérifié"
        : trains.length
          ? `${count} à 0 €`
          : "complet";
    this.fill(trains, day.source);
  }

  private fill(trains: Train[] | null, source: DayAvailability["source"] = "live"): void {
    clear(this.body);
    if (!trains) {
      this.body.append(...pendingRows(1));
      return;
    }
    if (source === "open") {
      this.body.append(
        messageRow(
          "La vérification en direct n'a pas abouti : il reste peut-être des places.",
          undefined,
          { label: "Revérifier", onClick: () => this.on.onOpen() },
        ),
      );
    } else if (!trains.length) {
      this.body.append(messageRow("Plus de place MAX sur les trains de ce jour."));
    }
    for (const t of trains) this.body.append(trainRow(t, this.date));
    this.body.append(
      el("li", { class: "row-wait" }, [
        button("Voir ce trajet sur 31 jours", "link", () => this.on.onTrip()),
      ]),
    );
  }
}

const trainKey = (t: Train): string => `${t.trainNo}@${t.departure}`;
