import { INTERCHANGE_KM, distanceKm } from "@/domain/interchanges";
import { preciseByName } from "@/data/preciseStations";
import { prettyStation } from "@/lib/text";

/**
 * Texte de la ligne d'attente entre deux trains, selon que la correspondance
 * change de gare et de combien.
 *
 * Deux gares mitoyennes (Massy TGV, Lille Europe et Flandres) se rejoignent à
 * pied. Deux gares précises d'une même ville que la distance sépare (Paris Nord
 * et Paris Montparnasse) demandent le métro : dire « à pied » y serait faux.
 * Seules les gares précises portent ici leurs coordonnées ; toute autre gare
 * que le planificateur a raccordée est mitoyenne par construction.
 */
export function transferLabel(
  arrivedAt: string,
  leavingFrom: string,
  wait: string,
): { changesStation: boolean; text: string } {
  if (arrivedAt === leavingFrom) {
    return {
      changesStation: false,
      text: `⏱ ${wait} de correspondance à ${prettyStation(leavingFrom)}`,
    };
  }
  const a = preciseByName(arrivedAt);
  const b = preciseByName(leavingFrom);
  const apart = a && b && distanceKm(a, b) > INTERCHANGE_KM;
  const route = `de ${prettyStation(arrivedAt)} à ${prettyStation(leavingFrom)}`;
  return {
    changesStation: true,
    text: apart
      ? `🚇 ${wait} de correspondance, changement de gare ${route}`
      : `🚶 ${wait} de correspondance, à pied ${route}`,
  };
}
