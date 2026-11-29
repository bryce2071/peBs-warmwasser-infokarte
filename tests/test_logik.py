"""Rechenregeln: Status mit Hysterese, Prognose, Szenarien, Nachheiz-Ziel und Nachrichten."""

from __future__ import annotations

from datetime import datetime, timedelta
import math

from conftest import ortszeit

from custom_components.warmwasser import logik
from custom_components.warmwasser.logik import Eingaben, berechnen


def eingaben(**werte: object) -> Eingaben:
    standard: dict[str, object] = {
        "t": 44.5,
        "jetzt": ortszeit(24, 9),
        "ziel_sensor": 45.0,
        "komfort": 45.0,
        "heizt": "off",
        "heizt_seit": ortszeit(24, 7),
        "rate": 0.0,
    }
    standard.update(werte)
    return Eingaben(**standard)  # type: ignore[arg-type]


def test_status_mit_hysterese() -> None:
    assert logik.status(42.0, 38, 42, None) == "Baden"
    assert logik.status(41.9, 38, 42, None) == "Duschen"
    assert logik.status(41.8, 38, 42, "Baden") == "Baden"  # 0,3 K Hysterese
    assert logik.status(41.7, 38, 42, "Baden") == "Duschen"
    assert logik.status(37.8, 38, 42, "Duschen") == "Duschen"
    assert logik.status(37.7, 38, 42, "Duschen") == "Zu kalt"
    assert logik.status(37.9, 38, 42, None) == "Zu kalt"
    assert logik.status(39.0, 38, 36, None) == "Baden"  # Baden zählt nie niedriger als Duschen


def test_wie_die_yaml_fassung_am_29_november() -> None:
    """Werte von sensor.warmwasser_status der YAML-Fassung (Sonntag 18:4x, WP nach einem Neustart in der Abtaupause)."""
    jetzt = ortszeit(29, 18, 45, 37)
    e = eingaben(t=44.5, jetzt=jetzt, heizt_seit=ortszeit(29, 18, 41, 2), rate=-0.0)
    alt = {"aktiv_seit": "2026-11-29T18:41:21.265600+01:00", "wp_heizt": True}
    zustand, icon, a = berechnen(e, "Baden", alt)
    assert zustand == "Baden"
    assert icon == "mdi:bathtub"
    erwartet = {
        "duschen_minuten": 0,
        "duschen_um": None,
        "duschen_grund": "bereit",
        "duschen_text": "jetzt",
        "duschen_nachheizen_minuten": None,
        "baden_minuten": 0,
        "baden_um": None,
        "baden_grund": "bereit",
        "baden_text": "jetzt",
        "baden_nachheizen_minuten": None,
        "temperatur": 44.5,
        "duschen_ab": 38.0,
        "baden_ab": 42.0,
        "wp_ziel": 45.0,
        "wp_modus": "Komfort",
        "wp_heizt": True,
        "aktiv_seit": "2026-11-29T18:41:21.265600+01:00",
        "nachheizen_unter": 40.0,
        "aufheizrate": -0.0,
        "korrektur": 1.0,
        "szenarien": [
            {
                "name": "3 Duschen",
                "duschen": 3,
                "baeder": 0,
                "noetig": 38.0,
                "grund": "bereit",
                "minuten": 0,
                "um": None,
                "text": "reicht jetzt",
                "nachheizen_minuten": None,
            },
            {
                "name": "4 Duschen",
                "duschen": 4,
                "baeder": 0,
                "noetig": 38.0,
                "grund": "bereit",
                "minuten": 0,
                "um": None,
                "text": "reicht jetzt",
                "nachheizen_minuten": None,
            },
            {
                "name": "3 Duschen + 1 Bad",
                "duschen": 3,
                "baeder": 1,
                "noetig": 49.8,
                "grund": "nachheizen",
                "minuten": None,
                "um": None,
                "text": "braucht 49,8 °C – nur mit Nachheizen",
                "nachheizen_minuten": 54,
            },
        ],
        "wochenende": True,
        "speicher_liter": 300.0,
        "liter_dusche": 60.0,
        "liter_bad": 150.0,
        "nachheizen": False,
        "nachheizen_ziel": 45.0,
        "nachheizen_minuten": 5,
        "nachheizen_max": 52,
        "komfort_normal": 45.0,
    }
    assert a == erwartet
    assert list(a) == list(erwartet)  # gleiche Reihenfolge wie die YAML-Fassung


def test_szenarien_und_speichergroessen() -> None:
    def noetig(liter: float) -> list[float]:
        return [logik.noetige_temperatur(d, b, 38, 42, liter, 60, 150) for _, d, b in logik.SZENARIEN]

    assert noetig(300) == [38.0, 38.0, 49.8]  # 4 Duschen genau an der Grenze
    assert noetig(200) == [41.5, 52.0, 69.7]
    assert noetig(500) == [38.0, 38.0, 42.0]
    _z, _i, a = berechnen(eingaben(t=46.0, speicher_liter=200.0), None, None)
    gruende = {s["name"]: s["grund"] for s in a["szenarien"]}
    assert gruende == {"3 Duschen": "bereit", "4 Duschen": "nachheizen", "3 Duschen + 1 Bad": "zuviel"}
    zuviel = a["szenarien"][2]
    assert zuviel["text"] == "braucht 69,7 °C – mehr als die WP schafft"
    assert zuviel["nachheizen_minuten"] is None


