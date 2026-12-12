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
 * Nombre de jours « en direct », aujourd'hui compris : aujourd'hui, demain et
 * après-demain. Le jeu ouvert n'est exporté qu'une fois par jour et retarde sur
 * la réalité ; sur ces jours-là, on confirme les trains auprès du MAX Planner.
 */
export const LIVE_DAYS = 3;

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
