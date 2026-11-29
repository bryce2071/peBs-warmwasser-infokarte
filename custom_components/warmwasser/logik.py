"""Rechenregeln ohne Home Assistant: Status mit Hysterese, Prognose „wann reicht es“, Szenarien „Reicht für …“,
Nachheiz-Ziel und Texte der Nachrichten.

Die Regeln entsprechen 1:1 der früheren YAML-Fassung (Template-Sensor „Warmwasser Status“):

- Status ``Baden`` / ``Duschen`` / ``Zu kalt`` mit 0,3 K Hysterese über den bisherigen Status.
- Aufheizrate ≈ a − b · T [K/h] (Standard 11,6 − 0,12 · T) → Minuten von T bis X = 60/b · ln((a − b·T)/(a − b·X)).
  Heizt die WP seit mindestens 15 min, wird mit der gemessenen Rate korrigiert: Faktor = gemessen / Modell (bei der
  Fenstermitte), begrenzt auf 0,6 … 1,8. Startet die WP erst noch: +4 min.
- Die WP heizt nach, sobald der Speicher unter Ziel − 5 K fällt; „Boiler heizt“ darf beim Abtauen bis 10 min aus sein.
- Szenarien: Energiebilanz gegen Kaltwasser 10 °C (Dusche = Liter × 28 K, Bad = Liter × 30 K), nutzbar sind 80 % des
  Speichers → nötige Temperatur = 10 + Summe / (0,8 × Speicherliter), mindestens die Duschen- bzw. Baden-Schwelle.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
import math
from typing import Any

from .const import (
    BAD_TEMP,
    DUSCHE_TEMP,
    HYSTERESE_STATUS,
    KALTWASSER,
    KOMFORT_STANDARD,
    KORREKTUR_AB_MIN,
    KORREKTUR_MAX,
    KORREKTUR_MIN,
    NUTZBAR,
    PAUSE_S,
    RATE_MIN,
    START_MIN,
    SZENARIEN,
    ZIEL_MAX,
    ZIEL_MIN,
)

BADEN = "Baden"
DUSCHEN = "Duschen"
ZU_KALT = "Zu kalt"
ICONS = {BADEN: "mdi:bathtub", DUSCHEN: "mdi:shower-head"}
ICON_KALT = "mdi:snowflake-thermometer"
WARTE_GRUENDE = ("wartet", "komfort", "nachheizen")


def zahl_text(x: float) -> str:
    """Wie ``'%g' | format(x)`` mit Komma: 45 → „45“, 49.8 → „49,8“."""
    return ("%g" % x).replace(".", ",")  # noqa: UP031 – genau das Format der YAML-Fassung


def status(t: float, duschen_ab: float, baden_ab: float, alt: str | None) -> str:
    """Baden / Duschen / Zu kalt mit 0,3 K Hysterese (Baden zählt nie niedriger als Duschen)."""
    du = duschen_ab
    ba = max(baden_ab, du)
    if t >= ba or (alt == BADEN and t > ba - HYSTERESE_STATUS):
        return BADEN
    if t >= du or (alt in (DUSCHEN, BADEN) and t > du - HYSTERESE_STATUS):
        return DUSCHEN
    return ZU_KALT


def faktor(b: float) -> float:
    """Minuten je ln-Einheit: 60 / b (Standard 500)."""
    return round(60.0 / b, 9)


def minuten(t: float, x: float, korr: float, aktiv: bool, a: float, b: float) -> int | None:
    """Minuten, bis der Speicher von t auf x kommt (0, wenn schon dort). None, wenn das Modell nicht passt."""
    if x <= t:
        return 0
    oben, unten = a - b * t, a - b * x
    if oben <= 0 or unten <= 0 or korr <= 0:
        return None
    return math.ceil((faktor(b) * math.log(oben / unten)) / korr + (0 if aktiv else START_MIN))


def dauer_text(m: int) -> str:
    return f"{m} min" if m < 60 else f"{m // 60} h {m % 60:02d} min"


def noetige_temperatur(duschen: int, baeder: int, du: float, ba: float, liter: float, ld: float, lb: float) -> float:
    """Nötige Speichertemperatur für ein Szenario (auf 0,1 °C aufgerundet)."""
    energie = duschen * ld * (DUSCHE_TEMP - KALTWASSER) + baeder * lb * (BAD_TEMP - KALTWASSER)
    roh = max(ba if baeder else du, KALTWASSER + energie / (NUTZBAR * liter))
    return math.ceil(roh * 10 - 0.0001) / 10


def nachheiz_ziel(ziel: Any, basis: float) -> float:
    """Wunschziel fürs Nachheizen: ohne Angabe die Basis (normales Komfort-Ziel), auf 0,5 °C aufgerundet, 40–60 °C."""
    try:
        z = float(ziel) if ziel not in (None, "", 0) else basis
    except (TypeError, ValueError):
        z = basis
    return min(max(math.ceil(z * 2) / 2, ZIEL_MIN), ZIEL_MAX)


def start_sollwert(t: float, wunsch: float, start_ueber: float) -> float:
    """Sollwert beim Start: mehr als 5 K über dem Speicher, damit die WP sofort anfängt (höchstens 60 °C)."""
    return min(max(wunsch, math.ceil(t + start_ueber)), ZIEL_MAX)


@dataclass
class Eingaben:
    """Alles, was der Status braucht (aus den Entitäten gelesen)."""

    t: float
    jetzt: datetime
    duschen_ab: float = 38.0
    baden_ab: float = 42.0
    speicher_liter: float = 300.0
    liter_dusche: float = 60.0
    liter_bad: float = 150.0
    ziel_sensor: float | None = None  # aktuelles Ziel der WP
    komfort: float | None = None  # Sollwert Komfort der WP
    heizt: str | None = None  # Zustand von „Boiler heizt“ ("on"/"off"/None)
    heizt_seit: datetime | None = None  # last_changed von „Boiler heizt“
    gesperrt: bool = False
    rate: float | None = None  # gemessene Aufheizrate °C/h
    nachheizen: bool = False
    nachheizen_ziel: float | None = None
    komfort_gemerkt: float | None = None
    hysterese: float = 5.0
    kappe: float = 52.0
    a: float = 11.6
    b: float = 0.12


def berechnen(
    e: Eingaben, alt_zustand: str | None, alt_attribute: dict[str, Any] | None
) -> tuple[str, str, dict[str, Any]]:
    """Status, Symbol und Attribute wie die frühere YAML-Fassung."""
    alt = alt_attribute or {}
    t = e.t
    jetzt = e.jetzt
    s = status(t, e.duschen_ab, e.baden_ab, alt_zustand)
    boost = e.nachheizen
    boost_ziel = e.nachheizen_ziel if e.nachheizen_ziel is not None else KOMFORT_STANDARD
    quelle = e.komfort_gemerkt if boost else e.komfort
    komfort_normal = quelle if quelle is not None else KOMFORT_STANDARD
    komfort = max(komfort_normal, boost_ziel) if boost else komfort_normal
    if boost:
        ziel = boost_ziel
    else:
        ziel = e.ziel_sensor if e.ziel_sensor is not None else komfort_normal
    du = e.duschen_ab
    ba = max(e.baden_ab, du)
    heizt = e.heizt == "on"
    pause = (
        e.heizt == "off" and e.heizt_seit is not None and (jetzt - e.heizt_seit).total_seconds() < PAUSE_S and t < ziel
    )
    aktiv = heizt or pause
    seit_alt = alt.get("aktiv_seit")
    if aktiv and alt.get("wp_heizt", False) and seit_alt:
        aktiv_seit = seit_alt
    else:
        aktiv_seit = jetzt.isoformat() if aktiv else None
    seit_min = 0.0
    if aktiv_seit:
        try:
            seit_min = (jetzt - datetime.fromisoformat(str(aktiv_seit))).total_seconds() / 60
        except (TypeError, ValueError):
            seit_min = 0.0
    rate = e.rate
    t_mitte = t - (rate if rate is not None else 0) * 0.125
    korr: float = 1.0
    modell_mitte = e.a - e.b * t_mitte
    if aktiv and seit_min >= KORREKTUR_AB_MIN and rate is not None and rate > RATE_MIN and modell_mitte > 0:
        korr = min(max(rate / modell_mitte, KORREKTUR_MIN), KORREKTUR_MAX)
    gesperrt = e.gesperrt
    nach = ziel - e.hysterese
    kappe = e.kappe
    liter, ld, lb = e.speicher_liter, e.liter_dusche, e.liter_bad
    alte = alt.get("szenarien") or []

    ziele: list[tuple[str, float, bool, str, int, int]] = [
        ("duschen", du, s in (DUSCHEN, BADEN), "", 0, 0),
        ("baden", ba, s == BADEN, "", 0, 0),
    ]
    for name, nd, nb in SZENARIEN:
        noetig = noetige_temperatur(nd, nb, du, ba, liter, ld, lb)
        war = any(isinstance(x, dict) and x.get("name") == name and x.get("grund") == "bereit" for x in alte)
        ziele.append((name, noetig, t >= noetig or (war and t > noetig - HYSTERESE_STATUS), name, nd, nb))

    out: dict[str, Any] = {}
    szenarien: list[dict[str, Any]] = []
    for key, x, bereit, sz, nd, nb in ziele:
        m: int | None = None
        eta = minuten(t, x, korr, aktiv, e.a, e.b)
        xs = zahl_text(x)
        if bereit:
            m = 0
            grund = "bereit"
            txt = "reicht jetzt" if sz else "jetzt"
        elif x > ziel + 0.6:
            if ziel < komfort and x <= komfort + 0.6 and t < komfort - e.hysterese:
                grund = "komfort"
                txt = f"erst wenn die WP morgens auf Komfort ({zahl_text(komfort)} °C) schaltet"
            elif ziel < komfort and x <= komfort + 0.6:
                grund = "wartet"
                txt = f"erst wenn die WP nachheizt (unter {zahl_text(komfort - e.hysterese)} °C)"
            elif x <= kappe + 0.05:
                grund = "nachheizen"
                txt = f"braucht {xs} °C – nur mit Nachheizen"
            else:
                grund = "zuviel"
                txt = f"braucht {xs} °C – mehr als die WP schafft"
        elif gesperrt and not aktiv:
            grund = "gesperrt"
            txt = "erst nach der EVU-Sperrzeit"
        elif (aktiv or boost or t < nach) and eta is not None:
            m = eta
            grund = "heizt" if aktiv else "startet"
            txt = f"ca. {(jetzt + timedelta(minutes=m)).strftime('%H:%M')} Uhr (in {dauer_text(m)})"
        else:
            grund = "wartet"
            txt = f"erst wenn die WP nachheizt (unter {zahl_text(nach)} °C)"
        nh = eta if (grund in WARTE_GRUENDE and not gesperrt) else None
        um = (jetzt + timedelta(minutes=m)).replace(second=0, microsecond=0).isoformat() if m else None
        if sz:
            szenarien.append(
                {
                    "name": sz,
                    "duschen": nd,
                    "baeder": nb,
                    "noetig": x,
                    "grund": grund,
                    "minuten": m,
                    "um": um,
                    "text": txt,
                    "nachheizen_minuten": nh,
                }
            )
        else:
            out[f"{key}_minuten"] = m
            out[f"{key}_um"] = um
            out[f"{key}_grund"] = grund
            out[f"{key}_text"] = txt
            out[f"{key}_nachheizen_minuten"] = nh

    nh_ziel = boost_ziel if boost else komfort_normal
    nh_m = minuten(t, nh_ziel, korr, aktiv, e.a, e.b) if t < nh_ziel else 0
    if boost:
        modus = "Nachheizen"
    else:
        modus = "Komfort" if ziel >= komfort - 0.05 else "Eco"
    attribute = {
        **out,
        "temperatur": t,
        "duschen_ab": du,
        "baden_ab": ba,
        "wp_ziel": ziel,
        "wp_modus": modus,
        "wp_heizt": aktiv,
        "aktiv_seit": aktiv_seit,
        "nachheizen_unter": nach,
        "aufheizrate": rate,
        "korrektur": round(float(korr), 2),
        "szenarien": szenarien,
        "wochenende": jetzt.weekday() >= 5,
        "speicher_liter": liter,
        "liter_dusche": ld,
        "liter_bad": lb,
        "nachheizen": boost,
        "nachheizen_ziel": nh_ziel,
        "nachheizen_minuten": nh_m,
        "nachheizen_max": int(kappe) if float(kappe).is_integer() else kappe,
        "komfort_normal": komfort_normal,
    }
    return s, ICONS.get(s, ICON_KALT), attribute


def erfuellt(wunsch: str, zustand: str | None) -> bool:
    """Duschen-Wunsch erfüllt bei Duschen oder Baden, Baden-Wunsch nur bei Baden."""
    if wunsch == DUSCHEN:
        return zustand in (DUSCHEN, BADEN)
    if wunsch == BADEN:
        return zustand == BADEN
    return False


def nachricht(
    art: str, temperatur: float | None, zustand: str | None, stunden: int, link: str | None
) -> dict[str, Any]:
    """Titel, Text und Android-Daten der Nachricht „reicht jetzt“ bzw. „Erinnerung beendet“ (art = Ablauf)."""
    grad = ("%.1f" % (temperatur or 0)).replace(".", ",")  # noqa: UP031
    if art == "Ablauf":
        text = (
            f"Das Warmwasser hat in {stunden} Stunden nicht gereicht (jetzt {grad} °C). Die Erinnerung ist beendet – "
            "bei Bedarf in der Warmwasser-Karte neu setzen."
        )
        titel = "Warmwasser-Erinnerung beendet"
    else:
        if art == DUSCHEN and zustand == BADEN:
            text = f"Der Speicher hat jetzt {grad} °C – das reicht sogar zum Baden. Du kannst loslegen!"
        else:
            text = f"Der Speicher hat jetzt {grad} °C – du kannst loslegen!"
        titel = "🛁 Warmwasser reicht zum Baden" if art == BADEN else "🚿 Warmwasser reicht zum Duschen"
    leise = art == "Ablauf"
    daten: dict[str, Any] = {
        "channel": "Warmwasser-Info" if leise else "Warmwasser",
        "color": {BADEN: "#43a047", DUSCHEN: "#fb8c00"}.get(art, "#9e9e9e"),
        "importance": "low" if leise else "high",
        "notification_icon": ICONS.get(art, "mdi:water-thermometer"),
        "priority": "low" if leise else "high",
        "tag": "warmwasser",
        "ttl": 0,
    }
    if link:
        daten["clickAction"] = link
        daten["url"] = link
    return {"title": titel, "message": text, "data": daten}
