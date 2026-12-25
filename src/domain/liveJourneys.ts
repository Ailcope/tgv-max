import { planJourneys, type Journey, type JourneyOptions } from "./connections";
import type { Train } from "./models";

/**
 * Interroge le MAX Planner pour un couple de gares : les places restantes par
 * numéro de train (un train absent n'a pas de place), ou `null` si l'appel a
 * échoué. Ne lève jamais.
 */
export type Verifier = (
  originCode: string,
  destinationCode: string,
) => Promise<Record<string, number> | null>;

export interface LiveLimits {
  /** Vérifications au total. Défaut 40 : le relais traite une requête à la fois. */
  budget?: number;
  /** Vérifications lancées ensemble par tour. Défaut 8. */
  perRound?: number;
  /** Itinéraires confirmés à atteindre pour s'arrêter. Défaut : `maxResults` ou 12. */
  target?: number;
  /** Rend `false` quand plus personne n'attend le résultat : on cesse d'interroger. */
  alive?: () => boolean;
  /** Places voulues dans chaque train. Défaut 1. */
  minSeats?: number;
  /** Vrai si la réponse d'un couple est déjà en mémoire : elle ne coûte rien au budget. */
  known?: (originCode: string, destinationCode: string) => boolean;
}

export interface LiveResult {
  journeys: Journey[];
  /** Couples de gares interrogés. */
  checked: number;
  /** Vrai si chaque couple utile a été vérifié (ni budget épuisé, ni appel en échec). */
  complete: boolean;
  /** Vrai s'il existe d'autres trajets que ceux rendus. */
  truncated: boolean;
  /** Vrai si toutes les vérifications ont échoué : le résultat ne vaut que l'open data. */
  failed: boolean;
}

type Status = "yes" | "no" | "unknown";

const pairKey = (o: string, d: string): string => `${o}>${d}`;

/**
 * Itinéraires avec correspondances, confirmés en direct.
 *
 * Le jeu ouvert retarde sur la réalité : un train qu'il marque « complet » peut
 * avoir des places. On ne peut pas interroger le relais pour chaque couple de
 * gares de la journée (il traite une requête à la fois), alors on avance par
 * tours : on cherche des itinéraires en supposant ouvert tout train non écarté,
 * puis on ne vérifie que les couples de gares que ces itinéraires empruntent.
 * Un train vérifié « sans place » disparaît, ce qui fait apparaître d'autres
 * itinéraires au tour suivant, jusqu'à en avoir assez de confirmés.
 *
 * Les trains directs passent en premier, seuls : c'est la réponse la plus utile,
 * et elle ne coûte qu'un appel ou deux, même quand le relais limite le débit.
 *
 * Un train sans codes de gare ne peut pas être vérifié : on le croit sur le jeu
 * ouvert. Un couple dont la vérification échoue est jugé de même.
 */
