// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FreePlacesRepository } from "@/data/FreePlacesRepository";
import { StationRepository } from "@/data/StationRepository";
import type { TgvmaxRepository } from "@/data/TgvmaxRepository";
import type { DaySeats, Train } from "@/domain/models";
import { addDays, iso, today } from "@/lib/dates";
import { setPref } from "@/lib/prefs";
import { hourFilter } from "@/ui/components/hours";
import { ExploreView } from "@/ui/views/ExploreView";
import { RoundtripView } from "@/ui/views/RoundtripView";
import { TripView } from "@/ui/views/TripView";

const PARIS = "PARIS (intramuros)";
const LYON = "LYON (intramuros)";
const stations = new StationRepository();
const day = (n: number): string => iso(addDays(today(), n));
const window31 = Array.from({ length: 31 }, (_, i) => day(i));

const train = (date: string, trainNo = "6601", over: Partial<Train> = {}): Train => ({
  date,
  trainNo,
  departure: "08:00",
  arrival: "10:00",
  axis: "SUD EST",
  origin: PARIS,
  destination: LYON,
  originCode: "FRPLY",
  destinationCode: "FRLPD",
  hasMaxSeat: false,
  ...over,
});
const back = (date: string, over: Partial<Train> = {}): Train =>
  train(date, "6602", {
    departure: "18:00",
    arrival: "20:00",
    origin: LYON,
    destination: PARIS,
    originCode: "FRLPD",
    destinationCode: "FRPLY",
    ...over,
  });

const AT = Date.parse("2026-12-25T09:41:00Z"); // 10:41 à Paris
const seats = (date: string, byTrain: Record<string, number>): DaySeats => ({
  date,
  seats: 0,
  trains: 0,
  minSeats: 0,
  ratio: 0,
  byTrain,
  at: AT,
});

type Ask = (o: string, d: string, date: string, wanted?: () => boolean) => Promise<DaySeats | null>;
const relay = (ask: Ask) => {
  const spy = vi.fn(ask);
  const known = (): boolean => false;
  const retryNow = (): void => undefined;
  return { spy, repo: { day: spy, known, retryNow } as unknown as FreePlacesRepository };
};
const down = () => relay(async () => null);
const open = () => relay(async (_o, _d, date) => seats(date, { "6601": 4, "6602": 4 }));

const data = (over: Partial<Record<keyof TgvmaxRepository, unknown>>): TgvmaxRepository =>
  ({
    windowTrainsAny: async () => [],
    allTrainsAnyOn: async () => [],
    stationTrainsAny: async () => [],
    ...over,
  }) as unknown as TgvmaxRepository;

const flush = async (n = 30): Promise<void> => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setTimeout(r, 0));
};
const text = (root: Element, selector: string): string =>
  root.querySelector(selector)?.textContent ?? "";
const byLabel = (root: Element, label: string): HTMLButtonElement | undefined =>
  [...root.querySelectorAll("button")].find((b) => b.textContent === label);
const choose = (root: Element, option: string): void => {
  const select = [...root.querySelectorAll("select")].find((s) =>
    [...s.options].some((o) => o.textContent === option),
  );
  if (!select) throw new Error(`pas de choix « ${option} »`);
  select.value = [...select.options].find((o) => o.textContent === option)?.value ?? "";
  select.dispatchEvent(new Event("change"));
};

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  Element.prototype.scrollIntoView = () => undefined;
  document.body.replaceChildren();
  hourFilter.set({ after: 0, before: 0 });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Avance l'horloge sans toucher aux minuteries : l'onglet est resté ouvert. */
const clock = (instant: string): void => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(instant) });
};

