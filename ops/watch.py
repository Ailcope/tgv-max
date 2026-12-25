#!/usr/bin/env python3
"""Bulletin quotidien des places MAX JEUNE sur les trajets suivis (open data SNCF « tgvmax »).

Le dataset n'est exporte qu'une fois par jour, tot le matin : ce script est donc
prevu pour un unique passage quotidien. Il envoie a chaque passage l'etat
complet de la fenetre glissante (~30 jours) pour chaque trajet suivi, et marque
dedans ce qui a bouge depuis la veille : une place qui s'ouvre (« + »), une
place qui disparait, et un train qui passe sous un seuil de places restantes
(« ⚠ »).

Le dataset marque « NON » beaucoup de trains qui ont des places : avec un relais
vers le service des places libres, c'est lui qui dit quels trains sont ouverts.
Sans lui, le bulletin se limite a l'open data, sans seuil de places.
"""

from __future__ import annotations

import base64
import datetime as dt
import json
import sys
import urllib.parse
import urllib.request
from email.header import Header
from pathlib import Path

BASE = "https://ressources.data.sncf.com/api/explore/v2.1/catalog/datasets/tgvmax"
HERE = Path(__file__).resolve().parent
CONFIG = HERE / "config.json"
STATE = HERE / "state.json"
TIMEOUT = 30

JOURS = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"]

# Deux mois de releves : assez pour dire si un train est habituellement libre,
# assez peu pour que l'etat reste un petit fichier.
HISTORY_MAX = 60

# ntfy refuse un corps trop long. Le bulletin complet part par mail ; la notif
# est coupee juste avant la limite, avec de la marge pour la ligne de coupe.
NTFY_MAX = 3800


def get_json(url: str) -> dict:
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
        return json.load(r)


def quote(value: str) -> str:
    """Litteral chaine ODSQL."""
    return '"' + value.replace('"', '\\"') + '"'


def fetch_trains(origin: str, destination: str, only_open: bool = True) -> list[dict]:
    """Les trains d'un O/D sur la fenetre glissante, ouverts au MAX ou tous.

    Avec un relais, on les veut tous : le dataset marque « NON » beaucoup de
    trains qui ont des places.
    """
    clauses = [f"origine={quote(origin)}", f"destination={quote(destination)}"]
    if only_open:
        clauses.append('od_happy_card="OUI"')
    where = " AND ".join(clauses)
    out: list[dict] = []
    limit = 100
    # 10000 est le plafond de l'API ; tous les trains d'un mois depassent 1000.
    for offset in range(0, 10000, limit):
        params = urllib.parse.urlencode(
            {
                "where": where,
                "select": "date,train_no,heure_depart,heure_arrivee,"
                "origine_iata,destination_iata,od_happy_card",
                "order_by": "date,train_no,origine_iata,destination_iata",
                "limit": limit,
                "offset": offset,
            }
        )
        results = get_json(f"{BASE}/records?{params}").get("results", [])
        out.extend(results)
        if len(results) < limit:
            break
    return out


def free_places(relay: str, origin: str, destination: str, date: str) -> dict[str, int]:
    """Places MAX restantes par numero de train, un jour donne.

    Le dataset ouvert ne dit que « il y avait une place a l'export ». Le
    nombre de places, lui, ne vient que du service du MAX Planner, qui refuse
    les appels exterieurs : on passe par le relais (voir ops/freeplaces-relay).
    """
    params = urllib.parse.urlencode(
        {
            "origin": origin,
            "destination": destination,
            # Le service attend un instant complet ; c'est la date qui compte.
            "departureDateTime": f"{date}T00:00:00.000Z",
        }
    )
    body = get_json(f"{relay.rstrip('/')}/search-freeplaces-proposals?{params}")
    out: dict[str, int] = {}
    for proposal in body.get("proposals") or []:
        number = str(proposal.get("num") or "")
        count = proposal.get("count")
        if number and isinstance(count, int):
            # Un numero peut revenir (plusieurs types de place) : on cumule, comme le site.
            out[number] = out.get(number, 0) + count
    return out


def dataset_timestamp() -> str | None:
    try:
        metas = get_json(BASE).get("metas", {}).get("default", {})
        return metas.get("data_processed") or metas.get("modified")
    except Exception:
        return None


