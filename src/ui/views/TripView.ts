import type { FreePlacesRepository } from "@/data/FreePlacesRepository";
import type { StationRepository } from "@/data/StationRepository";
import type { TgvmaxRepository } from "@/data/TgvmaxRepository";
import type { Journey } from "@/domain/connections";
import { stillToCome, trainWithinHours, withinHours } from "@/domain/hours";
import { confirmDates, type DayAvailability } from "@/domain/liveDates";
import { planLiveJourneys, type LiveResult, type Verifier } from "@/domain/liveJourneys";
import { asJourney, groupByDate, type TrainsByDate } from "@/domain/roundtrip";
import { frDateFull, frTime, iso, isStale, today } from "@/lib/dates";
import { Latest } from "@/lib/latest";
import { isPinned, pinnedTrips, togglePinnedTrip, tripKey, type Trip } from "@/lib/pinned";
import { pref, setPref } from "@/lib/prefs";
import { prettyStation } from "@/lib/text";
import { createBoard, journeyRow, messageRow, pendingRows } from "../components/board";
import { createFilters } from "../components/filters";
import { hourFields, hourFilter } from "../components/hours";
import { rememberedSelect } from "../components/options";
import { copyLinkButton } from "../components/share";
import { StationPair } from "../components/StationPair";
import { WindowCalendar, windowDates } from "../components/windowCalendar";
import { button, clear, el, field } from "../dom";
import type { View } from "./View";

const LAST_TRIP = "trajet.dernier";

/** Trajets montrés pour une journée : au-delà, on le dit. */
const MAX_JOURNEYS = 24;

/** Recherche avec correspondance d'une journée : en cours, faite, ou en échec. */
type ViaSearch =
  | { state: "running"; checked: number }
  | { state: "done"; result: LiveResult }
  | { state: "error"; message: string };

/**
 * « Trajet » : un départ, une arrivée, et les 31 jours réservables.
 *
 * Le calendrier compte les trains directs qui ont une place, vérifiés en direct
 * jour après jour. Le tableau montre la journée choisie ; quand elle n'a pas de
 * direct, on cherche tout de suite avec correspondance.
 */
export class TripView implements View {
  readonly id = "trajet";
  readonly label = "Trajet";
  readonly element: HTMLElement;
  onStateChange?: () => void;

  private readonly pair: StationPair;
  private readonly saved = el("div", { class: "saved" });
  private readonly calendar = new WindowCalendar((date) => this.pick(date));
  private readonly calendarNote = el("p", { class: "cal-note", role: "status" });
  private readonly board = createBoard();
  private readonly seatsSelect: HTMLSelectElement;
  private readonly legsSelect: HTMLSelectElement;
  private readonly transferSelect: HTMLSelectElement;
  private readonly filters;

  private date = iso(today());
  /** Le trajet affiché, `null` tant que rien n'a été cherché. */
  private trip: Trip | null = null;
  private days = new Map<string, DayAvailability>();
  /** Trains du trajet sur la fenêtre, d'après le jeu ouvert. */
  private byDate: TrainsByDate | null = null;
  /** Pourquoi ces trains n'ont pas pu être chargés. */
  private failure: string | null = null;
  private loadedAt = 0;
  private isCurrent: () => boolean = () => false;
  /** L'écran est-il affiché ? Quitté, il n'interroge plus personne. */
  private visible = false;
  /** Change à chaque départ : arrête les vérifications de la visite précédente. */
  private visit = 0;
  /** Visite dont la vérification des 31 jours est en cours. */
  private verifying = -1;
  private via = new Map<string, ViaSearch>();
  /** Recherche avec correspondance attendue ; une autre valeur l'abandonne. */
  private viaToken: symbol | undefined;
  /** Recherche avec correspondance en cours : le calendrier lui cède le relais. */
  private viaRunning: Promise<unknown> = Promise.resolve();
  /** Instant de la plus ancienne mesure affichée, par journée. */
  private measured = new Map<string, number>();
  /** Le lien ouvert désigne une gare absente du catalogue. */
  private unknownStation = false;
  private readonly latest = new Latest();

