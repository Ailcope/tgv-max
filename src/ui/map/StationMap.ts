import * as L from "leaflet";
import "leaflet/dist/leaflet.css";
import { loadRailNetwork, type SpeedLevel } from "@/data/railNetwork";
import type { StationRepository } from "@/data/StationRepository";
import type { DayAvailability } from "@/domain/liveDates";
import type { StationGroup } from "@/domain/stationGroups";
import { prettyStation } from "@/lib/text";
import { button, el } from "../dom";

const TILES = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
/** France métropolitaine : le cadre de repli, jamais l'Europe entière. */
const FRANCE: L.LatLngBoundsLiteral = [
  [42.3, -4.8],
  [51.1, 8.2],
];
const WEIGHT: Record<SpeedLevel, number> = { 3: 2, 2: 1.4, 1: 0.8, 0: 0.4 };

const css = (name: string): string =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Les gares d'une journée posées sur le réseau ferré. */
export class StationMap {
  onPick?: (station: string) => void;
  private readonly map: L.Map;
  private readonly layer = L.layerGroup();
  private readonly markers = new Map<string, L.CircleMarker>();

  constructor(
    host: HTMLElement,
    private readonly stations: StationRepository,
  ) {
    const animate = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.map = L.map(host, {
      preferCanvas: true,
      zoomSnap: 0.25,
      zoomAnimation: animate,
      fadeAnimation: animate,
      inertia: animate,
    }).fitBounds(FRANCE);
    L.tileLayer(TILES, { maxZoom: 14, attribution: "© OpenStreetMap" }).addTo(this.map);
    void loadRailNetwork()
      .then((data) => {
        L.geoJSON(data as unknown as GeoJSON.FeatureCollection, {
          interactive: false,
          style: (f) => {
            const v = ((f?.properties as { v?: SpeedLevel } | null)?.v ?? 0) as SpeedLevel;
            return { color: css("--rail"), weight: WEIGHT[v], opacity: 0.8 };
          },
        }).addTo(this.map);
        this.layer.eachLayer((m) => (m as L.CircleMarker).bringToFront());
      })
      .catch(() => undefined); // le fond de carte suffit
    this.layer.addTo(this.map);
    // Le conteneur est masqué quand un autre affichage est ouvert : sans mesure
    // au retour, Leaflet cadre sur une taille nulle et la France devient minuscule.
    new ResizeObserver(() => this.map.invalidateSize()).observe(host);
  }

  draw(from: string, groups: StationGroup[], checked: Map<string, DayAvailability>): void {
    this.layer.clearLayers();
    this.markers.clear();
    this.map.invalidateSize();
    const here = this.stations.get(from);
    const points: L.LatLngTuple[] = [];
    if (here) {
      points.push([here.lat, here.lon]);
      L.circleMarker([here.lat, here.lon], {
        radius: 9,
        color: css("--ink"),
        weight: 3,
        fillColor: css("--time"),
        fillOpacity: 1,
      })
        .bindTooltip(prettyStation(from), { permanent: true, direction: "top", offset: [0, -8] })
        .addTo(this.layer);
    }
    for (const g of groups) {
      const s = this.stations.get(g.station);
      if (!s) continue;
      points.push([s.lat, s.lon]);
      const marker = L.circleMarker([s.lat, s.lon], {
        radius: 4 + Math.min(6, Math.sqrt(g.trains.length) * 1.6),
      })
        .bindPopup(() => this.popup(g))
        .addTo(this.layer);
      this.markers.set(g.station, marker);
      this.paint(marker, checked.get(g.station)?.trains.length ?? g.open);
    }
    if (points.length > 1) this.map.fitBounds(points, { padding: [28, 28], maxZoom: 9 });
    else this.map.fitBounds(FRANCE);
  }

  mark(station: string, day: DayAvailability): void {
    const marker = this.markers.get(station);
    if (marker) this.paint(marker, day.trains.length);
  }

  private paint(marker: L.CircleMarker, seats: number): void {
    marker.setStyle({
      color: css("--accent"),
      weight: 2,
      fillColor: seats ? css("--accent") : css("--surface"),
      fillOpacity: seats ? 0.95 : 0.85,
    });
  }

  private popup(g: StationGroup): HTMLElement {
    return el("div", { class: "map-pop" }, [
      el("b", { text: prettyStation(g.station) }),
      el("span", { text: `${g.trains.length} train${g.trains.length > 1 ? "s" : ""} ce jour-là` }),
      button("Voir les places", "link", () => this.onPick?.(g.station)),
    ]);
  }
}