def matches(train: dict, rule: dict) -> bool:
    """Une regle sans `weekdays` ni `after`/`before` prend tout l'O/D.

    C'est le cas nominal du bulletin : on veut voir la semaine entiere, tous
    les trains, dans les deux sens. Les filtres restent disponibles pour
    reduire un trajet a un creneau precis.
    """
    weekdays = rule.get("weekdays")
    if weekdays is not None:
        day = dt.date.fromisoformat(train["date"][:10])
        if day.weekday() not in weekdays:
            return False
    depart = train["heure_depart"]
    if rule.get("after") and depart < rule["after"]:
        return False
    if rule.get("before") and depart > rule["before"]:
        return False
    return True


def key(rule: dict, train: dict) -> str:
    return "|".join(
        [rule["name"], train["date"][:10], train["train_no"], train["heure_depart"]]
    )


def short_label(train: dict) -> str:
    """La ligne d'un train sous l'en-tete de son trajet, qui porte deja l'O/D."""
    day = dt.date.fromisoformat(train["date"][:10])
    return (
        f"{JOURS[day.weekday()]} {day.strftime('%d/%m')} · "
        f"{train['heure_depart']} → {train['heure_arrivee']} (n°{train['train_no']})"
    )


def label(rule: dict, train: dict) -> str:
    """La ligne autonome, gardee pour l'etat : une disparition n'a plus d'en-tete."""
    return f"{short_label(train)} {rule['from']} → {rule['to']}"


def rfc2047(value: str) -> str:
    """Encode un en-tete non-ASCII (« n° », « → ») pour ntfy."""
    if all(ord(c) < 128 for c in value):
        return value
    return Header(value, "utf-8").encode()


def ntfy_targets(cfg: dict) -> list[dict]:
    """`ntfy` accepte une cible unique ou une liste."""
    raw = cfg.get("ntfy") or []
    targets = [raw] if isinstance(raw, dict) else list(raw)
    return [t for t in targets if t.get("url")]


def clip(body: str, limit: int = NTFY_MAX) -> str:
    """Coupe a la ligne, et dit combien il en manque.

    Trente jours sur deux sens depassent vite la limite de ntfy. Une liste
    tronquee sans le dire ferait croire qu'il n'y a rien de plus.
    """
    if len(body.encode("utf-8")) <= limit:
        return body
    lines = body.split("\n")
    kept: list[str] = []
    size = 0
    for line in lines:
        chunk = len(line.encode("utf-8")) + 1
        if size + chunk > limit - 80:
            break
        kept.append(line)
        size += chunk
    kept.append(f"… {len(lines) - len(kept)} ligne(s) de plus dans le mail.")
    return "\n".join(kept)


def notify_ntfy_one(target: dict, title: str, body: str, priority: str, tags: str) -> None:
    headers = {
        # ntfy lit les en-tetes en latin-1 : les titres accentues doivent etre
        # encodes en RFC 2047, sinon le serveur renvoie 400.
        "Title": rfc2047(title),
        "Priority": priority,
        "Tags": tags,
        "Content-Type": "text/plain; charset=utf-8",
    }
    if target.get("token"):  # jeton d'acces ntfy.sh (tk_...)
        headers["Authorization"] = f"Bearer {target['token']}"
    elif target.get("user"):
        auth = base64.b64encode(
            f"{target['user']}:{target.get('password', '')}".encode()
        ).decode()
        headers["Authorization"] = f"Basic {auth}"

    req = urllib.request.Request(
        target["url"], data=body.encode("utf-8"), headers=headers, method="POST"
    )
    with urllib.request.urlopen(req, timeout=TIMEOUT):
        pass


def notify_ntfy(cfg: dict, title: str, body: str, priority: str, tags: str) -> dict[str, bool]:
    """Diffuse a toutes les cibles : l'echec de l'une ne prive pas des autres.

    Rend, par canal, si l'envoi a abouti.
    """
    sent: dict[str, bool] = {}
    for target in ntfy_targets(cfg):
        name = target.get("name") or target["url"]
        try:
            notify_ntfy_one(target, title, clip(body, int(target.get("max_bytes") or NTFY_MAX)), priority, tags)
            sent[f"ntfy [{name}]"] = True
        except Exception as exc:
            print(f"ntfy KO [{name}]: {exc}", file=sys.stderr)
            sent[f"ntfy [{name}]"] = False
    return sent


def notify_mail(cfg: dict, subject: str, body: str, html: str = "") -> None:
    """La machine n'a aucune sortie SMTP (port 25 bloque par le FAI) : on passe
    par un relais HTTP, qui remet le message a un Postfix local."""
    mail = cfg.get("mail") or {}
    url = mail.get("relay_url")
    if not url:
        return
    payload = {"subject": subject, "body": body}
    if html:
        # Le relais compose alors un multipart/alternative : le texte reste
        # la version de repli, le HTML est ce que le client affiche.
        payload["html"] = html
    if mail.get("to"):
        payload["to"] = mail["to"]
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {mail['token']}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
        if r.status != 200:
            raise RuntimeError(f"relais HTTP {r.status}")