  constructor(
    private readonly repo: TgvmaxRepository,
    private readonly stations: StationRepository,
    private readonly freePlaces: FreePlacesRepository,
  ) {
    this.pair = new StationPair(stations, { onChange: () => void this.run() });
    this.seatsSelect = rememberedSelect(
      "trajet.places",
      [
        ["1", "1 voyageur"],
        ["2", "2 voyageurs"],
        ["3", "3 voyageurs"],
        ["4", "4 voyageurs"],
      ],
      "1",
      () => this.restartVia(),
    );
    this.legsSelect = rememberedSelect(
      "corresp.jambes",
      [
        ["2", "1 au plus"],
        ["3", "2 au plus"],
        ["4", "3 au plus"],
      ],
      "3",
      () => this.restartVia(),
    );
    this.transferSelect = rememberedSelect(
      "corresp.attente",
      [
        ["15", "15 min"],
        ["20", "20 min"],
        ["30", "30 min"],
        ["45", "45 min"],
      ],
      "20",
      () => this.restartVia(),
    );
    const [after, before] = hourFields();
    this.filters = createFilters([
      { element: after, active: () => hourFilter.value.after > 0 },
      { element: before, active: () => hourFilter.value.before > 0 },
      {
        element: field("Voyageurs", this.seatsSelect),
        active: () => this.seatsSelect.value !== "1",
      },
      {
        element: field("Correspondances", this.legsSelect),
        active: () => this.legsSelect.value !== "3",
      },
      {
        element: field("Attente minimale", this.transferSelect),
        active: () => this.transferSelect.value !== "20",
      },
    ]);
    // Les horaires bornent la recherche avec correspondance elle-même : filtrer
    // après coup ne rendrait que les trains du matin, les premiers trouvés.
    hourFilter.subscribe(() => this.restartVia());

    this.element = el("section", { class: "view view-trip" }, [
      el("div", { class: "side" }, [
        el("div", { class: "search" }, [this.pair.element]),
        this.saved,
        this.calendar.element,
        this.calendarNote,
        this.filters.element,
      ]),
      el("div", { class: "main" }, [this.board.element]),
    ]);
    this.idle();
    this.renderSaved();
  }

  activate(): void {
    this.visible = true;
    if (this.trip) {
      if (isStale(this.loadedAt)) void this.run();
      else {
        this.renderDay();
        void this.verify();
      }
      return;
    }
    if (this.unknownStation) {
      this.idle("Une gare de ce lien n'existe pas dans les données MAX. Choisissez-la à nouveau.");
      return;
    }
    // Au retour d'une visite, on reprend le dernier trajet cherché.
    if (!this.pair.fromValue && !this.pair.toValue) {
      const [from, to] = pref(LAST_TRIP, "").split("|");
      this.pair.set(from, to);
    }
    if (this.pair.fromValue && this.pair.toValue) void this.run();
  }

  deactivate(): void {
    this.visible = false;
    this.visit += 1;
    this.verifying = -1;
    this.stopVia();
  }

  state(): Record<string, string> {
    return {
      from: this.pair.fromValue ?? "",
      to: this.pair.toValue ?? "",
      date: this.trip ? this.date : "",
    };
  }

  restore(params: Record<string, string>): void {
    this.pair.set(params.from, params.to);
    this.unknownStation = Boolean(
      (params.from && !this.pair.fromValue) || (params.to && !this.pair.toValue),
    );
    // Une date passée ou hors fenêtre n'a rien à montrer : on garde aujourd'hui.
    this.date = windowDates().includes(params.date) ? params.date : iso(today());
    this.latest.cancel();
    this.stopVia();
    this.trip = null; // `activate` relancera la recherche
  }

