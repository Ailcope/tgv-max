**Français** | [English](README.en.md) | [中文](README.zh-CN.md)

# TGV MAX Planner

Un site pour **planifier ses voyages avec un abonnement TGV MAX**, construit sur les
[données ouvertes SNCF « tgvmax »](https://ressources.data.sncf.com/explore/dataset/tgvmax/).

Le jeu de données brut liste, pour chaque train des ~30 prochains jours, s'il reste une
**place MAX** (billet à 0 € pour les abonnés MAX JEUNE / MAX SENIOR) — mais il n'est pas
lisible tel quel. Ce site le retourne du point de vue du voyageur, dont l'atout principal
est la **flexibilité** (voyages illimités).

> Le jeu de données n'est exporté qu'**une fois par jour**, et il marque « complets »
> beaucoup de trains qui ont encore des places. Le site vérifie donc les places **en
> direct** auprès du MAX Planner officiel, par un petit relais (`ops/freeplaces-relay/`).
> Sans relais, il s'en remet au jeu de données et le dit.

## Fonctionnalités

| Écran            | À quoi ça sert                                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Trajet**       | Les 31 jours réservables d'un trajet, vérifiés en direct jour après jour, puis les trains du jour choisi. Sans direct, la recherche passe aux correspondances (jusqu'à 3). |
| **Où partir**    | Tout ce qui part d'une gare, ou y mène, un jour donné : en liste ou sur la carte du réseau ferré.                                                                          |
| **Aller-retour** | Dans la journée, le week-end, ou entre des dates choisies, avec des places dans les deux sens.                                                                             |

L'adresse de la page porte la recherche : elle se partage et se met en favori. Les liens
d'avant la refonte (`#calendar`, `#connections`, `#map`…) ouvrent l'écran équivalent.

## Démarrer

Pré-requis : **Node ≥ 20**. Puis :

```bash
npm install
npm run dev        # serveur de dev (Vite) sur http://localhost:5173
npm run build      # build de production typé -> dist/
npm run preview    # sert le build de production
```

L'API SNCF est ouverte en CORS : le navigateur l'interroge directement, sans backend.

### Scripts

| Script                                      | Rôle                                        |
| ------------------------------------------- | ------------------------------------------- |
| `npm run dev` / `build` / `preview`         | Vite : dev, build de prod, prévisualisation |
| `npm test` / `test:watch` / `test:coverage` | Vitest                                      |
| `npm run typecheck`                         | `tsc --noEmit` (strict)                     |
| `npm run lint` / `lint:fix`                 | ESLint (flat config + typescript-eslint)    |
| `npm run format` / `format:check`           | Prettier                                    |
| `npm run check`                             | typecheck + lint + test (ce que fait la CI) |
| `npm run data:stations` / `data:railnet`    | Régénère les données (voir plus bas)        |

## Architecture

TypeScript strict, **sans framework**, structuré en couches. La règle de dépendance va
**de l'extérieur vers l'intérieur** : `ui` → `services`/`data` → `domain`. Le `domain` et
les `lib` sont purs (aucun accès au DOM ni au réseau), donc trivialement testables ; les
dépendances externes (`fetch`, données) sont **injectées** par le point de composition.

```
src/
  main.ts                 point de composition (câble le graphe de dépendances)
  config.ts               constantes (endpoints, liens)
  app/
    App.ts                coquille : en-tête, navigation, adresse de la page
  domain/                 cœur métier — PUR (types + règles, sans DOM/fetch)
    models.ts             Station, Train, DaySeats
    time.ts               durées (gère le passage de minuit)
    liveDates.ts            vérification en direct des 31 jours
    liveJourneys.ts         correspondances confirmées en direct
    connections.ts          recherche d'itinéraires
    roundtrip.ts          algos aller-retour jour / week-end
  data/                   accès aux données
    SncfApiClient.ts      client typé OpenDataSoft (fetch injecté, pagination)
    query.ts              construction des clauses ODSQL (pur)
    TgvmaxRepository.ts   requêtes métier -> modèles du domaine
    StationRepository.ts  catalogue des gares (recherche, lookup)
    railNetwork.ts        chargement du GeoJSON réseau ferré (lazy, caché)
  ui/                     présentation
    dom.ts                helpers DOM typés (el/clear/field/select)
    components/           tableau de gare, calendrier, sélecteur de gare, filtres
    map/                  StationMap (Leaflet, chargé à l'ouverture de la carte)
    views/                TripView, ExploreView, RoundtripView
  lib/                    utilitaires transverses (dates, format, texte)
  assets/data/            stations.json (généré)
public/railnet.geojson    réseau ferré simplifié (généré)
tests/                    tests unitaires Vitest (miroir de src/)
data/                     scripts Python de génération des données
```

### ADR — pourquoi pas de framework UI ?

La valeur de cette app est dans la **logique métier** (agrégations, calculs de dates,
combinaisons d'allers-retours, couche API) — c'est ce qui bénéficie le plus du typage et
des tests, et c'est couvert par des fonctions pures. Les vues sont peu nombreuses et
majoritairement de la data-viz (dont Leaflet, impératif par nature). Réécrire tout en
JSX aurait ajouté du churn et une dépendance lourde sans bénéfice proportionnel. On garde
donc un rendu DOM direct via un petit helper typé, avec une frontière nette entre logique
(testée) et présentation. Ce choix reste réversible : le `domain`/`data` ne dépend pas de l'UI.

## Tests

Tests unitaires ciblant la logique pure et le contrat de la couche data :

```bash
npm test
```

- `domain/` : durées, correspondances, vérification en direct, algos aller-retour (jour & week-end).
- `lib/` : dates, format, normalisation de texte.
- `data/` : construction d'URL + pagination du client (avec un `fetch` factice injecté),
  builders ODSQL, recherche de gares.

## Régénérer les données

Deux jeux de données statiques sont pré-calculés par des scripts Python (à relancer si la
SNCF met à jour ses données) :

```bash
npm run data:stations   # -> src/assets/data/stations.json
npm run data:railnet    # -> public/railnet.geojson
```

## Sources & limites

- **tgvmax** : disponibilité des places MAX, **maj quotidienne**, fenêtre glissante ~30 j.
- **Gares** : coordonnées + UIC via [trainline-eu/stations](https://github.com/trainline-eu/stations) ;
  **fréquentation** via [frequentation-gares](https://ressources.data.sncf.com/explore/dataset/frequentation-gares/) (jointure UIC).
- **Réseau ferré & vitesses** : [vitesse-maximale-nominale-sur-ligne](https://ressources.data.sncf.com/explore/dataset/vitesse-maximale-nominale-sur-ligne/)
  (géométrie simplifiée Douglas-Peucker).
- Projet **non officiel**, sans lien avec la SNCF.
