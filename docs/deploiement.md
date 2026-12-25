# Déploiement du site

## 1. Où ça tourne

- Hôte : pve1, CT 206 (192.168.1.209), utilisateur `root`.
- Code : `/opt/tgvmax/src`, branche `deploy/ailcope`. Le remote du fork s'appelle `fork` (`origin` pointe l'amont Snownamida).
- Serveur web : conteneur Docker `tgvmax` (nginx), port 8087 vers 80. Il monte `/opt/tgvmax/src/dist` sur `/usr/share/nginx/html` et `/opt/tgvmax/nginx.conf` comme configuration (dont `location /freeplaces/` vers le relais du CT 211).
- Relais des places libres : le site l'appelle sous `/freeplaces/` (même domaine, donc sans CORS). La variable `VITE_FREEPLACES_RELAY=/freeplaces` est fixée au build par `.env.production`, versionné dans le dépôt : rien à exporter sur le CT.
- Public : `tgv.mathys.cc`, via Cloudflare.
- Versions : Node 20.19.2 sur le CT (vite 8 demande au moins 20.19).

## 2. Mettre le site à jour

Un `git pull` ne publie rien : nginx sert `dist/`, qui n'est pas suivi par git.

```sh
cd /opt/tgvmax/src
git pull --ff-only fork deploy/ailcope
npm ci --no-audit --no-fund
npx tsc --noEmit
npx vite build --outDir /opt/tgvmax/dist-new --emptyOutDir
cd /opt/tgvmax
cp -a src/dist dist.avant-AAAAMMJJ
find src/dist -mindepth 1 -delete
cp -a dist-new/. src/dist/
rm -rf dist-new
curl -s http://127.0.0.1:8087/ | grep -o 'assets/index-[^"]*'
```

Le build lit `.env.production` tout seul. Sans lui, le site n'appellerait pas le relais : plus de nombre de places, et aucune vérification en direct (voir section 5).

Ne remplace jamais `src/dist` par un `mv` : le bind mount suit l'ancien dossier et le conteneur continuerait de servir l'ancienne version. On vide le dossier et on recopie dedans.

## 3. Vérifier

1. Le bundle annoncé par `curl` est celui du build.
2. `https://tgv.mathys.cc/` charge le même bundle.
3. Le service worker charge la page par le réseau d'abord : un visiteur voit la nouvelle version au rechargement suivant.

## 4. Revenir en arrière

```sh
cd /opt/tgvmax
find src/dist -mindepth 1 -delete
cp -a dist.avant-AAAAMMJJ/. src/dist/
```

## 5. Le reste du CT

Le bulletin quotidien (`ops/watch.py`) est arrêté depuis le 25/12/2026 ; il est décrit dans `ops/README.md`. La seule variable lue par le site est `VITE_FREEPLACES_RELAY`, au build, depuis `.env.production`.

## 6. Le direct

Le jeu ouvert (exporté vers 06:25) marque « complets » des trains qui ont des places, sur toute la fenêtre. Le site confirme donc les trains auprès du relais, de J à J+30 :

1. Trajet : les 31 jours du calendrier (un appel par jour et par couple de gares), puis jusqu'à 40 appels pour une recherche avec correspondance.
2. Où partir : les 12 premières gares affichées, puis chaque gare qu'on ouvre. La carte s'appuie sur le jeu ouvert et le dit.
3. Aller-retour : les jours utiles à la formule, dans les deux sens.

Une journée non vérifiée est signalée comme telle, jamais annoncée « complète ». Trois échecs de suite mettent les appels en attente dix secondes ; si l'essai suivant échoue aussi, ils s'arrêtent une minute (« Revérifier » lève cette coupure). Après un 429 ou un 503, un seul appel part à la fois et les suivants s'espacent. Un écran quitté cesse d'interroger le relais et reprend au retour. Le relais ne traite qu'une requête à la fois et garde ses réponses 20 minutes ; la page aussi, avec l'heure de la mesure. Le service worker ne garde jamais `/freeplaces/`.

Conf nginx (hors dépôt : `/opt/tgvmax/nginx.conf`, en place depuis le 21/12/2026) :

1. `location /freeplaces/` : par visiteur (IP donnée par Cloudflare), 30 appels par minute et une rafale de 60 ; au total, 120 par minute et une rafale de 80. Plus bas, le calendrier se remplit au compte-gouttes.
2. `sw.js` et `index.html` partent avec `Cache-Control: no-cache`. Avec les 7 jours des autres fichiers, une mise à jour mettrait des jours à arriver.

Après un changement : `docker exec tgvmax nginx -t && docker exec tgvmax nginx -s reload`. Le fichier est monté seul : l'éditer en place, un `mv` par-dessus ne serait pas vu du conteneur.

Surveillance (hc, sondes toutes les 5 minutes depuis pve1) : `svc_tgvmax` pour le site, `svc_tgvmax_relais` pour le relais, par une vraie recherche (Paris Lyon, le lendemain) à travers le nginx du site : sans visiteur, `/health` resterait vert avec un Firefox en panne. Alerte après deux échecs de suite. `cron_tgvmax_alert` (bulletin) est en pause.