  /** État de départ : un tableau vide qui dit quoi faire. */
  private idle(message = "Choisissez une gare de départ et une gare d'arrivée."): void {
    this.trip = null;
    this.showTools(false);
    this.calendarNote.textContent = "";
    this.board.title("Départs");
    this.board.busy(false);
    this.board.rows(messageRow(message));
    this.board.note(
      "Les places MAX des 31 prochains jours, vérifiées en direct auprès de la SNCF.",
    );
  }

  /** Calendrier et filtres n'ont de sens qu'une fois un trajet choisi. */
  private showTools(on: boolean): void {
    this.calendar.element.hidden = !on;
    this.filters.element.hidden = !on;
  }

  private async run(): Promise<void> {
    const from = this.pair.fromValue;
    const to = this.pair.toValue;
    this.renderSaved();
    if (!from || !to || from === to) {
      this.latest.cancel();
      this.idle(from && from === to ? "Choisissez deux gares différentes." : undefined);
      this.onStateChange?.();
      return;
    }
    const isCurrent = this.latest.begin();
    this.unknownStation = false;
    this.isCurrent = isCurrent;
    this.loadedAt = Date.now();
    this.verifying = -1;
    this.measured = new Map();
    this.trip = { from, to };
    this.days = new Map();
    this.byDate = null;
    this.failure = null;
    this.stopVia();
    this.via = new Map();
    if (!windowDates().includes(this.date)) this.date = iso(today());
    setPref(LAST_TRIP, `${from}|${to}`);
    this.calendar.reset();
    this.showTools(true);
    this.calendar.select(this.date);
    this.renderDay();
    this.onStateChange?.();

    this.calendarNote.textContent = "";
    try {
      const trains = await this.repo.windowTrainsAny(from, to);
      if (!isCurrent()) return;
      this.byDate = groupByDate(stillToCome(trains));
    } catch (e) {
      if (!isCurrent()) return;
      this.failure = (e as Error).message;
      this.showTools(false);
      this.renderDay();
      return;
    }
    await this.verify();
  }

  /** « Actualiser » et « Revérifier » : tout repart, sans attendre la fin d'une coupure. */
  private refresh(): void {
    this.freePlaces.retryNow();
    void this.run();
  }

  /** Vérifie les journées qui ne le sont pas encore ; reprend là où l'on s'était arrêté. */
  private async verify(): Promise<void> {
    const { byDate, isCurrent, visit } = this;
    if (!byDate || !this.visible || !isCurrent() || this.verifying === visit) return;
    const alive = (): boolean => isCurrent() && this.visit === visit;
    const dates = windowDates();
    const left = [this.date, ...dates.filter((d) => d !== this.date)].filter(
      (d) => !this.days.has(d),
    );
    const noDirect = !dates.some((d) => byDate[d]?.length);
    if (left.length) {
      this.verifying = visit;
      this.calendarNote.textContent = noDirect ? "" : "Vérification des 31 jours en cours…";
      await confirmDates(
        byDate,
        left,
        (date) => this.verifier(date, alive),
        (date, day) => this.onDay(date, day),
        { alive, turn: () => this.viaRunning },
      );
      if (!alive()) return;
      this.verifying = -1;
    }
    this.calendarNote.textContent = noDirect
      ? "Aucun train direct sur ce trajet. Choisissez un jour pour chercher avec correspondance."
      : this.calendarSummary();
  }

  /** Le jour que l'on regarde n'attend pas son tour derrière les trente autres. */
  private verifyNow(date: string): void {
    const { byDate, isCurrent, visit } = this;
    if (!byDate || !this.visible || this.days.has(date)) return;
    const alive = (): boolean => isCurrent() && this.visit === visit;
    void confirmDates(
      byDate,
      [date],
      (d) => this.verifier(d, alive),
      (d, day) => this.onDay(d, day),
      { alive, concurrency: 1 },
    );
  }

  private verifier(date: string, wanted: () => boolean): Verifier {
    const measured = this.measured;
    return async (o, d) => {
      const day = await this.freePlaces.day(o, d, date, wanted);
      if (day?.at) measured.set(date, Math.min(measured.get(date) ?? Infinity, day.at));
      return day?.byTrain ?? null;
    };
  }