def ping_healthcheck(cfg: dict, suffix: str = "") -> None:
    url = cfg.get("healthcheck_url")
    if not url:
        return
    # healthchecks filtre sur ALLOWED_HOSTS : en direct sur 127.0.0.1 il faut
    # forcer le Host, sinon la requete repart en 400.
    headers = {}
    if cfg.get("healthcheck_host"):
        headers["Host"] = cfg["healthcheck_host"]
    try:
        req = urllib.request.Request(url + suffix, headers=headers)
        urllib.request.urlopen(req, timeout=10).close()
    except Exception as exc:
        print(f"healthcheck KO: {exc}", file=sys.stderr)


# Au-dela, le relais est tenu pour mort : chaque appel peut attendre trente
# secondes, et un passage en compte plus de cent.
RELAY_MAX_FAILURES = 5


def live_check(
    cfg: dict, candidates: list[tuple[str, dict, dict]]
) -> tuple[list[tuple[str, dict, dict]], dict[str, int], set[str], dict[str, set[str]]]:
    """Ne garde que les trains ouverts, d'apres le relais.

    Rend les trains ouverts, leurs places, les cles non verifiees (leur memoire
    est conservee) et, par trajet, les dates non verifiees. Pour ces dernieres,
    on se rabat sur l'open data.

    Sans relais configure, les candidats viennent deja du seul open data : ils
    ressortent tels quels.
    """
    settings = cfg.get("freeplaces") or {}
    relay = settings.get("relay_url")
    if not relay:
        return candidates, {}, set(), {}
    # Le relais accepte jusqu'a J+31. Au-dela de l'horizon, open data seul.
    horizon = int(settings.get("horizon_days", 31))
    today = dt.date.today().isoformat()
    limit_day = (dt.date.today() + dt.timedelta(days=horizon)).isoformat()

    days: dict[tuple[str, str, str], dict[str, int] | None] = {}
    failures = 0
    opened: dict[str, tuple[str, dict, dict]] = {}
    seats: dict[str, int] = {}
    unknown: set[str] = set()
    unverified: dict[str, set[str]] = {}
    for entry_key, rule, train in candidates:
        date = train["date"][:10]
        if date < today:
            continue
        # Une ville a plusieurs gares : on interroge le couple de ce train-ci.
        call = (train.get("origine_iata"), train.get("destination_iata"), date)
        if all(call) and date <= limit_day and call not in days:
            if failures >= RELAY_MAX_FAILURES:
                days[call] = None
        if all(call) and date <= limit_day and call not in days:
            try:
                days[call] = free_places(relay, *call)
                failures = 0
            except Exception as exc:
                print(f"places libres KO [{rule['name']} {date}]: {exc}", file=sys.stderr)
                days[call] = None
                failures += 1
                if failures == RELAY_MAX_FAILURES:
                    print("relais injoignable : suite du bulletin en open data", file=sys.stderr)
        found = days.get(call)
        if found is None:
            unknown.add(entry_key)
            unverified.setdefault(rule["name"], set()).add(date)
            if train.get("od_happy_card") == "OUI":
                opened.setdefault(entry_key, (entry_key, rule, train))
            continue
        # Absent de la reponse : complet. Un meme train peut desservir deux
        # gares de la ville, on garde la mieux fournie.
        count = found.get(train["train_no"], 0)
        if count > seats.get(entry_key, 0):
            seats[entry_key] = count
            opened[entry_key] = (entry_key, rule, train)
    return list(opened.values()), seats, unknown, unverified


def newly_tight(cfg: dict, seats: dict[str, int], previous_seats: dict[str, int]) -> dict[str, int]:
    """Les trains qui viennent de passer sous le seuil.

    On ne signale que la traversee, vers le bas : sinon le bulletin marquerait
    « en tension » les memes trains chaque matin, et la marque perdrait son sens.
    """
    threshold = int((cfg.get("freeplaces") or {}).get("threshold", 5))
    return {
        k: count
        for k, count in seats.items()
        if count <= threshold and previous_seats.get(k, threshold + 1) > threshold
    }


