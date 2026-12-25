import { FREEPLACES_RELAY } from "@/config";
import type { DaySeats, SeatsByDate, Train } from "@/domain/models";
import { summarizeDay } from "@/domain/tension";
import type { FreePlacesResponse } from "./dto";
import type { FetchFn } from "./SncfApiClient";

/** Requêtes menées de front : assez pour que 30 jours arrivent vite, assez peu
 *  pour ne pas assommer le relais ni le service qu'il protège. */
const CONCURRENCY = 4;

/** Au-delà, on considère que le relais est cassé et on cesse de le solliciter
 *  pour la durée de la session : mieux vaut perdre l'info que marteler. */
const MAX_CONSECUTIVE_FAILURES = 3;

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
  private readonly cache = new Map<string, Promise<DaySeats | null>>();
  private failures = 0;
  private broken = false;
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

  /** `false` quand aucun relais n'est configuré, ou qu'il a lâché. */
  get enabled(): boolean {
    return Boolean(this.base) && !this.broken;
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

  /** Places restantes un jour donné, ou `null` si l'information est hors d'atteinte. */
  day(originCode: string, destinationCode: string, date: string): Promise<DaySeats | null> {
    if (!this.enabled) return Promise.resolve(null);
    const key = `${originCode}|${destinationCode}|${date}`;
    let hit = this.cache.get(key);
    if (!hit) {
      hit = this.fetchDay(originCode, destinationCode, date).then((r) => {
        if (r !== RATE_LIMITED) return r;
        // Relais saturé : journée absente cette fois, mais pas mémorisée comme perdue.
        this.cache.delete(key);
        return null;
      });
      this.cache.set(key, hit);
    }
    return hit;
  }

  private async fetchDay(
    originCode: string,
    destinationCode: string,
    date: string,
  ): Promise<DaySeats | null | typeof RATE_LIMITED> {
    const url = this.buildUrl(originCode, destinationCode, date);
    try {
      if (this.pausedUntil <= Date.now()) {
        const first = await this.attempt(url, date, 0);
        if (first !== RATE_LIMITED) return first;
      }
      return await this.oneByOne(async () => {
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
          const pause = this.pausedUntil - Date.now();
          if (pause > 0) await this.sleepFn(pause);
          const res = await this.attempt(url, date, attempt);
          if (res !== RATE_LIMITED) return res;
        }
        return RATE_LIMITED;
      });
    } catch {
      this.failures += 1;
      if (this.failures >= MAX_CONSECUTIVE_FAILURES) this.broken = true;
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
    return summarizeDay(date, body.proposals ?? [], body.ratio ?? 0);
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

  /**
   * Places restantes sur plusieurs dates. Les dates sont traitées par petits
   * paquets ; celles qui échouent sont simplement absentes du résultat.
   */
  async range(originCode: string, destinationCode: string, dates: string[]): Promise<SeatsByDate> {
    const out: SeatsByDate = {};
    if (!this.enabled) return out;
    const queue = [...dates];
    const worker = async (): Promise<void> => {
      for (let date = queue.shift(); date !== undefined; date = queue.shift()) {
        const day = await this.day(originCode, destinationCode, date);
        if (day) out[date] = day;
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return out;
  }

  /**
   * Reporte les places sur une liste de trains, en les appariant par numéro.
   * Le dataset ouvert et le MAX Planner ne recensent pas exactement les mêmes
   * circulations : un train sans correspondance garde `seats` à `undefined`,
   * ce qui se lit « inconnu » et non « complet ».
   */
  static attach(trains: Train[], day: DaySeats | null): Train[] {
    if (!day) return trains;
    return trains.map((t) => {
      const seats = day.byTrain[t.trainNo];
      return seats === undefined ? t : { ...t, seats };
    });
  }
}
