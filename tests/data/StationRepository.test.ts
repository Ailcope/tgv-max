import { describe, expect, it } from "vitest";
import { CROSS_CITY_MINUTES, WALK_MINUTES } from "@/domain/interchanges";
import { StationRepository, type RawStation } from "@/data/StationRepository";

const fixture: RawStation[] = [
  {
    name: "PARIS (intramuros)",
    lat: 48.85,
    lon: 2.35,
    country: "FR",
    traffic: 100,
    ridership: 500,
  },
  {
    name: "MARSEILLE ST CHARLES",
    lat: 43.3,
    lon: 5.38,
    country: "FR",
    traffic: 50,
    ridership: 200,
  },
  { name: "MARSEILLE BLANCARDE", lat: 43.29, lon: 5.4, country: "FR", traffic: 5, ridership: 10 },
  { name: "BARCELONA SANTS", lat: 41.38, lon: 2.14, country: "ES", traffic: 8, ridership: 0 },
  { name: "MASSY TGV", lat: 48.72584, lon: 2.26136, country: "FR", traffic: 40, ridership: 100 },
  {
    name: "MASSY PALAISEAU",
    lat: 48.72663,
    lon: 2.25852,
    country: "FR",
    traffic: 2,
    ridership: 90,
  },
];

const repo = new StationRepository(fixture);

describe("StationRepository.get", () => {
  it("looks up by raw name, accent/paren-insensitive", () => {
    expect(repo.get("PARIS (intramuros)")?.country).toBe("FR");
    expect(repo.get("barcelona sants")?.country).toBe("ES");
    expect(repo.get("Nowhere")).toBeUndefined();
  });
});

describe("StationRepository.search", () => {
  it("returns prefix matches, then inner matches", () => {
    expect(repo.search("marse").map((s) => s.name)).toEqual([
      "MARSEILLE ST CHARLES",
      "MARSEILLE BLANCARDE",
    ]);
  });

  it("is accent-insensitive", () => {
    expect(repo.search("barce").map((s) => s.name)).toEqual(["BARCELONA SANTS"]);
  });

  it("returns the popularity-ordered list for an empty term", () => {
    expect(repo.search("").map((s) => s.name)).toEqual(fixture.map((s) => s.name));
  });

  it("respects the limit", () => {
    expect(repo.search("", 2)).toHaveLength(2);
  });
});

describe("StationRepository.hub", () => {
  it("rend le nom de l'échangeur pour deux gares mitoyennes", () => {
    expect(repo.hub("MASSY PALAISEAU")).toBe("MASSY TGV");
    expect(repo.hub("MASSY TGV")).toBe("MASSY TGV");
  });

  it("laisse seules deux gares que la ville sépare", () => {
    expect(repo.hub("MARSEILLE BLANCARDE")).toBe("MARSEILLE BLANCARDE");
  });

  it("rend le nom tel quel pour une gare inconnue", () => {
    expect(repo.hub("NOWHERE")).toBe("NOWHERE");
  });
});

