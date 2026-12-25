"""Tests du bulletin : ni reseau ni envoi reel, tout passe par des doubles."""

import contextlib
import datetime as dt
import io
import json
import tempfile
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

import watch

RELAY = "http://relais.test"
HC = "http://hc.test/ping/x"


def day(offset):
    return (dt.date.today() + dt.timedelta(days=offset)).isoformat()


def train(num, card="OUI", offset=3, orig="FRPLY", dest="FRLPD", heure="18:00"):
    return {
        "date": day(offset),
        "train_no": num,
        "heure_depart": heure,
        "heure_arrivee": "20:00",
        "origine_iata": orig,
        "destination_iata": dest,
        "od_happy_card": card,
    }


def key(num, offset=3, heure="18:00"):
    return f"Aller|{day(offset)}|{num}|{heure}"


class Response:
    status = 200

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def close(self):
        pass


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.config = Path(tmp.name) / "config.json"
        self.state = Path(tmp.name) / "state.json"
        self.cfg = {
            "watch": [{"name": "Aller", "from": "PARIS", "to": "LYON"}],
            "freeplaces": {"relay_url": RELAY},
            "ntfy": {"name": "n", "url": "http://ntfy.test/x"},
            "mail": {"relay_url": "http://mail.test/send", "token": "t"},
            "healthcheck_url": HC,
        }
        self.trains = []
        # (origine, destination, date) -> {numero: places} ou une exception
        self.relay = {}
        self.calls = []
        self.down = set()
        self.sent = []
        self.pings = []
        for name, value in [
            ("CONFIG", self.config),
            ("STATE", self.state),
            ("get_json", self.get_json),
        ]:
            patch = mock.patch.object(watch, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        patch = mock.patch("urllib.request.urlopen", self.urlopen)
        patch.start()
        self.addCleanup(patch.stop)

    def get_json(self, url):
        parsed = urllib.parse.urlparse(url)
        query = dict(urllib.parse.parse_qsl(parsed.query))
        if url.startswith(RELAY):
            call = (query["origin"], query["destination"], query["departureDateTime"][:10])
            self.calls.append(call)
            answer = self.relay.get(call, {})
            if isinstance(answer, Exception):
                raise answer
            return {"proposals": [{"num": n, "count": c} for n, c in answer.items()]}
        if parsed.path.endswith("/records"):
            rows = self.trains
            if 'od_happy_card="OUI"' in query["where"]:
                rows = [t for t in rows if t["od_happy_card"] == "OUI"]
            offset, limit = int(query.get("offset", 0)), int(query["limit"])
            return {"results": rows[offset : offset + limit]}
        return {}

    def urlopen(self, req, timeout=None):
        url = req.full_url
        if url.startswith(HC):
            self.pings.append(url[len(HC) :])
            return Response()
        channel = urllib.parse.urlparse(url).hostname.split(".")[0]
        if channel in self.down:
            raise OSError(f"{channel} en panne")
        self.sent.append((channel, req.data.decode("utf-8")))
        return Response()

    def run_watch(self, state=None):
        self.config.write_text(json.dumps(self.cfg), encoding="utf-8")
        if state is not None:
            self.state.write_text(json.dumps(state), encoding="utf-8")
        self.sent.clear()
        self.pings.clear()
        self.calls.clear()
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = watch.main()
        self.out, self.err = out.getvalue(), err.getvalue()
        return code

    def saved(self):
        return json.loads(self.state.read_text(encoding="utf-8"))

    def mail(self):
        return json.loads(next(body for ch, body in self.sent if ch == "mail"))


class LiveSeats(Base):
    def test_relay_decides_which_trains_are_open(self):
        self.trains = [train("1"), train("2", "NON"), train("3")]
        self.relay = {("FRPLY", "FRLPD", day(3)): {"2": 7, "3": 0}}
        self.assertEqual(self.run_watch(), 0)
        self.assertEqual(list(self.saved()["seen"]), [key("2")])
        self.assertEqual(self.saved()["seats"], {key("2"): 7})
        self.assertIn("n°2) · 7 place(s)", self.mail()["body"])
        self.assertNotIn("n°1)", self.mail()["body"])
        self.assertNotIn("NON VÉRIFIÉ", self.mail()["body"].upper())

    def test_failed_pair_falls_back_to_open_data_and_says_so(self):
        self.trains = [train("1"), train("2", "NON")]
        self.relay = {("FRPLY", "FRLPD", day(3)): OSError("502")}
        self.assertEqual(self.run_watch(), 0)
        self.assertEqual(list(self.saved()["seen"]), [key("1")])
        date = dt.date.fromisoformat(day(3)).strftime("%d/%m")
        for text in (self.mail()["body"], self.mail()["html"], dict(self.sent)["ntfy"]):
            self.assertIn("non vérifié en direct", text.lower())
            self.assertIn(date, text)

    def test_without_relay_only_open_data_counts(self):
        del self.cfg["freeplaces"]
        self.trains = [train("1"), train("2", "NON")]
        self.assertEqual(self.run_watch(), 0)
        self.assertEqual(self.calls, [])
        self.assertEqual(list(self.saved()["seen"]), [key("1")])
        self.assertNotIn("non vérifié", self.mail()["body"].lower())


class StationPairs(Base):
    def test_every_pair_is_asked_once(self):
        self.cfg["watch"].append({"name": "Bis", "from": "PARIS", "to": "LYON"})
        self.trains = [
            train("1", "NON"),
            train("2", "NON", heure="19:00"),
            train("3", "NON", dest="FRLPE"),
        ]
        self.relay = {
            ("FRPLY", "FRLPD", day(3)): {"1": 4},
            ("FRPLY", "FRLPE", day(3)): {"3": 9},
        }
        self.assertEqual(self.run_watch(), 0)
        self.assertCountEqual(self.calls, list(self.relay))
        self.assertEqual(self.saved()["seats"][key("3")], 9)
        self.assertEqual(self.saved()["seats"][key("1")], 4)

    def test_same_train_to_two_stations_is_listed_once(self):
        self.trains = [train("1"), train("1", dest="FRLPE")]
        self.relay = {
            ("FRPLY", "FRLPD", day(3)): {"1": 4},
            ("FRPLY", "FRLPE", day(3)): {"1": 9},
        }
        self.assertEqual(self.run_watch(), 0)
        self.assertEqual(self.mail()["body"].count("n°1)"), 1)
        self.assertEqual(self.saved()["seats"], {key("1"): 9})


class Delivery(Base):
    def setUp(self):
        super().setUp()
        self.trains = [train("1")]
        self.relay = {("FRPLY", "FRLPD", day(3)): {"1": 3}}
        self.before = {"seen": {}, "seats": {}, "history": {}}

    def test_all_channels_down_is_a_failure(self):
        self.down = {"ntfy", "mail"}
        self.assertEqual(self.run_watch(self.before), 1)
        self.assertEqual(self.pings, ["/fail"])
        self.assertEqual(self.saved()["seen"], {})
        self.assertEqual(self.saved()["seats"], {})

    def test_one_channel_down_is_logged(self):
        self.down = {"mail"}
        self.assertEqual(self.run_watch(self.before), 0)
        self.assertEqual(self.pings, [""])
        self.assertIn(key("1"), self.saved()["seen"])
        self.assertIn("envoi partiel", self.err)
        self.assertIn("mail", self.err)


class RelayOutage(Base):
    def test_memory_survives_and_no_repeat_the_next_day(self):
        self.trains = [train("2", "NON")]
        call = ("FRPLY", "FRLPD", day(3))
        self.relay = {call: {"2": 3}}
        self.assertEqual(self.run_watch(), 0)
        first = self.saved()
        self.assertEqual(first["seats"], {key("2"): 3})

        self.relay = {call: OSError("502")}
        self.assertEqual(self.run_watch(), 0)
        self.assertEqual(self.saved()["seats"], first["seats"])
        self.assertEqual(self.saved()["seen"], first["seen"])
        self.assertNotIn("DISPARUES", self.mail()["body"])
        self.assertNotIn("3 place(s)", self.mail()["body"])

        self.relay = {call: {"2": 3}}
        self.assertEqual(self.run_watch(), 0)
        self.assertNotIn("+", self.mail()["subject"])
        self.assertNotIn("en tension", self.mail()["subject"])



class PlacesLibres(unittest.TestCase):
    def test_cumule_un_numero_repete_comme_le_site(self):
        body = {"proposals": [{"num": "6601", "count": 3}, {"num": "6601", "count": 4}]}
        with mock.patch.object(watch, "get_json", lambda url: body):
            self.assertEqual(watch.free_places(RELAY, "FRPLY", "FRLPD", day(1)), {"6601": 7})


class EtatEcrit(Base):
    def test_un_arret_en_cours_d_ecriture_garde_l_ancien_etat(self):
        self.trains = [train("1")]
        self.relay = {("FRPLY", "FRLPD", day(3)): {"1": 5}}
        real = Path.write_text

        def cut(path, text, **kw):
            real(path, text[:10], **kw)
            raise OSError("disque plein")

        self.config.write_text(json.dumps(self.cfg), encoding="utf-8")
        self.state.write_text('{"seen": {}}', encoding="utf-8")
        with (
            mock.patch.object(Path, "write_text", cut),
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(io.StringIO()),
            self.assertRaises(OSError),
        ):
            watch.main()
        self.assertEqual(self.saved(), {"seen": {}})

class RelaisInjoignable(unittest.TestCase):
    """Un relais mort ne doit pas couter trente secondes par journee."""

    def test_cesse_d_appeler_apres_cinq_echecs_de_suite(self):
        calls = []

        def down(*call):
            calls.append(call)
            raise OSError("injoignable")

        rule = {"name": "Aller", "from": "PARIS", "to": "LYON"}
        trains = [train(str(n), offset=n) for n in range(20)]
        candidates = [(key(t["train_no"], offset=n), rule, t) for n, t in enumerate(trains)]
        with mock.patch.object(watch, "free_places", down), contextlib.redirect_stderr(io.StringIO()):
            opened, seats, unknown, _ = watch.live_check({"freeplaces": {"relay_url": RELAY}}, candidates)
        self.assertEqual(len(calls), 5)
        # Repli sur l'open data pour tous, y compris ceux jamais demandes.
        self.assertEqual((len(opened), seats, len(unknown)), (20, {}, 20))


if __name__ == "__main__":
    unittest.main()
