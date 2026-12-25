import { describe, expect, it } from "vitest";
import { planJourneys, transferWaits } from "@/domain/connections";
import type { Train } from "@/domain/models";

let no = 0;
function train(
  origin: string,
  destination: string,
  departure: string,
  arrival: string,
  hasMaxSeat = true,
): Train {
  no += 1;
  return {
    date: "2026-07-08",
    trainNo: String(1000 + no),
    departure,
    arrival,
    axis: "SUD EST",
    origin,
    destination,
    hasMaxSeat,
  };
}

describe("planJourneys — direct", () => {
  it("finds direct trains and sorts by arrival", () => {
    const res = planJourneys(
      [train("A", "B", "10:00", "12:00"), train("A", "B", "08:00", "10:00")],
      "A",
      "B",
    );
    expect(res).toHaveLength(2);
    expect(res[0].arrival).toBe("10:00");
    expect(res[0].transfers).toBe(0);
    expect(res[0].totalMinutes).toBe(120);
  });

  it("ignores trains without a MAX seat", () => {
    expect(planJourneys([train("A", "B", "08:00", "10:00", false)], "A", "B")).toHaveLength(0);
  });
});

describe("planJourneys — connections", () => {
  it("builds a 2-leg journey when the transfer time is sufficient", () => {
    const res = planJourneys(
      [train("A", "X", "08:00", "10:00"), train("X", "B", "10:30", "12:00")],
      "A",
      "B",
    );
    expect(res).toHaveLength(1);
    expect(res[0].transfers).toBe(1);
    expect(res[0].legs.map((l) => l.origin + ">" + l.destination)).toEqual(["A>X", "X>B"]);
    expect(res[0].totalMinutes).toBe(240); // 08:00 → 12:00, attente comprise
    expect(transferWaits(res[0])).toEqual([30]);
  });

  it("rejects connections tighter than minTransferMinutes", () => {
    const res = planJourneys(
      [train("A", "X", "08:00", "10:00"), train("X", "B", "10:10", "12:00")],
      "A",
      "B",
      { minTransferMinutes: 15 },
    );
    expect(res).toHaveLength(0);
  });

  it("respects maxLegs", () => {
    const trains = [
      train("A", "X", "08:00", "09:00"),
      train("X", "Y", "09:30", "10:30"),
      train("Y", "B", "11:00", "12:00"),
    ];
    expect(planJourneys(trains, "A", "B", { maxLegs: 2 })).toHaveLength(0);
    const res = planJourneys(trains, "A", "B", { maxLegs: 3 });
    expect(res).toHaveLength(1);
    expect(res[0].transfers).toBe(2);
  });

  it("never revisits a station (no loops)", () => {
    const res = planJourneys(
      [
        train("A", "X", "08:00", "09:00"),
        train("X", "A", "09:30", "10:30"), // retour vers A : interdit
        train("A", "B", "11:00", "12:00"),
      ],
      "A",
      "B",
      { maxLegs: 4 },
    );
    expect(res).toHaveLength(1); // seulement le direct 11:00
    expect(res[0].transfers).toBe(0);
  });

  it("prefers earlier arrivals, then fewer transfers", () => {
    const res = planJourneys(
      [
        train("A", "B", "08:00", "13:00"), // direct lent
        train("A", "X", "08:00", "09:00"),
        train("X", "B", "09:30", "11:30"), // via X : arrive plus tôt
      ],
      "A",
      "B",
    );
    expect(res[0].transfers).toBe(1); // arrive 11:30
    expect(res[1].transfers).toBe(0); // arrive 13:00
  });
});

describe("planJourneys — trains de nuit", () => {
  it("marks past-midnight arrivals and forbids onward legs", () => {
    const res = planJourneys(
      [
        train("A", "B", "22:00", "06:30"), // nuit : arrive J+1
        train("B", "C", "08:00", "09:00"), // même date : ne peut PAS suivre
      ],
      "A",
      "C",
    );
    expect(res).toHaveLength(0);
    const direct = planJourneys([train("A", "B", "22:00", "06:30")], "A", "B");
    expect(direct[0].arrivesNextDay).toBe(true);
    expect(direct[0].totalMinutes).toBe(8.5 * 60);
  });
});

