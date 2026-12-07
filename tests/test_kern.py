"""Ablauf: Status, Einstellungen, Nachheizen mit Absicherung, „Bescheid geben“, Entladen."""

from __future__ import annotations

from datetime import timedelta

from conftest import (
    ALEX,
    ECO,
    HEIZT,
    KIM,
    KOMFORT,
    RATE,
    SPERRE,
    TEMPERATUR,
    ZIEL,
    dienst,
    einrichten,
    sollwerte,
    wp,
    zustand,
)
import ha_attrappe
import pytest

from custom_components.warmwasser.const import VERSION

NACHHEIZEN = "binary_sensor.warmwasser_nachheizen"
SPEICHER = "warmwasser.eintrag1"


def logbuch(hass: ha_attrappe.FakeHass) -> list[str]:
    return [d["message"] for d in hass.services.gefiltert("logbook", "log")]


def nachrichten(hass: ha_attrappe.FakeHass) -> list[tuple[str, dict]]:
    return [(srv, d) for (dom, srv, d) in hass.services.aufrufe if dom == "notify"]


async def test_einrichten_entitaeten_und_karten(hass: ha_attrappe.FakeHass) -> None:
    await einrichten(hass)
    st = zustand(hass)
    assert st.state == "Baden"
    assert st.attributes["icon"] == "mdi:bathtub"
    a = st.attributes
    assert a["temperatur"] == 44.5
    assert a["entitaeten"] == {
        "duschen_ab": "number.warmwasser_duschen_ab",
        "baden_ab": "number.warmwasser_baden_ab",
        "speicher_liter": "number.warmwasser_speicher_liter",
        "liter_dusche": "number.warmwasser_liter_pro_dusche",
        "liter_bad": "number.warmwasser_liter_pro_bad",
        "nachheizen": NACHHEIZEN,
    }
    assert a["quellen"] == {"temperatur": TEMPERATUR, "ziel": ZIEL, "heizt": HEIZT, "sperre": SPERRE}
    assert a["personen"] == [
        {"name": "Alex", "entity": "select.warmwasser_info_alex", "person": ALEX},
        {"name": "Kim", "entity": "select.warmwasser_info_kim", "person": KIM},
    ]
    assert a["bescheid_stunden"] == 4
    assert zustand(hass, "number.warmwasser_duschen_ab").state == "38.0"
    assert zustand(hass, "number.warmwasser_liter_pro_bad").state == "150.0"
    assert zustand(hass, "select.warmwasser_info_alex").state == "Aus"
    assert zustand(hass, "select.warmwasser_info_kim").attributes == {"person": KIM, "icon": "mdi:bell-outline"}
    assert zustand(hass, NACHHEIZEN).state == "off"
    assert hass.extra_js == [
        f"/warmwasser_dateien/warmwasser-karte.js?v={VERSION}",
        f"/warmwasser_dateien/warmwasser-fortschritt.js?v={VERSION}",
    ]
    assert hass.http.pfade[0].url_path == "/warmwasser_dateien"
    assert hass.http.pfade[0].path.endswith("custom_components/warmwasser/frontend")


async def test_status_folgt_quellen_einstellungen_und_minute(hass: ha_attrappe.FakeHass) -> None:
    await einrichten(hass)
    wp(hass, t=41.8)
    assert zustand(hass).state == "Baden"  # Hysterese 0,3 K
    wp(hass, t=41.6)
    assert zustand(hass).state == "Duschen"
    await hass.entitaeten["number.warmwasser_baden_ab"].async_set_native_value(41.5)
    assert zustand(hass).state == "Baden"
    assert zustand(hass, "number.warmwasser_baden_ab").state == "41.5"
    assert hass.gespeichert[SPEICHER]["werte"]["baden_ab"] == 41.5
    # Uhrzeiten in den Texten jede Minute neu
    wp(hass, t=36.0, heizt="on")
    vorher = zustand(hass).attributes["duschen_text"]
    await hass.zeit_vergeht(minutes=10)
    assert zustand(hass).attributes["duschen_text"] != vorher
    assert zustand(hass).attributes["duschen_grund"] == "heizt"


