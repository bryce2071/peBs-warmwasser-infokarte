"""Attrappen der benötigten Home-Assistant-Schnittstellen für Tests ohne Home Assistant.

Nachgebildet ist nur, was die Integration nutzt – so lassen sich Status, Nachheizen, Absicherung, „Bescheid geben“
und die Einrichtungsseiten durchspielen. Ob die echte Home-Assistant-API genau so aussieht, prüfen diese Tests nicht.
Die Uhr steuern die Tests (``hass.zeit_vergeht``): geplante Aufrufe und der Minutentakt laufen dann in der richtigen
Reihenfolge ab.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
import copy
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from enum import Enum, StrEnum
import inspect
import itertools
import os
import re
import sys
import types
from typing import Any
from zoneinfo import ZoneInfo

ZEITZONE = ZoneInfo("Europe/Berlin")


class Uhr:
    """Von den Tests gesteuerte Uhr."""

    def __init__(self) -> None:
        self.jetzt = datetime(2026, 11, 23, 9, 0, tzinfo=ZEITZONE)

    def utcnow(self) -> datetime:
        return self.jetzt.astimezone(UTC)

    def now(self) -> datetime:
        return self.jetzt.astimezone(ZEITZONE)

    def stellen(self, wert: datetime) -> None:
        self.jetzt = wert


UHR = Uhr()


def _modul(name: str, **inhalt: Any) -> types.ModuleType:
    modul = sys.modules.get(name) or types.ModuleType(name)
    for schluessel, wert in inhalt.items():
        setattr(modul, schluessel, wert)
    sys.modules[name] = modul
    if "." in name:
        eltern, _, kurz = name.rpartition(".")
        setattr(_modul(eltern), kurz, modul)
    else:
        modul.__path__ = []  # type: ignore[attr-defined]
    return modul


# ---------------------------------------------------------------- voluptuous


class Invalid(Exception):
    pass


class Marker:
    def __init__(self, schema: str, default: Any = None, description: Any = None) -> None:
        self.schema = schema
        self.default = default
        self.description = description

    def __hash__(self) -> int:
        return hash(self.schema)

    def __eq__(self, anderes: object) -> bool:
        return str(anderes) == self.schema if not isinstance(anderes, Marker) else anderes.schema == self.schema

    def __str__(self) -> str:
        return self.schema


class Required(Marker):
    pass


class Optional(Marker):
    pass


class Schema:
    def __init__(self, schema: dict[Any, Any], extra: Any = None) -> None:
        self.schema = schema
        self.extra = extra

    def __call__(self, daten: Any) -> Any:
        return daten


# ---------------------------------------------------------------- core


def callback(funktion: Callable[..., Any]) -> Callable[..., Any]:
    return funktion


class SupportsResponse(StrEnum):
    NONE = "none"
    OPTIONAL = "optional"
    ONLY = "only"


class HomeAssistantError(Exception):
    pass


class ServiceValidationError(HomeAssistantError):
    pass


class ConfigEntryNotReady(HomeAssistantError):
    pass


@dataclass
class State:
    entity_id: str
    state: str
    attributes: dict[str, Any] = field(default_factory=dict)
    last_updated: datetime = field(default_factory=UHR.utcnow)
    last_changed: datetime = field(default_factory=UHR.utcnow)
    last_reported: datetime = field(default_factory=UHR.utcnow)


@dataclass
class Event:
    event_type: str
    data: dict[str, Any] = field(default_factory=dict)


class Zustaende:
    def __init__(self) -> None:
        self._werte: dict[str, State] = {}

    def get(self, entity_id: str) -> State | None:
        return self._werte.get(entity_id)

    def setzen(self, entity_id: str, wert: Any, attribute: dict[str, Any] | None = None) -> tuple[State | None, State]:
        """Wie Home Assistant: last_changed ändert sich nur, wenn sich der Zustand ändert."""
        alt = self._werte.get(entity_id)
        text = "unknown" if wert is None else str(wert)
        jetzt = UHR.utcnow()
        geaendert = alt.last_changed if alt is not None and alt.state == text else jetzt
        neu = State(entity_id, text, copy.deepcopy(dict(attribute or {})), jetzt, geaendert, jetzt)
        self._werte[entity_id] = neu
        return alt, neu

    def async_all(self, domain: str | None = None) -> list[State]:
        return [s for eid, s in self._werte.items() if domain is None or eid.split(".")[0] == domain]

    def async_remove(self, entity_id: str) -> bool:
        return self._werte.pop(entity_id, None) is not None


@dataclass
class ServiceCall:
    domain: str
    service: str
    data: dict[str, Any]


class Dienste:
    def __init__(self, hass: FakeHass) -> None:
        self._hass = hass
        self.aufrufe: list[tuple[str, str, dict[str, Any]]] = []
        self.fehler: dict[tuple[str, str], Exception] = {}
        self.registriert: dict[tuple[str, str], tuple[Callable[..., Any], Any]] = {}
        self.wirkungen: dict[tuple[str, str], Callable[[dict[str, Any]], None]] = {}
        self.vorhanden: set[tuple[str, str]] = {
            ("notify", "mobile_app_handy_a"),
            ("notify", "mobile_app_handy_b"),
            ("notify", "persistent_notification"),
            ("logbook", "log"),
            ("number", "set_value"),
            ("input_number", "set_value"),
        }

    def has_service(self, domain: str, dienst: str) -> bool:
        return (domain, dienst) in self.vorhanden or (domain, dienst) in self.registriert

    def async_services_for_domain(self, domain: str) -> dict[str, Any]:
        return {d: None for (dom, d) in self.vorhanden | set(self.registriert) if dom == domain}

    def async_register(
        self, domain: str, dienst: str, handler: Callable[..., Any], schema: Any = None, supports_response: Any = None
    ) -> None:
        self.registriert[(domain, dienst)] = (handler, supports_response)

    async def async_call(
        self, domain: str, dienst: str, daten: dict[str, Any], blocking: bool = False, return_response: bool = False
    ) -> Any:
        await asyncio.sleep(0)
        if (domain, dienst) in self.registriert:
            handler, _ = self.registriert[(domain, dienst)]
            return await handler(ServiceCall(domain, dienst, dict(daten)))
        self.aufrufe.append((domain, dienst, copy.deepcopy(daten)))
        if (fehler := self.fehler.get((domain, dienst))) is not None:
            raise fehler
        if (domain, dienst) not in self.vorhanden:
            raise HomeAssistantError(f"Dienst {domain}.{dienst} fehlt")
        if (wirkung := self.wirkungen.get((domain, dienst))) is not None:
            wirkung(dict(daten))
        return None

    def gefiltert(self, domain: str, dienst: str | None = None) -> list[dict[str, Any]]:
        return [d for (dom, srv, d) in self.aufrufe if dom == domain and (dienst is None or srv == dienst)]


class Bus:
    def __init__(self) -> None:
        self.zuhoerer: dict[str, list[Callable[[Event], Any]]] = {}

    def async_listen(self, art: str, rueckruf: Callable[[Event], Any]) -> Callable[[], None]:
        self.zuhoerer.setdefault(art, []).append(rueckruf)
        return lambda: self.zuhoerer[art].remove(rueckruf)


class Konfiguration:
    def __init__(self, ordner: str) -> None:
        self.config_dir = ordner
        self.language = "de"

    def path(self, *teile: str) -> str:
        return os.path.join(self.config_dir, *teile)


class ConfigEntryState(Enum):
    LOADED = "loaded"
    NOT_LOADED = "not_loaded"
    SETUP_RETRY = "setup_retry"


class Eintraege:
    def __init__(self, hass: FakeHass) -> None:
        self._hass = hass
        self.liste: list[ConfigEntry] = []
        self.neu_geladen: list[str] = []

    def async_entries(self, domain: str) -> list[ConfigEntry]:
        return [e for e in self.liste if getattr(e, "domain", "warmwasser") == domain]

    async def async_forward_entry_setups(self, entry: ConfigEntry, plattformen: list[Any]) -> None:
        hass = self._hass
        for plattform in plattformen:
            modul = __import__(f"custom_components.warmwasser.{plattform}", fromlist=["x"])
            neue: list[Any] = []
            await modul.async_setup_entry(hass, entry, lambda entitaeten, neue=neue: neue.extend(entitaeten))
            for entitaet in neue:
                entitaet.hass = hass
                await entitaet.async_added_to_hass()
                entitaet.async_write_ha_state()
                hass.entitaeten[entitaet.entity_id] = entitaet

    async def async_unload_platforms(self, entry: ConfigEntry, plattformen: list[Any]) -> bool:
        for eid, entitaet in list(self._hass.entitaeten.items()):
            for rueckruf in getattr(entitaet, "_beim_entfernen", []):
                rueckruf()
            del self._hass.entitaeten[eid]
        return True

    async def async_reload(self, entry_id: str) -> None:
        self.neu_geladen.append(entry_id)


class Http:
    def __init__(self) -> None:
        self.pfade: list[Any] = []

    async def async_register_static_paths(self, pfade: list[Any]) -> None:
        self.pfade.extend(pfade)


@dataclass
class Zeitplan:
    faellig: datetime
    nr: int
    aktion: Callable[..., Any]
    aktiv: bool = True


_NUMMERN = itertools.count()


class FakeHass:
    def __init__(self, ordner: str) -> None:
        self.states = Zustaende()
        self.services = Dienste(self)
        self.config = Konfiguration(ordner)
        self.config_entries = Eintraege(self)
        self.http = Http()
        self.data: dict[str, Any] = {}
        self.timer: list[Zeitplan] = []
        self.jede_minute: list[Callable[..., Any]] = []
        self.signale: dict[str, list[Callable[[], None]]] = {}
        self.entitaeten: dict[str, Any] = {}
        self.extra_js: list[str] = []
        self.aufgaben: list[asyncio.Task[Any]] = []
        self.bus = Bus()
        self.beobachter: dict[str, list[Callable[[Event], Any]]] = {}
        self.gestartet = True
        self.gespeichert: dict[str, Any] = {}

    def zustand_aendern(self, entity_id: str, wert: Any, attribute: dict[str, Any] | None = None) -> None:
        """Zustand setzen und die Beobachter (async_track_state_change_event) wie Home Assistant benachrichtigen."""
        alt, neu = self.states.setzen(entity_id, wert, attribute)
        for rueckruf in list(self.beobachter.get(entity_id, [])):
            rueckruf(Event("state_changed", {"entity_id": entity_id, "old_state": alt, "new_state": neu}))

    def plane(self, verzoegerung: float | timedelta, aktion: Callable[..., Any]) -> Callable[[], None]:
        sekunden = verzoegerung.total_seconds() if isinstance(verzoegerung, timedelta) else float(verzoegerung)
        eintrag = Zeitplan(UHR.jetzt + timedelta(seconds=sekunden), next(_NUMMERN), aktion)
        self.timer.append(eintrag)

        def abbrechen() -> None:
            eintrag.aktiv = False

        return abbrechen

    async def ruhe(self) -> None:
        """Offene Aufgaben ein Stück weiterlaufen lassen."""
        for _ in range(30):
            await asyncio.sleep(0)

    async def _ausfuehren(self, aktion: Callable[..., Any]) -> None:
        ergebnis = aktion(UHR.now())
        if inspect.iscoroutine(ergebnis):
            await ergebnis

    async def zeit_vergeht(self, **dauer: float) -> None:
        """Uhr vorstellen; fällige Zeitpläne und der Minutentakt laufen dabei in der richtigen Reihenfolge."""
        ende = UHR.jetzt + timedelta(**dauer)
        await self.ruhe()
        while True:
            aktive = [t for t in self.timer if t.aktiv and t.faellig <= ende]
            naechster = min(aktive, key=lambda t: (t.faellig, t.nr)) if aktive else None
            minute = (UHR.jetzt.replace(second=0, microsecond=0) + timedelta(minutes=1)) if self.jede_minute else None
            if minute is not None and minute > ende:
                minute = None
            if naechster is None and minute is None:
                break
            if naechster is not None and (minute is None or naechster.faellig <= minute):
                UHR.stellen(max(UHR.jetzt, naechster.faellig))
                naechster.aktiv = False
                await self._ausfuehren(naechster.aktion)
            else:
                UHR.stellen(minute)
                for aktion in list(self.jede_minute):
                    await self._ausfuehren(aktion)
            await self.ruhe()
        UHR.stellen(ende)
        await self.ruhe()

    async def warten(self) -> None:
        """Offene Hintergrund-Aufgaben abwarten (nur für Aufgaben, die nicht auf die Uhr warten)."""
        await self.ruhe()

    async def async_add_executor_job(self, funktion: Callable[..., Any], *args: Any) -> Any:
        return await asyncio.to_thread(funktion, *args)


def async_call_later(hass: FakeHass, verzoegerung: float | timedelta, aktion: Callable[..., Any]) -> Callable[[], None]:
    return hass.plane(verzoegerung, aktion)


def async_track_time_change(
    hass: FakeHass, aktion: Callable[..., Any], hour: Any = None, minute: Any = None, second: Any = 0
) -> Callable[[], None]:
    assert hour is None and minute is None, "nur der Minutentakt ist nachgebildet"
    hass.jede_minute.append(aktion)
    return lambda: hass.jede_minute.remove(aktion)


def parse_datetime(text: str) -> datetime | None:
    try:
        return datetime.fromisoformat(str(text))
    except (TypeError, ValueError):
        return None


def async_track_state_change_event(
    hass: FakeHass, entity_ids: list[str] | str, rueckruf: Callable[[Event], Any]
) -> Callable[[], None]:
    ids = [entity_ids] if isinstance(entity_ids, str) else list(entity_ids)
    for eid in ids:
        hass.beobachter.setdefault(eid, []).append(rueckruf)

    def abmelden() -> None:
        for eid in ids:
            if rueckruf in hass.beobachter.get(eid, []):
                hass.beobachter[eid].remove(rueckruf)

    return abmelden


def async_at_started(hass: FakeHass, rueckruf: Callable[[Any], Any]) -> Callable[[], None]:
    if hass.gestartet:
        rueckruf(hass)
    return lambda: None


def slugify(text: str) -> str:
    ersetzt = text.lower().replace("ä", "a").replace("ö", "o").replace("ü", "u").replace("ß", "ss")
    return re.sub(r"[^a-z0-9]+", "_", ersetzt).strip("_")


# ---------------------------------------------------------------- Verlauf (recorder)


class Verlauf:
    """Vom Test vorgegebener Verlauf: {entity_id: [State, …]}."""

    def __init__(self) -> None:
        self.daten: dict[str, list[State]] = {}
        self.aufrufe: list[dict[str, Any]] = []

    def get_significant_states(
        self, hass: Any, start: datetime, ende: datetime, eids: list[str], filters: Any = None, **kwargs: Any
    ) -> dict[str, list[State]]:
        self.aufrufe.append({"start": start, "ende": ende, "eids": list(eids), **kwargs})
        return {eid: [s for s in self.daten.get(eid, []) if s.last_updated <= ende] for eid in eids}


VERLAUF = Verlauf()


class Recorder:
    async def async_add_executor_job(self, funktion: Callable[..., Any], *args: Any) -> Any:
        return await asyncio.to_thread(funktion, *args)


def get_instance(hass: Any) -> Recorder:
    return Recorder()


@dataclass
class StoredState:
    state: State


class RestoreDaten:
    last_states: dict[str, StoredState] = {}


def restore_daten(hass: Any) -> RestoreDaten:
    return RestoreDaten()


class Store:
    """Nachbau von homeassistant.helpers.storage.Store: Daten liegen in hass.gespeichert."""

    def __init__(self, hass: FakeHass, version: int, key: str) -> None:
        self.hass = hass
        self.key = key

    async def async_load(self) -> Any:
        return copy.deepcopy(self.hass.gespeichert.get(self.key))

    async def async_save(self, daten: Any) -> None:
        self.hass.gespeichert[self.key] = copy.deepcopy(daten)


def async_dispatcher_send(hass: FakeHass, signal: str) -> None:
    for rueckruf in list(hass.signale.get(signal, [])):
        rueckruf()


def async_dispatcher_connect(hass: FakeHass, signal: str, rueckruf: Callable[[], None]) -> Callable[[], None]:
    hass.signale.setdefault(signal, []).append(rueckruf)
    return lambda: hass.signale[signal].remove(rueckruf)


def add_extra_js_url(hass: FakeHass, url: str) -> None:
    hass.extra_js.append(url)


def remove_extra_js_url(hass: FakeHass, url: str) -> None:
    hass.extra_js.remove(url)


@dataclass
class StaticPathConfig:
    url_path: str
    path: str
    cache_headers: bool = True


class ConfigEntry:
    def __init__(self, hass: FakeHass, options: dict[str, Any], *, entry_id: str = "eintrag1") -> None:
        self.hass = hass
        self.domain = "warmwasser"
        self.entry_id = entry_id
        self.title = "Warmwasser-Infokarte"
        self.aufgaben: list[asyncio.Task[Any]] = []
        self.options = options
        self.data: dict[str, Any] = {}
        self.runtime_data: Any = None
        self.state = ConfigEntryState.NOT_LOADED
        self.beim_entladen: list[Callable[[], Any]] = []

    def __class_getitem__(cls, _: Any) -> type[ConfigEntry]:
        return cls

    def async_on_unload(self, funktion: Callable[[], Any]) -> None:
        self.beim_entladen.append(funktion)

    def add_update_listener(self, zuhoerer: Any) -> Callable[[], None]:
        return lambda: None

    def async_create_background_task(self, hass: Any, ziel: Any, name: str, eager_start: bool = True) -> Any:
        aufgabe = asyncio.get_running_loop().create_task(ziel, name=name)
        self.aufgaben.append(aufgabe)
        hass.aufgaben.append(aufgabe)
        return aufgabe

    async def entladen(self) -> None:
        from custom_components import warmwasser  # noqa: PLC0415

        assert await warmwasser.async_unload_entry(self.hass, self)
        while self.beim_entladen:
            ergebnis = self.beim_entladen.pop()()
            if inspect.iscoroutine(ergebnis):
                await ergebnis
        for aufgabe in list(self.aufgaben):
            aufgabe.cancel()
        self.state = ConfigEntryState.NOT_LOADED


class FlowHandler:
    hass: FakeHass

    def async_show_form(
        self,
        *,
        step_id: str,
        data_schema: Any = None,
        errors: dict[str, str] | None = None,
        description_placeholders: dict[str, str] | None = None,
        **_: Any,
    ) -> dict[str, Any]:
        return {
            "type": "form",
            "step_id": step_id,
            "data_schema": data_schema,
            "errors": errors or {},
            "description_placeholders": description_placeholders,
        }

    def async_create_entry(
        self, *, data: Any, title: str | None = None, options: Any = None, **_: Any
    ) -> dict[str, Any]:
        return {"type": "create_entry", "title": title, "data": data, "options": options}


class ConfigFlow(FlowHandler):
    def __init_subclass__(cls, domain: str | None = None, **kwargs: Any) -> None:
        super().__init_subclass__(**kwargs)
        cls.domain = domain


class OptionsFlow(FlowHandler):
    config_entry: ConfigEntry


# ---------------------------------------------------------------- Entitäten


class Entity:
    hass: Any = None
    entity_id: str | None = None
    _attr_has_entity_name = False
    _attr_should_poll = True
    _attr_unique_id: str | None = None
    _attr_device_info: Any = None
    _attr_name: str | None = None
    _attr_icon: str | None = None
    _attr_entity_category: Any = None
    _attr_device_class: Any = None

    @property
    def unique_id(self) -> str | None:
        return self._attr_unique_id

    @property
    def available(self) -> bool:
        return True

    @property
    def icon(self) -> str | None:
        return self._attr_icon

    @property
    def extra_state_attributes(self) -> Any:
        return None

    def _zustand(self) -> Any:
        return None

    async def async_added_to_hass(self) -> None:
        pass

    def async_on_remove(self, funktion: Callable[[], None]) -> None:
        self.__dict__.setdefault("_beim_entfernen", []).append(funktion)

    def async_write_ha_state(self) -> None:
        if self.hass is None:
            raise RuntimeError("Entität ist nicht hinzugefügt")
        if not self.available:
            self.hass.zustand_aendern(self.entity_id, "unavailable", {})
            return
        attribute = dict(self.extra_state_attributes or {})
        if self.icon:
            attribute["icon"] = self.icon
        wert = self._zustand()
        if isinstance(wert, datetime):
            wert = wert.isoformat()
        self.hass.zustand_aendern(self.entity_id, wert, attribute)
        self.__dict__["schreibvorgaenge"] = self.__dict__.get("schreibvorgaenge", 0) + 1


class RestoreEntity(Entity):
    async def async_get_last_state(self) -> Any:
        gespeichert = RestoreDaten.last_states.get(self.entity_id)
        return gespeichert.state if gespeichert is not None else None


class SensorEntity(Entity):
    native_value: Any = None

    def _zustand(self) -> Any:
        return self.native_value


class BinarySensorDeviceClass(StrEnum):
    HEAT = "heat"
    PROBLEM = "problem"


class BinarySensorEntity(Entity):
    is_on: Any = None

    def _zustand(self) -> Any:
        return None if self.is_on is None else ("on" if self.is_on else "off")


class NumberMode(StrEnum):
    AUTO = "auto"
    BOX = "box"
    SLIDER = "slider"


class NumberEntity(Entity):
    native_value: Any = None
    _attr_native_min_value: float = 0
    _attr_native_max_value: float = 100
    _attr_native_step: float = 1
    _attr_native_unit_of_measurement: str | None = None
    _attr_mode: Any = None

    def _zustand(self) -> Any:
        return self.native_value


class SelectEntity(Entity):
    _attr_options: list[str] = []

    @property
    def options(self) -> list[str]:
        return self._attr_options

    @property
    def current_option(self) -> str | None:
        return None

    def _zustand(self) -> Any:
        return self.current_option


class Platform(StrEnum):
    SENSOR = "sensor"
    BINARY_SENSOR = "binary_sensor"
    NUMBER = "number"
    SELECT = "select"


class EntityCategory(StrEnum):
    CONFIG = "config"
    DIAGNOSTIC = "diagnostic"


class DeviceEntryType(StrEnum):
    SERVICE = "service"


@dataclass(kw_only=True)
class DeviceInfo:
    identifiers: set[tuple[str, str]]
    name: str
    manufacturer: str | None = None
    model: str | None = None
    entry_type: DeviceEntryType | None = None
    sw_version: str | None = None


class _Selektor:
    def __init__(self, konfig: Any = None) -> None:
        self.konfig = konfig or {}


class NumberSelectorMode(StrEnum):
    BOX = "box"


class SelectSelectorMode(StrEnum):
    DROPDOWN = "dropdown"


def SelectOptionDict(**werte: Any) -> dict[str, Any]:  # noqa: N802
    return dict(werte)


def _konfig(**werte: Any) -> dict[str, Any]:
    return dict(werte)


def installieren() -> None:
    """Attrappen als Module registrieren."""
    _modul(
        "voluptuous",
        Invalid=Invalid,
        Required=Required,
        Optional=Optional,
        Schema=Schema,
        Marker=Marker,
        ALLOW_EXTRA="allow_extra",
    )
    _modul("homeassistant")
    _modul("homeassistant.const", Platform=Platform, EntityCategory=EntityCategory)
    _modul(
        "homeassistant.core",
        callback=callback,
        Event=Event,
        HomeAssistant=FakeHass,
        ServiceCall=ServiceCall,
        ServiceResponse=dict,
        SupportsResponse=SupportsResponse,
        State=State,
    )
    _modul(
        "homeassistant.exceptions",
        HomeAssistantError=HomeAssistantError,
        ServiceValidationError=ServiceValidationError,
        ConfigEntryNotReady=ConfigEntryNotReady,
    )
    _modul(
        "homeassistant.config_entries",
        ConfigEntry=ConfigEntry,
        ConfigEntryState=ConfigEntryState,
        ConfigFlow=ConfigFlow,
        ConfigFlowResult=dict,
        OptionsFlow=OptionsFlow,
    )
    _modul("homeassistant.components")
    _modul(
        "homeassistant.components.frontend", add_extra_js_url=add_extra_js_url, remove_extra_js_url=remove_extra_js_url
    )
    _modul("homeassistant.components.http", StaticPathConfig=StaticPathConfig)
    _modul("homeassistant.components.sensor", SensorEntity=SensorEntity)
    _modul(
        "homeassistant.components.binary_sensor",
        BinarySensorEntity=BinarySensorEntity,
        BinarySensorDeviceClass=BinarySensorDeviceClass,
    )
    _modul("homeassistant.components.number", NumberEntity=NumberEntity, NumberMode=NumberMode)
    _modul("homeassistant.components.select", SelectEntity=SelectEntity)
    _modul("homeassistant.components.recorder", get_instance=get_instance, history=VERLAUF)
    _modul("homeassistant.helpers")
    _modul("homeassistant.helpers.start", async_at_started=async_at_started)
    _modul("homeassistant.helpers.restore_state", async_get=restore_daten, RestoreEntity=RestoreEntity)
    _modul("homeassistant.helpers.storage", Store=Store)
    _modul("homeassistant.helpers.entity", Entity=Entity)
    _modul(
        "homeassistant.helpers.config_validation",
        config_entry_only_config_schema=lambda domain: {"nur_eintraege": domain},
    )
    _modul("homeassistant.helpers.typing", ConfigType=dict)
    _modul(
        "homeassistant.helpers.dispatcher",
        async_dispatcher_send=async_dispatcher_send,
        async_dispatcher_connect=async_dispatcher_connect,
    )
    _modul(
        "homeassistant.helpers.event",
        async_call_later=async_call_later,
        async_track_time_change=async_track_time_change,
        async_track_state_change_event=async_track_state_change_event,
    )
    _modul("homeassistant.helpers.device_registry", DeviceInfo=DeviceInfo, DeviceEntryType=DeviceEntryType)
    _modul("homeassistant.helpers.entity_platform", AddEntitiesCallback=Callable)
    _modul(
        "homeassistant.helpers.selector",
        BooleanSelector=_Selektor,
        TextSelector=_Selektor,
        TextSelectorConfig=_konfig,
        EntitySelector=_Selektor,
        EntitySelectorConfig=_konfig,
        NumberSelector=_Selektor,
        NumberSelectorConfig=_konfig,
        NumberSelectorMode=NumberSelectorMode,
        SelectSelector=_Selektor,
        SelectSelectorConfig=_konfig,
        SelectSelectorMode=SelectSelectorMode,
        SelectOptionDict=SelectOptionDict,
    )
    _modul("homeassistant.util", slugify=slugify)
    _modul(
        "homeassistant.util.dt",
        utcnow=UHR.utcnow,
        now=UHR.now,
        parse_datetime=parse_datetime,
        as_local=lambda d: d.astimezone(ZEITZONE),
    )
