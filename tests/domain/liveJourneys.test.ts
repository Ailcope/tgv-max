import { describe, expect, it } from "vitest";
import { confirmDay, planLiveJourneys, type Verifier } from "@/domain/liveJourneys";
import type { Train } from "@/domain/models";

function train(
  no: string,
  [oc, dc]: [string, string],
  departure: string,
  arrival: string,
  hasMaxSeat = false,
  withCodes = true,
): Train {
  return {
    date: "2026-12-13",
    trainNo: no,
    departure,
    arrival,
    axis: "NORD",
    origin: oc,
    destination: dc,
    ...(withCodes ? { originCode: oc, destinationCode: dc } : {}),
    hasMaxSeat,
  };
}

/** Vérificateur factice : une table `couple → places par train`, et le journal des appels. */
function fakeVerifier(table: Record<string, Record<string, number> | null>) {
  const calls: string[] = [];
  const verify: Verifier = async (o, d) => {
    const key = `${o}>${d}`;
    calls.push(key);
    return key in table ? table[key] : {};
  };
  return { verify, calls };
}

describe("planLiveJourneys, Lille vers Champagne", () => {
  // Le jeu ouvert marque tout « complet » ; le direct l'est vraiment, pas le détour par Roissy.
  const day = [
    train("9001", ["FRLLE", "FREAH"], "16:00", "19:30"),
    train("12536", ["FRLLE", "FRMLW"], "17:01", "17:51"),
    train("5460", ["FRMLW", "FREAH"], "18:25", "18:55"),
    train("7777", ["FRMLW", "FREAH"], "18:05", "18:40"),
  ];

  it("écarte le direct complet et confirme le trajet par Roissy", async () => {
    const { verify } = fakeVerifier({
      "FRLLE>FREAH": {},
      "FRLLE>FRMLW": { "12536": 12 },
      "FRMLW>FREAH": { "5460": 4 },
    });
    const res = await planLiveJourneys(day, "FRLLE", "FREAH", {}, verify);
    expect(res.failed).toBe(false);
    expect(res.complete).toBe(true);
    expect(res.journeys).toHaveLength(1);
    const legs = res.journeys[0].legs;
    expect(legs.map((l) => l.trainNo)).toEqual(["12536", "5460"]);
    expect(legs.map((l) => l.seats)).toEqual([12, 4]);
    expect(legs.every((l) => l.hasMaxSeat)).toBe(true);
    expect(res.checked).toBe(3);
  });

  it("ne vérifie pas deux fois le même couple", async () => {
    const { verify, calls } = fakeVerifier({
      "FRLLE>FRMLW": { "12536": 1 },
      "FRMLW>FREAH": { "5460": 1 },
    });
    await planLiveJourneys(day, "FRLLE", "FREAH", {}, verify);
    expect(new Set(calls).size).toBe(calls.length);
  });

  it("rend aussi un direct confirmé, avec ses places", async () => {
    const { verify } = fakeVerifier({
      "FRLLE>FREAH": { "9001": 30 },
      "FRLLE>FRMLW": {},
      "FRMLW>FREAH": {},
    });
    const res = await planLiveJourneys(day, "FRLLE", "FREAH", {}, verify);
    expect(res.journeys).toHaveLength(1);
    expect(res.journeys[0].transfers).toBe(0);
    expect(res.journeys[0].legs[0].seats).toBe(30);
  });
});

