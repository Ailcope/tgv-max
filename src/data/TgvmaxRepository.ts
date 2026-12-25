import type { StationDateCount } from "@/domain/heatmap";
import type { Train } from "@/domain/models";
import { dateOnly } from "@/lib/dates";
import type { RawTgvmaxRecord } from "./dto";
import { preciseName } from "./preciseStations";
import { and, filters } from "./query";
import type { SncfApiClient } from "./SncfApiClient";

/** Durée de vie d'un export en mémoire. */
const EXPORT_FRESH_MS = 30 * 60_000;

// Les codes gares (`origine_iata`) sont dans le même espace de codes que le MAX
// Planner officiel : c'est par eux qu'un trajet est rapproché de son nombre de
// places restantes, d'où leur présence dans la projection.
const TRAIN_FIELDS =
  "date,train_no,heure_depart,heure_arrivee,axe,origine,destination," +
  "origine_iata,destination_iata,od_happy_card";

// Le jeu range plusieurs gares sous un nom de ville (« PARIS (intramuros) ») :
// leur code, lui, les distingue. Partout où une ligne devient un nom de gare,
// `preciseName` rend « PARIS NORD » plutôt que la ville, sinon le nom tel quel.
function toTrain(r: RawTgvmaxRecord): Train {
  return {
    date: dateOnly(r.date),
    trainNo: r.train_no,
    departure: r.heure_depart,
    arrival: r.heure_arrivee,
    axis: r.axe,
    origin: preciseName(r.origine, r.origine_iata),
    destination: preciseName(r.destination, r.destination_iata),
    originCode: r.origine_iata,
    destinationCode: r.destination_iata,
    hasMaxSeat: r.od_happy_card === "OUI",
  };
}

interface StationDateRow {
  date: string;
  trains: number;
  destination?: string;
  destination_iata?: string;
  origine?: string;
  origine_iata?: string;
}

/** Domain-level access to TGV MAX availability, built on top of {@link SncfApiClient}. */
export class TgvmaxRepository {
  /** Exports déjà chargés, par requête. */
  private readonly cache = new Map<string, { since: number; trains: Promise<Train[]> }>();

  constructor(private readonly api: SncfApiClient) {}

  /**
   * Tous les trains d'une date, **avec ou sans** place MAX d'après le jeu ouvert
   * (mémoïsé). Le jeu retarde sur la réalité : un train marqué « complet » peut
   * avoir des places, et seule la vérification en direct le dira. Il faut donc
   * garder tous les trains, pas seulement ceux que le jeu dit ouverts.
   *
   * Une journée tient en un appel d'export (une dizaine de milliers de lignes).
   */
  allTrainsAnyOn(date: string): Promise<Train[]> {
    return this.load(filters.onDate(date));
  }

  /**
   * Tous les trains directs d'un O/D sur toute la fenêtre, avec ou sans place MAX
   * d'après le jeu ouvert (mémoïsé). C'est la matière du calendrier et des
   * allers-retours, que la vérification en direct vient ensuite trier.
   */
  windowTrainsAny(from: string, to: string): Promise<Train[]> {
    return this.load(and(filters.from(from), filters.to(to)));
  }

  /** Tous les trains au départ (ou à l'arrivée) d'une gare un jour donné (mémoïsé). */
  stationTrainsAny(station: string, mode: "from" | "to", date: string): Promise<Train[]> {
    const side = mode === "from" ? filters.from(station) : filters.to(station);
    return this.load(and(side, filters.onDate(date)));
  }

  /**
   * Un export, gardé une demi-heure : un onglet laissé ouvert ne doit pas vivre
   * sur les trains de la veille. Un échec n'est jamais retenu.
   */
  private load(where: string): Promise<Train[]> {
    const now = Date.now();
    for (const [key, entry] of this.cache) {
      if (now - entry.since >= EXPORT_FRESH_MS) this.cache.delete(key);
    }
    const hit = this.cache.get(where);
    if (hit) return hit.trains;
    const trains = this.api
      .exportAll<RawTgvmaxRecord>(where, { select: TRAIN_FIELDS })
      .then((rows) => rows.map(toTrain));
    this.cache.set(where, { since: now, trains });
    trains.catch(() => this.cache.delete(where));
    return trains;
  }

  /**
   * Trains MAX par gare **et** par date, depuis (ou vers) une gare donnée.
   *
   * C'est la matière de la carte de chaleur. L'agrégation est faite par l'API :
   * refaire trente fois {@link destinationsOn} donnerait le même tableau au prix
   * de trente requêtes et de quelques milliers de lignes rapatriées pour rien.
   */
  async countsByStationAndDate(
    station: string,
    mode: "from" | "to" = "from",
  ): Promise<StationDateCount[]> {
    const other = mode === "from" ? "destination" : "origine";
    const code = mode === "from" ? "destination_iata" : "origine_iata";
    const where = and(
      mode === "from" ? filters.from(station) : filters.to(station),
      filters.maxSeat(),
    );
    const rows = await this.api.all<StationDateRow>(
      where,
      {
        groupBy: `${other}, ${code}, date`,
        select: `${other}, ${code}, date, count(*) as trains`,
        orderBy: "date",
      },
      6000,
    );
    return rows
      .map((r) => ({
        station:
          (mode === "from"
            ? preciseName(r.destination ?? "", r.destination_iata)
            : preciseName(r.origine ?? "", r.origine_iata)) ?? "",
        date: dateOnly(r.date),
        trains: r.trains,
      }))
      .filter((r) => r.station !== "");
  }

  /** Timestamp of the dataset's last export (data is not real-time). */
  async lastUpdate(): Promise<string | null> {
    try {
      const meta = await this.api.datasetMeta();
      return meta.metas?.default?.data_processed ?? meta.metas?.default?.modified ?? null;
    } catch {
      return null;
    }
  }
}
