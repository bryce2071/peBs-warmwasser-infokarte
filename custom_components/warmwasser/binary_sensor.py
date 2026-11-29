"""``binary_sensor.warmwasser_nachheizen``: an, solange „Nachheizen“ läuft (die normalen Sollwerte sind gemerkt).

Attribute während des Laufs: ``ziel`` (bis zu dieser Speichertemperatur), ``seit``, ``spaetestens`` (dann hört die
Integration spätestens auf zu warten), ``komfort_gemerkt``, ``eco_gemerkt``.
"""

from __future__ import annotations

from typing import Any

from homeassistant.components.binary_sensor import BinarySensorDeviceClass, BinarySensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import NACHHEIZEN
from .entitaet import WarmwasserEntitaet
from .kern import WarmwasserKern


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback) -> None:
    async_add_entities([NachheizenSensor(entry.runtime_data, entry)])


class NachheizenSensor(WarmwasserEntitaet, BinarySensorEntity):
    _attr_device_class = BinarySensorDeviceClass.HEAT
    _attr_icon = "mdi:fire"

    def __init__(self, kern: WarmwasserKern, entry: ConfigEntry) -> None:
        super().__init__(kern, entry, "nachheizen", NACHHEIZEN, "Nachheizen")

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self._kern.entitaet_ids["nachheizen"] = self.entity_id

    @property
    def is_on(self) -> bool:
        return bool(self._kern.nh.get("laeuft"))

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        nh = self._kern.nh
        if not nh.get("laeuft"):
            return {}
        return {k: nh.get(k) for k in ("ziel", "seit", "spaetestens", "komfort_gemerkt", "eco_gemerkt")}