describe("planLiveJourneys, budget et échec", () => {
  it("s'arrête au budget et le dit : complete est faux", async () => {
    const day = [
      train("1", ["A", "B"], "08:00", "09:00"),
      train("2", ["B", "C"], "09:30", "10:30"),
      train("3", ["C", "D"], "11:00", "12:00"),
    ];
    const { verify, calls } = fakeVerifier({
      "A>B": { "1": 5 },
      "B>C": { "2": 5 },
    });
    const res = await planLiveJourneys(day, "A", "D", {}, verify, { budget: 2 });
    expect(calls).toHaveLength(2);
    expect(res.checked).toBe(2);
    expect(res.complete).toBe(false);
    expect(res.journeys).toEqual([]);
  });

  it("limite chaque tour à perRound vérifications lancées ensemble", async () => {
    const day = [
      train("1", ["A", "B"], "08:00", "09:00"),
      train("2", ["B", "C"], "09:30", "10:30"),
      train("3", ["C", "D"], "11:00", "12:00"),
    ];
    let live = 0;
    let peak = 0;
    const verify: Verifier = async () => {
      live += 1;
      peak = Math.max(peak, live);
      await Promise.resolve();
      live -= 1;
      return { "1": 5, "2": 5, "3": 5 };
    };
    const res = await planLiveJourneys(day, "A", "D", {}, verify, { perRound: 2 });
    expect(peak).toBe(2);
    expect(res.journeys).toHaveLength(1);
    expect(res.complete).toBe(true);
  });

  it("relais en échec : retombe sur l'open data et signale failed", async () => {
    const day = [
      train("1", ["A", "B"], "08:00", "09:00", true),
      train("2", ["A", "B"], "10:00", "11:00", false),
    ];
    const { verify } = fakeVerifier({ "A>B": null });
    const res = await planLiveJourneys(day, "A", "B", {}, verify);
    expect(res.failed).toBe(true);
    expect(res.complete).toBe(false);
    expect(res.journeys.map((j) => j.legs[0].trainNo)).toEqual(["1"]);
  });

  it("un échec isolé ne fait pas échouer l'ensemble", async () => {
    const day = [
      train("1", ["A", "B"], "08:00", "09:00", true),
      train("2", ["B", "C"], "09:30", "10:30"),
      train("3", ["A", "C"], "08:00", "11:00"),
    ];
    const { verify } = fakeVerifier({ "A>B": null, "B>C": { "2": 3 }, "A>C": {} });
    const res = await planLiveJourneys(day, "A", "C", {}, verify);
    expect(res.failed).toBe(false);
    expect(res.journeys).toHaveLength(1);
    expect(res.journeys[0].legs.map((l) => l.trainNo)).toEqual(["1", "2"]);
  });

  it("signale la progression", async () => {
    const day = [
      train("1", ["A", "B"], "08:00", "09:00"),
      train("2", ["B", "C"], "10:00", "11:00"),
    ];
    const seen: number[] = [];
    const { verify } = fakeVerifier({ "A>B": { "1": 1 }, "B>C": { "2": 1 } });
    await planLiveJourneys(day, "A", "C", {}, verify, undefined, (n) => seen.push(n));
    expect(seen.at(-1)).toBe(2);
  });
});

describe("planLiveJourneys, trains sans code", () => {
  it("juge un train sans code d'après l'open data, sans rien vérifier", async () => {
    const day = [
      train("1", ["A", "B"], "08:00", "09:00", true, false),
      train("2", ["A", "B"], "10:00", "11:00", false, false),
    ];
    const { verify, calls } = fakeVerifier({});
    const res = await planLiveJourneys(day, "A", "B", {}, verify);
    expect(calls).toEqual([]);
    expect(res.checked).toBe(0);
    expect(res.complete).toBe(true);
    expect(res.journeys.map((j) => j.legs[0].trainNo)).toEqual(["1"]);
  });

  it("mélange un train sans code et un train vérifié", async () => {
    const day = [
      train("1", ["A", "B"], "08:00", "09:00", true, false),
      train("2", ["B", "C"], "09:30", "10:30"),
    ];
    const { verify, calls } = fakeVerifier({ "B>C": { "2": 2 } });
    const res = await planLiveJourneys(day, "A", "C", {}, verify);
    expect(calls).toEqual(["B>C"]);
    expect(res.journeys).toHaveLength(1);
  });
});

