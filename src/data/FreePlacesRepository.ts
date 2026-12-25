import { FREEPLACES_RELAY } from "@/config";
import type { DaySeats } from "@/domain/models";
import { summarizeDay } from "@/domain/seats";
import type { FreePlacesResponse } from "./dto";
import type { FetchFn } from "./SncfApiClient";

/** Au-delà, on considère que le relais est cassé et on cesse de le solliciter un
 *  moment : mieux vaut perdre l'info que marteler. */
const MAX_CONSECUTIVE_FAILURES = 3;

/** Durée de cette coupure. Pas toute la session : un 502 revient aussi pour un
 *  couple que le MAX Planner ne connaît pas, et trois de suite ne disent pas que
 *  le relais est en panne. */
const BREAK_MS = 60_000;

/** 429 (trop de requêtes) et 503 (relais saturé) : le relais demande d'attendre,
 *  il n'est pas en panne. On patiente puis on réessaie, sans compter d'échec. */
const RATE_LIMIT_STATUSES = new Set([429, 503]);

/** Réessais d'une même journée avant d'y renoncer (sans couper le relais). */
const MAX_RETRIES = 3;

/** Attente sans `Retry-After` (doublée à chaque réessai) et plafond d'attente. */
const DEFAULT_WAIT_MS = 2000;
const MAX_WAIT_MS = 15000;

/**
 * Attente demandée par un en-tête `Retry-After` (secondes ou date HTTP), en
 * millisecondes, bornée à {@link MAX_WAIT_MS}. `null` si absent ou illisible.
 */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | null {
  if (!value) return null;
  const v = value.trim();
  let ms: number;
  if (/^\d+$/.test(v)) ms = Number(v) * 1000;
  else {
    const at = Date.parse(v);
    if (Number.isNaN(at)) return null;
    ms = at - now;
  }
  return Math.min(Math.max(ms, 0), MAX_WAIT_MS);
}

/** Au-delà, une réponse gardée en mémoire est redemandée (le relais fait de même). */
const FRESH_MS = 20 * 60_000;

interface CachedDay {
  since: number;
  day: Promise<DaySeats | null>;
  /** Qui attend encore cette réponse. */
  wanted: Array<() => boolean>;
}

const RATE_LIMITED = Symbol("rate-limited");

type SleepFn = (ms: number) => Promise<void>;

/**
 * Accès au nombre de places MAX restantes, via un relais vers le service du
 * MAX Planner officiel (voir `ops/freeplaces-relay/`).
 *
 * Toute la classe est conçue pour l'absence : sans relais configuré, ou si le
 * relais tombe, {@link enabled} passe à `false` et les méthodes rendent des
 * résultats vides. L'appelant affiche alors ce qu'il affichait avant : le
 * nombre de places est un bonus, jamais une dépendance.
 */
export class FreePlacesRepository {
  private readonly cache = new Map<string, CachedDay>();
  private failures = 0;
  /** Instant jusqu'auquel le relais est tenu pour cassé. */
  private brokenUntil = 0;
  /** Instant avant lequel on ne sollicite plus le relais (partagé par toutes les requêtes). */
  private pausedUntil = 0;
  /** Un appel limité est en train de réessayer ; les autres attendent dans `waiting`. */
  private retrying = false;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly base: string = FREEPLACES_RELAY,
    private readonly fetchFn: FetchFn = (input, init) => fetch(input, init),
    private readonly sleepFn: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  /** `false` quand aucun relais n'est configuré, ou qu'il vient de lâcher. */
  get enabled(): boolean {
    return Boolean(this.base) && this.brokenUntil <= Date.now();
  }

  /** URL interrogée pour un O/D et une date (pure, testable). */
  buildUrl(originCode: string, destinationCode: string, date: string): string {
    const p = new URLSearchParams({
      origin: originCode,
      destination: destinationCode,
      // Le service attend un instant complet ; c'est la date qui compte.
      departureDateTime: `${date}T00:00:00.000Z`,
    });
    return `${this.base.replace(/\/$/, "")}/search-freeplaces-proposals?${p.toString()}`;
  }

