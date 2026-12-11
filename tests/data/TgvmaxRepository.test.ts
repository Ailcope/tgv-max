import { describe, expect, it } from "vitest";
import { TgvmaxRepository } from "@/data/TgvmaxRepository";
import type { SncfApiClient } from "@/data/SncfApiClient";

interface Call {
  where: string;
  q: { select?: string; groupBy?: string };
}

/** Faux client : rend les lignes données et garde la requête reçue. */
function fakeApi(rows: unknown[]): { api: SncfApiClient; calls: Call[] } {
  const calls: Call[] = [];
  const api = {
    all: async (where: string, q: Call["q"]) => {
      calls.push({ where, q });
      return rows;
    },
  } as unknown as SncfApiClient;
  return { api, calls };
}

const record = (over: Record<string, string>) => ({
  date: "2026-09-12T00:00:00+00:00",
  train_no: "6201",
  entity: "x",
  axe: "NORD",
  origine: "PARIS (intramuros)",
  origine_iata: "FRPNO",
  destination: "LILLE (intramuros)",
  destination_iata: "FRLLE",
  heure_depart: "08:00",
  heure_arrivee: "09:00",
  od_happy_card: "OUI",
  ...over,
});

describe("TgvmaxRepository, gares précises", () => {
  it("nomme les gares précises dans les trains, et laisse les autres noms", async () => {
    const { api } = fakeApi([
      record({}),
      record({ origine: "BORDEAUX ST JEAN", origine_iata: "FRBOJ" }),
    ]);
    const trains = await new TgvmaxRepository(api).trains(
      "PARIS NORD",
      "LILLE EUROPE",
      "2026-09-12",
    );
    expect(trains.map((t) => [t.origin, t.destination])).toEqual([
      ["PARIS NORD", "LILLE EUROPE"],
      ["BORDEAUX ST JEAN", "LILLE EUROPE"],
    ]);
  });

  it("filtre par code quand l'origine est une gare précise", async () => {
    const { api, calls } = fakeApi([]);
    await new TgvmaxRepository(api).trains("PARIS NORD", "LILLE (intramuros)", "2026-09-12");
    expect(calls[0].where).toContain('origine_iata="FRPNO"');
    expect(calls[0].where).toContain('destination="LILLE (intramuros)"');
  });

  it("countsByStationAndDate groupe par code et nomme la gare précise", async () => {
    const { api, calls } = fakeApi([
      {
        destination: "LILLE (intramuros)",
        destination_iata: "FRLLE",
        date: "2026-09-12",
        trains: 3,
      },
      {
        destination: "LILLE (intramuros)",
        destination_iata: "FRADJ",
        date: "2026-09-12",
        trains: 1,
      },
      { destination: "BORDEAUX ST JEAN", destination_iata: "FRBOJ", date: "2026-09-12", trains: 2 },
    ]);
    const out = await new TgvmaxRepository(api).countsByStationAndDate("PARIS NORD", "from");
    expect(calls[0].q.groupBy).toBe("destination, destination_iata, date");
    expect(calls[0].q.select).toBe("destination, destination_iata, date, count(*) as trains");
    expect(out.map((r) => r.station)).toEqual([
      "LILLE EUROPE",
      "LILLE FLANDRES",
      "BORDEAUX ST JEAN",
    ]);
  });

  it("countsByStationAndDate vers une gare : nomme les origines précises", async () => {
    const { api, calls } = fakeApi([
      { origine: "PARIS (intramuros)", origine_iata: "FRPMO", date: "2026-09-12", trains: 4 },
    ]);
    const out = await new TgvmaxRepository(api).countsByStationAndDate("LILLE EUROPE", "to");
    expect(calls[0].where).toContain('destination_iata="FRLLE"');
    expect(calls[0].q.groupBy).toBe("origine, origine_iata, date");
    expect(out[0].station).toBe("PARIS MONTPARNASSE");
  });

  it("destinationsRange et originsRange groupent par code et nomment la gare", async () => {
    const dest = fakeApi([
      { destination: "LYON (intramuros)", destination_iata: "FRLPD", trains: 9, days: 5 },
      { destination: "BORDEAUX ST JEAN", destination_iata: "FRBOJ", trains: 7, days: 4 },
    ]);
    const d = await new TgvmaxRepository(dest.api).destinationsRange("PARIS (intramuros)");
    expect(dest.calls[0].q.groupBy).toBe("destination, destination_iata");
    expect(dest.calls[0].q.select).toBe(
      "destination, destination_iata, count(*) as trains, count(distinct date) as days",
    );
    expect(d.map((r) => r.destination)).toEqual(["LYON PART DIEU", "BORDEAUX ST JEAN"]);

    const orig = fakeApi([
      { origine: "PARIS (intramuros)", origine_iata: "FRPST", trains: 5, days: 3 },
    ]);
    const o = await new TgvmaxRepository(orig.api).originsRange("LILLE (intramuros)");
    expect(orig.calls[0].q.groupBy).toBe("origine, origine_iata");
    expect(o[0].origin).toBe("PARIS EST");
  });
});

describe("TgvmaxRepository, trains avec ou sans place MAX", () => {
  /** Faux client qui sait aussi exporter, et compte les appels. */
  function fakeExportApi(rows: unknown[]) {
    const exports: Array<{ where: string; select?: string }> = [];
    const alls: string[] = [];
    const api = {
      all: async (where: string) => {
        alls.push(where);
        return rows;
      },
      exportAll: async (where: string, q: { select?: string }) => {
        exports.push({ where, select: q.select });
        return rows;
      },
    } as unknown as SncfApiClient;
    return { api, exports, alls };
  }

  it("allTrainsAnyOn garde les trains sans place et nomme les gares précises", async () => {
    const { api, exports } = fakeExportApi([
      record({ od_happy_card: "NON" }),
      record({ train_no: "6202", origine: "LILLE (intramuros)", origine_iata: "FRLLE" }),
    ]);
    const trains = await new TgvmaxRepository(api).allTrainsAnyOn("2026-12-13");
    expect(exports[0].where).not.toContain("od_happy_card");
    expect(exports[0].where).toContain('date>="2026-12-13"');
    expect(exports[0].select).toContain("origine_iata");
    expect(trains.map((t) => t.hasMaxSeat)).toEqual([false, true]);
    expect(trains[1].origin).toBe("LILLE EUROPE");
    expect(trains[1].originCode).toBe("FRLLE");
  });

  it("allTrainsAnyOn est mémoïsé, et un échec n'est pas mis en cache", async () => {
    let n = 0;
    const api = {
      exportAll: async () => {
        n += 1;
        if (n === 1) throw new Error("boom");
        return [record({})];
      },
    } as unknown as SncfApiClient;
    const repo = new TgvmaxRepository(api);
    await expect(repo.allTrainsAnyOn("2026-12-13")).rejects.toThrow("boom");
    await repo.allTrainsAnyOn("2026-12-13");
    await repo.allTrainsAnyOn("2026-12-13");
    expect(n).toBe(2);
  });

  it("trainsAny interroge un O/D sans filtre sur la place MAX", async () => {
    const { api, alls } = fakeExportApi([record({ od_happy_card: "NON" })]);
    const trains = await new TgvmaxRepository(api).trainsAny(
      "PARIS NORD",
      "LILLE (intramuros)",
      "2026-12-13",
    );
    expect(alls[0]).toContain('origine_iata="FRPNO"');
    expect(alls[0]).not.toContain("od_happy_card");
    expect(trains[0].hasMaxSeat).toBe(false);
  });
});
