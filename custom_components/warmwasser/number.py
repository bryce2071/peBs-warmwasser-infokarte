"""Einstellbare Werte: Schwellen „Duschen ab“ / „Baden ab“ und die Annahmen für „Reicht der Speicher für …“
(Speicher, Liter pro Dusche, Liter pro Bad). Gespeichert im Kern (.storage), bleiben bei Neustarts erhalten."""

from __future__ import annotations

from homeassistant.components.number import NumberEntity, NumberMode
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import ZAHLEN
from .entitaet import WarmwasserEntitaet
from .kern import WarmwasserKern


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback) -> None:
    kern: WarmwasserKern = entry.runtime_data
    async_add_entities([Einstellung(kern, entry, k) for k in ZAHLEN])


class Einstellung(WarmwasserEntitaet, NumberEntity):
    _attr_mode = NumberMode.BOX
    _attr_entity_category = EntityCategory.CONFIG

    def __init__(self, kern: WarmwasserKern, entry: ConfigEntry, schluessel: str) -> None:
        eid, name, _standard, minimum, maximum, schritt, einheit, symbol = ZAHLEN[schluessel]
        super().__init__(kern, entry, schluessel, eid, name)
        self._schluessel = schluessel
        self._attr_native_min_value = minimum
        self._attr_native_max_value = maximum
        self._attr_native_step = schritt
        self._attr_native_unit_of_measurement = einheit
        self._attr_icon = symbol

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self._kern.entitaet_ids[self._schluessel] = self.entity_id

    @property
    def native_value(self) -> float:
        return self._kern.werte[self._schluessel]

    async def async_set_native_value(self, value: float) -> None:
        await self._kern.async_wert_setzen(self._schluessel, value)