  private onDay(date: string, day: DayAvailability): void {
    this.days.set(date, day);
    this.markDay(date);
    if (date === this.date) this.renderDay();
  }

  private markDay(date: string): void {
    const day = this.days.get(date);
    if (!day) return;
    this.calendar.mark(date, {
      trains: this.countTrains(day),
      source: day.source,
      listed: Boolean(this.byDate?.[date]?.length),
    });
  }

  /** Un train qui dessert deux gares de la ville ne compte qu'une fois. */
  private countTrains(day: DayAvailability): number {
    return new Set(this.keep(day.trains.map(asJourney)).map((j) => j.legs[0].trainNo)).size;
  }

  private calendarSummary(): string {
    const all = [...this.days.values()];
    const open = all.filter((d) => d.source === "open").length;
    const withTrains = all.filter((d) => this.countTrains(d)).length;
    const base = withTrains
      ? `${withTrains} jour${withTrains > 1 ? "s" : ""} avec un train direct à 0 €.`
      : `Aucun direct à 0 € sur ${open ? `les ${all.length - open} jours vérifiés` : "31 jours"}. Choisissez un jour pour chercher avec correspondance.`;
    return open
      ? `${base} ${open} jour${open > 1 ? "s" : ""} en pointillé : pas de vérification en direct, il peut manquer des places.`
      : base;
  }

  private pick(date: string): void {
    if (date !== this.date) this.stopVia();
    this.date = date;
    this.calendar.select(date);
    this.renderDay();
    this.verifyNow(date);
    this.onStateChange?.();
    // Sur téléphone, le tableau est sous le calendrier : on y amène le regard.
    if (this.board.element.getBoundingClientRect().top > window.innerHeight * 0.6) {
      this.board.element.scrollIntoView({ block: "start" });
    }
  }

  /** Applique la plage horaire et le nombre de voyageurs. */
  private keep(list: Journey[]): Journey[] {
    const min = Number(this.seatsSelect.value);
    return list.filter(
      (j) =>
        withinHours(j.departure, j.arrival, j.arrivesNextDay, hourFilter.value) &&
        j.legs.every((l) => l.seats === undefined || l.seats >= min),
    );
  }

  /** Un réglage a changé : les comptes sont à refaire, la recherche avec correspondance aussi. */
  private restartVia(): void {
    this.filters.refresh();
    this.stopVia();
    this.via = new Map();
    if (!this.trip) return;
    for (const date of this.days.keys()) this.markDay(date);
    if (this.byDate && this.verifying < 0 && this.days.size) {
      this.calendarNote.textContent = this.calendarSummary();
    }
    this.renderDay();
  }

  /** Abandonne la recherche avec correspondance en cours ; elle reprendra au retour. */
  private stopVia(): void {
    this.viaToken = undefined;
    for (const [date, search] of this.via) if (search.state === "running") this.via.delete(date);
  }

