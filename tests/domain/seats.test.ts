import { describe, expect, it } from "vitest";
import { summarizeDay, weakestLeg } from "@/domain/seats";

describe("weakestLeg", () => {
  it("rend le train le plus juste, ou rien si un compte manque", () => {
    expect(weakestLeg([50, 3, 20])).toBe(3);
    expect(weakestLeg([50, undefined])).toBeUndefined();
    expect(weakestLeg([])).toBeUndefined();
  });
});

describe("summarizeDay", () => {
  it("agrège les propositions d'une journée", () => {
    const day = summarizeDay(
      "2026-09-07",
      [
        { num: "6641", count: 52 },
        { num: "6603", count: 7 },
        { num: "6643", count: 18 },
      ],
      0.47,
    );
    expect(day.seats).toBe(77);
    expect(day.trains).toBe(3);
    expect(day.minSeats).toBe(7);
    expect(day.ratio).toBe(0.47);
    expect(day.byTrain["6603"]).toBe(7);
  });

  it("cumule les espaces d'un même train (assis + couchettes)", () => {
    const day = summarizeDay(
      "2026-09-07",
      [
        { num: "5770", count: 12 },
        { num: "5770", count: 8 },
      ],
      1,
    );
    expect(day.trains).toBe(1);
    expect(day.seats).toBe(20);
    expect(day.minSeats).toBe(20);
  });

  it("supporte une journée sans aucun train", () => {
    const day = summarizeDay("2026-09-06", [], 0);
    expect(day).toMatchObject({ seats: 0, trains: 0, minSeats: 0 });
  });
});
