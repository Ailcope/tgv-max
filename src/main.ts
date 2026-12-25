import "@/styles/style.css";
import { App } from "@/app/App";
import { FreePlacesRepository } from "@/data/FreePlacesRepository";
import { SncfApiClient } from "@/data/SncfApiClient";
import { StationRepository } from "@/data/StationRepository";
import { TgvmaxRepository } from "@/data/TgvmaxRepository";
import { applyTheme, themeChoice } from "@/lib/theme";
import { ExploreView } from "@/ui/views/ExploreView";
import { RoundtripView } from "@/ui/views/RoundtripView";
import { TripView } from "@/ui/views/TripView";

/** Racine de composition : tout le câblage est ici, et nulle part ailleurs. */
const root = document.getElementById("app");
if (!root) throw new Error("Élément #app introuvable");

// Le thème d'abord : sans cela, un visiteur qui a choisi « clair » sur une
// machine réglée en sombre voit la page basculer sous ses yeux au chargement.
applyTheme(themeChoice());

const trips = new TgvmaxRepository(new SncfApiClient());
const stations = new StationRepository();
const freePlaces = new FreePlacesRepository();

/**
 * Service worker : le site reste consultable sans réseau, et s'installe comme
 * une application. En développement il n'a rien à faire là : son cache
 * masquerait les modifications qu'on vient d'écrire.
 */
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`)
      .then(() => navigator.serviceWorker.ready)
      .then((reg) => {
        // Les fichiers chargés avant son activation lui ont échappé.
        const urls = performance
          .getEntriesByType("resource")
          .map((r) => r.name)
          .filter((u) => u.startsWith(location.origin) && !u.includes("/freeplaces/"));
        reg.active?.postMessage({ type: "garder", urls });
      })
      .catch(() => undefined); // sans service worker, le site marche quand même
  });
}

const explore = new ExploreView(trips, stations, freePlaces);
const app = new App(
  root,
  [
    new TripView(trips, stations, freePlaces),
    explore,
    new RoundtripView(trips, stations, freePlaces),
  ],
  trips,
);
explore.onPick = (from, to, date) => app.open("trajet", { from, to, date });
app.mount();
