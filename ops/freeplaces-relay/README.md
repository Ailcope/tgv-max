# Relais « places libres »

Le dataset ouvert répond par oui ou non : _ce train avait-il une place MAX au
moment de l'export ?_ Il ne dit jamais **combien**. Cette information existe,
elle est affichée par le MAX Planner officiel, et elle change tout : entre un
train à 52 places et un train à 2, on ne réserve pas avec la même urgence.

Ce petit service va la chercher. Sans lui, le site fonctionne exactement comme
avant : le nombre de places est un bonus, pas une dépendance.

## Pourquoi un relais, et pas un simple `fetch`

Le service de SNCF (`/api/public/refdata/search-freeplaces-proposals`) est
protégé par un anti-bot. Trois constats, vérifiés :

| Appelant                                                | Résultat |
| ------------------------------------------------------- | -------- |
| `wget`, `curl`, un client HTTP quelconque               | `403`    |
| Un vrai Firefox, depuis une autre origine, sans session | `403`    |
| Une page du MAX Planner déjà chargée                    | `200`    |

Le CORS est pourtant grand ouvert (`Access-Control-Allow-Origin` renvoie
l'origine demandée) : ce n'est donc pas le navigateur qui bloque, c'est
l'absence de session. Il n'y a pas moyen de contourner cela depuis un site
statique, d'où ce relais qui tient la session pour vous.

## Ce qu'il fait

1. Ouvre une page du MAX Planner dans Firefox et la garde ouverte.
2. Rejoue les appels **depuis le contexte de cette page** : même origine, même
   empreinte, exactement les requêtes que le site officiel émet lui-même.
3. Met en cache 20 minutes et sérialise les appels : quelques dizaines de dates
   par visiteur, jamais une moisson.

Un appel amont a 15 secondes au plus. Sur un 403, une erreur dans la page, une
réponse non JSON ou un délai dépassé, la page et son navigateur sont jetés ; la
requête suivante ouvre une session neuve.

## Limites et codes de réponse

Le relais est joignable depuis le LAN (et, via le nginx du site, depuis
Internet) : il se défend lui-même, en plus de la limite de débit de nginx.

| Limite                      | Valeur                                                                 |
| --------------------------- | ---------------------------------------------------------------------- |
| Requêtes en attente         | 20 au plus (celles qui attendent un appel amont ; cache et doublons ne comptent pas) |
| Cache                       | 500 entrées au plus (la plus ancienne sort), 20 minutes de durée de vie |
| Dates acceptées             | de J à J+31, fuseau Europe/Paris                                       |
| Codes gares                 | cinq lettres majuscules ou minuscules (`FRPLY`)                        |

| Code | Sens                                                                                   |
| ---- | -------------------------------------------------------------------------------------- |
| 200  | Réponse du service amont, telle quelle (`Cache-Control: public, max-age=60`)            |
| 400  | Code gare, date ou requête invalide, date hors de J à J+31 (`Cache-Control: no-store`)  |
| 404  | Chemin inconnu, ou demande refusée par le service amont (400, 422)                      |
| 405  | Autre méthode que `GET`                                                                 |
| 502  | Le service amont a échoué (403, session tombée, délai dépassé…) ; le journal porte le code HTTP |
| 503  | Plus de 20 requêtes en attente ; en-tête `Retry-After: 10`. Sur `/health` : panne amont |

`/health` rend `{"healthy":true,"lastSuccess":"2026-12-25T06:15:00.000Z","cached":N,"pending":N}`.
Il rend `healthy: false` en 503 après 5 échecs amont de suite **et** 10 minutes
sans succès, jusqu'au succès suivant. Un refus (404) ne compte pas comme un échec.

Quand il n'a rien à vendre sur un couple ce jour-là, le MAX Planner répond 404 avec
un code `SYG_404..` (« OD not found: no need to retry »). Le relais le rend en 200,
`proposals` vide : zéro place, vérifié. Un 404 sans ce code reste une panne. `lastSuccess` vaut `null` tant qu'aucun appel n'a abouti depuis le
démarrage. L'URL de la requête
est lue sans tenir compte de l'en-tête `Host`. Une exception non prévue est
journalisée avec sa pile et arrête le processus (Docker le relance).

Tests, sans Firefox ni réseau : `npm test` (`node --test`, aucune dépendance).

## Mise en route

```sh
cd ops/freeplaces-relay
npm install
npx playwright install firefox
node relay.js                    # 127.0.0.1:8099
```

Puis, à la construction du site :

```sh
VITE_FREEPLACES_RELAY=https://relais.exemple.fr npm run build
```

Variables : `PORT`, `HOST`, `ALLOW_ORIGIN` (par défaut `*`, à restreindre au
domaine du site en production), `TTL_MINUTES`.

## En production (pve1, CT 211)

1. Où : CT 211 (`browser`, 192.168.1.211). Clone HTTPS du dépôt dans
   `/opt/tgv-max`, branche `deploy/ailcope`. Conteneur `fp-relay` lancé par
   `compose.yaml` (projet `tgvmax-relay`, image
   `mcr.microsoft.com/playwright:v1.66.1-noble` épinglée par digest, exécutée
   en `pwuser` sans capacité ni élévation de privilèges, réseau de l'hôte, écoute sur
   `192.168.1.211:8099`).
2. Clients, tous sur le CT 206 (192.168.1.209) :
   - `ops/watch.py` (`freeplaces.relay_url` = `http://192.168.1.211:8099`) ;
   - le site, par le nginx du conteneur `tgvmax` (`location /freeplaces/`).
3. Pare-feu : `/etc/pve/firewall/211.fw` sur pve1 n'ouvre 8099 qu'à
   `192.168.1.209`.
4. Déployer ou mettre à jour, en root sur le CT 211 :

   ```sh
   cd /opt/tgv-max && git pull --ff-only
   cd ops/freeplaces-relay
   docker run --rm -v "$PWD":/app -w /app mcr.microsoft.com/playwright:v1.66.1-noble npm ci --omit=dev
   docker compose up -d --force-recreate
   ```

5. Contrôler :
   - `curl -s http://192.168.1.211:8099/health` doit rendre `{"healthy":true,...}` ;
   - `docker exec fp-relay id` doit rendre `pwuser` ; si le conteneur ne
     démarre pas (« Cannot find module »), le dossier monté n'est pas lisible
     par « autres » : `chmod -R o+rX /opt/tgv-max/ops/freeplaces-relay` ;
   - depuis le CT 206, une recherche (`/search-freeplaces-proposals?origin=FRRHE&destination=FRXSW&departureDateTime=AAAA-MM-JJ`) doit rendre 200.
6. Monter la version de Playwright : changer en même temps `package.json`,
   `package-lock.json` et l'image de `compose.yaml` (tag **et** digest, voir la
   commande en commentaire dans le fichier). Le Firefox de l'image doit
   être celui que la bibliothèque attend.