  private renderDay(): void {
    const trip = this.trip;
    if (!trip) return;
    const { date } = this;
    const day = this.days.get(date);
    const via = this.via.get(date);
    this.board.title(`${prettyStation(trip.from)} → ${prettyStation(trip.to)}`, frDateFull(date));
    if (this.failure !== null) {
      this.board.busy(false);
      this.board.rows(
        messageRow("Les données SNCF ne répondent pas.", this.failure, {
          label: "Réessayer",
          onClick: () => this.refresh(),
        }),
      );
      this.board.note();
      return;
    }
    if (!day) {
      this.board.busy(true);
      this.board.rows(...pendingRows());
      this.board.note("Vérification en direct…");
      return;
    }

    const directs = day.trains.map(asJourney);
    // Pas de direct ce jour-là : la correspondance est la seule réponse utile.
    if (!directs.length && !via) {
      if (this.visible) void this.searchVia(date); // redessine aussitôt
      return;
    }
    const connections =
      via?.state === "done" ? via.result.journeys.filter((j) => j.transfers > 0) : [];
    const all = [...directs, ...connections].sort((a, b) => a.departure.localeCompare(b.departure));
    const kept = this.keep(all);
    const hidden = all.length - kept.length;
    const ends = this.ends(directs);
    if (directs.length && !connections.length) {
      this.board.title(
        `${prettyStation(ends.from ?? trip.from)} → ${prettyStation(ends.to ?? trip.to)}`,
        frDateFull(date),
      );
    }
    const running = via?.state === "running";
    this.board.busy(running);
    const rows: HTMLElement[] = kept.map((j) => journeyRow(j, date, directLabel(j, ends)));
    if (running) rows.push(...pendingRows(kept.length ? 1 : 3));
    else if (via?.state === "error") {
      rows.push(
        messageRow("La recherche avec correspondance n'a pas abouti.", via.message, {
          label: "Réessayer",
          onClick: () => {
            this.via.delete(date);
            void this.searchVia(date);
          },
        }),
      );
    } else if (!kept.length) rows.push(this.nothing(day, hidden, via));
    this.board.rows(...rows);
    this.board.note(...this.note(day, via, hidden, kept.length));
  }

  /**
   * Quand la recherche porte sur une ville, la gare réelle compte. Celle que tous
   * les directs du jour partagent monte dans le titre ; les autres restent sur
   * chaque ligne : Part-Dieu et Perrache ne se valent pas.
   */
  private ends(directs: Journey[]): { from?: string; to?: string } {
    const only = (names: string[]): string | undefined =>
      new Set(names).size === 1 ? names[0] : undefined;
    return {
      from: only(directs.map((j) => j.legs[0].origin)),
      to: only(directs.map((j) => j.legs[0].destination)),
    };
  }

  /** Tout ce que la journée demande a-t-il été vérifié ? */
  private isComplete(day: DayAvailability, via: ViaSearch | undefined): boolean {
    return day.source === "live" && (via?.state !== "done" || via.result.complete);
  }

  /** Pourquoi la journée est vide, et où aller à la place. */
  private nothing(day: DayAvailability, hidden: number, via: ViaSearch | undefined): HTMLElement {
    const filtered = hourFilter.value.after > 0 || hourFilter.value.before > 0;
    if (hidden) {
      return messageRow(
        "Vos filtres écartent tous les trains de ce jour.",
        "Élargissez les horaires ou le nombre de voyageurs.",
      );
    }
    const next = [...this.days]
      .filter(([d, other]) => d !== this.date && this.keep(other.trains.map(asJourney)).length)
      .map(([d]) => d)
      .sort((a, b) => Number(a < this.date) - Number(b < this.date) || a.localeCompare(b))[0];
    const go = next
      ? { label: `Voir le ${frDateFull(next)}`, onClick: () => this.pick(next) }
      : undefined;
    if (!this.isComplete(day, via)) {
      return messageRow(
        "Aucune place confirmée ce jour-là.",
        "Tout n'a pas pu être vérifié : il reste peut-être des places.",
        go,
      );
    }
    if (filtered) {
      return messageRow(
        "Aucune place dans vos horaires ce jour-là, même avec correspondance.",
        "Élargissez les horaires dans les filtres.",
        go,
      );
    }
    if (!this.measured.has(this.date)) {
      return messageRow(
        "Aucun train ce jour-là dans l'export SNCF.",
        "La SNCF le publie une fois par jour, tôt le matin : le dernier jour peut y manquer.",
        go,
      );
    }
    return messageRow("Plus de place MAX ce jour-là, même avec correspondance.", undefined, go);
  }

