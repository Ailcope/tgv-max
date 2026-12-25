import { confirmDay, type Verifier } from "./liveJourneys";
import type { Train } from "./models";

/**
 * D'où vient ce qu'on affiche pour une journée :
 * - `live` : chaque couple de gares a été vérifié auprès du MAX Planner ;
 * - `open` : au moins un couple n'a pas pu l'être, on s'en remet au jeu ouvert.
 */
export type DaySource = "live" | "open";

export interface DayAvailability {
  trains: Train[];
  source: DaySource;
}

export interface ConfirmDatesOptions {
  /** Journées vérifiées de front. Le relais ne traite qu'un appel à la fois. */
  concurrency?: number;
  /** Rend `false` quand la recherche est périmée : on cesse d'interroger. */
  alive?: () => boolean;
  /** Attendue avant chaque journée, pour céder la place à plus urgent. */
  turn?: () => Promise<unknown>;
}

/**
 * Vérifie des journées en direct, une par une, dans l'ordre donné.
 *
 * Le jeu ouvert marque « complets » des trains qui ont des places, sur toute la
 * fenêtre : un compte tiré de lui seul est faux. Chaque journée est annoncée dès
 * qu'elle est connue, pour que l'écran se remplisse au fur et à mesure ; une
 * journée restée sans réponse l'est deux fois si le second essai aboutit.
 */
export async function confirmDates(
  byDate: Record<string, Train[]>,
  order: string[],
  verifyOn: (date: string) => Verifier,
  onDay: (date: string, day: DayAvailability) => void,
  opts: ConfirmDatesOptions = {},
): Promise<void> {
  const alive = opts.alive ?? ((): boolean => true);
  const queue = [...order];
  const retried = new Set<string>();
  const worker = async (): Promise<void> => {
    for (let date = queue.shift(); date !== undefined; date = queue.shift()) {
      await opts.turn?.();
      if (!alive()) return;
      const trains = byDate[date] ?? [];
      if (!trains.length) {
        // Aucune circulation ce jour-là : il n'y a rien à vérifier.
        onDay(date, { trains: [], source: "live" });
        continue;
      }
      const day = await confirmDay(trains, verifyOn(date));
      if (!alive()) return;
      const live = day.verified === day.pairs;
      onDay(date, { trains: day.trains, source: live ? "live" : "open" });
      // Une journée manquée repasse une fois, quand toutes les autres sont faites.
      if (!live && !retried.has(date)) {
        retried.add(date);
        queue.push(date);
      }
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 3 }, worker));
}
