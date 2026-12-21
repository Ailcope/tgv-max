#!/usr/bin/env node
/**
 * Relais vers le service « places libres » du MAX Planner officiel.
 *
 * Ce service est le seul à publier le **nombre** de places MAX restantes par
 * train ; le dataset ouvert ne donne qu'un booléen. Il n'est pas documenté
 * comme une API publique et il est protégé par un anti-bot qui refuse tout ce
 * qui ne ressemble pas à un vrai navigateur ; un `fetch` depuis un autre site
 * reçoit un 403, y compris depuis un vrai Chrome.
 *
 * D'où ce relais : il tient une page du MAX Planner ouverte dans Firefox, ce
 * qui suffit à obtenir la session, puis rejoue les appels depuis le contexte de
 * cette page. Même origine, même empreinte, exactement ce que fait le site.
 *
 * Il est volontairement économe : un cache mémoire, une seule page réutilisée,
 * et une file d'attente qui sérialise les appels. Il s'agit de lire quelques
 * dizaines de dates par visiteur, pas de moissonner le service.
 *
 *   node relay.js            # écoute sur 127.0.0.1:8099
 *   PORT=9000 HOST=0.0.0.0 node relay.js
 */

import http from "node:http";
import { firefox } from "playwright";
import { ENDPOINT, createHandler, createService } from "./lib.js";

const PORT = Number(process.env.PORT ?? 8099);
const HOST = process.env.HOST ?? "127.0.0.1";
/** Origines autorisées à appeler le relais ; `*` pour ouvrir à tous. */
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN ?? "*";
/** Durée de vie du cache. Les disponibilités bougent, mais pas à la seconde. */
const TTL_MS = Number(process.env.TTL_MINUTES ?? 20) * 60_000;

const PLANNER = "https://www.maxjeune-tgvinoui.sncf/sncf-connect/max-planner";

let page = null;

const log = (...args) => console.log(new Date().toISOString(), ...args);

/**
 * La page qui porte la session. Recréée à la demande : le navigateur peut
 * mourir, et la session finit de toute façon par expirer.
 */
async function ensurePage() {
  if (page && !page.isClosed()) return page;
  log("ouverture d'une session MAX Planner");
  const browser = await firefox.launch({ headless: true });
  try {
    const ctx = await browser.newContext({
      locale: "fr-FR",
      timezoneId: "Europe/Paris",
      viewport: { width: 1280, height: 900 },
    });
    const p = await ctx.newPage();
    await p.goto(PLANNER, { waitUntil: "domcontentloaded", timeout: 60_000 });
    // Le challenge anti-bot se résout en arrière-plan, il lui faut ces secondes.
    await p.waitForTimeout(6000);
    page = p;
    return p;
  } catch (err) {
    // Sans cela, chaque échec laisse un Firefox ouvert derrière lui.
    await browser.close().catch(() => {});
    throw err;
  }
}

/** Un appel au service, depuis le contexte de la page. */
async function fetchProposals(origin, destination, date) {
  const p = await ensurePage();
  const result = await p.evaluate(
    async ([endpoint, o, d, when]) => {
      const url = endpoint + "?origin=" + o + "&destination=" + d + "&departureDateTime=" + when;
      const res = await fetch(url);
      if (!res.ok) return { status: res.status };
      return { status: 200, body: await res.json() };
    },
    [ENDPOINT, origin, destination, `${date}T00:00:00.000Z`],
  );
  if (result.status !== 200) {
    // Un 403 signifie que la session est tombée : on la jette pour que la
    // requête suivante en ouvre une neuve, sinon on reste bloqué en boucle.
    if (result.status === 403) {
      await page
        ?.context()
        .browser()
        ?.close()
        .catch(() => {});
      page = null;
    }
    throw new Error(`service amont ${result.status}`);
  }
  return result.body;
}

/**
 * Cache borné, file sérialisée (une seule page, un seul contexte) et plafond de
 * requêtes en attente : voir lib.js.
 */
const service = createService({ fetchProposals, ttlMs: TTL_MS });
const server = http.createServer(
  createHandler({ service, allowOrigin: ALLOW_ORIGIN, ttlMs: TTL_MS, log }),
);

server.listen(PORT, HOST, () => log(`relais places libres sur http://${HOST}:${PORT}`));

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close();
    page
      ?.context()
      .browser()
      ?.close()
      .catch(() => {});
    process.exit(0);
  });
}

// Une vraie panne ne doit pas être avalée : on la journalise avec sa pile puis
// on sort en erreur, Docker (`restart: unless-stopped`) relance un état propre.
// Les erreurs de requête, elles, sont attrapées dans le gestionnaire HTTP.
for (const evt of ["uncaughtException", "unhandledRejection"]) {
  process.on(evt, (err) => {
    log(evt, String(err?.stack ?? err));
    page
      ?.context()
      .browser()
      ?.close()
      .catch(() => {});
    process.exit(1);
  });
}