export async function planLiveJourneys(
  trains: Train[],
  from: string,
  to: string,
  opts: JourneyOptions,
  verify: Verifier,
  limits: LiveLimits = {},
  onProgress?: (checked: number) => void,
): Promise<LiveResult> {
  const target = limits.target ?? opts.maxResults ?? 12;
  const budget = limits.budget ?? 40;
  const perRound = limits.perRound ?? 8;
  const alive = limits.alive ?? ((): boolean => true);
  const minSeats = limits.minSeats ?? 1;
  const known = limits.known ?? ((): boolean => false);
  const searchOpts = { ...opts, maxResults: Math.max(3 * target, 30) };

  /** Réponse de chaque couple vérifié : places par train, ou `null` si l'appel a échoué. */
  const results = new Map<string, Record<string, number> | null>();
  let attempted = 0;
  /** Vrais appels au relais, seuls à compter au budget. */
  let spent = 0;
  let succeeded = 0;
  /** Le relais ne répond à rien : inutile de continuer, on s'en tient à l'open data. */
  let abandoned = false;

  const statusOf = (t: Train): Status => {
    const openData: Status = t.hasMaxSeat ? "yes" : "no";
    if (!t.originCode || !t.destinationCode) return openData;
    const res = results.get(pairKey(t.originCode, t.destinationCode));
    if (res === undefined) return abandoned ? openData : "unknown";
    if (res === null) return openData;
    return (res[t.trainNo] ?? 0) >= minSeats ? "yes" : "no";
  };

  /**
   * Le résultat, recalculé sur les seuls trains confirmés : un candidat jamais
   * vérifié ne doit pas évincer un trajet sûr sous prétexte qu'il ferait mieux.
   */
  const finish = (exhausted: boolean, more = false): LiveResult => {
    const sure = trains.flatMap((t) => {
      if (statusOf(t) !== "yes") return [];
      const seats =
        t.originCode && t.destinationCode
          ? results.get(pairKey(t.originCode, t.destinationCode))?.[t.trainNo]
          : undefined;
      return [{ ...t, hasMaxSeat: true, ...(seats !== undefined ? { seats } : {}) }];
    });
    const found = planJourneys(sure, from, to, searchOpts);
    return {
      journeys: found.slice(0, target),
      truncated: more || found.length > target,
      checked: attempted,
      complete: exhausted && succeeded === attempted,
      failed: attempted > 0 && succeeded === 0,
    };
  };

  /** Vérifie des couples ensemble ; rend le nombre de réponses obtenues. */
  const check = async (batch: Array<[string, string]>): Promise<number> => {
    let ok = 0;
    await Promise.all(
      batch.map(async ([o, d]) => {
        if (!known(o, d)) spent += 1;
        const res = await verify(o, d).catch(() => null);
        results.set(pairKey(o, d), res);
        attempted += 1;
        if (res) {
          succeeded += 1;
          ok += 1;
        }
        onProgress?.(attempted);
      }),
    );
    return ok;
  };

  const direct = new Map<string, [string, string]>();
  const open = trains.map((t) => ({ ...t, hasMaxSeat: true }));
  for (const j of planJourneys(open, from, to, { ...searchOpts, maxLegs: 1 })) {
    const { originCode: o, destinationCode: d } = j.legs[0];
    if (o && d) direct.set(pairKey(o, d), [o, d]);
  }
  await check([...direct.values()].slice(0, Math.min(perRound, budget)));

  for (;;) {
    if (!alive()) return finish(false);
    // Candidats : tout train que rien n'a écarté, présenté comme ouvert.
    const status = new Map<Train, Status>();
    const candidates: Train[] = [];
    for (const t of trains) {
      const s = statusOf(t);
      if (s === "no") continue;
      const seats =
        s === "yes" && t.originCode && t.destinationCode
          ? results.get(pairKey(t.originCode, t.destinationCode))?.[t.trainNo]
          : undefined;
      const c: Train = { ...t, hasMaxSeat: true, ...(seats !== undefined ? { seats } : {}) };
      candidates.push(c);
      status.set(c, s);
    }

    const found = planJourneys(candidates, from, to, searchOpts);
    const confirmed = found.filter((j) => j.legs.every((l) => status.get(l) === "yes"));

    // Couples à vérifier, dans l'ordre où les itinéraires les rencontrent.
    const pending: Array<[string, string]> = [];
    const queued = new Set<string>();
    for (const j of found) {
      for (const l of j.legs) {
        if (status.get(l) !== "unknown") continue;
        const k = pairKey(l.originCode as string, l.destinationCode as string);
        if (queued.has(k)) continue;
        queued.add(k);
        pending.push([l.originCode as string, l.destinationCode as string]);
      }
    }

    if (!pending.length) return finish(true);
    if (confirmed.length >= target) return finish(true, true);
    const free = pending.filter(([o, d]) => known(o, d));
    const room = Math.max(budget - spent, 0);
    if (!room && !free.length) return finish(false);

    // Les appels d'un tour partent ensemble : le relais les met lui-même en file.
    const paid = pending.filter(([o, d]) => !known(o, d));
    const batch = [...free, ...paid.slice(0, Math.min(perRound, room))];
    if ((await check(batch)) === 0 && succeeded === 0) abandoned = true;
  }
}

/**
 * Les trains d'une journée qui ont des places **en direct**, avec leur nombre.
 *
 * Pour le calendrier : un seul O/D, donc une poignée de couples de codes
 * (une ville compte plusieurs gares), tous vérifiés ensemble. Même règle de
 * repli que {@link planLiveJourneys} : un train sans code, ou dont le couple n'a
 * pas pu être vérifié, est jugé d'après l'open data. `verified` compte les
 * couples réellement vérifiés sur les `pairs` de la journée ; à zéro, il n'y a
 * rien de « direct » à afficher.
 */
export async function confirmDay(
  trains: Train[],
  verify: Verifier,
): Promise<{ trains: Train[]; verified: number; pairs: number }> {
  const pairs = new Map<string, [string, string]>();
  for (const t of trains) {
    if (t.originCode && t.destinationCode) {
      pairs.set(pairKey(t.originCode, t.destinationCode), [t.originCode, t.destinationCode]);
    }
  }
  const results = new Map<string, Record<string, number> | null>();
  await Promise.all(
    [...pairs].map(async ([key, [o, d]]) => {
      results.set(key, await verify(o, d).catch(() => null));
    }),
  );
  const kept: Train[] = [];
  for (const t of trains) {
    const res =
      t.originCode && t.destinationCode
        ? results.get(pairKey(t.originCode, t.destinationCode))
        : null;
    if (!res) {
      if (t.hasMaxSeat) kept.push(t);
    } else if ((res[t.trainNo] ?? 0) > 0) {
      kept.push({ ...t, hasMaxSeat: true, seats: res[t.trainNo] });
    }
  }
  return {
    trains: kept,
    verified: [...results.values()].filter((r) => r !== null).length,
    pairs: pairs.size,
  };
}