describe("planJourneys — bornes", () => {
  it("caps results at maxResults", () => {
    const trains = Array.from({ length: 20 }, (_, i) =>
      train(
        "A",
        "B",
        `${String(6 + Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`,
        `${String(8 + Math.floor(i / 2)).padStart(2, "0")}:00`,
      ),
    );
    expect(planJourneys(trains, "A", "B", { maxResults: 5 })).toHaveLength(5);
  });
});

describe("planJourneys : échangeurs", () => {
  // « X1 » et « X2 » sont les deux noms d'un même échangeur, comme MASSY TGV et
  // MASSY PALAISEAU dans le jeu de données.
  const hub = (s: string): string => (s === "X2" ? "X1" : s);
  const trains = [train("A", "X1", "08:00", "10:00"), train("X2", "B", "10:30", "12:00")];

  it("ne raccorde rien sans regroupement", () => {
    expect(planJourneys(trains, "A", "B")).toHaveLength(0);
  });

  it("raccorde deux trains qu'un court trajet à pied sépare", () => {
    const res = planJourneys(trains, "A", "B", { hub, walkMinutes: 10 });
    expect(res).toHaveLength(1);
    expect(res[0].legs.map((l) => l.origin + ">" + l.destination)).toEqual(["A>X1", "X2>B"]);
  });

  it("ajoute le temps de marche au temps de correspondance", () => {
    // 10:00 + 15 min de correspondance + 20 min de marche = 10:35 > 10:30.
    expect(planJourneys(trains, "A", "B", { hub, walkMinutes: 20 })).toHaveLength(0);
  });

  it("laisse l'appelant fixer le temps de changement de gare", () => {
    // 10:00 + 15 + 60 = 11:15 > 10:30 ; avec 5 minutes, 10:20 convient.
    const slow = { hub, transferMinutes: (a: string, b: string) => (a === b ? 0 : 60) };
    const quick = { hub, transferMinutes: (a: string, b: string) => (a === b ? 0 : 5) };
    expect(planJourneys(trains, "A", "B", slow)).toHaveLength(0);
    expect(planJourneys(trains, "A", "B", quick)).toHaveLength(1);
  });

  it("n'ajoute pas de marche quand la correspondance reste dans la même gare", () => {
    const res = planJourneys(
      [train("A", "X1", "08:00", "10:00"), train("X1", "B", "10:15", "12:00")],
      "A",
      "B",
      { hub, walkMinutes: 60 },
    );
    expect(res).toHaveLength(1);
  });

  it("reconnaît la destination sous son autre nom", () => {
    const res = planJourneys([train("A", "X1", "08:00", "10:00")], "A", "X2", { hub });
    expect(res).toHaveLength(1);
    expect(res[0].transfers).toBe(0);
  });

  it("reconnaît l'origine sous son autre nom", () => {
    const res = planJourneys([train("X2", "B", "08:00", "10:00")], "X1", "B", { hub });
    expect(res).toHaveLength(1);
  });

  it("ne repasse pas par un échangeur déjà traversé", () => {
    const res = planJourneys(
      [
        train("A", "X1", "08:00", "09:00"),
        train("X2", "A", "09:30", "10:30"), // retour à A par l'autre quai : interdit
        train("A", "B", "11:00", "12:00"),
      ],
      "A",
      "B",
      { hub, maxLegs: 4 },
    );
    expect(res).toHaveLength(1);
    expect(res[0].transfers).toBe(0);
  });
});