async def test_einstellungen_bleiben_nach_neustart(hass: ha_attrappe.FakeHass) -> None:
    entry = await einrichten(hass)
    await hass.entitaeten["number.warmwasser_speicher_liter"].async_set_native_value(500)
    await entry.entladen()
    await einrichten(hass)
    assert zustand(hass, "number.warmwasser_speicher_liter").state == "500.0"
    assert zustand(hass).attributes["szenarien"][2]["noetig"] == 42.0


async def test_uebernimmt_den_letzten_status_der_yaml_fassung(hass: ha_attrappe.FakeHass) -> None:
    alt = ha_attrappe.State(
        "sensor.warmwasser_status",
        "Baden",
        {"friendly_name": "Warmwasser Status", "wp_heizt": True, "aktiv_seit": "2026-11-24T08:40:00+01:00"},
    )
    ha_attrappe.RestoreDaten.last_states = {"sensor.warmwasser_status": ha_attrappe.StoredState(alt)}
    wp(hass, t=41.8, heizt="on")
    await einrichten(hass)
    st = zustand(hass)
    assert st.state == "Baden"  # Hysterese über den alten Status
    assert st.attributes["aktiv_seit"] == "2026-11-24T08:40:00+01:00"
    assert "friendly_name" not in st.attributes


async def test_ohne_temperatur_nicht_verfuegbar(hass: ha_attrappe.FakeHass) -> None:
    await einrichten(hass)
    wp(hass, t="unavailable")
    assert zustand(hass).state == "unavailable"
    wp(hass, t=41.8)
    assert zustand(hass).state == "Duschen"  # Hysterese-Gedächtnis ist wie früher weg


async def test_eigene_aufheizrate_ohne_sensor(hass: ha_attrappe.FakeHass) -> None:
    jetzt = ha_attrappe.UHR.utcnow()
    ha_attrappe.VERLAUF.daten[TEMPERATUR] = [
        ha_attrappe.State(TEMPERATUR, "40.0", {}, jetzt - timedelta(minutes=20)),
        ha_attrappe.State(TEMPERATUR, "41.0", {}, jetzt - timedelta(minutes=10)),
        ha_attrappe.State(TEMPERATUR, "42.0", {}, jetzt - timedelta(minutes=1)),
    ]
    wp(hass, t=42.0)
    await einrichten(hass, aufheizrate="")
    assert zustand(hass).attributes["aufheizrate"] == 8.0  # 2 K in 15 min
    assert ha_attrappe.VERLAUF.aufrufe[0]["eids"] == [TEMPERATUR]


# ------------------------------------------------------------------ Nachheizen


async def test_nachheizen_bis_zum_ziel(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=39.0)
    await einrichten(hass)
    antwort = await dienst(hass, "nachheizen", ziel=48)
    assert antwort == {"gestartet": True, "ziel": 48.0, "sollwert": 48.0}
    assert sollwerte(hass) == [(KOMFORT, 48.0), (ECO, 48.0)]
    nh = zustand(hass, NACHHEIZEN)
    assert nh.state == "on"
    assert nh.attributes["ziel"] == 48.0
    assert nh.attributes["komfort_gemerkt"] == 45.0
    assert nh.attributes["eco_gemerkt"] == 41.0
    a = zustand(hass).attributes
    assert a["nachheizen"] is True
    assert a["wp_modus"] == "Nachheizen"
    assert a["komfort_normal"] == 45.0
    assert hass.gespeichert[SPEICHER]["nachheizen"]["laeuft"] is True
    await hass.zeit_vergeht(minutes=3)
    wp(hass, heizt="on")
    await hass.zeit_vergeht(minutes=40)
    wp(hass, t=48.3)
    await hass.ruhe()
    assert zustand(hass, NACHHEIZEN).state == "on"  # erst über Ziel + 0,4 K
    wp(hass, t=48.5)
    await hass.ruhe()
    assert sollwerte(hass)[-2:] == [(KOMFORT, 45.0), (ECO, 41.0)]
    assert zustand(hass, NACHHEIZEN).state == "off"
    assert zustand(hass, NACHHEIZEN).attributes == {"icon": "mdi:fire"}
    assert hass.gespeichert[SPEICHER]["nachheizen"]["laeuft"] is False
    assert zustand(hass).attributes["nachheizen"] is False


async def test_nachheizen_schon_warm_genug(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=44.8)
    await einrichten(hass)
    antwort = await dienst(hass, "nachheizen")
    assert antwort == {"gestartet": False, "ziel": 45.0, "meldung": "Der Speicher ist schon warm genug."}
    assert sollwerte(hass) == []
    assert zustand(hass, NACHHEIZEN).state == "off"