def test_szenario_hysterese_ueber_den_letzten_stand() -> None:
    alt = {"szenarien": [{"name": "3 Duschen + 1 Bad", "grund": "bereit"}]}
    _z, _i, a = berechnen(eingaben(t=49.6), "Baden", alt)
    assert a["szenarien"][2]["grund"] == "bereit"  # 49,6 > 49,8 − 0,3
    _z, _i, a = berechnen(eingaben(t=49.6), "Baden", {})
    assert a["szenarien"][2]["grund"] == "nachheizen"


def test_eco_wartet_auf_komfort_oder_nachheizen() -> None:
    abends = ortszeit(24, 21)
    # Eco 41 °C, Speicher 37 °C (unter Komfort − 5): Baden erst, wenn die WP morgens auf Komfort schaltet
    _z, _i, a = berechnen(eingaben(t=37.0, ziel_sensor=41.0, jetzt=abends), None, None)
    assert a["wp_modus"] == "Eco"
    assert a["baden_grund"] == "komfort"
    assert a["baden_text"] == "erst wenn die WP morgens auf Komfort (45 °C) schaltet"
    assert a["baden_nachheizen_minuten"] == math.ceil(500 * math.log((11.6 - 0.12 * 37) / (11.6 - 0.12 * 42)) + 4)
    # Speicher über Komfort − 5: wartet, bis die WP von selbst nachheizt
    _z, _i, a = berechnen(eingaben(t=40.5, ziel_sensor=41.0, jetzt=abends), None, None)
    assert a["baden_grund"] == "wartet"
    assert a["baden_text"] == "erst wenn die WP nachheizt (unter 40 °C)"
    # Duschen (38) liegt unter Eco + 0,6: die WP heizt nach, sobald der Speicher unter 36 °C fällt
    _z, _i, a = berechnen(eingaben(t=37.0, ziel_sensor=41.0, jetzt=abends), None, None)
    assert a["duschen_grund"] == "wartet"
    assert a["duschen_text"] == "erst wenn die WP nachheizt (unter 36 °C)"
    _z, _i, a = berechnen(eingaben(t=35.5, ziel_sensor=41.0, jetzt=abends), None, None)
    assert a["duschen_grund"] == "startet"


def test_heizt_mit_uhrzeit_und_korrektur() -> None:
    jetzt = ortszeit(24, 12, 0)
    e = eingaben(t=33.0, heizt="on", heizt_seit=ortszeit(24, 11, 30), rate=10.0, jetzt=jetzt)
    alt = {"wp_heizt": True, "aktiv_seit": ortszeit(24, 11, 30).isoformat()}
    zustand, icon, a = berechnen(e, "Zu kalt", alt)
    assert (zustand, icon) == ("Zu kalt", "mdi:snowflake-thermometer")
    korr = 10.0 / (11.6 - 0.12 * (33.0 - 10.0 * 0.125))
    assert a["korrektur"] == round(korr, 2)
    m = math.ceil(500 * math.log((11.6 - 0.12 * 33) / (11.6 - 0.12 * 38)) / korr)
    assert a["duschen_grund"] == "heizt"
    assert a["duschen_minuten"] == m
    assert a["duschen_um"] == (jetzt + timedelta(minutes=m)).replace(second=0, microsecond=0).isoformat()
    assert a["duschen_text"] == f"ca. {(jetzt + timedelta(minutes=m)).strftime('%H:%M')} Uhr (in {m} min)"
    assert a["aktiv_seit"] == ortszeit(24, 11, 30).isoformat()
    # erst 10 min aktiv → noch keine Korrektur
    alt = {"wp_heizt": True, "aktiv_seit": ortszeit(24, 11, 50).isoformat()}
    _z, _i, a = berechnen(e, "Zu kalt", alt)
    assert a["korrektur"] == 1.0


def test_lange_dauer_als_stunden_und_minuten() -> None:
    jetzt = ortszeit(24, 12, 0)
    e = eingaben(t=20.0, heizt="on", heizt_seit=ortszeit(24, 11, 59), rate=0.0, jetzt=jetzt)
    _z, _i, a = berechnen(e, None, {})
    m = a["baden_minuten"]
    assert m > 60
    assert a["baden_text"].endswith(f"(in {m // 60} h {m % 60:02d} min)")


