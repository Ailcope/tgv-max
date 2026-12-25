import { describe, expect, it } from "vitest";
import { buildHeatmap, countStations, heatLevel, type StationDateCount } from "@/domain/heatmap";

const count = (station: string, date: string, trains: number): StationDateCount => ({
  station,
  date,
  trains,
});

describe("buildHeatmap", () => {
  const dates = ["2026-09-05", "2026-09-06", "2026-09-07"];

  it("range les gares de la mieux desservie à la moins bien", () => {
    const rows = buildHeatmap(
      [
        count("LYON (intramuros)", "2026-09-05", 3),
        count("MARSEILLE ST CHARLES", "2026-09-05", 9),
        count("LYON (intramuros)", "2026-09-06", 2),
      ],
      dates,
    );
    expect(rows.map((r) => r.station)).toEqual(["MARSEILLE ST CHARLES", "LYON (intramuros)"]);
    expect(rows[0].total).toBe(9);
    expect(rows[1].total).toBe(5);
    expect(rows[1].days).toBe(2);
  });

  it("ignore ce qui tombe hors de la fenêtre au lieu de le replier sur un bord", () => {
    const rows = buildHeatmap(
      [count("LYON (intramuros)", "2026-09-06", 4), count("LYON (intramuros)", "2026-10-01", 99)],
      dates,
    );
    expect(rows[0].total).toBe(4);
    expect(rows[0].byDate["2026-10-01"]).toBeUndefined();
  });

  it("additionne deux comptages tombant sur la même case", () => {
    const rows = buildHeatmap(
      [count("LYON (intramuros)", "2026-09-05", 2), count("LYON (intramuros)", "2026-09-05", 3)],
      dates,
    );
    expect(rows[0].byDate["2026-09-05"]).toBe(5);
    expect(rows[0].days).toBe(1);
  });

  it("désigne le jour le mieux desservi, et le plus proche à égalité", () => {
    const rows = buildHeatmap(
      [
        count("LYON (intramuros)", "2026-09-05", 4),
        count("LYON (intramuros)", "2026-09-06", 7),
        count("LYON (intramuros)", "2026-09-07", 7),
      ],
      dates,
    );
    expect(rows[0].bestDate).toBe("2026-09-06");
  });

  it("coupe la queue de distribution au nombre de lignes demandé", () => {
    const many = Array.from({ length: 60 }, (_, i) => count(`GARE ${i}`, "2026-09-05", 60 - i));
    expect(buildHeatmap(many, dates, 40)).toHaveLength(40);
  });

  it("ne garde pas une gare dont tous les comptages sont nuls", () => {
    expect(buildHeatmap([count("LYON (intramuros)", "2026-09-05", 0)], dates)).toEqual([]);
  });
});

describe("countStations", () => {
  it("compte les gares desservies, sans la coupe d'affichage", () => {
    const many = Array.from({ length: 60 }, (_, i) => count(`GARE ${i}`, "2026-09-05", 1));
    expect(buildHeatmap(many, ["2026-09-05"], 40)).toHaveLength(40);
    expect(countStations(many, ["2026-09-05"])).toBe(60);
  });

  it("ignore le hors-fenêtre et les comptages nuls, et ne compte qu'une fois par gare", () => {
    const counts = [
      count("LYON (intramuros)", "2026-09-05", 3),
      count("LYON (intramuros)", "2026-09-06", 2),
      count("BREST", "2026-09-06", 0),
      count("NICE VILLE", "2026-10-30", 5),
    ];
    expect(countStations(counts, ["2026-09-05", "2026-09-06"])).toBe(1);
  });
});

describe("heatLevel", () => {
  it("buckets counts into 0..4", () => {
    expect(heatLevel(0)).toBe(0);
    expect(heatLevel(1)).toBe(1);
    expect(heatLevel(2)).toBe(1);
    expect(heatLevel(3)).toBe(2);
    expect(heatLevel(5)).toBe(2);
    expect(heatLevel(6)).toBe(3);
    expect(heatLevel(9)).toBe(3);
    expect(heatLevel(10)).toBe(4);
    expect(heatLevel(99)).toBe(4);
  });
});
