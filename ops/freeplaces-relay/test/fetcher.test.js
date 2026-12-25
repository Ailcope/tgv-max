import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createFetcher, createHandler, createService } from "../lib.js";

/**
 * Faux MAX Planner : la fonction évaluée « dans la page » tourne ici, avec le
 * `fetch` donné. Compte les sessions ouvertes et les navigateurs fermés.
 */
function planner(t, fakeFetch, evaluate) {
  const count = { opened: 0, closed: 0 };
  const realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  t.after(() => (globalThis.fetch = realFetch));
  const openPage = async () => {
    count.opened++;
    return {
      isClosed: () => false,
      evaluate: evaluate ?? ((fn, arg) => fn(arg)),
      context: () => ({ browser: () => ({ close: async () => count.closed++ }) }),
    };
  };
  return { count, openPage };
}

const ok = async () => ({ ok: true, status: 200, json: async () => ({ proposals: [] }) });
const call = (f) => f.fetchProposals("FRPLY", "FRLPD", "2026-12-25");

test("succès : la session est réutilisée", async (t) => {
  const p = planner(t, ok);
  const f = createFetcher({ openPage: p.openPage });
  assert.deepEqual(await call(f), { proposals: [] });
  await call(f);
  assert.deepEqual(p.count, { opened: 1, closed: 0 });
});

for (const [name, fakeFetch, message] of [
  ["403", async () => ({ ok: false, status: 403 }), /403/],
  ["401", async () => ({ ok: false, status: 401 }), /401/],
  ["fetch qui lève", async () => Promise.reject(new Error("réseau coupé")), /réseau coupé/],
  [
    "réponse non JSON",
    async () => ({ ok: true, status: 200, json: async () => JSON.parse("<html>") }),
    /200.*non JSON/,
  ],
  [
    "appel amont muet",
    (url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    /délai|abort/i,
  ],
]) {
  test(`${name} : navigateur fermé, session neuve ensuite`, async (t) => {
    const p = planner(t, fakeFetch);
    const f = createFetcher({ openPage: p.openPage, timeoutMs: 30 });
    await assert.rejects(call(f), message);
    assert.deepEqual(p.count, { opened: 1, closed: 1 });
    globalThis.fetch = ok;
    await call(f);
    assert.deepEqual(p.count, { opened: 2, closed: 1 });
  });
}

test("page figée : evaluate ne rend jamais la main, le délai tombe quand même", async (t) => {
  const p = planner(t, ok, () => new Promise(() => {}));
  const f = createFetcher({ openPage: p.openPage, timeoutMs: 30 });
  await assert.rejects(call(f), /délai dépassé/);
  assert.equal(p.count.closed, 1);
});

test("un 500 amont garde la session et porte le code HTTP", async (t) => {
  const p = planner(t, async () => ({ ok: false, status: 500 }));
  const f = createFetcher({ openPage: p.openPage });
  await assert.rejects(call(f), /service amont 500/);
  assert.equal(p.count.closed, 0);
});

test("/health : 503 après 5 échecs de suite, rétabli au premier succès", async () => {
  let fail = true;
  let now = Date.parse("2026-12-21T10:00:00Z");
  const logs = [];
  const service = createService({
    fetchProposals: async () => {
      if (fail) throw new Error("service amont 500");
      return {};
    },
    clock: () => now,
  });
  const server = http.createServer(
    createHandler({
      service,
      now: () => new Date("2026-12-21T10:00:00Z"),
      log: (...a) => logs.push(a.join(" ")),
    }),
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const search = (d) =>
    fetch(`${base}/search-freeplaces-proposals?origin=FRPLY&destination=FRLPD&departureDateTime=${d}`);
  const health = async () => {
    const res = await fetch(`${base}/health`);
    return { status: res.status, ...(await res.json()) };
  };

  for (let i = 0; i < 4; i++) await search(`2026-12-2${2 + i}`);
  assert.equal((await health()).status, 200);
  await search("2026-12-26");
  let h = await health();
  assert.deepEqual([h.status, h.healthy, h.lastSuccess], [503, false, null]);
  assert.match(logs.at(-1), /service amont 500/);

  fail = false;
  await search("2026-12-27");
  h = await health();
  assert.deepEqual([h.status, h.healthy, h.lastSuccess], [200, true, "2026-12-21T10:00:00.000Z"]);

  // Cinq échecs juste après un succès ne font pas une panne ; dix minutes sans succès, si.
  fail = true;
  for (let i = 0; i < 5; i++) await search(`2027-01-0${1 + i}`);
  assert.equal((await health()).status, 200);
  now += 11 * 60_000;
  assert.equal((await health()).status, 503);
  server.close();
});

test("ouverture muette : le délai tombe, et les appels suivants n'attendent pas", async (t) => {
  let now = 0;
  let opened = 0;
  let closed = 0;
  let arrive;
  const f = createFetcher({
    openPage: () => {
      opened++;
      return new Promise((resolve) => (arrive = resolve));
    },
    openTimeoutMs: 20,
    clock: () => now,
  });
  await assert.rejects(call(f), /ouverture.*délai dépassé/);
  await assert.rejects(call(f), /session indisponible/);
  assert.equal(opened, 1);
  // Le navigateur qui finit par arriver est refermé, pas oublié.
  arrive({ context: () => ({ browser: () => ({ close: async () => closed++ }) }) });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(closed, 1);
  now += 31_000;
  await assert.rejects(call(f), /ouverture.*délai dépassé/);
  assert.equal(opened, 2);
  t.diagnostic("une seule ouverture par demi-minute");
});

test("un refus amont n'est ni une panne, ni redemandé à chaque visiteur", async (t) => {
  const p = planner(t, async () => ({ ok: false, status: 400 }));
  let calls = 0;
  const f = createFetcher({ openPage: p.openPage });
  const service = createService({
    fetchProposals: (...a) => {
      calls++;
      return f.fetchProposals(...a);
    },
  });
  for (let i = 0; i < 6; i++) {
    await assert.rejects(service.proposals("FRPLY", `FRXX${"ABCDEF"[i]}`, "2026-12-25"), /refus/);
  }
  assert.equal(service.health().healthy, true);
  await assert.rejects(service.proposals("FRPLY", "FRXXA", "2026-12-25"), /refus/);
  assert.equal(calls, 6);
  assert.equal(p.count.closed, 0);
});

test("404 « OD not found » du MAX Planner : rien à proposer, c'est une réponse", async (t) => {
  const p = planner(t, async () => ({
    ok: false,
    status: 404,
    json: async () => ({ errorCode: "SYG_40416", message: "OD not found: no need to retry" }),
  }));
  const f = createFetcher({ openPage: p.openPage, clock: () => 1234 });
  assert.deepEqual(await call(f), { proposals: [], ratio: 0, updated: 1234 });
  assert.equal(p.count.closed, 0);
});

test("un 404 sans ce code n'est pas « rien » : l'adresse a pu changer", async (t) => {
  for (const json of [async () => JSON.parse("<html>"), async () => ({ error: "not found" })]) {
    const p = planner(t, async () => ({ ok: false, status: 404, json }));
    const f = createFetcher({ openPage: p.openPage });
    const service = createService({ fetchProposals: f.fetchProposals });
    for (let i = 0; i < 5; i++) {
      await assert.rejects(service.proposals("FRPLY", "FRLPD", `2026-12-2${i}`), /amont 404/);
    }
    assert.equal(service.health().healthy, false);
  }
});
