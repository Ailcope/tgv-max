import { describe, expect, it } from "vitest";
import stations from "@/assets/data/stations.json";
import { normalize, prettyStation } from "@/lib/text";

describe("normalize", () => {
  it("strips accents and parentheses, uppercases, collapses spaces", () => {
    expect(normalize("PARIS (intramuros)")).toBe("PARIS INTRAMUROS");
    expect(normalize("Besançon Viotte")).toBe("BESANCON VIOTTE");
    expect(normalize("  Genève   Cornavin ")).toBe("GENEVE CORNAVIN");
  });
});

describe("prettyStation", () => {
  it.each([
    ["PARIS (intramuros)", "Paris (toutes gares)"],
    ["LILLE (intramuros)", "Lille (toutes gares)"],
    ["LYON (intramuros)", "Lyon (toutes gares)"],
    ["PARIS GARE DE LYON", "Paris Gare de Lyon"],
    ["PARIS EST", "Paris Gare de l'Est"],
    ["PARIS NORD", "Paris Gare du Nord"],
    ["LYON PART DIEU", "Lyon Part-Dieu"],
    ["LILLE FLANDRES", "Lille Flandres"],
    ["BEZIERS", "Béziers"],
    ["BORDEAUX ST JEAN", "Bordeaux Saint-Jean"],
    ["MARSEILLE ST CHARLES", "Marseille Saint-Charles"],
    ["AIX EN PROVENCE TGV", "Aix-en-Provence TGV"],
    ["AEROPORT ROISSY CDG 2 TGV", "Aéroport Charles de Gaulle 2 TGV"],
    ["LYON ST EXUPERY TGV.", "Lyon Saint-Exupéry TGV"],
    ["MONTELIMAR GARE SNCF", "Montélimar"],
    ["NIMES CENTRE", "Nîmes Centre"],
    ["METZ VILLE", "Metz Ville"],
    ["DIJON VILLE", "Dijon"],
    ["LORIENT", "Lorient"],
    ["LE CREUSOT MONTCEAU MONTCHANIN", "Le Creusot TGV"],
    ["ST MAIXENT (DEUX SEVRES)", "Saint-Maixent-l'École"],
    ["L'HOSPITALET PRES L'AND.", "Andorre - L'Hospitalet"],
    ["ST PIERRE D'OLERON", "Saint-Pierre-d'Oléron"],
    ["BLOIS   CHAMBORD", "Blois - Chambord"],
    ["ZURICH HB", "Zürich HB"],
    ["MUNCHEN HBF", "München Hbf"],
    ["SAARBRUECKEN/SARREBRUCK", "Saarbrücken Hbf"],
  ])("affiche le nom officiel de %s", (raw, label) => {
    expect(prettyStation(raw)).toBe(label);
  });

  it("humanizes an unknown raw name", () => {
    expect(prettyStation("GARE INCONNUE TGV")).toBe("Gare Inconnue TGV");
  });
});

describe("stations.json", () => {
  const all = stations as { name: string; label?: string }[];

  it("donne à chaque gare un nom d'affichage propre", () => {
    for (const { name, label = "" } of all) {
      expect(label, name).not.toBe("");
      expect(label, name).toBe(label.trim());
      expect(label, name).not.toMatch(/ {2}|sncf|\.$|[’–—]/i);
      expect(label, name).not.toMatch(/(^|[^\p{L}])Ste?($|[^\p{L}])/u);
    }
  });

  it("n'attribue jamais deux fois le même nom", () => {
    const labels = all.map((s) => s.label);
    expect(labels.filter((l, i) => labels.indexOf(l) !== i)).toEqual([]);
  });
});