async def test_nachheizen_wp_faengt_nicht_an(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=39.0)
    await einrichten(hass)
    await dienst(hass, "nachheizen", ziel=50)
    assert sollwerte(hass) == [(KOMFORT, 50.0), (ECO, 50.0)]
    await hass.zeit_vergeht(minutes=19)
    assert zustand(hass, NACHHEIZEN).state == "on"
    await hass.zeit_vergeht(minutes=2)
    assert zustand(hass, NACHHEIZEN).state == "off"
    assert sollwerte(hass)[-2:] == [(KOMFORT, 45.0), (ECO, 41.0)]
    assert logbuch(hass) == ["Nachheizen abgebrochen: die Wärmepumpe hat nicht angefangen. Sollwerte zurückgestellt."]


async def test_nachheizen_waehrend_sperrzeit_wartet_laenger(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=39.0, sperre="on")
    await einrichten(hass)
    await dienst(hass, "nachheizen", ziel=50)
    await hass.zeit_vergeht(hours=2)
    assert zustand(hass, NACHHEIZEN).state == "on"
    wp(hass, sperre="off", heizt="on")
    await hass.zeit_vergeht(minutes=30)
    assert zustand(hass, NACHHEIZEN).state == "on"
    spaetestens = zustand(hass, NACHHEIZEN).attributes["spaetestens"]
    assert spaetestens == (ha_attrappe.UHR.now() - timedelta(minutes=30) + timedelta(hours=4)).isoformat()


async def test_nachheizen_wp_hoert_auf(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=39.0, heizt="on")
    await einrichten(hass)
    await dienst(hass, "nachheizen", ziel=50)
    await hass.zeit_vergeht(minutes=30)
    wp(hass, heizt="off")  # Abtauen …
    await hass.zeit_vergeht(minutes=5)
    wp(hass, heizt="on")  # … und weiter
    await hass.zeit_vergeht(minutes=30)
    assert zustand(hass, NACHHEIZEN).state == "on"
    wp(hass, heizt="off")
    await hass.zeit_vergeht(minutes=14)
    assert zustand(hass, NACHHEIZEN).state == "on"
    await hass.zeit_vergeht(minutes=2)
    assert zustand(hass, NACHHEIZEN).state == "off"
    assert sollwerte(hass)[-2:] == [(KOMFORT, 45.0), (ECO, 41.0)]


async def test_nachheizen_hoechstens_vier_stunden(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=39.0, heizt="on")
    await einrichten(hass)
    await dienst(hass, "nachheizen", ziel=55)
    await hass.zeit_vergeht(hours=3, minutes=59)
    assert zustand(hass, NACHHEIZEN).state == "on"
    await hass.zeit_vergeht(minutes=2)
    assert zustand(hass, NACHHEIZEN).state == "off"


async def test_neuer_aufruf_ersetzt_den_laufenden(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=39.0, heizt="on")
    await einrichten(hass)
    await dienst(hass, "nachheizen", ziel=48)
    await hass.zeit_vergeht(minutes=10)
    await dienst(hass, "nachheizen", ziel=60)
    assert sollwerte(hass) == [(KOMFORT, 48.0), (ECO, 48.0), (KOMFORT, 60.0), (ECO, 60.0)]
    nh = zustand(hass, NACHHEIZEN).attributes
    assert (nh["ziel"], nh["komfort_gemerkt"], nh["eco_gemerkt"]) == (60.0, 45.0, 41.0)  # normale Werte bleiben
    wp(hass, t=48.6)
    await hass.ruhe()
    assert zustand(hass, NACHHEIZEN).state == "on"  # der erste Lauf (48 °C) ist ersetzt
    antwort = await dienst(hass, "nachheizen_beenden", abbrechen=True)
    assert antwort == {"beendet": True}
    assert sollwerte(hass)[-2:] == [(KOMFORT, 45.0), (ECO, 41.0)]
    assert zustand(hass, NACHHEIZEN).state == "off"
    wp(hass, t=61.0)
    await hass.zeit_vergeht(hours=5)
    assert len(sollwerte(hass)) == 6  # nichts mehr passiert


