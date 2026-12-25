/** Text helpers for station names. */
import stationsData from "@/assets/data/stations.json";

/**
 * Normalize a station name for accent-insensitive search / lookup:
 * strip diacritics and parentheses, uppercase, collapse whitespace.
 * e.g. `"BESANÇON VIOTTE"` → `"BESANCON VIOTTE"`, `"PARIS (intramuros)"` → `"PARIS INTRAMUROS"`.
 */
export function normalize(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[()]/g, " ")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Forme de recherche : {@link normalize}, sans traits d'union, apostrophes ni
 * points. Sert à comparer une saisie, jamais de clé d'identité.
 */
export function fold(s: string): string {
  return normalize(s.replace(/[-–—'’./]/g, " "));
}

/** « ST » et « STE » écrits en toutes lettres, sur une chaîne passée par {@link fold}. */
export function expandSaint(folded: string): string {
  return folded.replace(/\bST(E?)\b/g, "SAINT$1");
}

const labels = new Map(
  (stationsData as { name: string; label: string }[]).map((s) => [normalize(s.name), s.label]),
);

/**
 * Nom à afficher pour un nom brut du jeu : le `label` du catalogue
 * (`"BEZIERS"` → `"Béziers"`), sinon une simple mise en majuscules.
 */
export function prettyStation(name: string): string {
  const label = labels.get(normalize(name));
  if (label) return label;
  const s = name.toLowerCase().replace(/\b([a-zà-ÿ])/g, (m) => m.toUpperCase());
  return s
    .replace(/\(Intramuros\)/, "(toutes gares)")
    .replace(/\bTgv\b/gi, "TGV")
    .replace(/\b(Sbb|Hb|Hbf)\b/gi, (m) => (m.toLowerCase() === "hbf" ? "Hbf" : m.toUpperCase()));
}
