import type { FreePlacesRepository } from "@/data/FreePlacesRepository";
import type { StationRepository } from "@/data/StationRepository";
import type { TgvmaxRepository } from "@/data/TgvmaxRepository";
import { stillToCome } from "@/domain/hours";
import { confirmDates } from "@/domain/liveDates";
import type { Verifier } from "@/domain/liveJourneys";
import type { Train } from "@/domain/models";
import {
  asJourney,
  datesBetween,
  groupByDate,
  planDatedTrips,
  planDayTrips,
  planWeekends,
  type TrainsByDate,
} from "@/domain/roundtrip";
import { formatDuration, hhmmToMinutes } from "@/domain/time";
import { addDays, frDateFull, frTime, iso, isStale, today } from "@/lib/dates";
import { Latest } from "@/lib/latest";
import { pref, setPref } from "@/lib/prefs";
import { prettyStation } from "@/lib/text";
import { createBoard, messageRow, pendingRows, trainRow } from "../components/board";
import { createFilters } from "../components/filters";
import { rememberedSelect } from "../components/options";
import { segmented } from "../components/segmented";
import { copyLinkButton } from "../components/share";
import { StationPair } from "../components/StationPair";
import { WINDOW_DAYS, windowDates } from "../components/windowCalendar";
import { button, el, field } from "../dom";
import type { View } from "./View";

type Formula = "day" | "weekend" | "dates";
type Side = "out" | "back";
const FORMULAS: Formula[] = ["day", "weekend", "dates"];

/** Combinaisons montrées en mode « Mes dates » : au-delà, on ne choisit plus. */
const MAX_COMBOS = 30;

/** « Aller-retour » : les jours où il reste des places dans les deux sens. */
export class RoundtripView implements View {
  readonly id = "aller-retour";
  readonly label = "Aller-retour";
  readonly element: HTMLElement;
  onStateChange?: () => void;

  private readonly pair: StationPair;
  private readonly formula;
  private readonly stay: HTMLSelectElement;
  private readonly nights: HTMLSelectElement;
  private readonly early: HTMLSelectElement;
  private readonly late: HTMLSelectElement;
  private readonly range: Record<"outFrom" | "outTo" | "backFrom" | "backTo", HTMLInputElement>;
  private readonly rangeBox: HTMLElement;
  private readonly stayField: HTMLElement;
  private readonly nightsField: HTMLElement;
  private readonly filters;
  private readonly board = createBoard();
  private out: TrainsByDate = {};
  private back: TrainsByDate = {};
  /** Trains des deux sens d'après le jeu ouvert, `null` pendant le chargement. */
  private source: Record<Side, TrainsByDate> | null = null;
  /** Journées encore à vérifier, par sens. */
  private todo: Record<Side, string[]> = { out: [], back: [] };
  /** Journées vérifiables, et celles restées sans réponse (« out|2027-01-05 »). */
  private total = 0;
  private readonly unverified = new Set<string>();
  /** Instant de la plus ancienne mesure utilisée. */
  private measured = Infinity;
  /** Combinaisons trouvées en mode « Mes dates ». */
  private combos = 0;
  private started = false;
  private visible = false;
  /** Change quand l'écran est quitté : arrête ses vérifications. */
  private visit = 0;
  private verifying = -1;
  private loadedAt = 0;
  private isCurrent: () => boolean = () => false;
  /** Le lien ouvert désigne une gare absente du catalogue. */
  private unknownStation = false;
  private readonly latest = new Latest();

