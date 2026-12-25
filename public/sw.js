/**
 * Service worker : garder le site consultable dans un train sans réseau.
 *
 * Les fichiers du site portent un nom qui change à chaque version : une liste
 * écrite ici serait fausse dès la publication suivante. C'est donc la page qui
 * annonce ceux qu'elle a chargés (message « garder »), dès la première visite.
 *
 * Deux régimes, parce que deux besoins :
 *
 * - **Le site lui-même** (page, scripts, styles, carte du réseau) : le cache
 *   d'abord. Il ne change qu'entre deux versions, et l'attente réseau ne se
 *   justifie pas ; la version fraîche est rangée en arrière-plan pour la fois
 *   suivante.
 * - **Les données SNCF** : le réseau d'abord, le cache en secours. Des horaires
 *   d'hier valent mieux qu'un écran vide.
 *
 * Le relais des places libres (`/freeplaces/`) n'est jamais gardé : ses réponses
 * servent à écrire « vérifié en direct », une réponse ancienne ferait mentir.
 *
 * Ce fichier est servi tel quel : il n'est ni compilé ni transformé.
 */

const VERSION = "v3";
const SHELL = `tgvmax-shell-${VERSION}`;
const DATA = `tgvmax-data-${VERSION}`;

/** Réponses de données gardées, au-delà les plus anciennes sont effacées. */
const DATA_MAX = 60;

/** Fichiers du site gardés : de quoi couvrir quelques versions, pas toutes. */
const SHELL_MAX = 40;

self.addEventListener("install", (event) => {
  // La page d'accueil suffit à ouvrir le site hors ligne ; le reste se met en
  // cache au fil de la navigation.
  event.waitUntil(
    caches
      .open(SHELL)
      .then((cache) => cache.add(new Request("./", { cache: "reload" })))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== SHELL && k !== DATA).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

/** Borne la taille d'un cache, en effaçant les entrées les plus anciennes. */
async function trim(cacheName, max) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  for (const key of keys.slice(0, Math.max(0, keys.length - max))) await cache.delete(key);
}

/** Range une réponse. Un stockage plein ne doit pas faire échouer la requête. */
async function keep(cacheName, request, response, max) {
  try {
    const cache = await caches.open(cacheName);
    await cache.put(request, response);
    if (max) await trim(cacheName, max);
  } catch {
    // Quota dépassé ou navigation privée : on se passe du cache.
  }
}

/** Réseau d'abord, cache en secours : pour ce qui change tous les jours. */
async function dataFirst(request) {
  try {
    const fresh = await fetch(request);
    if (fresh.ok) await keep(DATA, request, fresh.clone(), DATA_MAX);
    return fresh;
  } catch (err) {
    const hit = await caches.match(request);
    if (hit) return hit;
    throw err;
  }
}

/** Cache d'abord, réseau en arrière-plan : pour ce qui ne bouge qu'entre versions. */
async function shellFirst(request) {
  const hit = await caches.match(request);
  const update = fetch(request)
    .then(async (fresh) => {
      if (fresh.ok) await keep(SHELL, request, fresh.clone(), SHELL_MAX);
      return fresh;
    })
    .catch(() => undefined);
  return hit ?? (await update) ?? Response.error();
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  // Une navigation hors ligne doit rouvrir le site, pas une page d'erreur. Seule
  // la page elle-même est gardée : le plan du site ou une réponse du relais
  // ouverts dans un onglet ne doivent pas prendre sa place.
  if (request.mode === "navigate") {
    const home = new URL("./", self.location.href).pathname;
    if (url.origin !== self.location.origin) return;
    if (url.pathname !== home && url.pathname !== `${home}index.html`) return;
    // La page fraîche remplace celle du cache : sans cela, on rouvrirait hors
    // ligne une ancienne page dont les fichiers ne sont plus là.
    event.respondWith(
      fetch(request)
        .then(async (fresh) => {
          if (fresh.type === "opaqueredirect") return fresh; // au navigateur de la suivre
          if (!fresh.ok) return (await caches.match("./")) ?? fresh; // mise à jour en cours
          await keep(SHELL, "./", fresh.clone());
          return fresh;
        })
        .catch(async () => (await caches.match("./")) ?? Response.error()),
    );
    return;
  }
  if (url.origin === self.location.origin) {
    if (url.pathname.includes("/freeplaces/")) return; // jamais gardé, voir plus haut
    event.respondWith(shellFirst(request));
    return;
  }
  if (url.hostname.endsWith("data.sncf.com")) {
    event.respondWith(dataFirst(request));
  }
  // Tout le reste (tuiles de carte) passe sans interception.
});

// La page annonce les fichiers qu'elle a chargés avant que ce service worker ne
// soit actif : sans eux, une réouverture hors ligne après une seule visite
// n'afficherait rien.
self.addEventListener("message", (event) => {
  if (event.data?.type !== "garder" || !Array.isArray(event.data.urls)) return;
  const own = event.data.urls.filter(
    (u) => new URL(u, self.location.href).origin === self.location.origin,
  );
  event.waitUntil(
    caches
      .open(SHELL)
      .then((cache) => Promise.all(own.map((u) => cache.add(u).catch(() => undefined)))),
  );
});