describe("planJourneys : extrémités précises", () => {
  // « N » et « M » sont deux gares d'une même ville « P », comme PARIS NORD et
  // PARIS MONTPARNASSE : un seul échangeur pour les correspondances, mais une
  // recherche depuis « N » ne doit pas partir de « M ».
  const hub = (s: string): string => (s === "N" || s === "M" ? "P" : s);
  const serves = (endpoint: string, station: string): boolean =>
    endpoint === "N" || endpoint === "M" ? station === endpoint : true;
  const opts = { hub, serves };

  it("ne part que de la gare demandée", () => {
    const trains = [train("N", "B", "08:00", "10:00"), train("M", "B", "09:00", "11:00")];
    const res = planJourneys(trains, "N", "B", opts);
    expect(res.map((j) => j.legs[0].origin)).toEqual(["N"]);
  });

  it("n'arrive qu'à la gare demandée", () => {
    const trains = [train("A", "N", "08:00", "10:00"), train("A", "M", "09:00", "11:00")];
    const res = planJourneys(trains, "A", "M", opts);
    expect(res.map((j) => j.legs[0].destination)).toEqual(["M"]);
  });

  it("garde toutes les gares quand on demande la ville", () => {
    const trains = [train("N", "B", "08:00", "10:00"), train("M", "B", "09:00", "11:00")];
    expect(planJourneys(trains, "P", "B", opts)).toHaveLength(2);
  });
});

describe("planJourneys : départs tardifs et doublons", () => {
  it("garde le départ le plus tardif qui attrape la même correspondance", () => {
    // Partir à 09:00 attrape le même 11:00 que partir à 06:00 : l'attente de
    // quatre heures n'a aucun intérêt, c'est le départ de 09:00 qu'on veut voir.
    const res = planJourneys(
      [
        train("A", "X", "06:00", "07:00"),
        train("A", "X", "09:00", "09:50"),
        train("X", "B", "11:00", "12:00"),
      ],
      "A",
      "B",
    );
    expect(res.map((j) => j.departure)).toEqual(["09:00"]);
  });

  it("ne montre qu'une fois un trajet aux mêmes horaires", () => {
    // Un même train circule parfois sous deux numéros (5440 et 5482).
    const res = planJourneys(
      [
        train("A", "X", "08:00", "09:00"),
        train("X", "B", "10:00", "11:00"),
        train("X", "B", "10:00", "11:00"),
      ],
      "A",
      "B",
    );
    expect(res).toHaveLength(1);
  });

  it("garde deux trajets dont aucun n'est meilleur sur tout", () => {
    const res = planJourneys(
      [
        train("A", "B", "08:00", "12:00"),
        train("A", "X", "09:00", "10:00"),
        train("X", "B", "10:30", "11:30"),
      ],
      "A",
      "B",
    );
    expect(res.map((j) => `${j.departure}/${j.transfers}`)).toEqual(["09:00/1", "08:00/0"]);
  });

  it("propose les trajets de toute la journée, pas seulement les plus matinaux", () => {
    const trains = [
      train("A", "X", "06:00", "07:00"),
      train("X", "B", "07:30", "08:30"),
      train("A", "X", "06:00", "07:00"),
      train("X", "B", "07:40", "08:40"),
      train("A", "X", "17:00", "18:00"),
      train("X", "B", "18:30", "19:30"),
    ];
    const res = planJourneys(trains, "A", "B", { maxResults: 2 });
    expect(res.map((j) => j.departure)).toEqual(["06:00", "17:00"]);
  });
});

describe("planJourneys, plusieurs gares dans une ville", () => {
  it("n'écarte pas une arrivée plus tardive dans la bonne gare", () => {
    // Arriver à P1 à 10:00 n'attrape pas le 10:40 de P2 (45 min de traversée),
    // arriver directement à P2 à 10:10 l'attrape.
    const res = planJourneys(
      [
        train("A", "P1", "08:00", "10:00"),
        train("A", "P2", "08:00", "10:10"),
        train("P2", "Z", "10:40", "12:00"),
      ],
      "A",
      "Z",
      {
        hub: (s) => (s.startsWith("P") ? "P" : s),
        transferMinutes: (a, b) => (a === b ? 0 : 45),
      },
    );
    expect(res.map((j) => j.legs.map((l) => l.origin))).toEqual([["A", "P2"]]);
  });
});