describe("Trajet", () => {
  const mount = (repo: TgvmaxRepository, places: FreePlacesRepository, date = day(1)): TripView => {
    const view = new TripView(repo, stations, places);
    document.body.append(view.element);
    view.restore({ from: PARIS, to: LYON, date });
    view.activate();
    return view;
  };

  it("n'annonce pas « plus de place » quand la vérification a échoué", async () => {
    const list = [train(day(1))];
    const view = mount(
      data({ windowTrainsAny: async () => list, allTrainsAnyOn: async () => list }),
      down().repo,
    );
    await flush();
    expect(text(view.element, ".board-rows")).not.toContain("Plus de place");
    expect(text(view.element, ".board-rows")).toContain("Aucune place confirmée");
    expect(byLabel(view.element, "Revérifier")).toBeDefined();
  });

  it("ne se dit pas vérifié un jour absent de l'export SNCF", async () => {
    const view = mount(
      data({ windowTrainsAny: async () => [train(day(1))] }),
      open().repo,
      day(30),
    );
    await flush();
    const shown = text(view.element, ".board");
    expect(shown).not.toContain("Vérifié en direct");
    expect(shown).not.toContain("Plus de place");
    expect(shown).toContain("Aucun train ce jour-là dans l'export SNCF");
  });

  it("donne l'heure de la mesure, à Paris", async () => {
    const view = mount(data({ windowTrainsAny: async () => [train(day(1))] }), open().repo);
    await flush();
    expect(text(view.element, ".board-note")).toContain("Vérifié en direct à 10:41");
  });

  it("garde l'erreur et « Réessayer » quand on touche à un filtre", async () => {
    const view = mount(
      data({ windowTrainsAny: async () => Promise.reject(new Error("503")) }),
      down().repo,
    );
    await flush();
    choose(view.element, "2 voyageurs");
    await flush();
    expect(text(view.element, ".board-rows")).toContain("Les données SNCF ne répondent pas");
    expect(byLabel(view.element, "Réessayer")).toBeDefined();
    expect(view.element.querySelector(".board")?.getAttribute("aria-busy")).toBe("false");
    expect(text(view.element, ".board-note")).toBe("");
  });

  it("dit que la correspondance a échoué même quand il y a des directs", async () => {
    const view = mount(
      data({
        windowTrainsAny: async () => [train(day(1))],
        allTrainsAnyOn: async () => Promise.reject(new Error("503")),
      }),
      open().repo,
    );
    await flush();
    byLabel(view.element, "Chercher aussi avec correspondance")?.click();
    await flush();
    expect(text(view.element, ".board-rows")).toContain("Direct");
    expect(text(view.element, ".board-rows")).toContain(
      "La recherche avec correspondance n'a pas abouti",
    );
    expect(byLabel(view.element, "Réessayer")).toBeDefined();
  });

  it("vérifie tout de suite le jour cliqué", async () => {
    const list = window31.slice(1).map((d) => train(d));
    const { spy, repo } = relay(() => new Promise(() => undefined)); // rien ne répond
    const view = mount(data({ windowTrainsAny: async () => list }), repo);
    await flush();
    const cells = view.element.querySelectorAll<HTMLButtonElement>(".day");
    cells[20].click();
    await flush();
    expect(spy.mock.calls.map((c) => c[2])).toContain(day(20));
  });

  it("cesse d'interroger quand l'écran est quitté, et reprend au retour", async () => {
    const list = window31.slice(1).map((d) => train(d));
    const release: Array<() => void> = [];
    const { spy, repo } = relay(
      (_o, _d, date, wanted) =>
        new Promise((resolve) =>
          release.push(() => resolve(wanted?.() ? seats(date, { "6601": 4 }) : null)),
        ),
    );
    const view = mount(data({ windowTrainsAny: async () => list }), repo);
    await flush();
    view.element.hidden = true;
    view.deactivate();
    const before = spy.mock.calls.length;
    release.splice(0).forEach((f) => f());
    await flush();
    expect(spy.mock.calls.length).toBe(before);

    view.element.hidden = false;
    view.activate();
    for (let i = 0; i < 40; i += 1) {
      await flush(3);
      release.splice(0).forEach((f) => f());
    }
    expect(view.element.querySelectorAll(".day.has-trains")).toHaveLength(30);
    expect(view.element.querySelectorAll(".day.is-open")).toHaveLength(0);
    expect(text(view.element, ".cal-note")).toContain("30 jours avec un train direct");
  });

  it("caché, il ne cherche rien quand les horaires changent ailleurs", async () => {
    const all = vi.fn(async () => [train(day(1))]);
    const places = relay(async (_o, _d, date) => seats(date, {}));
    const view = mount(
      data({ windowTrainsAny: async () => [train(day(1))], allTrainsAnyOn: all }),
      places.repo,
    );
    await flush();
    view.element.hidden = true;
    view.deactivate();
    all.mockClear();
    hourFilter.set({ after: 360 });
    await flush();
    expect(all).not.toHaveBeenCalled();
  });

  it("un lien vers une gare inconnue arrête la recherche en cours", async () => {
    const list = window31.slice(1).map((d) => train(d));
    const release: Array<() => void> = [];
    const { spy, repo } = relay(
      (_o, _d, date) =>
        new Promise((resolve) => release.push(() => resolve(seats(date, { "6601": 4 })))),
    );
    const view = mount(data({ windowTrainsAny: async () => list }), repo);
    await flush();
    const before = spy.mock.calls.length;
    view.restore({ from: "GARE QUI N'EXISTE PAS", to: LYON });
    view.activate();
    release.splice(0).forEach((f) => f());
    await flush();
    expect(spy.mock.calls.length).toBe(before);
    expect(text(view.element, ".cal-note")).toBe("");
  });

  it("garde le focus dans le tableau quand le bouton activé disparaît", async () => {
    const view = mount(
      data({
        windowTrainsAny: async () => [train(day(1))],
        allTrainsAnyOn: () => new Promise(() => undefined),
      }),
      open().repo,
    );
    await flush();
    const search = byLabel(view.element, "Chercher aussi avec correspondance");
    search?.focus();
    search?.click();
    await flush();
    expect(view.element.querySelector(".board")?.contains(document.activeElement)).toBe(true);
  });
});

