const NAMES: Record<string, string> = {
  BE: "Belgique",
  CH: "Suisse",
  DE: "Allemagne",
  ES: "Espagne",
  IT: "Italie",
  LU: "Luxembourg",
};

/** Le pays d'une gare étrangère, vide pour la France : c'est l'exception qu'on signale. */
export const countryName = (code: string): string => NAMES[code] ?? "";
