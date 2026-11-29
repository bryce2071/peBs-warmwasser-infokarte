"""``sensor.warmwasser_status``: Baden / Duschen / Zu kalt mit Prognose, Szenarien und Nachheiz-Angaben als Attribute.

Attribute wie die frühere YAML-Fassung: ``duschen_|baden_`` + ``minuten``, ``um``, ``grund`` (bereit, heizt, startet,
wartet, komfort, nachheizen, zuviel, gesperrt), ``text``, ``nachheizen_minuten``; ``temperatur``, ``duschen_ab``,
``baden_ab``, ``wp_ziel``, ``wp_modus``, ``wp_heizt``, ``aktiv_seit``, ``nachheizen_unter``, ``aufheizrate``,
``korrektur``, ``szenarien``, ``wochenende``, ``speicher_liter``, ``liter_dusche``, ``liter_bad``, ``nachheizen``,
``nachheizen_ziel``, ``nachheizen_minuten``, ``nachheizen_max``, ``komfort_normal``. Dazu für die Karten:
``entitaeten``, ``quellen``, ``personen``, ``bescheid_stunden``.
"""

from __future__ import annotations

from typing import Any

from homeassistant.components.sensor import SensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.restore_state import RestoreEntity

from .const import STATUS
from .entitaet import WarmwasserEntitaet
from .kern import WarmwasserKern


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback) -> None:
    async_add_entities([StatusSensor(entry.runtime_data, entry)])


class StatusSensor(WarmwasserEntitaet, RestoreEntity, SensorEntity):
    """Reicht es zum Duschen / Baden – und wann wieder?"""

    _unrecorded_attributes = frozenset({"szenarien", "entitaeten", "quellen", "personen", "bescheid_stunden"})

    def __init__(self, kern: WarmwasserKern, entry: ConfigEntry) -> None:
        super().__init__(kern, entry, "status", STATUS, "Status")

    @property
    def available(self) -> bool:
        return self._kern.verfuegbar

    @property
    def native_value(self) -> str | None:
        return self._kern.zustand

    @property
    def icon(self) -> str:
        return self._kern.icon

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return self._kern.status_attribute()
