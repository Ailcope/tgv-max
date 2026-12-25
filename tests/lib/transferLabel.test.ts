import { describe, expect, it } from "vitest";
import { transferLabel } from "@/ui/components/transferLabel";

describe("transferLabel", () => {
  it("reste dans la gare : simple attente", () => {
    expect(transferLabel("LYON PART DIEU", "LYON PART DIEU", "20 min")).toEqual({
      changesStation: false,
      text: "20 min d'attente à Lyon Part-Dieu",
    });
  });

  it("gares mitoyennes : à pied", () => {
    expect(transferLabel("MASSY TGV", "MASSY PALAISEAU", "25 min").text).toBe(
      "25 min de correspondance, à pied de Massy TGV à Massy - Palaiseau",
    );
    expect(transferLabel("LILLE EUROPE", "LILLE FLANDRES", "25 min").text).toContain("à pied");
  });

  it("gares précises éloignées d'une même ville : changement de gare", () => {
    expect(transferLabel("PARIS NORD", "PARIS MONTPARNASSE", "1 h 10").text).toBe(
      "1 h 10 pour changer de gare, de Paris Gare du Nord à Paris Montparnasse",
    );
  });
});
