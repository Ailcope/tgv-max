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

  it("ne martèle pas un relais mort : une pause, un dernier essai, puis plus rien", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("réseau");
    });
    const sleep = vi.fn(async () => {});
    const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch, sleep);
    for (let i = 1; i <= 8; i += 1) {
      expect(await repo.day("FRPLY", "FRLPD", `2026-09-0${i}`)).toBeNull();
    }
    expect(repo.enabled).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(1);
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

    it("finit par renoncer quand le relais refuse tout, sans insister un quart d'heure", async () => {
      const fetchFn = vi.fn(async () => jsonResponse({}, false, 429, { "Retry-After": "1" }));
      const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch, noSleep());
      const days = ["2026-09-07", "2026-09-08", "2026-09-09", "2026-09-10"];
      for (const d of days.slice(0, 3)) expect(await repo.day("FRPLY", "FRLPD", d)).toBeNull();
      expect(repo.enabled).toBe(true);
      expect(await repo.day("FRPLY", "FRLPD", days[3])).toBeNull();
      expect(repo.enabled).toBe(false);
    });

    it("espace les appels après un refus au lieu d'essayer deux fois pour rien", async () => {
      vi.useFakeTimers({ now: 0 });
      try {
        let nextToken = 0;
        let refused = 0;
        const fetchFn = vi.fn(async () => {
          if (Date.now() < nextToken) {
            refused += 1;
            return jsonResponse({}, false, 429);
          }
          nextToken = Date.now() + 6000;
          return jsonResponse(GOOD);
        });
        const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch);
        const all = (async () => {
          for (let i = 1; i <= 20; i += 1) {
            const date = `2026-09-${String(i).padStart(2, "0")}`;
            expect(await repo.day("FRPLY", "FRLPD", date)).not.toBeNull();
          }
        })();
        await vi.advanceTimersByTimeAsync(400_000);
        await all;
        expect(refused).toBeLessThan(10);
      } finally {
        vi.useRealTimers();
      }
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

    it("souffle après trois pannes, et ne vide pas les journées suivantes", async () => {
      vi.useFakeTimers({ now: 1_000_000 });
      try {
        let n = 0;
        const fetchFn = vi.fn(async () =>
          n++ < 3 ? jsonResponse({}, false, 502) : jsonResponse(GOOD),
        );
        const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch);
        const days = Array.from({ length: 9 }, (_, i) => `2026-09-0${i + 1}`);
        const first = Promise.all(days.slice(0, 3).map((d) => repo.day("FRPLY", "FRLPD", d)));
        await vi.advanceTimersByTimeAsync(0);
        expect(await first).toEqual([null, null, null]);
        const rest = Promise.all(days.slice(3).map((d) => repo.day("FRPLY", "FRLPD", d)));
        await vi.advanceTimersByTimeAsync(11_000);
        expect((await rest).filter(Boolean)).toHaveLength(6);
      } finally {
        vi.useRealTimers();
      }
    });

    it("se coupe une minute si l'essai d'après la pause échoue aussi, puis reprend", async () => {
      vi.useFakeTimers({ now: 1_000_000 });
      try {
        const fetchFn = vi.fn(async () => jsonResponse({}, false, 502));
        const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch);
        const all = Promise.all(
          Array.from({ length: 9 }, (_, i) => repo.day("FRPLY", "FRLPD", `2026-09-0${i + 1}`)),
        );
        await vi.advanceTimersByTimeAsync(0);
        const later = repo.day("FRPLY", "FRLPD", "2026-09-10");
        await vi.advanceTimersByTimeAsync(11_000);
        await Promise.all([all, later]);
        expect(repo.enabled).toBe(false);
        const calls = fetchFn.mock.calls.length;
        await repo.day("FRPLY", "FRLPD", "2026-09-11");
        expect(fetchFn).toHaveBeenCalledTimes(calls);
        await vi.advanceTimersByTimeAsync(61_000);
        expect(repo.enabled).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("« Revérifier » n'attend pas la fin de la coupure", async () => {
      const fetchFn = vi.fn(async () => jsonResponse({}, false, 502));
      const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch, noSleep());
      for (let i = 1; i <= 4; i += 1) await repo.day("FRPLY", "FRLPD", `2026-09-0${i}`);
      expect(repo.enabled).toBe(false);
      repo.retryNow();
      expect(repo.enabled).toBe(true);
    });

    it("un couple de gares refusé n'est pas une panne", async () => {
      const fetchFn = vi.fn(async () => jsonResponse({}, false, 404));
      const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch, noSleep());
      for (let i = 1; i <= 6; i += 1) {
        expect(await repo.day("FRPLY", "FRXXX", `2026-09-0${i}`)).toBeNull();
      }
      expect(fetchFn).toHaveBeenCalledTimes(6);
      expect(repo.enabled).toBe(true);
    });

    it("sait dire ce qu'il a déjà en mémoire", async () => {
      const fetchFn = vi.fn(async () => jsonResponse(GOOD));
      const repo = new FreePlacesRepository(BASE, fetchFn as unknown as typeof fetch);
      expect(repo.known("FRPLY", "FRLPD", "2026-09-07")).toBe(false);
      await repo.day("FRPLY", "FRLPD", "2026-09-07");
      expect(repo.known("FRPLY", "FRLPD", "2026-09-07")).toBe(true);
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