def unverified_lines(cfg: dict, unverified: dict[str, set[str]]) -> list[str]:
    """Une ligne par trajet dont des dates ne viennent que de l'open data."""
    return [
        f"{rule['from']} → {rule['to']} : "
        + ", ".join(dt.date.fromisoformat(d).strftime("%d/%m") for d in sorted(unverified[rule["name"]]))
        for rule in cfg["watch"]
        if rule["name"] in unverified
    ]


def observations(matched: list[tuple[str, dict, dict]], seats: dict[str, int]) -> dict[str, dict]:
    """Ce qu'on a vu ce matin, une ligne par trajet suivi.

    `n` est le nombre de trains qui correspondent a la regle, `s` le nombre de
    places sur le plus juste d'entre eux quand le relais a repondu.
    """
    stats: dict[str, dict] = {}
    for entry_key, rule, _train in matched:
        row = stats.setdefault(rule["name"], {"n": 0, "s": None})
        row["n"] += 1
        count = seats.get(entry_key)
        if count is not None:
            row["s"] = count if row["s"] is None else min(row["s"], count)
    return stats


def update_history(history: dict, stats: dict[str, dict], day: str, rules: list[dict]) -> dict:
    """Ajoute le releve du jour, un seul par date et par trajet.

    Un trajet sans train ce matin merite d'etre enregistre a zero : c'est
    justement ce qui distingue « rarement libre » de « pas encore regarde ».
    Deux passages le meme jour ne comptent qu'une fois, le dernier gagne.
    """
    out = {name: list(points) for name, points in history.items()}
    for rule in rules:
        name = rule["name"]
        seen = stats.get(name, {"n": 0, "s": None})
        points = [p for p in out.get(name, []) if p.get("d") != day]
        points.append({"d": day, "n": seen["n"], "s": seen["s"]})
        out[name] = points[-HISTORY_MAX:]
    return out


def trend(points: list[dict]) -> str:
    """« libre 11 fois sur 14 relevés » : la phrase qui manque a une alerte."""
    if not points:
        return "aucun relevé"
    total = len(points)
    free = sum(1 for p in points if p.get("n"))
    releves = f"{total} relevé{'s' if total > 1 else ''}"
    if not free:
        return f"jamais libre sur {releves}"
    if free == total:
        return f"libre à chaque passage ({releves})"
    return f"libre {free} fois sur {releves}"


