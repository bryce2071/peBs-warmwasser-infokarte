"""Ablauf der Integration: Status berechnen, Nachheizen steuern und absichern, „Bescheid geben“.

- Status (``sensor.warmwasser_status``): bei jeder Änderung der Quellen, der eigenen Einstellungen und jede Minute neu.
- Nachheizen (Dienst ``warmwasser.nachheizen``): normale Sollwerte merken, Komfort/Eco so weit anheben, dass die WP
  sofort startet, warten bis das Ziel erreicht ist (oder die WP aufhört), dann die gemerkten Werte zurück. Ein neuer
  Aufruf ersetzt einen laufenden. Absicherung: nach einem Neustart, bei einem Fehler und spätestens nach 5 Stunden
  kommen die normalen Sollwerte zurück.
- Bescheid geben: Wunsch je Person (Duschen/Baden) → Nachricht aufs Handy, sobald es reicht; nach 4 Stunden endet
  ein unerfüllter Wunsch mit einer leisen Info.

Gespeichert wird in ``.storage/warmwasser.<entry_id>``: Einstellungen (Schwellen, Liter), laufendes Nachheizen mit
den gemerkten Sollwerten und die offenen Wünsche.
"""

from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import Callable
import contextlib
from datetime import datetime, timedelta
from functools import partial
import logging
import math
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import Event, HomeAssistant, State, callback
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.event import async_call_later, async_track_state_change_event, async_track_time_change
from homeassistant.helpers.restore_state import async_get as restore_daten
from homeassistant.helpers.start import async_at_started
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util, slugify

from . import logik
from .const import (
    ABSICHERN_S,
    AUS,
    AUS_HALTEN_S,
    BESCHEID_STUNDEN,
    DOMAIN,
    ECO_STANDARD,
    ERREICHT_UEBER,
    GERAET,
    KOMFORT_STANDARD,
    NACHHEIZEN,
    OPT_ECO,
    OPT_HEIZT,
    OPT_HYSTERESE,
    OPT_KAPPE,
    OPT_KOMFORT,
    OPT_LINK,
    OPT_MODELL_A,
    OPT_MODELL_B,
    OPT_PERSONEN,
    OPT_RATE,
    OPT_SPERRE,
    OPT_TEMPERATUR,
    OPT_ZIEL,
    RATE_FENSTER_S,
    RATE_MINDESTENS_S,
    SCHON_WARM,
    SIGNAL_AKTUALISIERT,
    SPEICHER_VERSION,
    STANDARD,
    START_UEBER,
    STATUS,
    WARTEN_ENDE_S,
    WARTEN_START_S,
    WARTEN_START_SPERRE_S,
    WIEDERHOLEN_S,
    WP_WERTE_WARTEN_S,
    WUENSCHE,
    ZAHLEN,
    ZIEL_MAX,
    ZIEL_MIN,
)

_LOGGER = logging.getLogger(__name__)
_LEER = ("unknown", "unavailable", "", None)
QUELLEN = (OPT_TEMPERATUR, OPT_ZIEL, OPT_KOMFORT, OPT_ECO, OPT_HEIZT, OPT_SPERRE, OPT_RATE)


def _zahl(text: Any) -> float | None:
    try:
        wert = float(text)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(wert) or math.isinf(wert) else wert


def _nachheizen_leer() -> dict[str, Any]:
    return {
        "laeuft": False,
        "ziel": None,
        "komfort_gemerkt": None,
        "eco_gemerkt": None,
        "seit": None,
        "spaetestens": None,
    }


