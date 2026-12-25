import type { Train } from "./models";
import { durationMinutes } from "./time";

/** Les trains d'une journée vers (ou depuis) une même gare. */
export interface StationGroup {
  station: string;
  trains: Train[];
  /** Trains que le jeu ouvert dit ouverts : un indice, pas un compte. */
  open: number;
}

/** Regroupe les trains d'une gare par l'autre bout du trajet. */
export function groupByStation(trains: Train[], mode: "from" | "to"): StationGroup[] {
  const groups = new Map<string, StationGroup>();
  for (const t of trains) {
    const station = mode === "from" ? t.destination : t.origin;
    let g = groups.get(station);
    if (!g) groups.set(station, (g = { station, trains: [], open: 0 }));
    g.trains.push(t);
    if (t.hasMaxSeat) g.open += 1;
  }
  for (const g of groups.values()) {
    g.trains.sort((a, b) => a.departure.localeCompare(b.departure));
  }
  // Les gares dont le jeu ouvert sait déjà qu'elles ont des places d'abord, puis
  // les mieux desservies : ce sont elles qui ont le plus de chances d'en avoir.
  return [...groups.values()].sort((a, b) => b.open - a.open || b.trains.length - a.trains.length);
}

/** Durée du train le plus rapide d'une liste, en minutes (`Infinity` si vide). */
export const fastestMinutes = (trains: Train[]): number =>
  Math.min(...trains.map((t) => durationMinutes(t.departure, t.arrival)));
