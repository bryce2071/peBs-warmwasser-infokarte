"""Gemeinsame Hilfen: Attrappen laden, Home Assistant mit Wärmepumpe, Speicher und zwei Personen aufbauen.

Alle Namen und Entitäten sind erfunden (keine echten Geräte oder Personen).
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
import inspect
import os
from pathlib import Path
import sys
import time
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import ha_attrappe  # noqa: E402

ha_attrappe.installieren()
os.environ["TZ"] = "Europe/Berlin"
time.tzset()

TEMPERATUR = "sensor.speicher_temperatur"
ZIEL = "sensor.wp_ziel_warmwasser"
KOMFORT = "number.wp_komfort_warmwasser"
ECO = "number.wp_eco_warmwasser"
HEIZT = "binary_sensor.wp_heizt_warmwasser"
SPERRE = "binary_sensor.wp_sperrzeit"
RATE = "sensor.warmwasser_anstieg"
ALEX = "person.alex"
KIM = "person.kim"


@pytest.hookimpl(tryfirst=True)
def pytest_pyfunc_call(pyfuncitem: pytest.Function) -> bool | None:
    """async-Tests ohne Zusatzpaket: jeweils in einer eigenen Ereignisschleife ausführen."""
    if inspect.iscoroutinefunction(pyfuncitem.obj):
        argumente = {name: pyfuncitem.funcargs[name] for name in pyfuncitem._fixtureinfo.argnames}
        asyncio.run(pyfuncitem.obj(**argumente))
        return True
    return None


def ortszeit(tag: int, stunde: int, minute: int = 0, sekunde: int = 0) -> datetime:
    return datetime(2026, 11, tag, stunde, minute, sekunde, tzinfo=ha_attrappe.ZEITZONE)


@pytest.fixture(autouse=True)
def _zuruecksetzen() -> None:
    ha_attrappe.UHR.stellen(ortszeit(24, 9))  # Dienstag
    ha_attrappe.RestoreDaten.last_states = {}
    ha_attrappe.VERLAUF.daten = {}
    ha_attrappe.VERLAUF.aufrufe = []


def wp(
    hass: ha_attrappe.FakeHass,
    *,
    t: float | str | None = None,
    ziel: float | None = None,
    komfort: float | None = None,
    eco: float | None = None,
    heizt: str | None = None,
    sperre: str | None = None,
    rate: float | None = None,
) -> None:
    """Werte der Wärmepumpe setzen (nur die angegebenen)."""
    for eid, wert in (
        (TEMPERATUR, t),
        (ZIEL, ziel),
        (KOMFORT, komfort),
        (ECO, eco),
        (HEIZT, heizt),
        (SPERRE, sperre),
        (RATE, rate),
    ):
        if wert is not None:
            hass.zustand_aendern(eid, wert)


@pytest.fixture
def hass(tmp_path: Path) -> ha_attrappe.FakeHass:
    h = ha_attrappe.FakeHass(str(tmp_path))

    def sollwert(daten: dict[str, Any]) -> None:
        h.zustand_aendern(daten["entity_id"], float(daten["value"]))

    h.services.wirkungen[("number", "set_value")] = sollwert
    h.services.wirkungen[("input_number", "set_value")] = sollwert
    wp(h, t=44.5, ziel=45.0, komfort=45.0, eco=41.0, heizt="off", sperre="off", rate=0.0)
    vorher = ha_attrappe.UHR.utcnow() - timedelta(hours=2)
    for eid in (HEIZT, SPERRE):
        st = h.states.get(eid)
        st.last_changed = vorher
    h.zustand_aendern(ALEX, "home", {"friendly_name": "Alex", "device_trackers": ["device_tracker.handy_a"]})
    h.zustand_aendern(KIM, "not_home", {"friendly_name": "Kim", "device_trackers": ["device_tracker.tablet_kim"]})
    return h


def optionen(**extra: Any) -> dict[str, Any]:
    o: dict[str, Any] = {
        "temperatur": TEMPERATUR,
        "ziel": ZIEL,
        "komfort": KOMFORT,
        "eco": ECO,
        "heizt": HEIZT,
        "sperre": SPERRE,
        "aufheizrate": RATE,
        "personen": [
            {"person": ALEX, "name": "Alex", "notify": "mobile_app_handy_a"},
            {"person": KIM, "name": "Kim", "notify": "notify.mobile_app_handy_b"},
        ],
        "link": "/dashboard-energie/warmwasser",
        "nachheizen_unter": 5.0,
        "nachheizen_max": 52.0,
        "modell_a": 11.6,
        "modell_b": 0.12,
    }
    o.update(extra)
    return o


async def einrichten(hass: ha_attrappe.FakeHass, **extra: Any) -> ha_attrappe.ConfigEntry:
    from custom_components import warmwasser  # noqa: PLC0415

    if not hass.services.registriert:
        assert await warmwasser.async_setup(hass, {}) is True
    entry = ha_attrappe.ConfigEntry(hass, optionen(**extra))
    hass.config_entries.liste.append(entry)
    assert await warmwasser.async_setup_entry(hass, entry) is True
    entry.state = ha_attrappe.ConfigEntryState.LOADED
    await hass.ruhe()
    return entry


async def dienst(hass: ha_attrappe.FakeHass, dienstname: str, /, **daten: Any) -> Any:
    return await hass.services.async_call("warmwasser", dienstname, daten, blocking=True, return_response=True)


def zustand(hass: ha_attrappe.FakeHass, entity_id: str = "sensor.warmwasser_status") -> ha_attrappe.State:
    z = hass.states.get(entity_id)
    assert z is not None, entity_id
    return z


def sollwerte(hass: ha_attrappe.FakeHass) -> list[tuple[str, float]]:
    """Alle number.set_value-Aufrufe als (Entität, Wert)."""
    return [(d["entity_id"], float(d["value"])) for d in hass.services.gefiltert("number", "set_value")]