describe("StationRepository : gares précises", () => {
  const precise: RawStation[] = [
    ...fixture,
    {
      name: "PARIS NORD",
      lat: 48.880185,
      lon: 2.355151,
      country: "FR",
      traffic: 30,
      ridership: 9,
      code: "FRPNO",
      city: "PARIS (intramuros)",
    },
    {
      name: "PARIS EST",
      lat: 48.876742,
      lon: 2.358424,
      country: "FR",
      traffic: 20,
      ridership: 8,
      code: "FRPST",
      city: "PARIS (intramuros)",
    },
    {
      name: "PARIS MONTPARNASSE",
      lat: 48.841172,
      lon: 2.320514,
      country: "FR",
      traffic: 10,
      ridership: 7,
      code: "FRPMO",
      city: "PARIS (intramuros)",
    },
  ];
  const r = new StationRepository(precise);

  it("rend à une gare précise l'échangeur de sa ville", () => {
    expect(r.hub("PARIS NORD")).toBe("PARIS (intramuros)");
    expect(r.hub("PARIS MONTPARNASSE")).toBe(r.hub("PARIS (intramuros)"));
  });

  it("n'altère pas les échangeurs des autres gares", () => {
    expect(r.hub("MASSY PALAISEAU")).toBe("MASSY TGV");
    expect(r.hub("MARSEILLE BLANCARDE")).toBe("MARSEILLE BLANCARDE");
  });

  it("retrouve les gares précises par nom", () => {
    expect(r.get("Paris Nord")?.code).toBe("FRPNO");
  });

  it("transferMinutes : 0 dans la même gare, une marche entre gares mitoyennes, la traversée sinon", () => {
    expect(r.transferMinutes("PARIS NORD", "PARIS NORD")).toBe(0);
    // Gare du Nord et Gare de l'Est sont à moins d'un kilomètre.
    expect(r.transferMinutes("PARIS NORD", "PARIS EST")).toBe(WALK_MINUTES);
    expect(r.transferMinutes("PARIS NORD", "PARIS MONTPARNASSE")).toBe(CROSS_CITY_MINUTES);
    expect(r.transferMinutes("MASSY TGV", "MASSY PALAISEAU")).toBe(WALK_MINUTES);
  });

  it("serves : une gare précise ne vaut qu'elle-même, une ville vaut toutes ses gares", () => {
    expect(r.serves("PARIS NORD", "PARIS NORD")).toBe(true);
    expect(r.serves("PARIS NORD", "PARIS MONTPARNASSE")).toBe(false);
    expect(new StationRepository().serves("LILLE EUROPE", "LILLE FLANDRES")).toBe(false);
    expect(r.serves("PARIS (intramuros)", "PARIS EST")).toBe(true);
    // Les gares mitoyennes gardent leur comportement : l'une vaut l'autre.
    expect(r.serves("MASSY PALAISEAU", "MASSY TGV")).toBe(true);
  });

  it("transferMinutes : marche par défaut pour une gare inconnue", () => {
    expect(r.transferMinutes("NOWHERE", "PARIS NORD")).toBe(WALK_MINUTES);
  });
});

describe("StationRepository : noms officiels", () => {
  const real = new StationRepository();
  const first = (term: string) => real.search(term)[0]?.name;

  it("retrouve chaque gare par son nom brut et par son nom affiché", () => {
    for (const s of real.all()) {
      expect(real.get(s.name), s.name).toBe(s);
      expect(real.get(s.label ?? ""), s.label).toBe(s);
    }
  });

  it("garde les liens écrits avec les anciens noms", () => {
    expect(real.get("CHAMPAGNE ARDENNE TGV")?.name).toBe("CHAMPAGNE ARDENNE TGV");
    expect(real.get("Champagne Ardenne TGV")?.name).toBe("CHAMPAGNE ARDENNE TGV");
  });

  it.each(["saint jean de luz", "st-jean-de-luz", "Saint-Jean-de-Luz", "st jean de luz"])(
    "traite saint et st comme équivalents : %s",
    (term) => {
      expect(first(term)).toBe("ST JEAN DE LUZ CIBOURE");
    },
  );

  it.each([
    ["saint jean", "BORDEAUX ST JEAN"],
    ["st-jean", "BORDEAUX ST JEAN"],
    ["bordeaux saint-jean", "BORDEAUX ST JEAN"],
    ["charles de gaulle", "AEROPORT ROISSY CDG 2 TGV"],
    ["cdg", "AEROPORT ROISSY CDG 2 TGV"],
    ["roissy", "AEROPORT ROISSY CDG 2 TGV"],
    ["gare du nord", "PARIS NORD"],
    ["gare de l'est", "PARIS EST"],
    ["gare de l’est", "PARIS EST"],
    ["beziers", "BEZIERS"],
    ["Béziers", "BEZIERS"],
    ["aix en provence", "AIX EN PROVENCE TGV"],
    ["champagne-ardenne", "CHAMPAGNE ARDENNE TGV"],
  ])("search(%s) trouve %s", (term, name) => {
    expect(real.search(term).map((s) => s.name)).toContain(name);
  });

  it("garde les préfixes courts", () => {
    expect(real.search("stras").map((s) => s.name)).toContain("STRASBOURG");
    expect(real.search("st").map((s) => s.name)).toContain("STRASBOURG");
    expect(real.search("sain").map((s) => s.name)).toContain("ST MALO");
  });

  it("serves : une gare précise reste elle-même quand on la désigne par son nom affiché", () => {
    expect(real.serves("Paris Gare du Nord", "PARIS NORD")).toBe(true);
    expect(real.serves("Paris Gare du Nord", "PARIS EST")).toBe(false);
  });
});
