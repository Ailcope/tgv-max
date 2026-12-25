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

Le bulletin quotidien (`ops/watch.py`, cron 07:15) et sa configuration sont décrits dans `ops/README.md`. La seule variable lue par le site est `VITE_FREEPLACES_RELAY`, au build, depuis `.env.production`.

## 6. Le direct

Le jeu ouvert (exporté vers 06:25) marque « complets » des trains qui ont des places. Deux vues confirment donc les trains auprès du relais :

1. Correspondances : la date cherchée, sur toute la fenêtre de réservation (`LIVE_DAYS`, J à J+30).
2. Calendrier : aujourd'hui, demain et après-demain seulement (`CALENDAR_LIVE_DAYS`), parce qu'il charge toutes ses dates d'un coup.

Au-delà, ou si le relais tombe (trois échecs de suite coupent les appels pour la session), elles retombent sur l'open data. Le relais ne traite qu'une requête à la fois : une recherche de correspondances en direct fait au plus 40 appels. Le service worker passe `/freeplaces/` réseau d'abord, pour ne jamais servir une réponse périmée.
