import { describe, expect, it, vi } from "vitest";
import { confirmDates, type DayAvailability } from "@/domain/liveDates";
import type { Train } from "@/domain/models";

const train = (date: string, no: string, hasMaxSeat = false, pair = ["A", "B"]): Train => ({
  date,
  trainNo: no,
  departure: "08:00",
  arrival: "09:00",
  axis: "EST",
  origin: pair[0],
  destination: pair[1],
  originCode: pair[0],
  destinationCode: pair[1],
  hasMaxSeat,
});

describe("confirmDates", () => {
  const byDate = {
    "2027-01-05": [train("2027-01-05", "1")],
    "2027-01-06": [train("2027-01-06", "2")],
  };

  it("compte les places que le jeu ouvert dit complètes", async () => {
    const seen: Record<string, DayAvailability> = {};
    await confirmDates(
      byDate,
      ["2027-01-05", "2027-01-06"],
      (date) => async (): Promise<Record<string, number>> =>
        date === "2027-01-05" ? { "1": 10 } : {},
      (date, day) => (seen[date] = day),
    );
    expect(seen["2027-01-05"].trains.map((t) => t.seats)).toEqual([10]);
    expect(seen["2027-01-05"].source).toBe("live");
    expect(seen["2027-01-06"]).toEqual({ trains: [], source: "live" });
  });

  it("n'interroge rien pour une journée sans train", async () => {
    const verify = vi.fn(async () => ({}));
    const seen: string[] = [];
    await confirmDates(
      {},
      ["2027-01-05"],
      () => verify,
      (date) => seen.push(date),
    );
    expect(seen).toEqual(["2027-01-05"]);
    expect(verify).not.toHaveBeenCalled();
  });

  it("dit « open » dès qu'un couple de gares n'a pas pu être vérifié", async () => {
    const day = [train("2027-01-05", "1"), train("2027-01-05", "2", true, ["A", "C"])];
    let got: DayAvailability | undefined;
    await confirmDates(
      { "2027-01-05": day },
      ["2027-01-05"],
      () => async (_o, d) => (d === "B" ? { "1": 4 } : null),
      (_date, d) => (got = d),
    );
    expect(got?.source).toBe("open");
    expect(got?.trains.map((t) => t.trainNo)).toEqual(["1", "2"]);
  });

  it("cesse d'interroger et d'annoncer quand la recherche est périmée", async () => {
    let alive = true;
    const verify = vi.fn(async () => {
      alive = false;
      return { "1": 1 };
    });
    const onDay = vi.fn();
    await confirmDates(byDate, ["2027-01-05", "2027-01-06"], () => verify, onDay, {
      alive: () => alive,
      concurrency: 1,
    });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(onDay).not.toHaveBeenCalled();
  });

  it("redemande une fois, en dernier, une journée restée sans réponse", async () => {
    const asked: string[] = [];
    const seen: string[] = [];
    await confirmDates(
      byDate,
      ["2027-01-05", "2027-01-06"],
      (date) => async () => {
        asked.push(date);
        return asked.length === 1 ? null : { "1": 3, "2": 3 };
      },
      (date, day) => seen.push(`${date} ${day.source}`),
      { concurrency: 1 },
    );
    expect(asked).toEqual(["2027-01-05", "2027-01-06", "2027-01-05"]);
    expect(seen).toEqual(["2027-01-05 open", "2027-01-06 live", "2027-01-05 live"]);
  });
});
