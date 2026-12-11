import { describe, expect, it } from "vitest";
import { preciseByCode, preciseByName, preciseName } from "@/data/preciseStations";

describe("gares précises", () => {
  it("retrouve une gare précise par son nom", () => {
    expect(preciseByName("LILLE EUROPE")).toMatchObject({
      code: "FRLLE",
      city: "LILLE (intramuros)",
    });
    expect(preciseByName("PARIS NORD")?.code).toBe("FRPNO");
  });

  it("ne connaît ni les villes ni les gares ordinaires", () => {
    expect(preciseByName("LILLE (intramuros)")).toBeUndefined();
    expect(preciseByName("BORDEAUX ST JEAN")).toBeUndefined();
  });

  it("retrouve une gare précise par son code", () => {
    expect(preciseByCode("FRPMO")?.name).toBe("PARIS MONTPARNASSE");
    expect(preciseByCode("FRBOJ")).toBeUndefined();
  });

  it("rend le nom précis quand le code désigne une gare de cette ville", () => {
    expect(preciseName("PARIS (intramuros)", "FRPST")).toBe("PARIS EST");
    expect(preciseName("LYON (intramuros)", "FRLPE")).toBe("LYON PERRACHE");
  });

  it("garde le nom brut sans code, avec un code inconnu ou d'une autre ville", () => {
    expect(preciseName("PARIS (intramuros)")).toBe("PARIS (intramuros)");
    expect(preciseName("BORDEAUX ST JEAN", "FRBOJ")).toBe("BORDEAUX ST JEAN");
    expect(preciseName("LYON (intramuros)", "FRPST")).toBe("LYON (intramuros)");
  });
});
