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
/** Échecs amont de suite à partir desquels `/health` se déclare en panne. */
export const UNHEALTHY_AFTER = 5;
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

/**
 * Les appels amont, depuis le contexte d'une page gardée ouverte. `openPage()`
 * en ouvre une. La page (et son navigateur) est jetée dès qu'elle devient
 * suspecte, pour que l'appel suivant rouvre une session : 403, `evaluate` qui
 * lève, réponse non JSON ou délai dépassé.
 */
export function createFetcher({ openPage, timeoutMs = FETCH_TIMEOUT_MS }) {
  let page = null;

  function drop() {
    const old = page;
    page = null;
    // Sans attendre : un navigateur figé ne doit pas retenir la file.
    old
      ?.context()
      .browser()
      ?.close()
      .catch(() => {});
  }

  async function fetchProposals(origin, destination, date) {
    if (!page || page.isClosed()) page = await openPage();
    let timer;
    let result;
    try {
      result = await Promise.race([
        page.evaluate(
          // Exécutée dans la page : elle ne voit que ses arguments.
          async ([endpoint, o, d, when, ms]) => {
            const url =
              endpoint + "?origin=" + o + "&destination=" + d + "&departureDateTime=" + when;
            const ctl = new AbortController();
            const stop = setTimeout(() => ctl.abort(new Error("délai dépassé")), ms);
            try {
              const res = await fetch(url, { signal: ctl.signal });
              if (!res.ok) return { status: res.status };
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
        // Une page figée ne déclenchera jamais son propre délai.
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("service amont : délai dépassé")), timeoutMs);
        }),
      ]);
    } catch (err) {
      drop();
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (result.invalid) {
      drop();
      throw new Error(`service amont ${result.status} : réponse non JSON`);
    }
    if (result.status !== 200) {
      // Un 403 signifie que la session est tombée.
      if (result.status === 403) drop();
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
  const inflight = new Map();
  let queue = Promise.resolve();
  let pending = 0;
  let failures = 0;
  let lastSuccess = null;

  function proposals(origin, destination, date) {
    const key = `${origin}|${destination}|${date}`;
    const hit = cache.get(key);
    if (hit !== undefined) return Promise.resolve(hit);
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
          failures++;
          throw err;
        }
        failures = 0;
        lastSuccess = new Date(clock()).toISOString();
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
    health: () => ({ healthy: failures < UNHEALTHY_AFTER, lastSuccess }),
  };
}

/** Gestionnaire HTTP du relais. Ne lève jamais : toute erreur devient une réponse. */
export function createHandler({
  service,
  allowOrigin = "*",
  ttlMs = 20 * 60_000,
  now = () => new Date(),
  log = () => {},
}) {
  function send(res, status, body, extraHeaders = {}) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": allowOrigin,
      // Seules les réponses réussies peuvent être gardées par un cache amont.
      "Cache-Control": status === 200 ? `public, max-age=${Math.floor(ttlMs / 1000)}` : "no-store",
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