  /**
   * Places restantes un jour donné, ou `null` si l'information est hors d'atteinte.
   *
   * `wanted` est relu avant chaque appel : une recherche abandonnée ne doit pas
   * continuer à vider le quota du relais devant celle que l'on regarde.
   */
  day(
    originCode: string,
    destinationCode: string,
    date: string,
    wanted: () => boolean = () => true,
  ): Promise<DaySeats | null> {
    if (!this.enabled) return Promise.resolve(null);
    const key = `${originCode}|${destinationCode}|${date}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.since < FRESH_MS) {
      hit.wanted.push(wanted);
      return hit.day;
    }
    // Deux recherches peuvent partager un appel en attente : il n'est abandonné
    // que si plus aucune n'en veut.
    const waiters = [wanted];
    const anyone = (): boolean => waiters.some((w) => w());
    const entry: CachedDay = {
      since: Date.now(),
      wanted: waiters,
      day: this.fetchDay(originCode, destinationCode, date, anyone).then((r) => {
        // Sans réponse, rien n'est retenu : la prochaine demande retentera.
        if (r === null && this.cache.get(key) === entry) this.cache.delete(key);
        return r;
      }),
    };
    this.cache.set(key, entry);
    return entry.day;
  }

  private async fetchDay(
    originCode: string,
    destinationCode: string,
    date: string,
    wanted: () => boolean,
  ): Promise<DaySeats | null> {
    const url = this.buildUrl(originCode, destinationCode, date);
    try {
      if (!wanted()) return null;
      if (this.pausedUntil <= Date.now()) {
        const first = await this.attempt(url, date, 0);
        if (first !== RATE_LIMITED) return first;
      }
      return await this.oneByOne(async () => {
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
          const pause = this.pausedUntil - Date.now();
          if (pause > 0 && wanted()) await this.sleepFn(pause);
          if (!wanted()) return null;
          const res = await this.attempt(url, date, attempt);
          if (res !== RATE_LIMITED) return res;
        }
        return null;
      });
    } catch {
      this.failures += 1;
      if (this.failures >= MAX_CONSECUTIVE_FAILURES) {
        this.failures = 0;
        this.brokenUntil = Date.now() + BREAK_MS;
      }
      return null;
    }
  }

  /** Un appel au relais. Un 429 ou un 503 fixe la pause commune ; une panne lève. */
  private async attempt(
    url: string,
    date: string,
    attempt: number,
  ): Promise<DaySeats | typeof RATE_LIMITED> {
    const res = await this.fetchFn(url);
    if (RATE_LIMIT_STATUSES.has(res.status)) {
      const wait =
        parseRetryAfter(res.headers?.get?.("Retry-After")) ??
        Math.min(DEFAULT_WAIT_MS * 2 ** attempt, MAX_WAIT_MS);
      this.pausedUntil = Math.max(this.pausedUntil, Date.now() + wait);
      return RATE_LIMITED;
    }
    if (!res.ok) throw new Error(`relais places libres ${res.status}`);
    const body = (await res.json()) as FreePlacesResponse;
    this.failures = 0;
    const day = summarizeDay(date, body.proposals ?? [], body.ratio ?? 0);
    return { ...day, at: body.updated ?? Date.now() };
  }

  /**
   * File des appels limités : un seul réessaie à la fois. Repartis tous ensemble
   * après la pause, ils se disputaient le même jeton et épuisaient leurs
   * réessais, si bien que des trains avec des places passaient pour complets.
   * La demande la plus récente passe devant : c'est celle de la vue affichée.
   */
  private async oneByOne<T>(job: () => Promise<T>): Promise<T> {
    if (this.retrying) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.retrying = true;
    try {
      return await job();
    } finally {
      const next = this.waiting.pop();
      if (next) next();
      else this.retrying = false;
    }
  }
}
