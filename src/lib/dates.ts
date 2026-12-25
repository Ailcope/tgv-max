/**
 * Date helpers working with local `Date` objects and ISO `"YYYY-MM-DD"` strings.
 * All pure; no timezone surprises (local midnight is used consistently).
 */
const MONTHS = [
  "janv.",
  "févr.",
  "mars",
  "avr.",
  "mai",
  "juin",
  "juil.",
  "août",
  "sept.",
  "oct.",
  "nov.",
  "déc.",
];
const DOWS = ["dim.", "lun.", "mar.", "mer.", "jeu.", "ven.", "sam."];

const pad = (n: number): string => String(n).padStart(2, "0");

/** `"2027-01-05"` → `"mardi 5 janvier"`. */
export function frDateFull(s: string): string {
  return parseISO(s).toLocaleDateString("fr-FR", {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}

const PARIS = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Paris",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/**
 * Un instant vu de Paris : `{ date: "2027-01-05", time: "08:03" }`. Les horaires
 * et la fenêtre de réservation sont à cette heure-là, où que soit le visiteur.
 */
export function parisNow(now: Date = new Date()): { date: string; time: string } {
  const [date, time] = PARIS.format(now).split(" ");
  return { date, time };
}

/** Heure de Paris, `"15:42"`. */
export function frTime(d: Date): string {
  return parisNow(d).time;
}

/** Local `Date` → `"YYYY-MM-DD"` (no UTC shift). */
export function iso(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Le jour en cours à Paris, à minuit dans le fuseau du navigateur. */
export function today(now: Date = new Date()): Date {
  return parseISO(parisNow(now).date);
}

/** Âge au-delà duquel un écran retrouvé repart de zéro. */
const STALE_MS = 30 * 60_000;

/** Ce qui a été chargé à cet instant est-il à refaire ? Trop vieux, ou de la veille. */
export function isStale(since: number, now: number = Date.now()): boolean {
  return now - since > STALE_MS || parisNow(new Date(since)).date !== parisNow(new Date(now)).date;
}

export function addDays(d: Date, n: number): Date {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

/** `"YYYY-MM-DD"` (or full ISO datetime) → local `Date` at midnight. */
export function parseISO(s: string): Date {
  const [y, m, d] = s.slice(0, 10).split("-").map(Number);
  return new Date(y, m - 1, d);
}

/** Keep only the `"YYYY-MM-DD"` part of an ISO datetime. */
export function dateOnly(s: string): string {
  return s.slice(0, 10);
}

/** An instant → date + time in Paris time, e.g. `"1 juil. à 06:24"`. */
export function frDateTime(isoInstant: string): string {
  try {
    const d = new Date(isoInstant);
    const day = d.toLocaleDateString("fr-FR", {
      timeZone: "Europe/Paris",
      day: "numeric",
      month: "short",
    });
    const hm = d.toLocaleTimeString("fr-FR", {
      timeZone: "Europe/Paris",
      hour: "2-digit",
      minute: "2-digit",
    });
    return `${day} à ${hm}`;
  } catch {
    return isoInstant.slice(0, 10);
  }
}

export function isWeekend(s: string): boolean {
  const g = parseISO(s).getDay();
  return g === 0 || g === 6;
}

/** The upcoming Saturday (today if today is Saturday). */
export function nextSaturday(from: Date = today()): Date {
  return addDays(from, (6 - from.getDay() + 7) % 7);
}

export { MONTHS, DOWS };
