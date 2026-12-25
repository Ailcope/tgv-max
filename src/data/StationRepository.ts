import stationsData from "@/assets/data/stations.json";
import {
  buildInterchanges,
  CROSS_CITY_MINUTES,
  distanceKm,
  INTERCHANGE_KM,
  WALK_MINUTES,
} from "@/domain/interchanges";
import type { Station } from "@/domain/models";
import { expandSaint, fold, normalize } from "@/lib/text";

/** Shape of an entry in `stations.json` (searchKey is derived at load time). */
export interface RawStation {
  name: string;
  /** Nom officiel à afficher (ex. `"Béziers"`) ; `name` reste la clé des requêtes. */
  label?: string;
  lat: number;
  lon: number;
  country: string;
  traffic: number;
  ridership: number;
  /**
   * Code gare du jeu de données (ex. `"FRLLE"`), présent seulement sur les
   * gares précises : celles qu'un nom de ville du jeu range en plusieurs.
   */
  code?: string;
  /** Nom de ville du jeu auquel appartient la gare précise (ex. `"LILLE (intramuros)"`). */
  city?: string;
}

/**
 * In-memory station catalogue: lookup by name and accent-insensitive search.
 * Data is injectable so the search/lookup logic can be unit-tested with fixtures.
 */
export class StationRepository {
  private readonly stations: Station[];
  private readonly byKey = new Map<string, Station>();
  private readonly byLabel = new Map<string, Station>();
  /** Textes dans lesquels {@link search} cherche : nom brut et nom affiché. */
  private readonly haystacks: { station: Station; texts: string[] }[];
  /** Table des échangeurs, calculée au premier besoin (voir {@link hub}). */
  private interchanges?: Map<string, string>;

  constructor(data: RawStation[] = stationsData as unknown as RawStation[]) {
    this.stations = data.map((s) => ({ ...s, searchKey: normalize(s.name) }));
    for (const s of this.stations) {
      this.byKey.set(s.searchKey, s);
      if (s.label) this.byLabel.set(expandSaint(fold(s.label)), s);
    }
    this.haystacks = this.stations.map((station) => {
      const plain = [station.name, station.label ?? station.name].map(fold);
      return { station, texts: [...plain, ...plain.map(expandSaint)] };
    });
  }

  /** All stations, ordered by popularity (as generated). */
  all(): Station[] {
    return this.stations;
  }

  /**
   * Nom de l'échangeur d'une gare : le sien, sauf quand une autre gare la
   * touche et lui donne son nom (« MASSY PALAISEAU » → « MASSY TGV »).
   *
   * Le calcul compare les gares deux à deux, une seule fois par session : c'est
   * une centaine de milliers de distances, quelques millisecondes, et
   * l'écrasante majorité des visites n'en a pas besoin.
   */
  hub(name: string): string {
    // Les gares précises n'entrent pas dans le calcul : leur ville les couvre déjà,
    // et les mêler ferait de « PARIS EST » l'échangeur de « PARIS NORD » par
    // simple proximité, alors que le planificateur raisonne par ville.
    this.interchanges ??= buildInterchanges(this.stations.filter((s) => !s.city));
    const base = this.byKey.get(normalize(name))?.city ?? name;
    return this.interchanges.get(base) ?? base;
  }

  /**
   * Minutes à ajouter à une correspondance qui arrive en `a` et repart de `b` :
   * rien dans la même gare, une marche entre deux gares mitoyennes, la traversée
   * de la ville sinon (Paris Nord → Paris Montparnasse). Une gare inconnue ne
   * permet pas de mesurer : on compte alors la marche.
   */
  transferMinutes(a: string, b: string): number {
    if (a === b) return 0;
    const from = this.get(a);
    const to = this.get(b);
    if (!from || !to) return WALK_MINUTES;
    return distanceKm(from, to) <= INTERCHANGE_KM ? WALK_MINUTES : CROSS_CITY_MINUTES;
  }

  /**
   * La gare `station` vaut-elle l'extrémité `endpoint` d'une recherche ? Une
   * gare précise ne vaut qu'elle-même : qui choisit Lille Europe ne veut pas
   * partir de Lille Flandres. Une ville, ou une gare ordinaire, vaut toutes les
   * gares de son échangeur, comme avant.
   */
  serves(endpoint: string, station: string): boolean {
    const wanted = this.get(endpoint);
    if (!wanted?.city) return true;
    return normalize(station) === wanted.searchKey;
  }

  /** Exact lookup by raw name, then by displayed label. */
  get(name: string): Station | undefined {
    return this.byKey.get(normalize(name)) ?? this.byLabel.get(expandSaint(fold(name)));
  }

  /**
   * Search stations by substring of the raw name or label, ignoring accents,
   * hyphens and apostrophes, with « st » and « saint » equivalent. Prefix
   * matches rank before inner matches; results keep the popularity order within
   * each group.
   */
  search(term: string, limit = 40): Station[] {
    const typed = fold(term);
    if (!typed) return this.stations.slice(0, limit);
    const terms = [typed, expandSaint(typed)];
    const starts: Station[] = [];
    const contains: Station[] = [];
    for (const { station, texts } of this.haystacks) {
      if (texts.some((h) => terms.some((t) => h.startsWith(t)))) starts.push(station);
      else if (texts.some((h) => terms.some((t) => h.includes(t)))) contains.push(station);
    }
    return [...starts, ...contains].slice(0, limit);
  }
}
