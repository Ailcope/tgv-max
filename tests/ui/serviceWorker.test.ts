import { beforeEach, describe, expect, it } from "vitest";
import SOURCE from "../../public/sw.js?raw";

const ORIGIN = "https://tgv.example";

/** Un service worker réel dans un bac à sable : caches et réseau sont des doubles. */
function load() {
  const stores = new Map<string, Map<string, Response>>();
  const handlers: Record<string, (e: unknown) => void> = {};
  const network = new Map<string, () => Response>();
  const href = (r: unknown): string =>
    new URL(typeof r === "string" ? r : (r as { url: string }).url, `${ORIGIN}/`).href;
  const open = async (name: string) => {
    const map = stores.get(name) ?? new Map<string, Response>();
    stores.set(name, map);
    return {
      put: async (r: unknown, res: Response) => {
        map.delete(href(r));
        map.set(href(r), res);
      },
      add: async (r: unknown) => void map.set(href(r), new Response("ajouté")),
      addAll: async () => undefined,
      keys: async () => [...map.keys()].map((url) => ({ url })),
      delete: async (r: unknown) => map.delete(href(r)),
      match: async (r: unknown) => map.get(href(r))?.clone(),
    };
  };
  const fetchFn = async (r: unknown): Promise<Response> => {
    const answer = network.get(href(r));
    if (!answer) throw new TypeError("hors ligne");
    return answer();
  };
  const self = {
    addEventListener: (type: string, fn: (e: unknown) => void) => (handlers[type] = fn),
    location: new URL(`${ORIGIN}/sw.js`),
    skipWaiting: async () => undefined,
    clients: { claim: async () => undefined },
  };
  const caches = {
    open,
    keys: async () => [...stores.keys()],
    delete: async (k: string) => stores.delete(k),
    match: async (r: unknown) => {
      for (const map of stores.values()) {
        const hit = map.get(href(r));
        if (hit) return hit.clone();
      }
      return undefined;
    },
  };
  new Function("self", "caches", "fetch", SOURCE)(self, caches, fetchFn);
  const go = async (path: string, mode = "navigate"): Promise<string | null> => {
    let answer: Promise<Response> | undefined;
    handlers.fetch({
      request: { method: "GET", mode, url: `${ORIGIN}${path}` },
      respondWith: (p: Promise<Response>) => (answer = p),
    });
    return answer ? (await answer).text() : null;
  };
  return { network, go };
}

describe("service worker", () => {
  let sw: ReturnType<typeof load>;
  const online = (path: string, body: string, status = 200): void =>
    void sw.network.set(`${ORIGIN}${path}`, () => new Response(body, { status }));
  beforeEach(() => {
    sw = load();
  });

  it("rouvre hors ligne la dernière page vue", async () => {
    online("/", "la page");
    expect(await sw.go("/")).toBe("la page");
    sw.network.clear();
    expect(await sw.go("/")).toBe("la page");
  });

  it("une autre adresse ouverte dans un onglet ne remplace pas la page gardée", async () => {
    online("/", "la page");
    online("/sitemap.xml", "le plan");
    online("/freeplaces/health", "le relais");
    await sw.go("/");
    await sw.go("/sitemap.xml");
    await sw.go("/freeplaces/health");
    sw.network.clear();
    expect(await sw.go("/")).toBe("la page");
  });

  it("sert la page gardée quand le serveur répond par une erreur", async () => {
    online("/", "la page");
    await sw.go("/");
    online("/", "introuvable", 404);
    expect(await sw.go("/")).toBe("la page");
  });

  it("laisse passer une redirection au lieu de servir la page gardée", async () => {
    online("/", "la page");
    await sw.go("/");
    sw.network.set(`${ORIGIN}/`, () => {
      const res = new Response("redirection");
      Object.defineProperties(res, { type: { value: "opaqueredirect" }, ok: { value: false } });
      return res;
    });
    expect(await sw.go("/")).toBe("redirection");
  });

  it("ne garde jamais une réponse du relais", async () => {
    online("/freeplaces/x", "places");
    expect(await sw.go("/freeplaces/x", "cors")).toBeNull();
  });
});
