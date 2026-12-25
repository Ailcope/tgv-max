import type { DaySeats } from "./models";

/** Places du maillon faible, ou `undefined` si une jambe est inconnue. */
export function weakestLeg(seatsPerLeg: Array<number | undefined>): number | undefined {
  if (!seatsPerLeg.length || seatsPerLeg.some((s) => s === undefined)) return undefined;
  return Math.min(...(seatsPerLeg as number[]));
}

/** Agrège les propositions d'une journée en un {@link DaySeats}. */
export function summarizeDay(
  date: string,
  proposals: Array<{ num: string; count: number }>,
  ratio: number,
): DaySeats {
  const byTrain: Record<string, number> = {};
  let seats = 0;
  for (const p of proposals) {
    // Un même numéro peut revenir (places assises et couchettes) : on cumule.
    byTrain[p.num] = (byTrain[p.num] ?? 0) + p.count;
    seats += p.count;
  }
  const counts = Object.values(byTrain);
  return {
    date,
    seats,
    trains: counts.length,
    minSeats: counts.length ? Math.min(...counts) : 0,
    ratio,
    byTrain,
  };
}