async def test_beenden_ohne_lauf_tut_nichts(hass: ha_attrappe.FakeHass) -> None:
    await einrichten(hass)
    assert await dienst(hass, "nachheizen_beenden", abbrechen="true") == {"beendet": False}
    assert sollwerte(hass) == []


async def test_absicherung_nach_neustart(hass: ha_attrappe.FakeHass) -> None:
    hass.gespeichert[SPEICHER] = {
        "nachheizen": {"laeuft": True, "ziel": 60, "komfort_gemerkt": 45.0, "eco_gemerkt": 41.0, "seit": None}
    }
    wp(hass, komfort=60.0, eco="unavailable")
    await einrichten(hass)
    assert zustand(hass, NACHHEIZEN).state == "on"
    await hass.zeit_vergeht(seconds=20)
    assert sollwerte(hass) == []  # Eco fehlt noch
    await hass.zeit_vergeht(minutes=3)
    wp(hass, eco=60.0)
    await hass.zeit_vergeht(seconds=1)
    assert sollwerte(hass) == [(KOMFORT, 45.0), (ECO, 41.0)]
    assert zustand(hass, NACHHEIZEN).state == "off"
    assert logbuch(hass) == ["Nachheizen abgesichert: normale Sollwerte wieder eingestellt."]


async def test_zuruecksetzen_wird_wiederholt(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=39.0)
    await einrichten(hass)
    hass.services.fehler[("number", "set_value")] = ha_attrappe.HomeAssistantError("WP antwortet nicht")
    with pytest.raises(ha_attrappe.HomeAssistantError):
        await dienst(hass, "nachheizen", ziel=48)
    assert zustand(hass, NACHHEIZEN).state == "on"  # Zurückstellen ging auch nicht
    del hass.services.fehler[("number", "set_value")]
    await hass.zeit_vergeht(minutes=6)
    assert zustand(hass, NACHHEIZEN).state == "off"
    assert sollwerte(hass)[-2:] == [(KOMFORT, 45.0), (ECO, 41.0)]


async def test_dienst_pruefungen(hass: ha_attrappe.FakeHass) -> None:
    await einrichten(hass, komfort="", eco="")
    with pytest.raises(ha_attrappe.ServiceValidationError):
        await dienst(hass, "nachheizen")


async def test_dienst_ziel_ausserhalb(hass: ha_attrappe.FakeHass) -> None:
    await einrichten(hass)
    with pytest.raises(ha_attrappe.ServiceValidationError):
        await dienst(hass, "nachheizen", ziel=70)
    wp(hass, komfort="unavailable")
    with pytest.raises(ha_attrappe.HomeAssistantError):
        await dienst(hass, "nachheizen", ziel=50)


async def test_input_number_als_sollwert(hass: ha_attrappe.FakeHass) -> None:
    hass.zustand_aendern("input_number.ww_soll", 45.0)
    wp(hass, t=39.0)
    await einrichten(hass, komfort="input_number.ww_soll", eco="")
    await dienst(hass, "nachheizen", ziel=48)
    assert hass.services.gefiltert("input_number", "set_value") == [
        {"entity_id": "input_number.ww_soll", "value": 48.0}
    ]
    await dienst(hass, "nachheizen_beenden", abbrechen=True)
    assert hass.services.gefiltert("input_number", "set_value")[-1] == {
        "entity_id": "input_number.ww_soll",
        "value": 45.0,
    }


# ------------------------------------------------------------------ Bescheid geben


async def test_bescheid_sobald_es_reicht(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=36.0)
    await einrichten(hass)
    await hass.entitaeten["select.warmwasser_info_alex"].async_select_option("Duschen")
    sel = zustand(hass, "select.warmwasser_info_alex")
    assert sel.state == "Duschen"
    assert sel.attributes["seit"] == ha_attrappe.UHR.now().isoformat()
    assert sel.attributes["endet"] == (ha_attrappe.UHR.now() + timedelta(hours=4)).isoformat()
    assert nachrichten(hass) == []
    await hass.zeit_vergeht(minutes=30)
    wp(hass, t=38.2)
    await hass.ruhe()
    assert zustand(hass).state == "Duschen"
    [(srv, daten)] = nachrichten(hass)
    assert srv == "mobile_app_handy_a"
    assert daten["title"] == "🚿 Warmwasser reicht zum Duschen"
    assert daten["message"] == "Der Speicher hat jetzt 38,2 °C – du kannst loslegen!"
    assert daten["data"]["clickAction"] == "/dashboard-energie/warmwasser"
    assert zustand(hass, "select.warmwasser_info_alex").state == "Aus"
    assert hass.gespeichert[SPEICHER]["wuensche"]["alex"] == {"wunsch": "Aus", "seit": None}


