import { describe, expect, it } from "vitest";
import type { Train } from "@/domain/models";
import { fastestMinutes, groupByStation } from "@/domain/stationGroups";

const train = (
  origin: string,
  destination: string,
  departure: string,
  arrival: string,
  open = false,
): Train => ({
  date: "2027-01-05",
  trainNo: `${origin}${destination}${departure}`,
  departure,
  arrival,
  axis: "EST",
  origin,
  destination,
  hasMaxSeat: open,
});

describe("groupByStation", () => {
  const trains = [
    train("P", "METZ", "19:00", "20:00"),
    train("P", "METZ", "08:00", "09:30"),
    train("P", "NANCY", "10:00", "11:30", true),
  ];

  it("met d'abord les gares où des places sont annoncées, et trie par heure", () => {
    const groups = groupByStation(trains, "from");
    expect(groups.map((g) => [g.station, g.trains.length, g.open])).toEqual([
      ["NANCY", 1, 1],
      ["METZ", 2, 0],
    ]);
    expect(groups[1].trains.map((t) => t.departure)).toEqual(["08:00", "19:00"]);
  });

  it("regroupe par gare de départ quand on cherche où l'on arrive", () => {
    expect(groupByStation(trains, "to").map((g) => g.station)).toEqual(["P"]);
  });

  it("donne la durée du plus rapide", () => {
    expect(fastestMinutes(trains)).toBe(60);
  });
});
