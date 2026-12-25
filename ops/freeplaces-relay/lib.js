/**
 * Logique du relais qui ne dépend pas de Firefox : validation, fenêtre de
 * dates, cache borné, file d'attente plafonnée et gestionnaire HTTP. Elle est
 * isolée de `relay.js` pour pouvoir être testée sans navigateur.
 */

export const ENDPOINT = "/api/public/refdata/search-freeplaces-proposals";
/** Le service ne connaît que des codes gares à cinq lettres, `FRPLY`. */
export const CODE = /^[A-Z]{5}$/;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Dernier jour accepté, en jours après aujourd'hui (fuseau Europe/Paris). */
export const MAX_DAYS_AHEAD = 31;
export const MAX_PENDING = 20;
export const CACHE_MAX = 500;
/** Délai maximal d'un appel amont : au-delà, la file resterait bloquée. */
export const FETCH_TIMEOUT_MS = 15_000;
/** Délai maximal pour ouvrir une session, et répit après une ouverture ratée. */
export const OPEN_TIMEOUT_MS = 90_000;
export const REOPEN_AFTER_MS = 30_000;
/** `/health` se déclare en panne après tant d'échecs de suite, et tant de temps sans succès. */
export const UNHEALTHY_AFTER = 5;
export const UNHEALTHY_SILENCE_MS = 10 * 60_000;
/** Codes amont qui refusent la demande sans rien dire de la santé du service. */
export const REFUSED = new Set([400, 422]);
/**
 * Le MAX Planner n'a rien à vendre sur ce couple ce jour-là : il le dit par un
 * 404 porteur d'un de ces codes (« OD not found: no need to retry »,
 * « No travel found at the requested dates »). C'est une réponse, pas un échec.
 * Tout autre 404 en est un : l'adresse du service a pu changer, et le prendre
 * pour « rien » ferait passer tous les trains pour complets.
 */
const NOTHING_TO_SELL = /^SYG_404\d{2}$/;
/** Un refus est retenu quelques minutes : il coûterait sinon un appel à chaque visiteur. */
export const REFUSED_TTL_MS = 5 * 60_000;
/** Les navigateurs ne gardent une réponse qu'un instant : le relais a son propre cache. */
const BROWSER_MAX_AGE_S = 60;
/** Base fictive : l'URL de la requête ne doit jamais dépendre de `Host`. */
const URL_BASE = "http://relais.local";

