import { describe, expect, it, vi } from "vitest";
import { FreePlacesRepository, parseRetryAfter } from "@/data/FreePlacesRepository";

const BASE = "https://relais.exemple.fr";

function jsonResponse(
  body: unknown,
  ok = true,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return {
    ok,
    status,
    json: async () => body,
    headers: new Headers(headers),
  } as Response;
}

const GOOD = { proposals: [{ num: "1", count: 9 }], ratio: 0.5 };

describe("FreePlacesRepository", () => {
  it("est inactif sans relais configuré, et ne fait aucun appel", async () => {
    const fetchFn = vi.fn();
    const repo = new FreePlacesRepository("", fetchFn as unknown as typeof fetch);
    expect(repo.enabled).toBe(false);
    expect(await repo.day("FRPLY", "FRLPD", "2026-09-07")).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("construit l'URL attendue par le service", () => {
    const repo = new FreePlacesRepository(BASE + "/");
    const url = repo.buildUrl("FRPLY", "FRLPD", "2026-09-07");
    expect(url).toBe(
      BASE +
        "/search-freeplaces-proposals?origin=FRPLY&destination=FRLPD" +
        "&departureDateTime=2026-09-07T00%3A00%3A00.000Z",
    );
  });

  it("résume une journée", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        proposals: [
          { num: "6641", count: 52 },
          { num: "6603", count: 4 },
        ],
        ratio: 0.32,
      }),
    );
    const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch);
    const day = await repo.day("FRPLY", "FRLPD", "2026-09-07");
    expect(day).toMatchObject({ seats: 56, trains: 2, minSeats: 4, ratio: 0.32 });
  });

  it("ne redemande pas deux fois la même journée", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ proposals: [], ratio: 0 }));
    const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch);
    await repo.day("FRPLY", "FRLPD", "2026-09-07");
    await repo.day("FRPLY", "FRLPD", "2026-09-07");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("rend null sur erreur plutôt que de propager", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({}, false, 502));
    const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch);
    expect(await repo.day("FRPLY", "FRLPD", "2026-09-07")).toBeNull();
  });

  it("se désactive après trois échecs de suite, pour ne pas marteler un relais mort", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("réseau");
    });
    const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch);
    for (const d of ["2026-09-07", "2026-09-08", "2026-09-09"]) {
      await repo.day("FRPLY", "FRLPD", d);
    }
    expect(repo.enabled).toBe(false);
    await repo.day("FRPLY", "FRLPD", "2026-09-10");
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  describe("relais saturé (429 ou 503)", () => {
    const noSleep = () => vi.fn(async () => {});

    it("attend le Retry-After puis réessaie, sans couper le relais", async () => {
      let n = 0;
      const fetchFn = vi.fn(async () =>
        n++ === 0 ? jsonResponse({}, false, 429, { "Retry-After": "3" }) : jsonResponse(GOOD),
      );
      const sleep = noSleep();
      const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch, sleep);
      const day = await repo.day("FRPLY", "FRLPD", "2026-09-07");
      expect(day).toMatchObject({ seats: 9 });
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      const waited = sleep.mock.calls[0] as unknown as [number];
      expect(waited[0]).toBeGreaterThan(2000);
      expect(waited[0]).toBeLessThanOrEqual(3000);
      expect(repo.enabled).toBe(true);
    });

    it("traite un 503 sans Retry-After comme une attente, avec un délai par défaut", async () => {
      let n = 0;
      const fetchFn = vi.fn(async () =>
        n++ === 0 ? jsonResponse({}, false, 503) : jsonResponse(GOOD),
      );
      const sleep = noSleep();
      const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch, sleep);
      expect(await repo.day("FRPLY", "FRLPD", "2026-09-07")).not.toBeNull();
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    it("ne coupe pas le relais même si toutes les journées sont limitées", async () => {
      const fetchFn = vi.fn(async () => jsonResponse({}, false, 429, { "Retry-After": "1" }));
      const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch, noSleep());
      for (const d of ["2026-09-07", "2026-09-08", "2026-09-09", "2026-09-10"]) {
        expect(await repo.day("FRPLY", "FRLPD", d)).toBeNull();
      }
      expect(repo.enabled).toBe(true);
    });

    it("ne mémorise pas la journée abandonnée : une demande ultérieure retente", async () => {
      let limited = true;
      const fetchFn = vi.fn(async () =>
        limited ? jsonResponse({}, false, 429) : jsonResponse(GOOD),
      );
      const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch, noSleep());
      expect(await repo.day("FRPLY", "FRLPD", "2026-09-07")).toBeNull();
      limited = false;
      expect(await repo.day("FRPLY", "FRLPD", "2026-09-07")).toMatchObject({ seats: 9 });
    });

    it("sert toute une rafale quand le relais n'accepte qu'un appel à la fois", async () => {
      // Horloge simulée : le relais rend un jeton toutes les 6 s (10 appels/min).
      vi.useFakeTimers({ now: 0 });
      try {
        let nextToken = 0;
        const fetchFn = vi.fn(async () => {
          if (Date.now() < nextToken) return jsonResponse({}, false, 429);
          nextToken = Date.now() + 6000;
          return jsonResponse(GOOD);
        });
        const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch);
        const pairs = ["FRAAA", "FRBBB", "FRCCC", "FRDDD", "FREEE", "FRFFF", "FRGGG", "FRHHH"];
        const all = Promise.all(pairs.map((d) => repo.day("FRPLY", d, "2026-09-07")));
        await vi.advanceTimersByTimeAsync(120_000);
        const days = await all;
        expect(days.filter((d) => d === null)).toHaveLength(0);
        expect(repo.enabled).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("sert d'abord la demande la plus récente : c'est la vue que l'on regarde", async () => {
      vi.useFakeTimers({ now: 0 });
      try {
        let nextToken = 0;
        const fetchFn = vi.fn(async () => {
          if (Date.now() < nextToken) return jsonResponse({}, false, 429);
          nextToken = Date.now() + 6000;
          return jsonResponse(GOOD);
        });
        const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch);
        const done: string[] = [];
        const ask = (d: string): void => {
          void repo.day("FRPLY", d, "2026-09-07").then(() => done.push(d));
        };
        for (const d of ["FRAAA", "FRBBB", "FRCCC", "FRDDD"]) ask(d);
        await vi.advanceTimersByTimeAsync(100);
        ask("FRNEW");
        await vi.advanceTimersByTimeAsync(60_000);
        expect(done).toHaveLength(5);
        // FRAAA a eu le jeton, FRBBB tient déjà la file ; FRNEW passe devant le reste.
        expect(done.indexOf("FRNEW")).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("abandonne un appel en attente dont plus personne ne veut", async () => {
      const fetchFn = vi.fn(async () => jsonResponse({}, false, 429));
      const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch, noSleep());
      expect(await repo.day("FRPLY", "FRLPD", "2026-09-07", () => false)).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(0);
    });

    it("redemande une réponse vieille de plus de vingt minutes", async () => {
      vi.useFakeTimers({ now: 1_000_000 });
      try {
        const fetchFn = vi.fn(async () => jsonResponse(GOOD));
        const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch);
        const first = await repo.day("FRPLY", "FRLPD", "2026-09-07");
        expect(first?.at).toBeGreaterThan(0);
        await vi.advanceTimersByTimeAsync(19 * 60_000);
        await repo.day("FRPLY", "FRLPD", "2026-09-07");
        expect(fetchFn).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        await repo.day("FRPLY", "FRLPD", "2026-09-07");
        expect(fetchFn).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("après trois pannes de suite, se coupe une minute puis reprend", async () => {
      vi.useFakeTimers({ now: 1_000_000 });
      try {
        const fetchFn = vi.fn(async () => jsonResponse({}, false, 502));
        const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch);
        for (const d of ["2026-09-07", "2026-09-08", "2026-09-09"]) {
          await repo.day("FRPLY", "FRLPD", d);
        }
        expect(repo.enabled).toBe(false);
        await vi.advanceTimersByTimeAsync(61_000);
        expect(repo.enabled).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("un vrai 502 compte toujours comme une panne", async () => {
      const fetchFn = vi.fn(async () => jsonResponse({}, false, 502));
      const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch, noSleep());
      for (const d of ["2026-09-07", "2026-09-08", "2026-09-09"]) {
        await repo.day("FRPLY", "FRLPD", d);
      }
      expect(repo.enabled).toBe(false);
    });
  });

  describe("parseRetryAfter", () => {
    it("lit des secondes, une date HTTP, borne l'attente et ignore le reste", () => {
      expect(parseRetryAfter("4")).toBe(4000);
      expect(parseRetryAfter("9999")).toBe(15000);
      const now = Date.parse("2026-12-21T10:00:00Z");
      expect(parseRetryAfter("Mon, 21 Dec 2026 10:00:05 GMT", now)).toBe(5000);
      expect(parseRetryAfter("Mon, 21 Dec 2026 09:00:00 GMT", now)).toBe(0);
      expect(parseRetryAfter("bientôt")).toBeNull();
      expect(parseRetryAfter(null)).toBeNull();
      expect(parseRetryAfter("")).toBeNull();
    });
  });
});