def test_abtaupause_zaehlt_als_heizt_und_startet_plus_vier_minuten() -> None:
    jetzt = ortszeit(24, 12, 0)
    pause = eingaben(t=36.0, heizt="off", heizt_seit=jetzt - timedelta(minutes=5), jetzt=jetzt)
    _z, _i, a = berechnen(pause, None, {"wp_heizt": True, "aktiv_seit": "2026-11-24T11:30:00+01:00"})
    assert a["wp_heizt"] is True
    assert a["duschen_grund"] == "heizt"
    lange_aus = eingaben(t=36.0, heizt="off", heizt_seit=jetzt - timedelta(minutes=11), jetzt=jetzt)
    _z, _i, a = berechnen(lange_aus, None, {})
    assert a["wp_heizt"] is False
    assert a["aktiv_seit"] is None
    assert a["duschen_grund"] == "startet"  # unter der Nachheizgrenze 40 °C
    assert a["duschen_minuten"] == math.ceil(500 * math.log((11.6 - 0.12 * 36) / (11.6 - 0.12 * 38)) + 4)


def test_sperrzeit() -> None:
    _z, _i, a = berechnen(eingaben(t=36.0, gesperrt=True), None, None)
    assert a["duschen_grund"] == "gesperrt"
    assert a["duschen_text"] == "erst nach der EVU-Sperrzeit"
    assert a["duschen_nachheizen_minuten"] is None


def test_waehrend_nachheizen() -> None:
    e = eingaben(t=46.0, nachheizen=True, nachheizen_ziel=50.0, komfort=50.0, komfort_gemerkt=45.0, heizt="on")
    _z, _i, a = berechnen(e, "Baden", {})
    assert a["wp_modus"] == "Nachheizen"
    assert a["wp_ziel"] == 50.0
    assert a["nachheizen"] is True
    assert a["nachheizen_ziel"] == 50.0
    assert a["komfort_normal"] == 45.0
    assert a["nachheizen_unter"] == 45.0
    sz = a["szenarien"][2]
    assert sz["grund"] == "heizt"  # 49,8 °C liegt jetzt unter Ziel + 0,6


def test_ohne_zielsensor_gilt_komfort() -> None:
    _z, _i, a = berechnen(eingaben(ziel_sensor=None, komfort=47.0), None, None)
    assert a["wp_ziel"] == 47.0
    assert a["wp_modus"] == "Komfort"
    _z, _i, a = berechnen(eingaben(ziel_sensor=None, komfort=None, heizt=None, heizt_seit=None), None, None)
    assert a["wp_ziel"] == 45.0
    assert a["wp_heizt"] is False


def test_nachheiz_ziel_und_startwert() -> None:
    assert logik.nachheiz_ziel(None, 45.0) == 45.0
    assert logik.nachheiz_ziel(0, 45.0) == 45.0
    assert logik.nachheiz_ziel("49.8", 45.0) == 50.0
    assert logik.nachheiz_ziel(30, 45.0) == 40.0
    assert logik.nachheiz_ziel(70, 45.0) == 60.0
    assert logik.start_sollwert(39.0, 45.0, 5.5) == 45
    assert logik.start_sollwert(44.2, 45.0, 5.5) == 50
    assert logik.start_sollwert(57.0, 60.0, 5.5) == 60.0


def test_nachrichten() -> None:
    n = logik.nachricht("Duschen", 38.04, "Duschen", 4, "/dashboard-energie/warmwasser")
    assert n["title"] == "🚿 Warmwasser reicht zum Duschen"
    assert n["message"] == "Der Speicher hat jetzt 38,0 °C – du kannst loslegen!"
    assert n["data"]["channel"] == "Warmwasser"
    assert n["data"]["importance"] == "high"
    assert n["data"]["clickAction"] == "/dashboard-energie/warmwasser"
    assert n["data"]["tag"] == "warmwasser"
    n = logik.nachricht("Duschen", 42.3, "Baden", 4, None)
    assert n["message"] == "Der Speicher hat jetzt 42,3 °C – das reicht sogar zum Baden. Du kannst loslegen!"
    assert "clickAction" not in n["data"]
    n = logik.nachricht("Baden", 42.3, "Baden", 4, None)
    assert n["title"] == "🛁 Warmwasser reicht zum Baden"
    assert n["data"]["notification_icon"] == "mdi:bathtub"
    n = logik.nachricht("Ablauf", 35.0, "Zu kalt", 4, None)
    assert n["title"] == "Warmwasser-Erinnerung beendet"
    assert n["message"].startswith("Das Warmwasser hat in 4 Stunden nicht gereicht (jetzt 35,0 °C).")
    assert n["data"]["channel"] == "Warmwasser-Info"
    assert n["data"]["importance"] == "low"


def test_erfuellt() -> None:
    assert logik.erfuellt("Duschen", "Duschen")
    assert logik.erfuellt("Duschen", "Baden")
    assert not logik.erfuellt("Baden", "Duschen")
    assert logik.erfuellt("Baden", "Baden")
    assert not logik.erfuellt("Aus", "Baden")


def test_zeit_ist_ortszeit() -> None:
    _z, _i, a = berechnen(eingaben(jetzt=datetime(2026, 11, 28, 23, 59, tzinfo=ortszeit(24, 0).tzinfo)), None, None)
    assert a["wochenende"] is True