class WarmwasserKern:
    """Hält Einstellungen und Zustand; die Entitäten zeigen nur an, was hier steht."""

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        self.hass = hass
        self.entry = entry
        self.optionen: dict[str, Any] = {**STANDARD, **dict(entry.options)}
        self.q: dict[str, str] = {k: str(self.optionen.get(k) or "").strip() for k in QUELLEN}
        self.personen: list[dict[str, str]] = []
        for p in self.optionen.get(OPT_PERSONEN) or []:
            if not isinstance(p, dict) or not p.get("person"):
                continue
            name = str(p.get("name") or p["person"].split(".", 1)[-1]).strip()
            self.personen.append(
                {
                    "person": str(p["person"]),
                    "name": name,
                    "notify": str(p.get("notify") or "").strip().removeprefix("notify."),
                    "schluessel": slugify(p["person"].split(".", 1)[-1]),
                    "entity_id": f"select.warmwasser_info_{slugify(name) or slugify(p['person'].split('.', 1)[-1])}",
                }
            )
        self.werte: dict[str, float] = {k: v[2] for k, v in ZAHLEN.items()}
        self.nh: dict[str, Any] = _nachheizen_leer()
        self.wuensche: dict[str, dict[str, Any]] = {
            p["schluessel"]: {"wunsch": AUS, "seit": None} for p in self.personen
        }
        self.entitaet_ids: dict[str, str] = {k: v[0] for k, v in ZAHLEN.items()}
        self.entitaet_ids["nachheizen"] = NACHHEIZEN
        self.zustand: str | None = None
        self.icon: str = logik.ICON_KALT
        self.attribute: dict[str, Any] = {}
        self.verfuegbar = False
        self._store: Store = Store(hass, SPEICHER_VERSION, f"{DOMAIN}.{entry.entry_id}")
        self._abmelden: list[Callable[[], None]] = []
        self._ablauf_timer: dict[str, Callable[[], None]] = {}
        self._absichern_timer: Callable[[], None] | None = None
        self._wiederholen_timer: Callable[[], None] | None = None
        self._task: asyncio.Task[Any] | None = None
        self._bescheid_lock = asyncio.Lock()
        self._beenden_lock = asyncio.Lock()
        self._proben: deque[tuple[datetime, float]] = deque()
        self._gestoppt = False

    # ------------------------------------------------------------------ Start / Stopp

    async def async_start(self) -> None:
        gespeichert = await self._store.async_load() or {}
        for k, v in (gespeichert.get("werte") or {}).items():
            if k in self.werte and (z := _zahl(v)) is not None:
                self.werte[k] = z
        nh = gespeichert.get("nachheizen") or {}
        if isinstance(nh, dict):
            self.nh.update({k: nh.get(k) for k in self.nh if k in nh})
            self.nh["laeuft"] = bool(self.nh.get("laeuft"))
        for schluessel, w in (gespeichert.get("wuensche") or {}).items():
            if schluessel in self.wuensche and isinstance(w, dict) and w.get("wunsch") in WUENSCHE:
                self.wuensche[schluessel] = {"wunsch": w["wunsch"], "seit": w.get("seit")}
        self._alten_status_uebernehmen()

        ids = [eid for eid in self.q.values() if eid]
        if ids:
            self._abmelden.append(async_track_state_change_event(self.hass, ids, self._quelle_geaendert))
        self._abmelden.append(async_track_time_change(self.hass, self._minute, second=0))
        if not self.q[OPT_RATE] and self.q[OPT_TEMPERATUR]:
            await self._rate_vorbelegen()
        self.aktualisieren(bescheid=False)
        for schluessel in self.wuensche:
            self._ablauf_planen(schluessel)
        if self.nh["laeuft"]:
            # Vom letzten Lauf übrig (Neustart, Absturz, Neuladen): normale Sollwerte zurück, sobald die WP da ist.
            self._abmelden.append(async_at_started(self.hass, self._nach_neustart_absichern))

    async def async_stop(self) -> None:
        self._gestoppt = True
        for abmelden in self._abmelden:
            abmelden()
        self._abmelden.clear()
        for abbrechen in self._ablauf_timer.values():
            abbrechen()
        self._ablauf_timer.clear()
        for timer in (self._absichern_timer, self._wiederholen_timer):
            if timer:
                timer()
        self._absichern_timer = self._wiederholen_timer = None
        await self._task_abbrechen()

    def _alten_status_uebernehmen(self) -> None:
        """Bisheriger Status (auch von der früheren YAML-Fassung mit derselben ID): Hysterese, aktiv_seit, Szenarien."""
        with contextlib.suppress(Exception):
            alt = restore_daten(self.hass).last_states.get(STATUS)
            if alt is not None:
                zustand = alt.state.state
                self.zustand = zustand if zustand in (logik.BADEN, logik.DUSCHEN, logik.ZU_KALT) else None
                self.attribute = {
                    k: v
                    for k, v in dict(alt.state.attributes or {}).items()
                    if k in ("aktiv_seit", "wp_heizt", "szenarien")
                }

    # ------------------------------------------------------------------ Lesen

    def _state(self, schluessel: str) -> State | None:
        eid = self.q.get(schluessel)
        return self.hass.states.get(eid) if eid else None

    def _wert(self, schluessel: str) -> float | None:
        st = self._state(schluessel)
        return _zahl(st.state) if st is not None and st.state not in _LEER else None

    def _ist(self, schluessel: str, wert: str) -> bool:
        st = self._state(schluessel)
        return st is not None and st.state == wert

    def _hat_wert(self, schluessel: str) -> bool:
        st = self._state(schluessel)
        return st is not None and st.state not in _LEER

    def _wp_werte_da(self) -> bool:
        return all(self._hat_wert(k) for k in (OPT_TEMPERATUR, OPT_KOMFORT, OPT_ECO) if self.q[k])

    # ------------------------------------------------------------------ Status

    @callback
    def _quelle_geaendert(self, event: Event) -> None:
        if event.data.get("entity_id") == self.q[OPT_TEMPERATUR]:
            neu = event.data.get("new_state")
            if neu is not None and (wert := _zahl(neu.state)) is not None:
                self._probe(dt_util.utcnow(), wert)
        self.aktualisieren()

    @callback
    def _minute(self, _jetzt: datetime | None = None) -> None:
        self.aktualisieren()

    def _eingaben(self) -> logik.Eingaben | None:
        if not self._hat_wert(OPT_TEMPERATUR):
            return None
        heizt = self._state(OPT_HEIZT)
        o = self.optionen
        return logik.Eingaben(
            t=self._wert(OPT_TEMPERATUR) or 0.0,
            jetzt=dt_util.now(),
            duschen_ab=self.werte["duschen_ab"],
            baden_ab=self.werte["baden_ab"],
            speicher_liter=self.werte["speicher_liter"],
            liter_dusche=self.werte["liter_dusche"],
            liter_bad=self.werte["liter_bad"],
            ziel_sensor=self._wert(OPT_ZIEL),
            komfort=self._wert(OPT_KOMFORT),
            heizt=heizt.state if heizt is not None else None,
            heizt_seit=heizt.last_changed if heizt is not None else None,
            gesperrt=self._ist(OPT_SPERRE, "on"),
            rate=self._wert(OPT_RATE) if self.q[OPT_RATE] else self._eigene_rate(),
            nachheizen=bool(self.nh["laeuft"]),
            nachheizen_ziel=_zahl(self.nh.get("ziel")),
            komfort_gemerkt=_zahl(self.nh.get("komfort_gemerkt")),
            hysterese=float(o.get(OPT_HYSTERESE) or STANDARD[OPT_HYSTERESE]),
            kappe=float(o.get(OPT_KAPPE) or STANDARD[OPT_KAPPE]),
            a=float(o.get(OPT_MODELL_A) or STANDARD[OPT_MODELL_A]),
            b=float(o.get(OPT_MODELL_B) or STANDARD[OPT_MODELL_B]),
        )

    @callback
    def aktualisieren(self, bescheid: bool = True) -> None:
        """Status neu berechnen und anzeigen; wechselt er auf Duschen/Baden, die Wünsche prüfen."""
        if self._gestoppt:
            return
        alt = self.zustand
        e = self._eingaben()
        if e is None:
            self.verfuegbar = False
            self.zustand = None
        else:
            try:
                self.zustand, self.icon, self.attribute = logik.berechnen(e, self.zustand, self.attribute)
                self.verfuegbar = True
            except Exception:  # noqa: BLE001 – eine Rechenpanne darf die Integration nicht anhalten
                _LOGGER.exception("Warmwasser-Status konnte nicht berechnet werden")
                self.verfuegbar = False
        async_dispatcher_send(self.hass, SIGNAL_AKTUALISIERT)
        if (
            bescheid
            and self.zustand != alt
            and self.zustand in (logik.DUSCHEN, logik.BADEN)
            and self._offene_wuensche()
        ):
            self.entry.async_create_background_task(self.hass, self._bescheid_pruefen(), "warmwasser_bescheid")

    def status_attribute(self) -> dict[str, Any]:
        """Attribute des Status-Sensors: wie die YAML-Fassung, dazu was die Karten brauchen."""
        return {
            **self.attribute,
            "bescheid_stunden": BESCHEID_STUNDEN,
            "entitaeten": dict(self.entitaet_ids),
            "quellen": {k: self.q[k] for k in (OPT_TEMPERATUR, OPT_ZIEL, OPT_HEIZT, OPT_SPERRE) if self.q[k]},
            "personen": [{"name": p["name"], "entity": p["entity_id"], "person": p["person"]} for p in self.personen],
        }

    # ------------------------------------------------------------------ eigene Aufheizrate (ohne Sensor)

    def _probe(self, wann: datetime, wert: float) -> None:
        self._proben.append((wann, wert))
        grenze = wann - timedelta(seconds=RATE_FENSTER_S * 2)
        while len(self._proben) > 2 and self._proben[1][0] < grenze:
            self._proben.popleft()

    def _eigene_rate(self) -> float | None:
        """Anstieg der Speichertemperatur in °C/h über die letzten 15 min (Treppenstufen wie im Verlauf)."""
        if not self._proben:
            return None
        jetzt = dt_util.utcnow()
        start = jetzt - timedelta(seconds=RATE_FENSTER_S)
        vorher = [p for p in self._proben if p[0] <= start]
        if vorher:
            von_zeit, von_wert = start, vorher[-1][1]
        else:
            von_zeit, von_wert = self._proben[0]
        dauer = (jetzt - von_zeit).total_seconds()
        if dauer < RATE_MINDESTENS_S:
            return None
        return round((self._proben[-1][1] - von_wert) / dauer * 3600, 2)

    async def _rate_vorbelegen(self) -> None:
        """Verlauf der letzten 30 min laden, damit die Aufheizrate nach dem Start sofort stimmt."""
        eid = self.q[OPT_TEMPERATUR]
        try:
            from homeassistant.components.recorder import get_instance, history  # noqa: PLC0415

            ende = dt_util.utcnow()
            start = ende - timedelta(seconds=RATE_FENSTER_S * 2)
            daten = await get_instance(self.hass).async_add_executor_job(
                partial(
                    history.get_significant_states,
                    self.hass,
                    start,
                    ende,
                    [eid],
                    include_start_time_state=True,
                    significant_changes_only=False,
                    minimal_response=False,
                    no_attributes=True,
                )
            )
        except Exception:  # noqa: BLE001 – ohne Verlauf misst die Integration ab jetzt
            _LOGGER.debug("Verlauf für die Aufheizrate nicht verfügbar", exc_info=True)
            return
        for st in (daten or {}).get(eid, []):
            wert = _zahl(getattr(st, "state", None))
            wann = getattr(st, "last_updated", None)
            if wert is not None and isinstance(wann, datetime):
                self._probe(wann, wert)

    # ------------------------------------------------------------------ Einstellungen (number)

    async def async_wert_setzen(self, schluessel: str, wert: float) -> None:
        self.werte[schluessel] = float(wert)
        await self._speichern()
        self.aktualisieren()

    # ------------------------------------------------------------------ Nachheizen

    async def async_nachheizen(self, ziel: Any = None) -> dict[str, Any]:
        """Wärmepumpe jetzt nachheizen lassen (Dienst warmwasser.nachheizen)."""
        if not self.q[OPT_KOMFORT]:
            raise ServiceValidationError(
                "Für „Nachheizen“ fehlt der Sollwert Komfort der Wärmepumpe (Einstellungen der Integration)."
            )
        if ziel not in (None, ""):
            z = _zahl(ziel)
            if z is None or not ZIEL_MIN <= z <= ZIEL_MAX:
                raise ServiceValidationError(f"Ziel bitte zwischen {ZIEL_MIN:g} und {ZIEL_MAX:g} °C angeben.")
        if not self._wp_werte_da():
            raise HomeAssistantError("Die Werte der Wärmepumpe fehlen gerade (nicht verfügbar).")
        await self._task_abbrechen()  # ein neuer Aufruf ersetzt den laufenden
        t = self._wert(OPT_TEMPERATUR) or 0.0
        komfort = self._wert(OPT_KOMFORT)
        if self.nh["laeuft"]:
            basis = _zahl(self.nh.get("komfort_gemerkt"))
        else:
            basis = komfort
        wunsch = logik.nachheiz_ziel(ziel, basis if basis is not None else KOMFORT_STANDARD)
        start = logik.start_sollwert(t, wunsch, START_UEBER)
        if t >= wunsch - SCHON_WARM:
            await self.async_beenden(abbrechen=False, intern=True)
            return {"gestartet": False, "ziel": wunsch, "meldung": "Der Speicher ist schon warm genug."}
        jetzt = dt_util.now()
        if not self.nh["laeuft"]:
            self.nh["komfort_gemerkt"] = komfort if komfort is not None else KOMFORT_STANDARD
            eco = self._wert(OPT_ECO)
            self.nh["eco_gemerkt"] = (eco if eco is not None else ECO_STANDARD) if self.q[OPT_ECO] else None
            self.nh["seit"] = jetzt.isoformat()
        self.nh["ziel"] = wunsch
        self.nh["laeuft"] = True
        frist = WARTEN_START_SPERRE_S if self._ist(OPT_SPERRE, "on") else WARTEN_START_S
        self.nh["spaetestens"] = (jetzt + timedelta(seconds=frist + WARTEN_ENDE_S)).isoformat()
        await self._speichern()
        self._absichern_planen()
        self.aktualisieren()
        try:
            await self._sollwerte_setzen(start, start)
        except Exception as err:
            _LOGGER.warning("Nachheizen: Sollwert konnte nicht gesetzt werden: %s", err)
            with contextlib.suppress(HomeAssistantError):
                await self.async_beenden(abbrechen=False, intern=True)
            raise HomeAssistantError(f"Sollwert der Wärmepumpe konnte nicht gesetzt werden: {err}") from err
        self._task = self.entry.async_create_background_task(self.hass, self._ablauf(), "warmwasser_nachheizen")
        return {"gestartet": True, "ziel": wunsch, "sollwert": start}

    async def _ablauf(self) -> None:
        """Warten, bis die WP anfängt und das Ziel erreicht ist (oder sie aufhört), dann zurückstellen."""
        try:
            if self.q[OPT_HEIZT]:
                if not self._ist(OPT_HEIZT, "on"):
                    frist = WARTEN_START_SPERRE_S if self._ist(OPT_SPERRE, "on") else WARTEN_START_S
                    await self._warten([(lambda: self._ist(OPT_HEIZT, "on"), 0)], [self.q[OPT_HEIZT]], frist)
                if not self._ist(OPT_HEIZT, "on"):
                    await self.async_beenden(abbrechen=False, intern=True)
                    await self._logbuch(
                        "Nachheizen abgebrochen: die Wärmepumpe hat nicht angefangen. Sollwerte zurückgestellt."
                    )
                    return
                self.nh["spaetestens"] = (dt_util.now() + timedelta(seconds=WARTEN_ENDE_S)).isoformat()
                await self._speichern()
                async_dispatcher_send(self.hass, SIGNAL_AKTUALISIERT)

            def erreicht() -> bool:
                t = self._wert(OPT_TEMPERATUR)
                ziel = _zahl(self.nh.get("ziel"))
                return t is not None and ziel is not None and t > ziel + ERREICHT_UEBER

            bedingungen: list[tuple[Callable[[], bool], float]] = [(erreicht, 0)]
            beobachten = [self.q[OPT_TEMPERATUR]]
            if self.q[OPT_HEIZT]:
                bedingungen.append((lambda: self._ist(OPT_HEIZT, "off"), AUS_HALTEN_S))
                beobachten.append(self.q[OPT_HEIZT])
            await self._warten(bedingungen, beobachten, WARTEN_ENDE_S)
            await self.async_beenden(abbrechen=False, intern=True)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 – auf jeden Fall die normalen Sollwerte zurück
            _LOGGER.exception("Nachheizen: Fehler im Ablauf")
            with contextlib.suppress(Exception):
                await self.async_beenden(abbrechen=False, intern=True)
                await self._logbuch("Nachheizen abgesichert: normale Sollwerte wieder eingestellt.")

    async def async_beenden(self, abbrechen: bool = False, intern: bool = False) -> dict[str, Any]:
        """Gemerkte Sollwerte zurück (Dienst warmwasser.nachheizen_beenden). abbrechen: laufenden Ablauf stoppen."""
        if abbrechen and not intern:
            await self._task_abbrechen()
        async with self._beenden_lock:
            if not self.nh["laeuft"]:
                return {"beendet": False}
            komfort = _zahl(self.nh.get("komfort_gemerkt"))
            eco = _zahl(self.nh.get("eco_gemerkt"))
            try:
                await self._sollwerte_setzen(
                    komfort if komfort is not None else KOMFORT_STANDARD, eco if eco is not None else ECO_STANDARD
                )
            except Exception as err:
                _LOGGER.warning("Nachheizen: normale Sollwerte konnten nicht zurückgestellt werden: %s", err)
                self._wiederholen_planen()
                raise HomeAssistantError(f"Sollwerte konnten nicht zurückgestellt werden: {err}") from err
            self.nh = _nachheizen_leer()
            for name in ("_absichern_timer", "_wiederholen_timer"):
                if (timer := getattr(self, name)) is not None:
                    timer()
                    setattr(self, name, None)
            await self._speichern()
            self.aktualisieren()
            return {"beendet": True}

    async def _sollwerte_setzen(self, komfort: float, eco: float) -> None:
        for schluessel, wert in ((OPT_KOMFORT, komfort), (OPT_ECO, eco)):
            eid = self.q[schluessel]
            if not eid:
                continue
            await self.hass.services.async_call(
                eid.split(".", 1)[0], "set_value", {"entity_id": eid, "value": wert}, blocking=True
            )

    async def _task_abbrechen(self) -> None:
        task = self._task
        if task is None or task.done() or task is asyncio.current_task():
            return
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await task
        if self._task is task:
            self._task = None

    def _absichern_planen(self) -> None:
        if self._absichern_timer is not None:
            return
        seit = dt_util.parse_datetime(str(self.nh.get("seit") or "")) if self.nh.get("seit") else None
        rest = ABSICHERN_S - ((dt_util.now() - seit).total_seconds() if seit else 0)
        self._absichern_timer = async_call_later(self.hass, max(rest, 1), self._zu_lange)

    @callback
    def _zu_lange(self, _jetzt: datetime | None = None) -> None:
        self._absichern_timer = None
        if self.nh["laeuft"] and not self._gestoppt:
            self.entry.async_create_background_task(self.hass, self._absichern("zu lange"), "warmwasser_absichern")

    @callback
    def _nach_neustart_absichern(self, _hass: Any = None) -> None:
        if self.nh["laeuft"] and not self._gestoppt:
            self.entry.async_create_background_task(self.hass, self._absichern("Neustart"), "warmwasser_absichern")

    def _wiederholen_planen(self) -> None:
        if self._wiederholen_timer is not None or self._gestoppt:
            return

        @callback
        def _nochmal(_jetzt: datetime | None = None) -> None:
            self._wiederholen_timer = None
            if self.nh["laeuft"] and not self._gestoppt and (self._task is None or self._task.done()):
                self.entry.async_create_background_task(self.hass, self._absichern("erneut"), "warmwasser_absichern")

        self._wiederholen_timer = async_call_later(self.hass, WIEDERHOLEN_S, _nochmal)

    async def _absichern(self, grund: str) -> None:
        """Normale Sollwerte zurück, sobald die Werte der WP da sind (wie die frühere Automation)."""
        await self._warten([(lambda: False, 0)], [], 10)  # kurz warten – normalerweise räumt der Ablauf selbst auf
        if not self.nh["laeuft"]:
            return
        _LOGGER.debug("Nachheizen absichern (%s)", grund)
        if not self._wp_werte_da():
            ids = [self.q[k] for k in (OPT_KOMFORT, OPT_ECO) if self.q[k]]
            if not await self._warten([(self._wp_werte_da, 0)], ids, WP_WERTE_WARTEN_S):
                self._wiederholen_planen()
                return
        try:
            await self.async_beenden(abbrechen=True)
        except HomeAssistantError:
            return
        await self._logbuch("Nachheizen abgesichert: normale Sollwerte wieder eingestellt.")

    async def _warten(
        self, bedingungen: list[tuple[Callable[[], bool], float]], entitaeten: list[str], frist: float
    ) -> bool:
        """True, sobald eine Bedingung erfüllt ist (bei halten > 0 so lange am Stück); False nach der Frist."""
        schleife = asyncio.get_running_loop()
        ergebnis: asyncio.Future[bool] = schleife.create_future()
        halte_timer: dict[int, Callable[[], None]] = {}

        def fertig(wert: bool) -> None:
            if not ergebnis.done():
                ergebnis.set_result(wert)

        @callback
        def pruefen(_event: Any = None) -> None:
            for i, (bedingung, halten) in enumerate(bedingungen):
                if bedingung():
                    if not halten:
                        fertig(True)
                        return
                    if i not in halte_timer:

                        @callback
                        def gehalten(_jetzt: Any = None, i: int = i) -> None:
                            halte_timer.pop(i, None)
                            if bedingungen[i][0]():
                                fertig(True)

                        halte_timer[i] = async_call_later(self.hass, halten, gehalten)
                elif i in halte_timer:
                    halte_timer.pop(i)()

        abmelden = (
            async_track_state_change_event(self.hass, [e for e in entitaeten if e], pruefen) if entitaeten else None
        )
        frist_timer = async_call_later(self.hass, frist, callback(lambda _jetzt=None: fertig(False)))
        try:
            pruefen()
            return await ergebnis
        finally:
            if abmelden:
                abmelden()
            frist_timer()
            for abbrechen in halte_timer.values():
                abbrechen()

    async def _logbuch(self, text: str) -> None:
        if not self.hass.services.has_service("logbook", "log"):
            return
        with contextlib.suppress(Exception):
            await self.hass.services.async_call(
                "logbook", "log", {"name": GERAET, "message": text, "entity_id": NACHHEIZEN}, blocking=True
            )

    # ------------------------------------------------------------------ Bescheid geben

    def _offene_wuensche(self) -> bool:
        return any(w["wunsch"] != AUS for w in self.wuensche.values())

    def person(self, schluessel: str) -> dict[str, str] | None:
        return next((p for p in self.personen if p["schluessel"] == schluessel), None)

    async def async_wunsch_setzen(self, schluessel: str, wunsch: str) -> None:
        if schluessel not in self.wuensche:
            raise ServiceValidationError("Unbekannte Person.")
        if wunsch not in WUENSCHE:
            raise ServiceValidationError(f"Erlaubt sind {', '.join(WUENSCHE)}.")
        self.wuensche[schluessel] = {"wunsch": wunsch, "seit": dt_util.now().isoformat() if wunsch != AUS else None}
        self._ablauf_planen(schluessel)
        await self._speichern()
        async_dispatcher_send(self.hass, SIGNAL_AKTUALISIERT)
        if wunsch != AUS:
            await self._bescheid_pruefen()

    def _ablauf_planen(self, schluessel: str) -> None:
        if (alt := self._ablauf_timer.pop(schluessel, None)) is not None:
            alt()
        w = self.wuensche.get(schluessel) or {}
        if w.get("wunsch") in (None, AUS):
            return
        seit = dt_util.parse_datetime(str(w.get("seit") or "")) if w.get("seit") else None
        rest = BESCHEID_STUNDEN * 3600 - ((dt_util.now() - seit).total_seconds() if seit else 0)

        @callback
        def _abgelaufen(_jetzt: Any = None) -> None:
            self._ablauf_timer.pop(schluessel, None)
            if not self._gestoppt:
                self.entry.async_create_background_task(
                    self.hass, self._wunsch_abgelaufen(schluessel), "warmwasser_bescheid_ablauf"
                )

        self._ablauf_timer[schluessel] = async_call_later(self.hass, max(rest, 1), _abgelaufen)

    async def _wunsch_abgelaufen(self, schluessel: str) -> None:
        async with self._bescheid_lock:
            w = self.wuensche.get(schluessel) or {}
            if w.get("wunsch") in (None, AUS):
                return
            if (p := self.person(schluessel)) is not None:
                await self._senden(p, "Ablauf")
            await self._wunsch_zuruecksetzen(schluessel)

    async def _bescheid_pruefen(self) -> None:
        async with self._bescheid_lock:
            for p in self.personen:
                w = self.wuensche.get(p["schluessel"]) or {}
                wunsch = w.get("wunsch")
                if wunsch in (logik.DUSCHEN, logik.BADEN) and logik.erfuellt(wunsch, self.zustand):
                    await self._senden(p, wunsch)
                    await self._wunsch_zuruecksetzen(p["schluessel"])

    async def _wunsch_zuruecksetzen(self, schluessel: str) -> None:
        self.wuensche[schluessel] = {"wunsch": AUS, "seit": None}
        if (alt := self._ablauf_timer.pop(schluessel, None)) is not None:
            alt()
        await self._speichern()
        async_dispatcher_send(self.hass, SIGNAL_AKTUALISIERT)

    async def _senden(self, p: dict[str, str], art: str) -> None:
        if not p.get("notify"):
            _LOGGER.warning("Warmwasser: kein Handy für %s eingestellt – keine Nachricht", p["name"])
            return
        inhalt = logik.nachricht(
            art, self._wert(OPT_TEMPERATUR), self.zustand, BESCHEID_STUNDEN, self.optionen.get(OPT_LINK) or None
        )
        try:
            await self.hass.services.async_call("notify", p["notify"], inhalt, blocking=True)
        except Exception as err:  # noqa: BLE001 – eine fehlende Nachricht darf den Ablauf nicht anhalten
            _LOGGER.warning("Warmwasser: Nachricht an %s nicht gesendet: %s", p["name"], err)

    # ------------------------------------------------------------------ Speichern

    async def _speichern(self) -> None:
        await self._store.async_save(
            {
                "werte": dict(self.werte),
                "nachheizen": dict(self.nh),
                "wuensche": {k: dict(v) for k, v in self.wuensche.items()},
            }
        )

    # ------------------------------------------------------------------ Dienste

    async def async_dienst(self, name: str, daten: dict[str, Any]) -> dict[str, Any]:
        if name == "nachheizen":
            return await self.async_nachheizen(daten.get("ziel"))
        if name == "nachheizen_beenden":
            abbrechen = daten.get("abbrechen", False)
            if isinstance(abbrechen, str):
                abbrechen = abbrechen.strip().lower() in ("1", "true", "ja", "on", "yes")
            return await self.async_beenden(abbrechen=bool(abbrechen))
        raise ServiceValidationError(f"Unbekannter Dienst {name}")
