import stationsData from "@/assets/data/stations.json";
import type { RawStation } from "./StationRepository";

/**
 * Gares précises : le jeu de données range plusieurs gares sous un seul nom de
 * ville (« PARIS (intramuros) »), mais leur code (`origine_iata`) reste distinct.
 * `stations.json` porte ces gares avec un `code` et la `city` du jeu, ce qui
 * permet de filtrer par code à l'aller et de retrouver le nom précis au retour.
 */
export type PreciseStation = RawStation & { code: string; city: string };

const precise = (stationsData as unknown as RawStation[]).filter(
  (s): s is PreciseStation => Boolean(s.code && s.city),
);
const byName = new Map(precise.map((s) => [s.name, s]));
const byCode = new Map(precise.map((s) => [s.code, s]));

/** La gare précise portant ce nom brut (« LILLE EUROPE »), s'il y en a une. */
export const preciseByName = (name: string): PreciseStation | undefined => byName.get(name);

/** La gare précise portant ce code (« FRLLE »), s'il y en a une. */
export const preciseByCode = (code: string): PreciseStation | undefined => byCode.get(code);

/**
 * Nom à afficher pour une ligne du jeu : celui de la gare précise quand `code`
 * en désigne une dont la ville est `raw`, sinon le nom brut tel quel.
 */
export function preciseName(raw: string, code?: string): string {
  const p = code ? byCode.get(code) : undefined;
  return p && p.city === raw ? p.name : raw;
}
