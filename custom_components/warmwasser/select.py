"""„Bescheid geben“: Wunsch je Person (Aus / Duschen / Baden). Reicht es (schon), bekommt die Person eine Nachricht
aufs Handy und der Wunsch geht auf „Aus“; nach 4 Stunden endet ein unerfüllter Wunsch mit einer leisen Info.

Attribute: ``person``, ``seit`` und ``endet`` (bei offenem Wunsch)."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from homeassistant.components.select import SelectEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.util import dt as dt_util

from .const import AUS, BESCHEID_STUNDEN, WUENSCHE
from .entitaet import WarmwasserEntitaet
from .kern import WarmwasserKern


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback) -> None:
    kern: WarmwasserKern = entry.runtime_data
    async_add_entities([Wunsch(kern, entry, p) for p in kern.personen])


class Wunsch(WarmwasserEntitaet, SelectEntity):
    def __init__(self, kern: WarmwasserKern, entry: ConfigEntry, person: dict[str, str]) -> None:
        super().__init__(kern, entry, f"info_{person['schluessel']}", person["entity_id"], f"Info {person['name']}")
        self._person = person
        self._attr_options = list(WUENSCHE)

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self._person["entity_id"] = self.entity_id  # falls Home Assistant eine andere ID vergeben hat

    @property
    def icon(self) -> str:
        return {"Duschen": "mdi:shower-head", "Baden": "mdi:bathtub"}.get(self.current_option or "", "mdi:bell-outline")

    @property
    def current_option(self) -> str | None:
        return (self._kern.wuensche.get(self._person["schluessel"]) or {}).get("wunsch", AUS)

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        w = self._kern.wuensche.get(self._person["schluessel"]) or {}
        attribute: dict[str, Any] = {"person": self._person["person"]}
        if w.get("wunsch") not in (None, AUS) and w.get("seit"):
            attribute["seit"] = w["seit"]
            seit = dt_util.parse_datetime(str(w["seit"]))
            if seit is not None:
                attribute["endet"] = (seit + timedelta(hours=BESCHEID_STUNDEN)).isoformat()
        return attribute

    async def async_select_option(self, option: str) -> None:
        await self._kern.async_wunsch_setzen(self._person["schluessel"], option)