  constructor(
    private readonly repo: TgvmaxRepository,
    stations: StationRepository,
    private readonly freePlaces: FreePlacesRepository,
  ) {
    this.pair = new StationPair(stations, { onChange: () => void this.run() });
    this.formula = segmented<Formula>(
      "Formule",
      [
        ["day", "Journée"],
        ["weekend", "Week-end"],
        ["dates", "Mes dates"],
      ],
      pref("allerRetour.formule", "day", FORMULAS) as Formula,
      (value) => {
        setPref("allerRetour.formule", value);
        void this.run();
      },
    );
    this.stay = rememberedSelect(
      "allerRetour.surPlace",
      [
        ["180", "3 h au moins"],
        ["240", "4 h au moins"],
        ["300", "5 h au moins"],
        ["360", "6 h au moins"],
        ["480", "8 h au moins"],
      ],
      "240",
      () => this.render(),
    );
    this.nights = rememberedSelect(
      "allerRetour.nuits",
      [
        ["0", "Peu importe"],
        ["1", "1 nuit au moins"],
        ["2", "2 nuits au moins"],
        ["3", "3 nuits au moins"],
      ],
      "0",
      () => this.render(),
    );
    this.early = rememberedSelect(
      "allerRetour.pasAvant",
      [
        ["0", "Peu importe"],
        ["360", "06:00"],
        ["420", "07:00"],
        ["480", "08:00"],
        ["540", "09:00"],
        ["600", "10:00"],
      ],
      "0",
      () => this.render(),
    );
    this.late = rememberedSelect(
      "allerRetour.pasApres",
      [
        ["0", "Peu importe"],
        ["1080", "18:00"],
        ["1200", "20:00"],
        ["1260", "21:00"],
        ["1320", "22:00"],
      ],
      "0",
      () => this.render(),
    );
    const date = (offset: number): HTMLInputElement => {
      const input = el("input", {
        type: "date",
        min: iso(today()),
        max: iso(addDays(today(), WINDOW_DAYS - 1)),
        value: iso(addDays(today(), offset)),
      });
      input.addEventListener("change", () => void this.run());
      return input;
    };
    this.range = { outFrom: date(0), outTo: date(7), backFrom: date(2), backTo: date(10) };
    this.rangeBox = el("div", { class: "ranges" }, [
      field("Aller, du", this.range.outFrom),
      field("au", this.range.outTo),
      field("Retour, du", this.range.backFrom),
      field("au", this.range.backTo),
    ]);
    this.stayField = field("Temps sur place", this.stay);
    this.nightsField = field("Nuits sur place", this.nights);
    this.filters = createFilters([
      {
        element: this.stayField,
        active: () => this.formula.value === "day" && this.stay.value !== "240",
      },
      {
        element: this.nightsField,
        active: () => this.formula.value === "dates" && this.nights.value !== "0",
      },
      { element: field("Aller après", this.early), active: () => this.early.value !== "0" },
      { element: field("Retour avant", this.late), active: () => this.late.value !== "0" },
    ]);
    this.element = el("section", { class: "view view-round" }, [
      el("div", { class: "side" }, [
        el("div", { class: "search" }, [this.pair.element, this.formula.element, this.rangeBox]),
        this.filters.element,
      ]),
      el("div", { class: "main" }, [this.board.element]),
    ]);
    this.layout();
    this.idle();
  }

  activate(): void {
    this.visible = true;
    if (this.started) {
      if (isStale(this.loadedAt)) void this.run();
      else void this.verify();
      return;
    }
    if (this.unknownStation) {
      this.idle("Une gare de ce lien n'existe pas dans les données MAX. Choisissez-la à nouveau.");
      return;
    }
    if (!this.pair.fromValue && !this.pair.toValue) {
      const [from, to] = pref("trajet.dernier", "").split("|");
      this.pair.set(from, to);
    }
    if (this.pair.fromValue && this.pair.toValue) void this.run();
  }

  deactivate(): void {
    this.visible = false;
    this.visit += 1;
    this.verifying = -1;
  }

  state(): Record<string, string> {
    const base = {
      from: this.pair.fromValue ?? "",
      to: this.pair.toValue ?? "",
      formule: this.formula.value,
    };
    if (this.formula.value !== "dates") return base;
    const { outFrom, outTo, backFrom, backTo } = this.range;
    return {
      ...base,
      aller: `${outFrom.value}_${outTo.value}`,
      retour: `${backFrom.value}_${backTo.value}`,
    };
  }

  restore(params: Record<string, string>): void {
    this.pair.set(params.from, params.to);
    this.unknownStation = Boolean(
      (params.from && !this.pair.fromValue) || (params.to && !this.pair.toValue),
    );
    this.latest.cancel();
    if (FORMULAS.includes(params.formule as Formula)) {
      this.formula.value = params.formule as Formula;
    }
    const valid = windowDates();
    const put = (raw: string | undefined, a: HTMLInputElement, b: HTMLInputElement): void => {
      const [x, y] = (raw ?? "").split("_");
      if (valid.includes(x) && valid.includes(y)) [a.value, b.value] = [x, y];
    };
    put(params.aller, this.range.outFrom, this.range.outTo);
    put(params.retour, this.range.backFrom, this.range.backTo);
    this.started = false; // `activate` relancera la recherche
  }

  private layout(): void {
    const formula = this.formula.value;
    this.rangeBox.hidden = formula !== "dates";
    this.stayField.hidden = formula !== "day";
    this.nightsField.hidden = formula !== "dates";
    this.filters.refresh();
  }

  private idle(message = "Choisissez une gare de départ et une gare d'arrivée."): void {
    this.board.title("Aller-retour");
    this.board.busy(false);
    this.board.rows(messageRow(message));
    this.board.note("Trains directs seulement, avec une place MAX à l'aller et au retour.");
  }