describe("onglet laissé ouvert", () => {
  const leave = (view: { element: HTMLElement; activate(): void; deactivate(): void }): void => {
    view.deactivate();
    view.activate();
  };
  const fresh = relay(async (_o, _d, date) => ({
    ...seats(date, { "6601": 4, "6602": 4 }),
    at: Date.now(),
  }));

  it("Trajet repart du jour, sans les trains de la veille", async () => {
    clock("2026-12-25T07:00:00+01:00");
    const load = vi.fn(async () => window31.map((_, i) => train(day(i))));
    const view = new TripView(data({ windowTrainsAny: load }), stations, fresh.repo);
    view.restore({ from: PARIS, to: LYON, date: day(0) });
    view.activate();
    await flush();
    expect(text(view.element, ".board-aside")).toBe("vendredi 25 décembre");
    clock("2026-12-26T09:00:00+01:00");
    leave(view);
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(text(view.element, ".board-aside")).toBe("samedi 26 décembre");
    expect(text(view.element, ".board-note")).not.toContain("07:00");
    expect(view.element.querySelector(".day")?.textContent).toContain("26/12");
  });

  it("Aller-retour recharge aussi", async () => {
    clock("2026-12-25T07:00:00+01:00");
    const load = vi.fn(async (from: string) =>
      window31.map((_, i) => (from === PARIS ? train(day(i)) : back(day(i)))),
    );
    const view = new RoundtripView(data({ windowTrainsAny: load }), stations, fresh.repo);
    view.restore({ from: PARIS, to: LYON, formule: "day" });
    view.activate();
    await flush(80);
    expect(text(view.element, ".row-group h3")).toContain("vendredi 25 décembre");
    clock("2026-12-26T09:00:00+01:00");
    leave(view);
    await flush(80);
    expect(text(view.element, ".row-group h3")).toContain("dimanche 27 décembre");
  });

  it("Où partir retire les trains partis depuis", async () => {
    clock("2026-12-26T07:00:00+01:00");
    const load = vi.fn(async () => [
      train("2026-12-26", "6601"),
      train("2026-12-26", "6603", { departure: "20:00", arrival: "22:00" }),
    ]);
    const view = new ExploreView(data({ stationTrainsAny: load }), stations, fresh.repo);
    view.restore({ mode: "from", station: PARIS, date: "2026-12-26", vue: "liste" });
    view.activate();
    await flush();
    expect(text(view.element, ".board-rows")).toContain("2 trains");
    clock("2026-12-26T10:00:00+01:00");
    leave(view);
    await flush();
    expect(text(view.element, ".board-rows")).toContain("1 train,");
  });

  it("un aller-retour entre écrans ne recharge rien", async () => {
    const load = vi.fn(async () => [train(day(1))]);
    const view = new TripView(data({ windowTrainsAny: load }), stations, fresh.repo);
    view.restore({ from: PARIS, to: LYON, date: day(1) });
    view.activate();
    await flush();
    leave(view);
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("Trajet, calendrier", () => {
  it("dit « annoncé » quand l'export ne liste aucun direct ce jour-là", async () => {
    const view = new TripView(
      data({ windowTrainsAny: async () => [train(day(1))] }),
      stations,
      open().repo,
    );
    view.restore({ from: PARIS, to: LYON, date: day(1) });
    view.activate();
    await flush();
    const cells = view.element.querySelectorAll(".day");
    expect(cells[30].getAttribute("aria-label")).toContain("aucun train direct annoncé");
    expect(cells[1].getAttribute("aria-label")).toContain("1 train direct");
  });

  it("sa note suit les filtres après un départ en pleine vérification", async () => {
    let asked = 0;
    const { repo } = relay((_o, _d, date) => {
      if (date === day(2)) return Promise.resolve(seats(date, { "6601": 1 }));
      asked += 1;
      if (asked === 1) return Promise.resolve(null); // ratée, elle sera redemandée
      return new Promise(() => undefined);
    });
    const list = [train(day(1), "6601", { hasMaxSeat: true }), train(day(2))];
    const view = new TripView(data({ windowTrainsAny: async () => list }), stations, repo);
    document.body.append(view.element);
    view.restore({ from: PARIS, to: LYON, date: day(1) });
    view.activate();
    await flush();
    view.deactivate();
    view.activate();
    await flush();
    expect(text(view.element, ".cal-note")).toContain("2 jours avec un train direct");
    choose(view.element, "2 voyageurs");
    expect(view.element.querySelectorAll(".day.has-trains")).toHaveLength(1);
    expect(text(view.element, ".cal-note")).toContain("1 jour avec un train direct");
  });
});

describe("Où partir", () => {
  const mount = (
    repo: TgvmaxRepository,
    places: FreePlacesRepository,
    params: Record<string, string> = {},
  ): ExploreView => {
    const view = new ExploreView(repo, stations, places);
    document.body.append(view.element);
    view.restore({ mode: "from", station: PARIS, date: day(1), vue: "liste", ...params });
    view.activate();
    return view;
  };
  /** Le texte réellement visible : les panneaux masqués ne comptent pas. */
  const visible = (view: ExploreView): string =>
    [...(view.element.querySelector(".main")?.children ?? [])]
      .filter((n) => !(n as HTMLElement).hidden)
      .map((n) => n.textContent)
      .join(" ");

  it("une gare non vérifiée ne se dit pas pleine, et se revérifie", async () => {
    const places = down();
    const view = mount(data({ stationTrainsAny: async () => [train(day(1))] }), places.repo);
    await flush();
    const details = view.element.querySelector<HTMLDetailsElement>(".board details");
    if (!details) throw new Error("aucune gare");
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
    await flush();
    expect(text(view.element, ".row-legs")).not.toContain("Plus de place");
    expect(text(view.element, ".row-legs")).toContain("n'a pas abouti");
    const before = places.spy.mock.calls.length;
    byLabel(view.element, "Revérifier")?.click();
    await flush();
    expect(places.spy.mock.calls.length).toBe(before + 1);
  });

  it("montre l'erreur dans le panneau visible, carte comprise", async () => {
    const view = mount(
      data({ stationTrainsAny: async () => Promise.reject(new Error("503")) }),
      down().repo,
      { vue: "carte" },
    );
    await flush();
    expect(visible(view)).toContain("Les données SNCF ne répondent pas");
    expect(visible(view)).toContain("Réessayer");
  });

  it("après une carte qui ne charge pas, la liste s'affiche", async () => {
    vi.doMock("@/ui/map/StationMap", () => {
      throw new Error("fichier retiré");
    });
    const view = mount(data({ stationTrainsAny: async () => [train(day(1))] }), open().repo, {
      vue: "carte",
    });
    await flush();
    expect(visible(view)).toContain("La carte n'a pas pu se charger");
    byLabel(view.element, "Liste")?.click();
    await flush();
    vi.doUnmock("@/ui/map/StationMap");
    expect(visible(view)).toContain("Lyon");
    expect(visible(view)).not.toContain("La carte n'a pas pu");
  });

  it("sans gare, dit quoi faire même sur la carte", async () => {
    const view = mount(data({}), down().repo, { station: "", vue: "carte" });
    await flush();
    expect(visible(view)).toContain("Choisissez une gare");
  });

  it("un lien vers l'ancien tableau « 31 jours » ouvre la liste", async () => {
    const view = mount(data({ stationTrainsAny: async () => [train(day(1))] }), open().repo, {
      vue: "mois",
    });
    await flush();
    expect(view.state().vue).toBe("liste");
    expect(byLabel(view.element, "31 jours")).toBeUndefined();
    expect(visible(view)).toContain("Lyon");
  });

  it("dit qu'un lien désigne une gare inconnue au lieu d'en montrer une autre", async () => {
    setPref("explorer.gare", LYON);
    const list = vi.fn(async () => []);
    const view = mount(data({ stationTrainsAny: list }), down().repo, { station: "NULLE PART" });
    await flush();
    expect(visible(view)).toContain("n'existe pas");
    expect(list).not.toHaveBeenCalled();
  });

  it("changer le tri pendant le chargement ne conclut rien", async () => {
    const view = mount(data({ stationTrainsAny: () => new Promise(() => undefined) }), down().repo);
    await flush();
    choose(view.element, "De A à Z");
    expect(visible(view)).not.toContain("Aucun train");
    expect(view.element.querySelector(".board")?.getAttribute("aria-busy")).toBe("true");
  });
});

describe("Aller-retour", () => {
  const mount = (
    repo: TgvmaxRepository,
    places: FreePlacesRepository,
    params: Record<string, string> = {},
  ): RoundtripView => {
    const view = new RoundtripView(repo, stations, places);
    document.body.append(view.element);
    view.restore({ from: PARIS, to: LYON, formule: "day", ...params });
    view.activate();
    return view;
  };
  const both = (days: string[]) =>
    data({
      windowTrainsAny: async (from: string) =>
        days.map((d) => (from === PARIS ? train(d) : back(d))),
    });

  it("après une erreur, un filtre ne fait pas croire à une vérification", async () => {
    const view = mount(
      data({ windowTrainsAny: async () => Promise.reject(new Error("503")) }),
      down().repo,
    );
    await flush();
    choose(view.element, "3 h au moins");
    expect(text(view.element, ".board")).not.toContain("vérifiées en direct");
    expect(text(view.element, ".board")).toContain("Les données SNCF ne répondent pas");
    expect(text(view.element, ".board-note")).toBe("");
  });

  it("ne se dit pas vérifié quand aucun train ne circule", async () => {
    const view = mount(data({}), open().repo);
    await flush();
    expect(text(view.element, ".board")).not.toContain("vérifiées en direct");
    expect(text(view.element, ".board")).toContain("Aucun train direct");
  });

  it("dit combien de combinaisons il laisse de côté", async () => {
    const dates = {
      formule: "dates",
      aller: `${day(1)}_${day(8)}`,
      retour: `${day(3)}_${day(11)}`,
    };
    const view = mount(both(window31.slice(1)), open().repo, dates);
    await flush(120);
    expect(view.element.querySelectorAll(".row-group")).toHaveLength(30);
    expect(text(view.element, ".board-note")).toMatch(/30 premières combinaisons sur \d+/);
  });

  it("cesse d'interroger quand l'écran est quitté, et reprend au retour", async () => {
    const release: Array<() => void> = [];
    const { spy, repo } = relay(
      (_o, _d, date, wanted) =>
        new Promise((resolve) =>
          release.push(() => resolve(wanted?.() ? seats(date, { "6601": 4, "6602": 4 }) : null)),
        ),
    );
    const view = mount(both(window31.slice(1)), repo);
    await flush();
    view.element.hidden = true;
    view.deactivate();
    const before = spy.mock.calls.length;
    release.splice(0).forEach((f) => f());
    await flush();
    expect(spy.mock.calls.length).toBe(before);
    view.element.hidden = false;
    view.activate();
    for (let i = 0; i < 60; i += 1) {
      await flush(3);
      release.splice(0).forEach((f) => f());
    }
    expect(view.element.querySelectorAll(".row-group")).toHaveLength(30);
    expect(text(view.element, ".board-note")).toContain("Toutes les journées");
  });
});
