/** Application-wide constants (endpoints, external links). */

/** OpenDataSoft dataset endpoint for the SNCF « tgvmax » dataset. */
export const TGVMAX_DATASET =
  "https://ressources.data.sncf.com/api/explore/v2.1/catalog/datasets/tgvmax";

/** Public dataset page (shown in the footer). */
export const TGVMAX_DATASET_PAGE = "https://ressources.data.sncf.com/explore/dataset/tgvmax/";

/** SNCF Connect search page (best-effort booking deep link). */
export const SNCF_CONNECT_SEARCH = "https://www.sncf-connect.com/app/home/search";

/** Simplified rail-network GeoJSON, served from `public/`. */
export const RAILNET_URL = `${import.meta.env.BASE_URL}railnet.geojson`;

/** Donation page (Ko-fi). */
export const KOFI_URL = "https://ko-fi.com/snownamida";

/** Ko-fi embeddable panel (official iframe embed, stays on our site). */
export const KOFI_EMBED_URL = "https://ko-fi.com/snownamida/?hidefeed=true&widget=true&embed=true";

/**
 * Nombre de jours « en direct », aujourd'hui compris : toute la fenêtre de
 * réservation MAX, de J à J+30. Le jeu ouvert marque « complets » des trains qui
 * ont des places, et pas seulement à la veille du départ : le 25/12/2026, il
 * donnait 0 place de Paris à Metz pour le 06/01, là où le MAX Planner en ouvrait
 * sur 6 trains. On confirme donc chaque date cherchée auprès du MAX Planner.
 */
export const LIVE_DAYS = 31;

/**
 * Jours que le calendrier vérifie en direct. Lui charge toutes ses dates d'un
 * coup, là où une recherche n'en vise qu'une : on se limite à aujourd'hui, demain
 * et après-demain pour ne pas saturer le relais.
 */
export const CALENDAR_LIVE_DAYS = 3;

/**
 * Relais vers le service « places libres » du MAX Planner officiel, seul endroit
 * qui publie le **nombre de places restantes** par train, là où le dataset ouvert ne
 * donne qu'un booléen.
 *
 * Ce service refuse les appels venus d'un autre site (protection anti-bot), il
 * faut donc le relayer soi-même : voir `ops/freeplaces-relay/`.
 *
 * En production, la valeur `/freeplaces` vient de `.env.production` (nginx
 * proxifie ce chemin vers le relais, sur le même domaine). En développement,
 * elle est vide sauf `.env.local` : l'application se comporte alors exactement
 * comme avant et compte les trains. Vide, il n'y a pas non plus de vérification
 * en direct.
 */
export const FREEPLACES_RELAY = import.meta.env.VITE_FREEPLACES_RELAY ?? "";
