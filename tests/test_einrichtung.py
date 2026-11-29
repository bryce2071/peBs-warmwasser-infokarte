"""Einrichtungsseiten, Optionen, Übersetzungen und Versionen."""

from __future__ import annotations

import json
from pathlib import Path
import re

from conftest import ALEX, ECO, HEIZT, KIM, KOMFORT, RATE, SPERRE, TEMPERATUR, ZIEL
import ha_attrappe

from custom_components.warmwasser import config_flow
from custom_components.warmwasser.const import STANDARD, VERSION

ORDNER = Path(__file__).resolve().parents[1] / "custom_components" / "warmwasser"
WP = {
    "temperatur": TEMPERATUR,
    "ziel": ZIEL,
    "komfort": KOMFORT,
    "eco": ECO,
    "heizt": HEIZT,
    "sperre": SPERRE,
    "aufheizrate": RATE,
}


def _felder(ergebnis: dict) -> list[str]:
    return [str(k) for k in ergebnis["data_schema"].schema]


async def test_einrichtung_mit_personen(hass: ha_attrappe.FakeHass) -> None:
    flow = config_flow.WarmwasserConfigFlow()
    flow.hass = hass
    schritt = await flow.async_step_user()
    assert schritt["step_id"] == "user"
    assert _felder(schritt) == list(WP)
    schritt = await flow.async_step_user(dict(WP))
    assert schritt["step_id"] == "personen"
    schritt = await flow.async_step_personen({"personen": [ALEX, KIM], "link": " /dashboard-energie/warmwasser "})
    assert schritt["step_id"] == "handys"
    assert _felder(schritt) == [ALEX, KIM]
    assert schritt["description_placeholders"] == {"personen": "Alex, Kim"}
    # Vorschlag aus dem Tracker der Person (device_tracker.handy_a → notify.mobile_app_handy_a)
    vorschlaege = {str(k): k.description for k in schritt["data_schema"].schema}
    assert vorschlaege[ALEX] == {"suggested_value": "mobile_app_handy_a"}
    assert vorschlaege[KIM] == {}
    optionen_auswahl = next(iter(schritt["data_schema"].schema.values())).konfig["options"]
    assert [o["value"] for o in optionen_auswahl] == ["mobile_app_handy_a", "mobile_app_handy_b"]
    ergebnis = await flow.async_step_handys({ALEX: "mobile_app_handy_a", KIM: "notify.mobile_app_handy_b"})
    assert ergebnis["type"] == "create_entry"
    assert ergebnis["title"] == "Warmwasser-Infokarte"
    assert ergebnis["options"] == {
        **STANDARD,
        **WP,
        "link": "/dashboard-energie/warmwasser",
        "personen": [
            {"person": ALEX, "name": "Alex", "notify": "mobile_app_handy_a"},
            {"person": KIM, "name": "Kim", "notify": "mobile_app_handy_b"},
        ],
    }


async def test_handy_vorschlag_vom_aktuellen_tracker(hass: ha_attrappe.FakeHass) -> None:
    hass.zustand_aendern(
        KIM,
        "home",
        {
            "friendly_name": "Kim",
            "source": "device_tracker.handy_b",
            "device_trackers": ["device_tracker.uhr_kim", "device_tracker.handy_b"],
        },
    )
    hass.services.vorhanden.add(("notify", "mobile_app_uhr_kim"))
    flow = config_flow.WarmwasserConfigFlow()
    flow.hass = hass
    await flow.async_step_user({"temperatur": TEMPERATUR})
    schritt = await flow.async_step_personen({"personen": [KIM]})
    vorschlaege = {str(k): k.description for k in schritt["data_schema"].schema}
    assert vorschlaege[KIM] == {"suggested_value": "mobile_app_handy_b"}


async def test_einrichtung_ohne_personen_und_nur_temperatur(hass: ha_attrappe.FakeHass) -> None:
    flow = config_flow.WarmwasserConfigFlow()
    flow.hass = hass
    schritt = await flow.async_step_user({"temperatur": TEMPERATUR})
    assert schritt["step_id"] == "personen"
    ergebnis = await flow.async_step_personen({})
    assert ergebnis["type"] == "create_entry"
    assert ergebnis["options"]["temperatur"] == TEMPERATUR
    assert ergebnis["options"]["komfort"] == ""
    assert ergebnis["options"]["personen"] == []