describe("planLiveJourneys, le direct d'abord", () => {
  // Trois détours arrivent avant le direct : sans priorité, il passerait en dernier.
  const day = [
    train("1", ["A", "X"], "06:00", "07:00"),
    train("2", ["X", "Z"], "07:30", "08:30"),
    train("3", ["A", "Y"], "06:10", "07:10"),
    train("4", ["Y", "Z"], "07:40", "08:40"),
    train("5", ["A", "Z"], "19:00", "20:00"),
  ];

  it("vérifie le couple direct seul, avant tout détour", async () => {
    const { verify, calls } = fakeVerifier({ "A>Z": { "5": 8 } });
    const progress: number[] = [];
    const res = await planLiveJourneys(day, "A", "Z", {}, verify, undefined, (n) => {
      if (!progress.length) expect(calls).toEqual(["A>Z"]);
      progress.push(n);
    });
    expect(calls[0]).toBe("A>Z");
    expect(res.journeys.map((j) => j.legs[0].trainNo)).toEqual(["5"]);
  });

  it("un direct invérifiable ne fait pas abandonner les détours", async () => {
    const { verify } = fakeVerifier({ "A>Z": null, "A>X": { "1": 3 }, "X>Z": { "2": 3 } });
    const res = await planLiveJourneys(day, "A", "Z", {}, verify);
    expect(res.failed).toBe(false);
    expect(res.journeys.map((j) => j.legs.map((l) => l.trainNo))).toEqual([["1", "2"]]);
  });
});

describe("planLiveJourneys, objectif", () => {
  it("s'arrête dès que l'objectif est atteint, sans épuiser le budget", async () => {
    const day = [
      train("1", ["A", "B"], "08:00", "09:00"),
      train("2", ["A", "B"], "10:00", "11:00"),
      train("3", ["C", "D"], "10:00", "11:00"),
    ];
    const { verify, calls } = fakeVerifier({ "A>B": { "1": 5, "2": 5 } });
    const res = await planLiveJourneys(day, "A", "B", { maxResults: 2 }, verify);
    expect(res.journeys).toHaveLength(2);
    expect(calls).toEqual(["A>B"]);
  });

  it("tronque les confirmés à l'objectif", async () => {
    const day = [
      train("1", ["A", "B"], "08:00", "09:00"),
      train("2", ["A", "B"], "10:00", "11:00"),
    ];
    const { verify } = fakeVerifier({ "A>B": { "1": 5, "2": 5 } });
    const res = await planLiveJourneys(day, "A", "B", { maxResults: 1 }, verify);
    expect(res.journeys).toHaveLength(1);
    expect(res.journeys[0].legs[0].trainNo).toBe("1");
  });
});

describe("confirmDay", () => {
  const day = [
    train("1", ["A", "B"], "08:00", "09:00"),
    train("2", ["A", "B"], "10:00", "11:00", true),
    train("3", ["A", "C"], "10:00", "12:00", true),
    train("4", ["A", "B"], "12:00", "13:00", true, false),
  ];

  it("garde les trains qui ont des places en direct, avec leur nombre", async () => {
    const { verify, calls } = fakeVerifier({ "A>B": { "1": 7 }, "A>C": {} });
    const res = await confirmDay(day, verify);
    // Le 1 est ouvert en direct malgré l'open data, le 2 est complet malgré lui, le 4 n'a pas de code.
    expect(res.trains.map((t) => [t.trainNo, t.seats])).toEqual([
      ["1", 7],
      ["4", undefined],
    ]);
    expect(res.trains.every((t) => t.hasMaxSeat)).toBe(true);
    expect(res.verified).toBe(2);
    expect(calls.sort()).toEqual(["A>B", "A>C"]);
  });

  it("retombe sur l'open data quand tout échoue, et ne compte aucune vérification", async () => {
    const { verify } = fakeVerifier({ "A>B": null, "A>C": null });
    const res = await confirmDay(day, verify);
    expect(res.verified).toBe(0);
    expect(res.trains.map((t) => t.trainNo)).toEqual(["2", "3", "4"]);
  });
});