async def test_baden_wunsch_wartet_auf_baden(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=39.0)
    await einrichten(hass)
    await hass.entitaeten["select.warmwasser_info_kim"].async_select_option("Baden")
    wp(hass, t=40.0)
    await hass.ruhe()
    assert nachrichten(hass) == []
    wp(hass, t=42.0)
    await hass.ruhe()
    [(srv, daten)] = nachrichten(hass)
    assert srv == "mobile_app_handy_b"  # „notify.“ vorne wird ignoriert
    assert daten["title"] == "🛁 Warmwasser reicht zum Baden"


async def test_bescheid_sofort_wenn_es_schon_reicht(hass: ha_attrappe.FakeHass) -> None:
    await einrichten(hass)
    await hass.entitaeten["select.warmwasser_info_kim"].async_select_option("Duschen")
    [(srv, daten)] = nachrichten(hass)
    assert srv == "mobile_app_handy_b"
    assert daten["message"] == "Der Speicher hat jetzt 44,5 °C – das reicht sogar zum Baden. Du kannst loslegen!"
    assert zustand(hass, "select.warmwasser_info_kim").state == "Aus"


async def test_wunsch_endet_nach_vier_stunden(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=35.0)
    await einrichten(hass)
    await hass.entitaeten["select.warmwasser_info_alex"].async_select_option("Baden")
    await hass.zeit_vergeht(hours=3, minutes=59)
    assert zustand(hass, "select.warmwasser_info_alex").state == "Baden"
    await hass.zeit_vergeht(minutes=2)
    [(srv, daten)] = nachrichten(hass)
    assert srv == "mobile_app_handy_a"
    assert daten["title"] == "Warmwasser-Erinnerung beendet"
    assert daten["data"]["importance"] == "low"
    assert zustand(hass, "select.warmwasser_info_alex").state == "Aus"


async def test_wunsch_uebersteht_neustart(hass: ha_attrappe.FakeHass) -> None:
    seit = (ha_attrappe.UHR.now() - timedelta(hours=3)).isoformat()
    hass.gespeichert[SPEICHER] = {"wuensche": {"alex": {"wunsch": "Duschen", "seit": seit}}}
    wp(hass, t=35.0)
    await einrichten(hass)
    assert zustand(hass, "select.warmwasser_info_alex").state == "Duschen"
    assert nachrichten(hass) == []  # beim Start keine Nachricht, auch wenn es schon reicht
    await hass.zeit_vergeht(minutes=61)
    assert [d["title"] for _, d in nachrichten(hass)] == ["Warmwasser-Erinnerung beendet"]


async def test_wunsch_loeschen(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=35.0)
    await einrichten(hass)
    await hass.entitaeten["select.warmwasser_info_alex"].async_select_option("Duschen")
    await hass.entitaeten["select.warmwasser_info_alex"].async_select_option("Aus")
    await hass.zeit_vergeht(hours=5)
    assert nachrichten(hass) == []


async def test_ohne_handy_keine_nachricht(hass: ha_attrappe.FakeHass) -> None:
    await einrichten(hass, personen=[{"person": ALEX, "name": "Alex", "notify": ""}])
    await hass.entitaeten["select.warmwasser_info_alex"].async_select_option("Duschen")
    assert nachrichten(hass) == []
    assert zustand(hass, "select.warmwasser_info_alex").state == "Aus"


# ------------------------------------------------------------------ Entladen


async def test_entladen(hass: ha_attrappe.FakeHass) -> None:
    wp(hass, t=39.0, heizt="on")
    entry = await einrichten(hass)
    await dienst(hass, "nachheizen", ziel=50)
    await entry.entladen()
    assert hass.extra_js == []
    assert hass.jede_minute == []
    assert all(not v for k, v in hass.beobachter.items() if k in (TEMPERATUR, HEIZT, RATE))
    # das Nachheizen gilt weiter als laufend – beim nächsten Start kommen die normalen Sollwerte zurück
    assert hass.gespeichert[SPEICHER]["nachheizen"]["laeuft"] is True