/** La date du jour à Paris, au format AAAA-MM-JJ. */
export function parisToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Ajoute des jours à une date AAAA-MM-JJ (calcul en UTC, sans heure d'été). */
export function addDays(ymd, days) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Vrai si la chaîne est une date du calendrier qui existe réellement. */
export function isRealDate(ymd) {
  if (!DATE.test(ymd)) return false;
  const [y, m, d] = ymd.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** Vrai si la date va de J à J+31 inclus (fuseau Europe/Paris). */
export function inWindow(ymd, now = new Date()) {
  if (!isRealDate(ymd)) return false;
  const today = parisToday(now);
  // Les dates AAAA-MM-JJ se comparent correctement comme des chaînes.
  return ymd >= today && ymd <= addDays(today, MAX_DAYS_AHEAD);
}

/** Cache à durée de vie, borné : au-delà de `max`, la plus ancienne sort. */
export class BoundedCache {
  constructor(max = CACHE_MAX, ttlMs = 20 * 60_000, clock = Date.now) {
    this.max = max;
    this.ttlMs = ttlMs;
    this.clock = clock;
    this.map = new Map();
  }
  get size() {
    return this.map.size;
  }
  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (this.clock() - hit.at >= this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    // Relu : la clé redevient la plus récente (ordre d'insertion de la Map).
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.body;
  }
  set(key, body) {
    this.map.delete(key);
    this.map.set(key, { at: this.clock(), body });
    while (this.map.size > this.max) {
      this.map.delete(this.map.keys().next().value);
    }
  }
}

/** Erreur : trop de requêtes en attente, le client doit réessayer plus tard. */
export class BusyError extends Error {
  constructor() {
    super("relais saturé, réessayez plus tard");
    this.name = "BusyError";
  }
}

/** Erreur : le service amont refuse cette demande-là. Ce n'est pas une panne. */
export class RefusedError extends Error {
  constructor(status) {
    super(`refus du service amont (${status})`);
    this.name = "RefusedError";
  }
}

/** Ferme le navigateur d'une page, sans attendre : figé, il retiendrait la file. */
function closeBrowser(page) {
  page
    ?.context()
    .browser()
    ?.close()
    .catch(() => {});
}

/** Rend la promesse, ou lève si elle dépasse le délai. */
function within(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Les appels amont, depuis le contexte d'une page gardée ouverte. `openPage()`
 * en ouvre une. La page (et son navigateur) est jetée dès qu'elle devient
 * suspecte, pour que l'appel suivant rouvre une session : 401, 403, `evaluate`
 * qui lève, réponse non JSON ou délai dépassé.
 */
export function createFetcher({
  openPage,
  timeoutMs = FETCH_TIMEOUT_MS,
  openTimeoutMs = OPEN_TIMEOUT_MS,
  clock = Date.now,
}) {
  let page = null;
  let reopenAt = 0;

  function drop() {
    const old = page;
    page = null;
    closeBrowser(old);
  }

  /** Ouvre une session. Après un échec, les appels en file n'attendent pas chacun leur tour. */
  async function open() {
    if (clock() < reopenAt) throw new Error("session indisponible, nouvel essai sous peu");
    const opening = openPage();
    try {
      return await within(opening, openTimeoutMs, "ouverture de la session : délai dépassé");
    } catch (err) {
      reopenAt = clock() + REOPEN_AFTER_MS;
      // Le navigateur qui finirait par arriver est refermé, pas oublié.
      opening.then(closeBrowser, () => {});
      throw err;
    }
  }

  async function fetchProposals(origin, destination, date) {
    if (!page || page.isClosed()) page = await open();
    let result;
    try {
      // Une page figée ne déclenchera jamais son propre délai : `within` s'en charge.
      result = await within(
        page.evaluate(
          // Exécutée dans la page : elle ne voit que ses arguments.
          async ([endpoint, o, d, when, ms]) => {
            const url =
              endpoint + "?origin=" + o + "&destination=" + d + "&departureDateTime=" + when;
            const ctl = new AbortController();
            const stop = setTimeout(() => ctl.abort(new Error("délai dépassé")), ms);
            try {
              const res = await fetch(url, { signal: ctl.signal });
              if (!res.ok) {
                const said = res.status === 404 ? await res.json().catch(() => null) : null;
                return { status: res.status, code: said?.errorCode };
              }
              try {
                return { status: res.status, body: await res.json() };
              } catch (err) {
                if (ctl.signal.aborted) throw err;
                return { status: res.status, invalid: true };
              }
            } finally {
              clearTimeout(stop);
            }
          },
          [ENDPOINT, origin, destination, `${date}T00:00:00.000Z`, timeoutMs],
        ),
        timeoutMs,
        "service amont : délai dépassé",
      );
    } catch (err) {
      drop();
      throw err;
    }
    if (result.invalid) {
      drop();
      throw new Error(`service amont ${result.status} : réponse non JSON`);
    }
    if (result.status === 404 && NOTHING_TO_SELL.test(result.code ?? "")) {
      return { proposals: [], ratio: 0, updated: clock() };
    }
    if (result.status !== 200) {
      if (REFUSED.has(result.status)) throw new RefusedError(result.status);
      // La session est tombée.
      if (result.status === 401 || result.status === 403) drop();
      throw new Error(`service amont ${result.status}`);
    }
    return result.body;
  }

  return { fetchProposals, drop };
}

/**
 * Cache + file sérialisée + plafond. `fetchProposals(o, d, date)` fait l'appel
 * réel ; les appels passent l'un après l'autre. Les requêtes identiques
 * simultanées partagent le même appel. Une requête ne compte dans la file que
 * si elle doit réellement attendre un appel amont.
 */
export function createService({
  fetchProposals,
  ttlMs = 20 * 60_000,
  maxPending = MAX_PENDING,
  cacheMax = CACHE_MAX,
  clock = Date.now,
}) {
  const cache = new BoundedCache(cacheMax, ttlMs, clock);
  const refused = new BoundedCache(cacheMax, REFUSED_TTL_MS, clock);
  const inflight = new Map();
  let queue = Promise.resolve();
  let pending = 0;
  let failures = 0;
  let lastSuccess = null;

  function proposals(origin, destination, date) {
    const key = `${origin}|${destination}|${date}`;
    const hit = cache.get(key);
    if (hit !== undefined) return Promise.resolve(hit);
    const refusal = refused.get(key);
    if (refusal !== undefined) return Promise.reject(refusal);
    if (inflight.has(key)) return inflight.get(key);
    if (pending >= maxPending) return Promise.reject(new BusyError());

    pending++;
    const run = queue
      .then(async () => {
        // Le cache a pu se remplir pendant l'attente dans la file.
        const again = cache.get(key);
        if (again !== undefined) return again;
        let body;
        try {
          body = await fetchProposals(origin, destination, date);
        } catch (err) {
          if (err instanceof RefusedError) refused.set(key, err);
          else failures++;
          throw err;
        }
        failures = 0;
        lastSuccess = clock();
        cache.set(key, body);
        return body;
      })
      .finally(() => {
        pending--;
        inflight.delete(key);
      });
    inflight.set(key, run);
    // La file ne doit pas s'arrêter sur un échec.
    queue = run.catch(() => {});
    return run;
  }

  return {
    proposals,
    stats: () => ({ cached: cache.size, pending }),
    health: () => ({
      // Quelques ratés juste après un succès ne font pas une panne.
      healthy:
        failures < UNHEALTHY_AFTER ||
        (lastSuccess !== null && clock() - lastSuccess < UNHEALTHY_SILENCE_MS),
      lastSuccess: lastSuccess === null ? null : new Date(lastSuccess).toISOString(),
    }),
  };
}

/** Gestionnaire HTTP du relais. Ne lève jamais : toute erreur devient une réponse. */
export function createHandler({
  service,
  allowOrigin = "*",
  now = () => new Date(),
  log = () => {},
}) {
  function send(res, status, body, extraHeaders = {}) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": allowOrigin,
      // Seules les réponses réussies peuvent être gardées par un cache amont.
      "Cache-Control": status === 200 ? `public, max-age=${BROWSER_MAX_AGE_S}` : "no-store",
      ...extraHeaders,
    });
    res.end(payload);
  }

  return function handle(req, res) {
    try {
      let url;
      try {
        url = new URL(req.url, URL_BASE);
      } catch {
        return send(res, 400, { error: "requête invalide" });
      }

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": allowOrigin,
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Max-Age": "86400",
        });
        return res.end();
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        return send(res, 405, { error: "lecture seule" }, { Allow: "GET, OPTIONS" });
      }
      if (url.pathname === "/health") {
        const health = service.health();
        const status = health.healthy ? 200 : 503;
        // Jamais gardé par un cache : l'état doit être celui de maintenant.
        return send(res, status, { ...health, ...service.stats() }, { "Cache-Control": "no-store" });
      }
      if (url.pathname !== ENDPOINT && url.pathname !== "/search-freeplaces-proposals") {
        return send(res, 404, { error: "not found" });
      }

      const origin = (url.searchParams.get("origin") ?? "").toUpperCase();
      const destination = (url.searchParams.get("destination") ?? "").toUpperCase();
      const date = (url.searchParams.get("departureDateTime") ?? "").slice(0, 10);
      if (!CODE.test(origin) || !CODE.test(destination) || !DATE.test(date)) {
        return send(res, 400, {
          error: "origin, destination (codes gares) et departureDateTime requis",
        });
      }
      if (!inWindow(date, now())) {
        return send(res, 400, {
          error: `departureDateTime doit aller d'aujourd'hui à J+${MAX_DAYS_AHEAD}`,
        });
      }

      service
        .proposals(origin, destination, date)
        .then((body) => send(res, 200, body))
        .catch((err) => {
          if (err instanceof BusyError) {
            return send(res, 503, { error: err.message }, { "Retry-After": "10" });
          }
          if (err instanceof RefusedError) return send(res, 404, { error: err.message });
          log("échec", origin, destination, date, String(err.message));
          send(res, 502, { error: String(err.message) });
        });
    } catch (err) {
      log("erreur inattendue", String(err?.stack ?? err));
      if (!res.headersSent) send(res, 500, { error: "erreur interne" });
      else res.end();
    }
  };
}
