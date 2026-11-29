"""Warmwasser-Infokarte – reicht der Speicher der Wärmepumpe zum Duschen oder Baden, und wann wieder?

Aufbau
- Einrichtung: Speichertemperatur der Wärmepumpe (Pflicht), optional aktuelles Ziel, Sollwerte Komfort/Eco (für
  „Nachheizen“), „Boiler heizt“, Sperrzeit des Netzbetreibers, Aufheizrate; Personen mit Handy für „Bescheid geben“.
- ``sensor.warmwasser_status`` (Baden / Duschen / Zu kalt, Prognose und Szenarien als Attribute),
  ``binary_sensor.warmwasser_nachheizen``, Einstellungen als ``number.warmwasser_*``, je Person
  ``select.warmwasser_info_<name>``.
- Dienste ``warmwasser.nachheizen`` (ziel) und ``warmwasser.nachheizen_beenden`` (abbrechen).
- Karten ``custom:warmwasser-karte`` und ``custom:warmwasser-fortschritt`` (werden automatisch geladen).
"""

from __future__ import annotations

from pathlib import Path

import voluptuous as vol

from homeassistant.components import frontend
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry, ConfigEntryState
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant, ServiceCall, ServiceResponse, SupportsResponse
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.typing import ConfigType

from .const import DIENST_BEENDEN, DIENST_NACHHEIZEN, DOMAIN, KARTEN, NAME, STATIC_URL, VERSION
from .kern import WarmwasserKern

PLATFORMS = [Platform.SENSOR, Platform.BINARY_SENSOR, Platform.NUMBER, Platform.SELECT]
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)
_DIENST_SCHEMA = vol.Schema({}, extra=vol.ALLOW_EXTRA)

type WarmwasserConfigEntry = ConfigEntry[WarmwasserKern]


def _karten_urls() -> list[str]:
    return [f"{STATIC_URL}/{datei}?v={VERSION}" for datei in KARTEN]


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Dienste einmalig anmelden (sie greifen auf den geladenen Eintrag zu)."""

    async def _ausfuehren(call: ServiceCall) -> ServiceResponse:
        kern: WarmwasserKern | None = None
        for eintrag in hass.config_entries.async_entries(DOMAIN):
            if eintrag.state is ConfigEntryState.LOADED:
                kern = eintrag.runtime_data
        if kern is None:
            raise ServiceValidationError(f"{NAME} ist nicht eingerichtet oder noch nicht geladen.")
        return await kern.async_dienst(call.service, dict(call.data))

    for name in (DIENST_NACHHEIZEN, DIENST_BEENDEN):
        hass.services.async_register(
            DOMAIN, name, _ausfuehren, schema=_DIENST_SCHEMA, supports_response=SupportsResponse.OPTIONAL
        )
    return True


async def async_setup_entry(hass: HomeAssistant, entry: WarmwasserConfigEntry) -> bool:
    kern = WarmwasserKern(hass, entry)
    entry.runtime_data = kern
    entry.async_on_unload(kern.async_stop)
    await kern.async_start()
    entry.async_on_unload(lambda: _frontend_abmelden(hass))
    await _frontend_anmelden(hass)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    entry.async_on_unload(entry.add_update_listener(_optionen_geaendert))
    return True


async def async_unload_entry(hass: HomeAssistant, entry: WarmwasserConfigEntry) -> bool:
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)


async def _optionen_geaendert(hass: HomeAssistant, entry: WarmwasserConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


async def _frontend_anmelden(hass: HomeAssistant) -> None:
    """Karten ausliefern und auf allen Dashboards laden (keine Dashboard-Ressource nötig)."""
    merker = hass.data.setdefault(DOMAIN, {})
    if not merker.get("statisch"):
        await hass.http.async_register_static_paths(
            [StaticPathConfig(STATIC_URL, str(Path(__file__).parent / "frontend"), True)]
        )
        merker["statisch"] = True
    if not merker.get("karten"):
        for url in _karten_urls():
            frontend.add_extra_js_url(hass, url)
        merker["karten"] = True


def _frontend_abmelden(hass: HomeAssistant) -> None:
    merker = hass.data.setdefault(DOMAIN, {})
    if merker.pop("karten", False):
        for url in _karten_urls():
            frontend.remove_extra_js_url(hass, url)