def spark(points: list[dict], width: int = 30) -> str:
    """Les derniers relevés en une ligne : une barre par passage, du plus ancien."""
    last = points[-width:]
    if not last:
        return ""
    top = max((p.get("n") or 0) for p in last) or 1
    blocks = "▁▂▃▄▅▆▇█"
    return "".join(
        "·" if not p.get("n") else blocks[min(len(blocks) - 1, (p["n"] * len(blocks) - 1) // top)]
        for p in last
    )


def show_history() -> int:
    """Sortie de `--historique` : ce que le suivi a vu, trajet par trajet."""
    if not STATE.exists():
        print("Aucun état : le script n'a pas encore tourné.")
        return 0
    history = json.loads(STATE.read_text(encoding="utf-8")).get("history", {})
    if not history:
        print("Aucun historique : il se remplit à raison d'un relevé par passage.")
        return 0
    for name in sorted(history):
        points = history[name]
        seats = [p["s"] for p in points if p.get("s") is not None]
        detail = f" · au plus bas : {min(seats)} place(s)" if seats else ""
        print(f"{name}")
        print(f"  {spark(points)}  {trend(points)}{detail}")
    return 0


def render(
    cfg: dict,
    matched: list[tuple[str, dict, dict]],
    previous: dict[str, str],
    gone: dict[str, str],
    seats: dict[str, int],
    tight: dict[str, int],
    history: dict[str, list[dict]],
    unverified: dict[str, set[str]],
) -> str:
    """Le bulletin : l'etat complet, un bloc par trajet, du plus proche au plus loin."""
    lines: list[str] = []
    if unverified:
        lines.append("NON VÉRIFIÉ EN DIRECT (open data seul) :")
        lines += [f"  {v}" for v in unverified_lines(cfg, unverified)]
        lines.append("")
    for rule in cfg["watch"]:
        entries = sorted(
            (e for e in matched if e[1]["name"] == rule["name"]),
            key=lambda e: (e[2]["date"][:10], e[2]["heure_depart"]),
        )
        lines.append(f"{rule['from']} → {rule['to']} · {len(entries)} place(s) MAX")
        if not entries:
            lines.append("  (aucune)")
        for entry_key, _rule, train in entries:
            # Un « + » retrouve la nouveaute du jour dans une liste longue.
            row = f"  {'+' if entry_key not in previous else ' '} {short_label(train)}"
            count = seats.get(entry_key)
            if count is not None:
                row += f" · {count} place(s)"
            if entry_key in tight:
                row += " ⚠"
            lines.append(row)
        lines.append("")

    if gone:
        lines.append("DISPARUES DEPUIS LE DERNIER PASSAGE :")
        lines += [f"  - {v}" for v in sorted(gone.values())]
        lines.append("")

    # Une ouverture ne dit pas si elle est banale ou exceptionnelle sur ce
    # trajet. L'historique repond a la question sans qu'on ait a la poser.
    lines.append("HABITUDE DE CES TRAJETS :")
    lines += [
        f"  {name} · {trend(history.get(name, []))}"
        for name in sorted(r["name"] for r in cfg["watch"])
    ]
    lines.append("")
    lines.append(f"Export du dataset : {dataset_timestamp() or 'inconnu'}")
    lines.append("Reserver : https://www.sncf-connect.com/")
    return "\n".join(lines)


def week_label(day: dt.date, today: dt.date) -> str:
    """« Cette semaine », « Semaine prochaine », puis la date du lundi.

    Sur trente jours, une liste plate de dates ne dit rien : c'est le decoupage
    en semaines qui rend le bulletin lisible d'un coup d'oeil.
    """
    monday = day - dt.timedelta(days=day.weekday())
    current = today - dt.timedelta(days=today.weekday())
    weeks = (monday - current).days // 7
    if weeks <= 0:
        return "Cette semaine"
    if weeks == 1:
        return "Semaine prochaine"
    return f"Semaine du {monday.strftime('%d/%m')}"


def marks(entry_key: str, previous: dict[str, str], tight: dict[str, int]) -> str:
    out = "+" if entry_key not in previous else ""
    if entry_key in tight:
        out += "⚠"
    return out


def render_compact(
    cfg: dict,
    matched: list[tuple[str, dict, dict]],
    previous: dict[str, str],
    gone: dict[str, str],
    tight: dict[str, int],
    unverified: dict[str, set[str]],
) -> str:
    """Le bulletin tenant dans une notification : un jour par ligne, par semaine.

    Le Markdown de ntfy n'est pas rendu par l'application mobile, et une police
    proportionnelle casse tout alignement a l'espace : la structure passe donc
    par l'indentation et les intertitres, pas par des colonnes.
    """
    has_mail = bool((cfg.get("mail") or {}).get("relay_url"))
    today = dt.date.today()
    lines: list[str] = []
    # En tete : la coupe de ntfy ne doit pas emporter l'avertissement.
    if unverified:
        lines.append("Non vérifié en direct (open data seul) :")
        lines += [f"  {v}" for v in unverified_lines(cfg, unverified)]
        lines.append("")
    for rule in cfg["watch"]:
        entries = [e for e in matched if e[1]["name"] == rule["name"]]
        lines.append(f"▌{rule['from']} → {rule['to']} · {len(entries)} place(s)")
        by_day: dict[str, list[str]] = {}
        for entry_key, _rule, train in entries:
            by_day.setdefault(train["date"][:10], []).append(
                train["heure_depart"] + marks(entry_key, previous, tight)
            )
        if not by_day:
            lines.append("  (aucune)")
        current_week = None
        for day in sorted(by_day):
            when = dt.date.fromisoformat(day)
            week = week_label(when, today)
            if week != current_week:
                lines.append("")
                lines.append(f"  {week}")
                current_week = week
            hours = " · ".join(sorted(by_day[day]))
            lines.append(f"    {JOURS[when.weekday()][:3]} {when.strftime('%d/%m')} │ {hours}")
        lines.append("")
    if gone:
        lines.append(f"{len(gone)} place(s) disparue(s) depuis hier.")
    lines.append("+ nouvelle · ⚠ en tension")
    lines.append("Détail complet par mail." if has_mail else "Détail complet dans le journal.")
    return "\n".join(lines)


# --- Le mail : la version soignee -----------------------------------------
# Pas de <style> ni de variables CSS : Gmail supprime les secondes et rogne le
# premier. Tout est en style inline, sur une mise en page en tableaux, seule
# chose que les clients mail rendent de la meme facon.

INK = "#14161a"
DIM = "#6b7280"
LINE = "#e4e6ea"
CARD = "#ffffff"
PAGE = "#eef0f3"
ACCENT = "#0b3f7a"
NEW_INK = "#0f7b3f"
NEW_BG = "#e9f6ee"
TIGHT_INK = "#9a5205"
TIGHT_BG = "#fdf2e2"
GONE_INK = "#a01b2b"

FONT = "-apple-system,Roboto,Arial,sans-serif"


def esc(value) -> str:
    return (
        str(value)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def chip(text: str, color: str, bg: str) -> str:
    return (
        f"<span style=\"display:inline-block;padding:4px 11px;margin:0 6px 6px 0;"
        f"border-radius:999px;background:{bg};color:{color};font-size:13px;font-weight:600;"
        f"white-space:nowrap\">{esc(text)}</span>"
    )


def render_mail_html(
    cfg: dict,
    matched: list[tuple[str, dict, dict]],
    previous: dict[str, str],
    gone: dict[str, str],
    seats: dict[str, int],
    tight: dict[str, int],
    history: dict[str, list[dict]],
    unverified: dict[str, set[str]],
) -> str:
    """Le bulletin en HTML, pense pour un client mail : tableaux, styles inline."""
    total = len(matched)
    new_count = sum(1 for k, _r, _t in matched if k not in previous)
    today = dt.date.today()
    now = dt.datetime.now()

    out: list[str] = []
    add = out.append
    add("<!doctype html><html lang='fr'><head><meta charset='utf-8'>")
    add("<meta name='viewport' content='width=device-width,initial-scale=1'>")
    add(f"<title>{esc(headline(total, new_count, len(gone), len(tight)))}</title>")
    add("</head>")
    add(
        f"<body style=\"margin:0;padding:0;background:{PAGE};color:{INK};"
        f"font:15px/1.5 {FONT};-webkit-text-size-adjust:100%\">"
    )
    add(
        f"<table role='presentation' width='100%' cellpadding='0' cellspacing='0' "
        f"style=\"background:{PAGE};padding:24px 12px;font-family:{FONT}\"><tr><td align='center'>"
        f"<table role='presentation' width='640' cellpadding='0' cellspacing='0' "
        f"style=\"width:100%;max-width:640px\">"
    )

    add(
        f"<tr><td style=\"background:{ACCENT};border-radius:16px 16px 0 0;padding:26px 26px 22px\">"
        f"<div style=\"font-size:23px;font-weight:700;color:#fff;letter-spacing:-0.3px\">"
        f"Places TGV MAX</div>"
        f"<div style=\"font-size:14px;color:#b9cfe8;padding-top:5px\">"
        f"Bulletin du {esc(now.strftime('%d/%m/%Y à %H:%M'))}</div>"
        f"</td></tr>"
    )

    add(f"<tr><td style=\"background:{CARD};padding:18px 26px 12px;border-bottom:1px solid {LINE}\">")
    add(chip(f"{total} place(s) ouverte(s)", INK, "#f0f2f5"))
    if new_count:
        add(chip(f"+{new_count} nouvelle(s)", NEW_INK, NEW_BG))
    if gone:
        add(chip(f"−{len(gone)} disparue(s)", GONE_INK, "#fdecee"))
    if tight:
        add(chip(f"{len(tight)} en tension", TIGHT_INK, TIGHT_BG))
    add("</td></tr>")

    if unverified:
        add(
            f"<tr><td style=\"background:{TIGHT_BG};padding:12px 26px;font-size:13px;"
            f"line-height:1.7;color:{TIGHT_INK}\"><b>Non vérifié en direct (open data seul)</b><br>"
            + "<br>".join(esc(v) for v in unverified_lines(cfg, unverified))
            + "</td></tr>"
        )

    for rule in cfg["watch"]:
        entries = sorted(
            (e for e in matched if e[1]["name"] == rule["name"]),
            key=lambda e: (e[2]["date"][:10], e[2]["heure_depart"]),
        )
        add(
            f"<tr><td style=\"background:{CARD};padding:22px 26px 6px\">"
            f"<div style=\"font-size:16px;font-weight:700;color:{INK}\">"
            f"{esc(rule['from'])} &rarr; {esc(rule['to'])}"
            f"<span style=\"float:right;font-size:13px;font-weight:400;color:{DIM}\">"
            f"{len(entries)} place(s)</span></div></td></tr>"
        )
        if not entries:
            add(
                f"<tr><td style=\"background:{CARD};padding:6px 26px 18px;"
                f"font-size:14px;color:{DIM}\">Aucune place sur la fenêtre.</td></tr>"
            )
            continue

        add(f"<tr><td style=\"background:{CARD};padding:8px 26px 20px\">")
        add(
            "<table role='presentation' width='100%' cellpadding='0' cellspacing='0' "
            f"style='width:100%;border-collapse:collapse;font-family:{FONT}'>"
        )
        current_week = None
        for entry_key, _rule, train in entries:
            when = dt.date.fromisoformat(train["date"][:10])
            week = week_label(when, today)
            if week != current_week:
                add(
                    f"<tr><td colspan='4' style=\"padding:14px 0 6px;font-size:11px;font-weight:600;"
                    f"letter-spacing:0.09em;text-transform:uppercase;color:{DIM}\">"
                    f"{esc(week)}</td></tr>"
                )
                current_week = week
            is_new = entry_key not in previous
            is_tight = entry_key in tight
            bg = NEW_BG if is_new else (TIGHT_BG if is_tight else CARD)
            count = seats.get(entry_key)
            badge = ""
            if is_new:
                badge = (
                    f"<span style=\"display:inline-block;margin-left:7px;padding:1px 6px;"
                    f"border-radius:4px;background:{NEW_INK};color:#fff;"
                    f"font-size:10px;font-weight:700;letter-spacing:0.04em\">NOUVEAU</span>"
                )
            elif is_tight:
                badge = (
                    f"<span style=\"display:inline-block;margin-left:7px;padding:1px 6px;"
                    f"border-radius:4px;background:{TIGHT_INK};color:#fff;"
                    f"font-size:10px;font-weight:700;letter-spacing:0.04em\">TENSION</span>"
                )
            cell = "border-top:1px solid #e4e6ea;padding:9px 8px 9px 0;font-size:14px"
            if bg != CARD:
                cell += f";background:{bg}"
            add(
                f"<tr>"
                f"<td style=\"{cell};color:{DIM};padding-left:8px\">"
                f"{JOURS[when.weekday()][:3]} {when.strftime('%d/%m')}</td>"
                f"<td style=\"{cell};font-weight:700;color:{INK};white-space:nowrap\">"
                f"{esc(train['heure_depart'])}"
                f"<span style=\"color:{DIM};font-weight:400\"> &rarr; "
                f"{esc(train.get('heure_arrivee') or '')}</span>{badge}</td>"
                f"<td style=\"{cell};color:{DIM}\" align='right'>"
                f"n&deg;{esc(train.get('train_no') or '')}</td>"
                f"<td style=\"{cell};color:{DIM};padding-right:8px\" align='right'>"
                f"{count if count is not None else '&mdash;'}</td>"
                f"</tr>"
            )
        add("</table></td></tr>")

    if gone:
        add(
            f"<tr><td style=\"background:{CARD};padding:4px 26px 20px\">"
            f"<div style=\"font-size:14px;font-weight:700;color:{GONE_INK};padding-bottom:6px\">"
            f"Disparues depuis le dernier passage</div>"
            f"<div style=\"font-size:14px;line-height:1.7;color:{DIM}\">"
            + "<br>".join(esc(v) for v in sorted(gone.values()))
            + "</div></td></tr>"
        )

    add(
        f"<tr><td style=\"background:{CARD};padding:4px 26px 22px;border-top:1px solid {LINE}\">"
        f"<div style=\"font-size:14px;font-weight:700;color:{INK};padding:14px 0 6px\">"
        f"Habitude de ces trajets</div>"
        f"<div style=\"font-size:14px;line-height:1.7;color:{DIM}\">"
        + "<br>".join(
            f"{esc(name)} &middot; {esc(trend(history.get(name, [])))}"
            for name in sorted(r["name"] for r in cfg["watch"])
        )
        + "</div></td></tr>"
    )

    add(
        f"<tr><td style=\"background:{CARD};padding:0 26px 26px\">"
        f"<a href='https://www.sncf-connect.com/' "
        f"style=\"display:inline-block;background:{ACCENT};color:#ffffff;text-decoration:none;"
        f"padding:12px 22px;border-radius:10px;font-size:14px;font-weight:700\">"
        f"Réserver sur SNCF Connect</a></td></tr>"
    )

    add(
        f"<tr><td style=\"background:{CARD};border-radius:0 0 16px 16px;padding:16px 26px 22px;"
        f"border-top:1px solid {LINE};font-size:12px;color:{DIM}\">"
        f"Export du dataset : {esc(dataset_timestamp() or 'inconnu')}.<br>"
        f"Source : open data SNCF « tgvmax ». Un envoi par jour, après l'export."
        f"</td></tr>"
    )

    add("</table></td></tr></table></body></html>")
    return "\n".join(out)


def headline(total: int, new: int, gone: int, tight: int) -> str:
    """Le titre doit tenir sur l'ecran de veille : le total, puis ce qui a bouge."""
    parts = [f"{total} place(s) MAX"]
    if new:
        parts.append(f"+{new}")
    if gone:
        parts.append(f"-{gone}")
    if tight:
        parts.append(f"{tight} en tension")
    return "TGVmax : " + " · ".join(parts)


def main() -> int:
    if "--historique" in sys.argv[1:]:
        return show_history()
    cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
    previous: dict[str, str] = {}
    previous_seats: dict[str, int] = {}
    history: dict[str, list[dict]] = {}
    if STATE.exists():
        saved = json.loads(STATE.read_text(encoding="utf-8"))
        previous = saved.get("seen", {})
        previous_seats = saved.get("seats", {})
        history = saved.get("history", {})

    relay = (cfg.get("freeplaces") or {}).get("relay_url")
    candidates: list[tuple[str, dict, dict]] = []
    errors: list[str] = []
    for rule in cfg["watch"]:
        try:
            trains = fetch_trains(rule["from"], rule["to"], only_open=not relay)
        except Exception as exc:  # une panne du dataset ne doit pas vider l'etat
            errors.append(f"{rule['name']}: {exc}")
            continue
        for train in trains:
            if matches(train, rule):
                candidates.append((key(rule, train), rule, train))

    if errors:
        # Un bulletin partiel serait pris pour l'etat reel du trajet manquant.
        ping_healthcheck(cfg, "/fail")
        print("ERREUR: " + "; ".join(errors), file=sys.stderr)
        return 1

    today = dt.date.today().isoformat()
    matched, seats, unknown, unverified = live_check(cfg, candidates)
    current = {k: label(rule, train) for k, rule, train in matched}
    # Sans reponse du relais, ce qu'on savait d'un train reste vrai : sinon il
    # serait annonce disparu aujourd'hui et nouveau demain.
    kept = {k: previous[k] for k in unknown if k in previous and k not in current}
    saved_seats = {k: previous_seats[k] for k in unknown if k in previous_seats}
    saved_seats.update(seats)
    if not relay:
        saved_seats = previous_seats
    # Une date passee disparait de la fenetre glissante : ce n'est pas une perte.
    gone = {
        k: v
        for k, v in previous.items()
        if k not in current and k not in kept and k.split("|")[1] >= today
    }
    new = {k: v for k, v in current.items() if k not in previous}
    tight = newly_tight(cfg, seats, previous_seats)
    history = update_history(history, observations(matched, seats), today, cfg["watch"])

    body = render(cfg, matched, previous, gone, seats, tight, history, unverified)
    title = headline(len(current), len(new), len(gone), len(tight))
    sent = notify_ntfy(
        cfg,
        title,
        render_compact(cfg, matched, previous, gone, tight, unverified),
        # Le bulletin part tous les jours : le reserver a « high » les jours ou
        # quelque chose s'ouvre ou se vide, sinon la priorite ne veut plus rien
        # dire au bout d'une semaine.
        priority="high" if new or tight else "default",
        tags="steam_locomotive" if new else ("hourglass" if tight else "calendar"),
    )
    if (cfg.get("mail") or {}).get("relay_url"):
        try:
            notify_mail(
                cfg,
                title,
                body,
                render_mail_html(cfg, matched, previous, gone, seats, tight, history, unverified),
            )
            sent["mail"] = True
        except Exception as exc:
            print(f"mail KO: {exc}", file=sys.stderr)
            sent["mail"] = False
    print(title)
    print(body)

    # Personne n'a rien recu : l'etat « deja vu » n'avance pas, les nouveautes
    # repartiront au passage suivant.
    delivered = not sent or any(sent.values())
    failed = ", ".join(name for name, ok in sent.items() if not ok)
    if not delivered:
        print(f"ERREUR: aucun envoi n'a abouti ({failed})", file=sys.stderr)
    elif failed:
        print(f"ATTENTION: envoi partiel, échec sur : {failed}", file=sys.stderr)

    # Ecrit a cote puis renomme : un arret en pleine ecriture laisserait sinon un
    # fichier tronque, et le bulletin suivant repartirait de zero.
    draft = STATE.with_name(STATE.name + ".tmp")
    draft.write_text(
        json.dumps(
            {
                "updated": dt.datetime.now().isoformat(timespec="seconds"),
                "seen": {**kept, **current} if delivered else previous,
                "seats": saved_seats if delivered else previous_seats,
                "history": history,
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    draft.replace(STATE)
    ping_healthcheck(cfg, "" if delivered else "/fail")
    return 0 if delivered else 1


if __name__ == "__main__":
    sys.exit(main())