  /** Les journées utiles à la formule : inutile de vérifier un mardi pour un week-end. */
  private wanted(): { out: string[]; back: string[] } {
    const dates = windowDates();
    if (this.formula.value === "day") return { out: dates, back: dates };
    if (this.formula.value === "weekend") {
      const dow = (d: string): number => new Date(`${d}T12:00:00`).getDay();
      return {
        out: dates.filter((d) => dow(d) === 5 || dow(d) === 6),
        back: dates.filter((d) => dow(d) === 0 || dow(d) === 1),
      };
    }
    const { outFrom, outTo, backFrom, backTo } = this.range;
    const inWindow = (d: string): boolean => dates.includes(d);
    return {
      out: datesBetween(outFrom.value, outTo.value).filter(inWindow),
      back: datesBetween(backFrom.value, backTo.value).filter(inWindow),
    };
  }

  private async run(): Promise<void> {
    this.layout();
    this.onStateChange?.();
    const from = this.pair.fromValue;
    const to = this.pair.toValue;
    if (!from || !to || from === to) {
      this.latest.cancel();
      this.started = false;
      this.idle(from && from === to ? "Choisissez deux gares différentes." : undefined);
      return;
    }
    const wanted = this.wanted();
    if (!wanted.out.length || !wanted.back.length) {
      this.latest.cancel();
      this.started = false;
      this.idle("Vérifiez vos dates : la fin d'une période doit suivre son début.");
      return;
    }
    const isCurrent = this.latest.begin();
    this.isCurrent = isCurrent;
    this.loadedAt = Date.now();
    this.unknownStation = false;
    this.started = true;
    this.verifying = -1;
    this.source = null;
    this.out = {};
    this.back = {};
    this.unverified.clear();
    this.measured = Infinity;
    this.render();
    try {
      const [out, back] = (
        await Promise.all([
          this.repo.windowTrainsAny(from, to),
          this.repo.windowTrainsAny(to, from),
        ])
      ).map((trains) => groupByDate(stillToCome(trains)));
      if (!isCurrent()) return;
      // Dans la journée, un sens sans train condamne l'autre : on ne vérifie rien.
      const usable = (dates: string[], own: TrainsByDate, other: TrainsByDate): string[] =>
        dates.filter(
          (d) => own[d]?.length && (this.formula.value !== "day" || Boolean(other[d]?.length)),
        );
      this.source = { out, back };
      this.todo = { out: usable(wanted.out, out, back), back: usable(wanted.back, back, out) };
      this.total = this.todo.out.length + this.todo.back.length;
    } catch (e) {
      if (!isCurrent()) return;
      this.started = false; // un filtre ne doit pas conclure sur des données absentes
      this.board.busy(false);
      this.board.rows(
        messageRow("Les données SNCF ne répondent pas.", (e as Error).message, {
          label: "Réessayer",
          onClick: () => this.refresh(),
        }),
      );
      this.board.note();
      return;
    }
    this.render();
    await this.verify();
  }

  private refresh(): void {
    this.freePlaces.retryNow();
    void this.run();
  }

  /** Vérifie les journées restantes ; reprend là où l'on s'était arrêté. */
  private async verify(): Promise<void> {
    const { source, isCurrent, visit } = this;
    if (!source || !this.visible || !isCurrent() || this.verifying === visit) return;
    this.verifying = visit;
    const alive = (): boolean => isCurrent() && this.visit === visit;
    const verifyOn =
      (date: string): Verifier =>
      async (o, d) => {
        const day = await this.freePlaces.day(o, d, date, alive);
        if (day?.at && alive()) this.measured = Math.min(this.measured, day.at);
        return day?.byTrain ?? null;
      };
    const confirm = (side: Side): Promise<void> =>
      confirmDates(
        source[side],
        this.todo[side],
        verifyOn,
        (date, day) => {
          // Une journée ratée peut être annoncée deux fois : on compte par date.
          this[side][date] = day.trains;
          if (day.source === "open") this.unverified.add(`${side}|${date}`);
          else this.unverified.delete(`${side}|${date}`);
          this.todo[side] = this.todo[side].filter((d) => d !== date);
          this.render();
        },
        { alive, concurrency: 2 },
      );
    await Promise.all([confirm("out"), confirm("back")]);
    if (alive()) this.verifying = -1;
  }

