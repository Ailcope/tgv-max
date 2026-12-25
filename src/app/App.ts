import type { TgvmaxRepository } from "@/data/TgvmaxRepository";
import { frDateTime, iso, today } from "@/lib/dates";
import { THEME_LABELS, themeChoice, toggleTheme } from "@/lib/theme";
import { buildHash, parseHash, resolveLegacy, sameHash } from "@/lib/urlState";
import { button, clear, el } from "@/ui/dom";
import type { View } from "@/ui/views/View";

/**
 * La coquille : en-tête, navigation entre les écrans, adresse de la page. Les
 * vues sont injectées, App n'en connaît que le contrat {@link View}. Le pied de
 * page et la FAQ sont du HTML statique dans `index.html`, lisible sans JS.
 */
export class App {
  private readonly links = new Map<string, HTMLElement>();
  /** Jour affiché : un onglet laissé ouvert la nuit doit repartir du bon jour. */
  private day = iso(today());

  constructor(
    private readonly root: HTMLElement,
    private readonly views: View[],
    private readonly repo: TgvmaxRepository,
  ) {}

  /** Ouvre un écran sur une recherche donnée. */
  open(id: string, params: Record<string, string>): void {
    location.hash = buildHash(id, params);
    window.scrollTo({ top: 0 });
  }

  mount(): void {
    const nav = el("nav", { class: "nav", "aria-label": "Écrans" });
    const host = el("main", { class: "wrap" });
    for (const view of this.views) {
      const link = el("a", { href: `#${view.id}`, text: view.label });
      this.links.set(view.id, link);
      nav.appendChild(link);
      host.appendChild(view.element);
      view.onStateChange = () => this.publish(view);
    }
    clear(this.root).append(
      el("header", { class: "top" }, [
        el("div", { class: "wrap top-in" }, [
          el("h1", { class: "brand" }, [el("a", { href: "#", text: "TGV MAX Planner" })]),
          nav,
        ]),
      ]),
      host,
    );
    this.mountFooter();
    window.addEventListener("hashchange", () => this.activate());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible" || this.day === iso(today())) return;
      this.activate();
    });
    this.activate();
  }

  private activate(): void {
    const { id, params } = resolveLegacy(parseHash(location.hash));
    const current = this.views.find((v) => v.id === id) ?? this.views[0];
    this.day = iso(today());
    for (const view of this.views) {
      const isActive = view === current;
      const link = this.links.get(view.id);
      if (isActive) link?.setAttribute("aria-current", "page");
      else link?.removeAttribute("aria-current");
      if (!isActive && !view.element.hidden) view.deactivate();
      view.element.hidden = !isActive;
    }
    document.title = `${current.label}, TGV MAX Planner`;
    // Une adresse qui porte une recherche l'emporte sur ce que la vue affichait,
    // sauf si elle dit déjà la même chose : revenir sur un écran ne relance rien.
    const differs = !sameHash(
      buildHash(current.id, params),
      buildHash(current.id, current.state()),
    );
    if (differs && Object.keys(params).length) current.restore(params);
    current.activate();
    this.publish(current);
  }

  /**
   * Reporte la recherche d'une vue dans l'adresse de la page. `replaceState`
   * plutôt que `location.hash` : pas de `hashchange` en retour, et « précédent »
   * ramène à l'écran d'avant au lieu de défaire un choix de gare.
   */
  private publish(view: View): void {
    if (view.element.hidden) return;
    const next = buildHash(view.id, view.state());
    if (!sameHash(location.hash, next)) history.replaceState(null, "", next);
  }

  /** Fraîcheur des données et thème : utiles, mais pas en haut de page. */
  private mountFooter(): void {
    const slot = document.getElementById("app-foot");
    if (!slot) return;
    const fresh = el("span", {});
    const theme = button(THEME_LABELS[themeChoice()], "link", () => {
      theme.textContent = THEME_LABELS[toggleTheme()];
    });
    clear(slot).append(fresh, theme);
    void this.repo.lastUpdate().then((ts) => {
      if (ts) fresh.textContent = `Export SNCF du ${frDateTime(ts)}.`;
    });
  }
}