async def test_eco_nur_mit_komfort(hass: ha_attrappe.FakeHass) -> None:
    flow = config_flow.WarmwasserConfigFlow()
    flow.hass = hass
    schritt = await flow.async_step_user({"temperatur": TEMPERATUR, "eco": ECO})
    assert schritt["step_id"] == "user"
    assert schritt["errors"] == {"eco": "eco_ohne_komfort"}


async def test_optionen_mit_feinheiten(hass: ha_attrappe.FakeHass) -> None:
    entry = ha_attrappe.ConfigEntry(
        hass,
        {
            **STANDARD,
            **WP,
            "link": "",
            "personen": [{"person": ALEX, "name": "Alex", "notify": "mobile_app_handy_a"}],
        },
    )
    flow = config_flow.WarmwasserOptionsFlow()
    flow.hass = hass
    flow.config_entry = entry
    schritt = await flow.async_step_init()
    assert schritt["step_id"] == "init"
    vorschlaege = {str(k): k.description for k in schritt["data_schema"].schema}
    assert vorschlaege["temperatur"] == {"suggested_value": TEMPERATUR}
    schritt = await flow.async_step_init(dict(WP))
    assert schritt["step_id"] == "personen"
    vorschlaege = {str(k): k.description for k in schritt["data_schema"].schema}
    assert vorschlaege["personen"] == {"suggested_value": [ALEX]}
    schritt = await flow.async_step_personen({"personen": [ALEX, KIM]})
    assert schritt["step_id"] == "handys"
    vorschlaege = {str(k): k.description for k in schritt["data_schema"].schema}
    assert vorschlaege[ALEX] == {"suggested_value": "mobile_app_handy_a"}  # bisheriger Eintrag
    schritt = await flow.async_step_handys({ALEX: "mobile_app_handy_a", KIM: "mobile_app_handy_b"})
    assert schritt["step_id"] == "feinheiten"
    vorgaben = {str(k): k.default for k in schritt["data_schema"].schema}
    assert vorgaben == STANDARD
    ergebnis = await flow.async_step_feinheiten({**STANDARD, "nachheizen_max": 55})
    assert ergebnis["type"] == "create_entry"
    assert ergebnis["data"]["nachheizen_max"] == 55.0
    assert [p["person"] for p in ergebnis["data"]["personen"]] == [ALEX, KIM]
    assert ergebnis["data"]["temperatur"] == TEMPERATUR


async def test_optionen_personen_entfernen(hass: ha_attrappe.FakeHass) -> None:
    entry = ha_attrappe.ConfigEntry(hass, {**STANDARD, **WP, "personen": [{"person": ALEX, "notify": "x"}]})
    flow = config_flow.WarmwasserOptionsFlow()
    flow.hass = hass
    flow.config_entry = entry
    await flow.async_step_init(dict(WP))
    schritt = await flow.async_step_personen({"personen": []})
    assert schritt["step_id"] == "feinheiten"
    ergebnis = await flow.async_step_feinheiten(dict(STANDARD))
    assert ergebnis["data"]["personen"] == []


def test_uebersetzungen_vollstaendig() -> None:
    for sprache in ("de", "en"):
        t = json.loads((ORDNER / "translations" / f"{sprache}.json").read_text(encoding="utf-8"))
        for bereich, schritte in (
            ("config", ("user", "personen", "handys")),
            ("options", ("init", "personen", "handys", "feinheiten")),
        ):
            for s in schritte:
                assert t[bereich]["step"][s]["title"], (sprache, bereich, s)
        for feld in WP:
            assert feld in t["config"]["step"]["user"]["data"], (sprache, feld)
            assert feld in t["options"]["step"]["init"]["data_description"], (sprache, feld)
        for feld in STANDARD:
            assert feld in t["options"]["step"]["feinheiten"]["data"], (sprache, feld)
        assert "{personen}" in t["config"]["step"]["handys"]["description"]
        assert set(t["services"]) == {"nachheizen", "nachheizen_beenden"}
        assert t["config"]["error"]["eco_ohne_komfort"]


def test_dienste_beschrieben() -> None:
    text = (ORDNER / "services.yaml").read_text(encoding="utf-8")
    assert re.findall(r"^(\w+):", text, re.MULTILINE) == ["nachheizen", "nachheizen_beenden"]


def test_versionen_gleich() -> None:
    manifest = json.loads((ORDNER / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["version"] == VERSION
    for datei, konstante in (("warmwasser-karte.js", "VERSION"), ("warmwasser-fortschritt.js", "VERSION")):
        inhalt = (ORDNER / "frontend" / datei).read_text(encoding="utf-8")
        assert re.search(rf"const {konstante} = '([\d.]+)';", inhalt).group(1) == VERSION, datei