  private render(): void {
    this.filters.refresh();
    const from = this.pair.fromValue;
    const to = this.pair.toValue;
    if (!this.started || !from || !to) return;
    const early = Number(this.early.value);
    const late = Number(this.late.value);
    const out = keep(this.out, (t) => hhmmToMinutes(t.departure) >= early);
    const back = keep(this.back, (t) => !late || hhmmToMinutes(t.departure) <= late);
    const rows =
      this.formula.value === "day"
        ? this.dayRows(out, back)
        : this.formula.value === "weekend"
          ? this.weekendRows(out, back)
          : this.datedRows(out, back);
    const pending = this.todo.out.length + this.todo.back.length;
    const busy = !this.source || pending > 0;
    this.board.title(`${prettyStation(from)} ⇄ ${prettyStation(to)}`);
    this.board.busy(busy);
    const tail = busy ? pendingRows(rows.length ? 1 : 3) : rows.length ? [] : [this.nothing()];
    this.board.rows(...rows, ...tail);
    if (busy) {
      this.board.note(
        this.source
          ? `Vérification en direct, encore ${pending} journée${pending > 1 ? "s" : ""}…`
          : "Chargement des trains…",
      );
      return;
    }
    const missed = this.unverified.size;
    this.board.note(
      this.formula.value === "dates" && this.combos > MAX_COMBOS
        ? `Les ${MAX_COMBOS} premières combinaisons sur ${this.combos} : resserrez vos dates pour voir les autres. `
        : null,
      missed
        ? `${missed} journée${missed > 1 ? "s" : ""} sans vérification en direct : il peut manquer des places. `
        : this.total && this.measured < Infinity
          ? `Toutes les journées ont été vérifiées en direct, la plus ancienne à ${frTime(new Date(this.measured))}. `
          : null,
      button(missed ? "Revérifier" : "Actualiser", "link", () => this.refresh()),
      copyLinkButton(),
    );
  }

  /** Pourquoi il n'y a rien : pas de train, pas de réponse, ou pas de place. */
  private nothing(): HTMLElement {
    const elsewhere =
      "Essayez une autre formule, ou cherchez l'aller et le retour séparément dans Trajet, avec correspondance.";
    if (!this.total) {
      return messageRow("Aucun train direct dans les deux sens sur ces dates.", elsewhere);
    }
    return this.unverified.size
      ? messageRow(
          "Aucun aller-retour confirmé avec ces réglages.",
          "Tout n'a pas pu être vérifié : il reste peut-être des places.",
        )
      : messageRow("Aucun aller-retour à 0 € avec ces réglages.", elsewhere);
  }

  private dayRows(out: TrainsByDate, back: TrainsByDate): HTMLElement[] {
    return planDayTrips(out, back, Number(this.stay.value)).map((t) =>
      group(frDateFull(t.date), `${formatDuration(t.stayMinutes)} sur place`, [
        trainRow(t.outbound, t.date, "Aller"),
        trainRow(t.back, t.date, "Retour"),
      ]),
    );
  }

  private weekendRows(out: TrainsByDate, back: TrainsByDate): HTMLElement[] {
    const list = (dates: string[], by: TrainsByDate, what: string): HTMLElement[] =>
      dates.flatMap((d) =>
        (by[d] ?? []).map((t) => trainRow(t, d, `${what} ${frDateFull(d).split(" ")[0]}`)),
      );
    return planWeekends(out, back, today()).map((w) =>
      group(`Week-end du ${frDateFull(w.saturday)}`, "", [
        ...list(w.departDates, out, "Aller"),
        ...list(w.returnDates, back, "Retour"),
      ]),
    );
  }

  private datedRows(out: TrainsByDate, back: TrainsByDate): HTMLElement[] {
    const journeys = (by: TrainsByDate): Record<string, ReturnType<typeof asJourney>[]> =>
      Object.fromEntries(Object.entries(by).map(([d, list]) => [d, list.map(asJourney)]));
    const trips = planDatedTrips(journeys(out), journeys(back), {
      minNights: Number(this.nights.value),
      maxResults: Infinity,
    });
    this.combos = trips.length;
    return trips
      .slice(0, MAX_COMBOS)
      .map((t) =>
        group(
          `${frDateFull(t.departDate)} → ${frDateFull(t.returnDate)}`,
          t.nights ? `${t.nights} nuit${t.nights > 1 ? "s" : ""}` : "dans la journée",
          [
            trainRow(t.outbound.legs[0], t.departDate, "Aller"),
            trainRow(t.back.legs[0], t.returnDate, "Retour"),
          ],
        ),
      );
  }
}

/** Un aller-retour : son titre, puis ses trains. */
function group(title: string, aside: string, rows: HTMLElement[]): HTMLElement {
  return el("li", { class: "row-group" }, [
    el("h3", {}, [title, aside ? el("small", { text: aside }) : null]),
    el("ul", {}, rows),
  ]);
}

function keep(map: TrainsByDate, pred: (t: Train) => boolean): TrainsByDate {
  return Object.fromEntries(
    Object.entries(map)
      .map(([d, list]) => [d, list.filter(pred)] as const)
      .filter(([, list]) => list.length),
  );
}