describe("planLiveJourneys, ce qu'il promet", () => {
  it("ne se dit pas complet quand un couple n'a pas pu être vérifié", async () => {
    const day = [
      train("1", ["A", "Z"], "08:00", "09:00"),
      train("2", ["A", "B"], "10:00", "11:00"),
      train("3", ["B", "Z"], "12:00", "13:00"),
    ];
    const { verify } = fakeVerifier({ "A>Z": {}, "A>B": null, "B>Z": null });
    const res = await planLiveJourneys(day, "A", "Z", {}, verify);
    expect(res.journeys).toEqual([]);
    expect(res.failed).toBe(false);
    expect(res.complete).toBe(false);
  });

  it("rend un trajet confirmé même si un candidat non vérifié ferait mieux", async () => {
    // Le budget suffit pour A>B et B>Z. Le détour par C, jamais vérifié, part plus
    // tard et arrive plus tôt que 3-4 : il ne doit pas le faire disparaître.
    const day = [
      train("1", ["A", "B"], "06:00", "07:00"),
      train("2", ["B", "Z"], "07:30", "08:30"),
      train("3", ["A", "B"], "10:00", "11:00"),
      train("4", ["B", "Z"], "11:30", "13:00"),
      train("5", ["A", "C"], "10:30", "11:00"),
      train("6", ["C", "Z"], "11:30", "12:30"),
    ];
    const { verify } = fakeVerifier({ "A>B": { "1": 2, "3": 2 }, "B>Z": { "2": 2, "4": 2 } });
    const res = await planLiveJourneys(day, "A", "Z", {}, verify, { budget: 2 });
    expect(res.journeys.map((j) => j.legs.map((l) => l.trainNo))).toEqual([
      ["1", "2"],
      ["3", "4"],
    ]);
    expect(res.complete).toBe(false);
  });

  it("s'arrête quand la recherche est abandonnée", async () => {
    const day = [
      train("1", ["A", "Z"], "08:00", "09:00"),
      train("2", ["A", "B"], "10:00", "11:00"),
      train("3", ["B", "Z"], "12:00", "13:00"),
    ];
    const { verify, calls } = fakeVerifier({});
    await planLiveJourneys(day, "A", "Z", {}, verify, { alive: () => calls.length < 1 });
    expect(calls).toEqual(["A>Z"]);
  });
});

describe("planLiveJourneys, réglages du voyageur", () => {
  // Le 2 part plus tôt et arrive plus tard que le 1 : il n'a d'intérêt que complet le 1.
  const day = [train("1", ["A", "Z"], "09:00", "10:00"), train("2", ["A", "Z"], "08:50", "10:10")];

  it("cherche des places pour tous les voyageurs, au lieu de trier après coup", async () => {
    const { verify } = fakeVerifier({ "A>Z": { "1": 1, "2": 4 } });
    const alone = await planLiveJourneys(day, "A", "Z", {}, verify);
    expect(alone.journeys.map((j) => j.legs[0].trainNo)).toEqual(["1"]);
    const four = await planLiveJourneys(day, "A", "Z", {}, verify, { minSeats: 4 });
    expect(four.journeys.map((j) => j.legs[0].trainNo)).toEqual(["2"]);
  });

  it("dit quand il s'arrête aux premiers trajets", async () => {
    const list = Array.from({ length: 5 }, (_, i) =>
      train(String(i), ["A", "Z"], `1${i}:00`, `1${i}:30`),
    );
    const { verify } = fakeVerifier({ "A>Z": { "0": 1, "1": 1, "2": 1, "3": 1, "4": 1 } });
    const short = await planLiveJourneys(list, "A", "Z", {}, verify, { target: 3 });
    expect([short.journeys.length, short.truncated]).toEqual([3, true]);
    const all = await planLiveJourneys(list, "A", "Z", {}, verify, { target: 9 });
    expect([all.journeys.length, all.truncated]).toEqual([5, false]);
  });

  it("ne compte au budget que les vrais appels : relancer fait avancer", async () => {
    const chain = [
      train("1", ["A", "B"], "08:00", "09:00"),
      train("2", ["B", "Z"], "09:30", "10:30"),
      train("3", ["A", "C"], "11:00", "12:00"),
      train("4", ["C", "Z"], "12:30", "13:30"),
    ];
    const memory = new Set<string>();
    const { verify } = fakeVerifier({
      "A>B": { "1": 2 },
      "B>Z": { "2": 2 },
      "A>C": { "3": 2 },
      "C>Z": { "4": 2 },
    });
    const run = () =>
      planLiveJourneys(
        chain,
        "A",
        "Z",
        {},
        async (o, d) => {
          memory.add(o + d);
          return verify(o, d);
        },
        { budget: 2, known: (o, d) => memory.has(o + d) },
      );
    expect((await run()).complete).toBe(false);
    const second = await run();
    expect(second.complete).toBe(true);
    expect(second.journeys).toHaveLength(2);
  });
});
