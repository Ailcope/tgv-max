import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import {
  BoundedCache,
  addDays,
  createHandler,
  createService,
  RefusedError,
  inWindow,
  parisToday,
} from "../lib.js";

const NOW = new Date("2026-12-21T10:00:00Z");
const EP = "/search-freeplaces-proposals";
const q = (o, d, date) => `${EP}?origin=${o}&destination=${d}&departureDateTime=${date}T00:00:00.000Z`;

/** Lance un vrai serveur HTTP avec un faux service de recherche. */
async function start(fetchProposals, opts = {}) {
  const service = createService({ fetchProposals, ...opts });
  const handler = createHandler({ service, now: () => NOW });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const get = async (path) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  return { server, port, get, close: () => new Promise((r) => server.close(r)) };
}

test("dates : fenêtre J à J+31 en heure de Paris", () => {
  assert.equal(parisToday(NOW), "2026-12-21");
  // 23h30 UTC le 21/12 = 00h30 à Paris le 22/12
  assert.equal(parisToday(new Date("2026-12-21T23:30:00Z")), "2026-12-22");
  assert.equal(addDays("2026-12-21", 31), "2027-01-21");
  assert.ok(inWindow("2026-12-21", NOW));
  assert.ok(inWindow("2027-01-21", NOW));
  assert.ok(!inWindow("2026-12-20", NOW));
  assert.ok(!inWindow("2027-01-22", NOW));
  assert.ok(!inWindow("2026-02-30", NOW));
  assert.ok(!inWindow("2026-13-01", NOW));
});

test("cache borné : éviction de la plus ancienne et expiration", () => {
  let t = 0;
  const c = new BoundedCache(2, 1000, () => t);
  c.set("a", 1);
  c.set("b", 2);
  assert.equal(c.get("a"), 1); // a redevient la plus récente
  c.set("c", 3); // sort b
  assert.equal(c.size, 2);
  assert.equal(c.get("b"), undefined);
  assert.equal(c.get("a"), 1);
  t = 1000;
  assert.equal(c.get("a"), undefined);
  assert.equal(c.size, 1);
});

test("GET valide : 200, cache, un seul appel amont", async () => {
  let calls = 0;
  const s = await start(async () => ({ proposals: [], n: ++calls }));
  const a = await s.get(q("FRPLY", "FRLPD", "2026-12-25"));
  const b = await s.get(q("frply", "frlpd", "2026-12-25"));
  assert.equal(a.status, 200);
  assert.deepEqual(b.body, a.body);
  assert.equal(calls, 1);
  assert.match(a.headers.get("cache-control"), /max-age=60$/);
  await s.close();
});

test("validation : codes, date hors fenêtre, date invalide", async () => {
  let calls = 0;
  const s = await start(async () => ++calls);
  for (const p of [
    q("FRPL", "FRLPD", "2026-12-25"),
    q("FRPLY", "FR1PD", "2026-12-25"),
    q("FRPLY", "FRLPD", "2026-12-20"),
    q("FRPLY", "FRLPD", "2027-01-22"),
    q("FRPLY", "FRLPD", "2026-02-30"),
    q("FRPLY", "FRLPD", "abc"),
    EP,
  ]) {
    const r = await s.get(p);
    assert.equal(r.status, 400, p);
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
  assert.equal(calls, 0);
  assert.equal((await s.get("/inconnu")).status, 404);
  assert.equal((await s.get("/health")).status, 200);
  await s.close();
});

test("B1 : un Host invalide ne fait pas tomber le serveur", async () => {
  const s = await start(async () => ({}));
  const raw = await new Promise((resolve, reject) => {
    const sock = net.connect(s.port, "127.0.0.1", () =>
      sock.write("GET /health HTTP/1.1\r\nHost: x:99999\r\nConnection: close\r\n\r\n"),
    );
    let out = "";
    sock.on("data", (d) => (out += d));
    sock.on("end", () => resolve(out));
    sock.on("error", reject);
  });
  assert.match(raw, /^HTTP\/1\.1 200/);
  assert.equal((await s.get("/health")).status, 200);
  await s.close();
});

test("B1 : une cible de requête illisible répond 400, sans lever", () => {
  const handler = createHandler({ service: createService({ fetchProposals: async () => ({}) }) });
  let status;
  const res = {
    headersSent: false,
    writeHead: (s) => (status = s),
    end: () => {},
  };
  assert.doesNotThrow(() => handler({ url: "//[", method: "GET", headers: { host: "x:99999" } }, res));
  assert.equal(status, 400);
});

test("M1 : au-delà de 20 en attente, 503 avec Retry-After", async () => {
  const release = [];
  const s = await start(() => new Promise((r) => release.push(r)), { maxPending: 3 });
  const days = ["2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25"];
  const inFlight = days.slice(0, 3).map((d) => s.get(q("FRPLY", "FRLPD", d)));
  await new Promise((r) => setTimeout(r, 100));
  const over = await s.get(q("FRPLY", "FRLPD", days[3]));
  assert.equal(over.status, 503);
  assert.equal(over.headers.get("retry-after"), "10");
  assert.equal(over.headers.get("cache-control"), "no-store");
  // Une requête identique à une requête en cours ne compte pas de plus.
  const dup = s.get(q("FRPLY", "FRLPD", days[0]));
  // Libère la file : un appel amont à la fois.
  for (let i = 0; i < 3; i++) {
    while (!release[i]) await new Promise((r) => setTimeout(r, 10));
    release[i]({ ok: i });
  }
  const done = await Promise.all([...inFlight, dup]);
  assert.deepEqual(done.map((r) => r.status), [200, 200, 200, 200]);
  assert.equal((await s.get("/health")).body.pending, 0);
  await s.close();
});

test("M1 : les appels amont passent un par un", async () => {
  let running = 0;
  let max = 0;
  const s = await start(async () => {
    max = Math.max(max, ++running);
    await new Promise((r) => setTimeout(r, 20));
    running--;
    return {};
  });
  await Promise.all(
    ["2026-12-22", "2026-12-23", "2026-12-24"].map((d) => s.get(q("FRPLY", "FRLPD", d))),
  );
  assert.equal(max, 1);
  await s.close();
});

test("M1 : le cache ne dépasse pas sa taille maximale", async () => {
  const s = await start(async () => ({}), { cacheMax: 2 });
  for (const d of ["2026-12-22", "2026-12-23", "2026-12-24"]) await s.get(q("FRPLY", "FRLPD", d));
  assert.equal((await s.get("/health")).body.cached, 2);
  await s.close();
});

test("échec amont : 502, non mis en cache, la file continue", async () => {
  let n = 0;
  const s = await start(async () => {
    if (++n === 1) throw new Error("service amont 403");
    return { ok: true };
  });
  const p = q("FRPLY", "FRLPD", "2026-12-25");
  assert.equal((await s.get(p)).status, 502);
  assert.equal((await s.get(p)).status, 200);
  await s.close();
});

test("seules les lectures passent ; un refus amont rend 404, sans cache", async () => {
  const s = await start(async () => {
    throw new RefusedError(400);
  });
  for (const method of ["POST", "PUT", "DELETE"]) {
    const res = await fetch(`http://127.0.0.1:${s.port}${q("FRPLY", "FRLPD", "2026-12-24")}`, {
      method,
    });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET, OPTIONS");
  }
  const refused = await s.get(q("FRPLY", "FRLPD", "2026-12-24"));
  assert.equal(refused.status, 404);
  assert.equal(refused.headers.get("cache-control"), "no-store");
  await s.close();
});