7. Journal : `docker logs fp-relay`. « ENOENT ... firefox/lock » = verrou
   orphelin ; `docker compose up -d --force-recreate` le retire.

## Format

Le relais est transparent : il rend la réponse du service telle quelle.

```
GET /search-freeplaces-proposals?origin=FRPLY&destination=FRLPD
    &departureDateTime=2026-09-07T00:00:00.000Z
```

```json
{
  "proposals": [
    {
      "num": "6641",
      "count": 52,
      "dep": "2026-09-07T06:20",
      "arr": "2026-09-07T08:22",
      "orig": "PARIS - GARE DE LYON - HALL 1 & 2",
      "dest": "LYON PART DIEU",
      "space": "ASSIS",
      "type": "INOUI"
    }
  ],
  "ratio": 0.32
}
```

`count` est le nombre de places MAX restantes sur le train, `ratio` la part des
trains de la journée ouverts au MAX. Les codes gares (`FRPLY`) sont ceux que le
dataset ouvert publie déjà dans `origine_iata` / `destination_iata` : les deux
sources parlent le même langage, aucune table de correspondance n'est requise.

## À garder en tête

- C'est un service interne de SNCF, pas une API publique contractuelle : il peut
  changer ou disparaître sans préavis. Le site est écrit pour continuer à
  fonctionner ce jour-là.
- Un relais ouvert à tous est un relais que d'autres utiliseront. En production,
  restreignez `ALLOW_ORIGIN` et placez-le derrière votre reverse proxy habituel.
- Firefox est nécessaire : les moteurs Chromium pilotés sont détectés et
  reçoivent un challenge, là où Firefox passe.