  private note(
    day: DayAvailability,
    via: ViaSearch | undefined,
    hidden: number,
    shown: number,
  ): (Node | string | null)[] {
    if (via?.state === "running") {
      return [
        `Recherche avec correspondance… ${via.checked} liaison${via.checked > 1 ? "s" : ""} vérifiée${via.checked > 1 ? "s" : ""}.`,
      ];
    }
    const complete = this.isComplete(day, via);
    const at = this.measured.get(this.date);
    return [
      !complete
        ? "Vérification incomplète : il peut manquer des places. "
        : at
          ? `Vérifié en direct à ${frTime(new Date(at))}. `
          : null,
      via?.state === "done" && via.result.truncated
        ? `Les ${MAX_JOURNEYS} premiers trajets sont affichés : resserrez les horaires pour voir les suivants. `
        : null,
      hidden && shown ? `${hidden} train${hidden > 1 ? "s" : ""} hors de vos filtres. ` : null,
      via
        ? null
        : button(
            "Chercher aussi avec correspondance",
            "link",
            () => void this.searchVia(this.date),
          ),
      button(complete ? "Actualiser" : "Revérifier", "link", () => this.refresh()),
      copyLinkButton(),
    ];
  }

  private async searchVia(date: string): Promise<void> {
    const trip = this.trip;
    if (!trip || this.via.get(date)?.state === "running") return;
    // Autre jour, autre trajet, autre réglage ou écran quitté : on cesse d'interroger.
    const token = Symbol(date);
    this.viaToken = token;
    const alive = (): boolean => this.viaToken === token;
    const show = (search: ViaSearch): void => {
      if (!alive()) return;
      this.via.set(date, search);
      this.renderDay();
    };
    show({ state: "running", checked: 0 });
    const job = (async (): Promise<void> => {
      try {
        const all = await this.repo.allTrainsAnyOn(date);
        if (!alive()) return;
        const trains = stillToCome(all).filter((t) => trainWithinHours(t, hourFilter.value));
        const result = await planLiveJourneys(
          trains,
          trip.from,
          trip.to,
          {
            maxLegs: Number(this.legsSelect.value),
            minTransferMinutes: Number(this.transferSelect.value),
            hub: (s) => this.stations.hub(s),
            transferMinutes: (a, b) => this.stations.transferMinutes(a, b),
            serves: (e, s) => this.stations.serves(e, s),
          },
          this.verifier(date, alive),
          {
            alive,
            target: MAX_JOURNEYS,
            minSeats: Number(this.seatsSelect.value),
            known: (o, d) => this.freePlaces.known(o, d, date),
          },
          (checked) => show({ state: "running", checked }),
        );
        show({ state: "done", result });
      } catch (e) {
        show({ state: "error", message: (e as Error).message });
      }
    })();
    this.viaRunning = job;
    await job;
  }

  /** Trajets gardés, et de quoi garder ou retirer celui qui est affiché. */
  private renderSaved(): void {
    const from = this.pair.fromValue;
    const to = this.pair.toValue;
    const current = from && to && from !== to ? { from, to } : null;
    const list = pinnedTrips();
    clear(this.saved);
    if (current) {
      const pinned = isPinned(list, current);
      this.saved.appendChild(
        button(pinned ? "Ne plus garder ce trajet" : "Garder ce trajet", "link", () => {
          togglePinnedTrip(current);
          this.renderSaved();
        }),
      );
    }
    for (const t of list) {
      if (current && tripKey(t) === tripKey(current)) continue;
      this.saved.appendChild(
        button(`${prettyStation(t.from)} → ${prettyStation(t.to)}`, "chip", () => {
          this.pair.set(t.from, t.to);
          void this.run();
        }),
      );
    }
  }
}

/** « Direct », suivi de ce qui change d'un train à l'autre. */
function directLabel(j: Journey, shared: { from?: string; to?: string }): string {
  const { origin, destination } = j.legs[0];
  if (!shared.from && !shared.to) return `${prettyStation(origin)} → ${prettyStation(destination)}`;
  if (!shared.to) return `Direct pour ${prettyStation(destination)}`;
  if (!shared.from) return `Direct depuis ${prettyStation(origin)}`;
  return "Direct";
}
