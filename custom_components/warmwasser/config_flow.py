"""Einrichtung und Optionen.

1. Wärmepumpe & Speicher: Speichertemperatur (Pflicht), aktuelles Ziel, Sollwerte Komfort/Eco, „Boiler heizt“,
   Sperrzeit, Aufheizrate.
2. Bescheid geben: Personen und die Seite, die beim Antippen der Nachricht öffnet.
3. Handys: je Person der Benachrichtigungsdienst (nur wenn Personen gewählt sind).
4. (nur Optionen) Feinheiten der Prognose.
"""

from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant.config_entries import ConfigEntry, ConfigFlow, ConfigFlowResult, OptionsFlow
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.selector import (
    EntitySelector,
    EntitySelectorConfig,
    NumberSelector,
    NumberSelectorConfig,
    NumberSelectorMode,
    SelectOptionDict,
    SelectSelector,
    SelectSelectorConfig,
    SelectSelectorMode,
    TextSelector,
)

from .const import (
    DOMAIN,
    NAME,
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
    STANDARD,
)

WP_FELDER = (OPT_TEMPERATUR, OPT_ZIEL, OPT_KOMFORT, OPT_ECO, OPT_HEIZT, OPT_SPERRE, OPT_RATE)
FEIN_FELDER = (OPT_HYSTERESE, OPT_KAPPE, OPT_MODELL_A, OPT_MODELL_B)


def _vorschlag(werte: dict[str, Any], k: str) -> dict[str, Any]:
    return {"suggested_value": werte[k]} if werte.get(k) not in (None, "", []) else {}


def _wp_schema(werte: dict[str, Any]) -> vol.Schema:
    def entitaet(domain: str | list[str]) -> EntitySelector:
        return EntitySelector(EntitySelectorConfig(domain=domain))

    return vol.Schema(
        {
            vol.Required(OPT_TEMPERATUR, description=_vorschlag(werte, OPT_TEMPERATUR)): entitaet("sensor"),
            vol.Optional(OPT_ZIEL, description=_vorschlag(werte, OPT_ZIEL)): entitaet("sensor"),
            vol.Optional(OPT_KOMFORT, description=_vorschlag(werte, OPT_KOMFORT)): entitaet(["number", "input_number"]),
            vol.Optional(OPT_ECO, description=_vorschlag(werte, OPT_ECO)): entitaet(["number", "input_number"]),
            vol.Optional(OPT_HEIZT, description=_vorschlag(werte, OPT_HEIZT)): entitaet("binary_sensor"),
            vol.Optional(OPT_SPERRE, description=_vorschlag(werte, OPT_SPERRE)): entitaet("binary_sensor"),
            vol.Optional(OPT_RATE, description=_vorschlag(werte, OPT_RATE)): entitaet("sensor"),
        }
    )


def _wp_pruefen(eingabe: dict[str, Any]) -> dict[str, str]:
    if eingabe.get(OPT_ECO) and not eingabe.get(OPT_KOMFORT):
        return {OPT_ECO: "eco_ohne_komfort"}
    return {}


def _personen_schema(werte: dict[str, Any]) -> vol.Schema:
    return vol.Schema(
        {
            vol.Optional(OPT_PERSONEN, description=_vorschlag(werte, OPT_PERSONEN)): EntitySelector(
                EntitySelectorConfig(domain="person", multiple=True)
            ),
            vol.Optional(OPT_LINK, description=_vorschlag(werte, OPT_LINK)): TextSelector(),
        }
    )


def _notify_dienste(hass: HomeAssistant) -> list[str]:
    try:
        dienste = hass.services.async_services_for_domain("notify")
    except AttributeError:  # ältere Home-Assistant-Fassungen
        dienste = hass.services.async_services().get("notify", {})
    return sorted(d for d in dienste if d not in ("notify", "persistent_notification", "send_message"))


def _handy_vorschlag(hass: HomeAssistant, person: str, dienste: list[str]) -> str:
    """Vorschlag: Benachrichtigungsdienst der Handy-App, deren Tracker zur Person gehört – zuerst der Tracker, der
    gerade den Ort der Person liefert (meist das Handy, nicht Uhr oder Tablet)."""
    st = hass.states.get(person)
    if st is None:
        return ""
    trackers = [st.attributes.get("source"), *(st.attributes.get("device_trackers") or [])]
    for tracker in [t for t in trackers if t]:
        kandidat = "mobile_app_" + str(tracker).split(".", 1)[-1]
        if kandidat in dienste:
            return kandidat
    return ""


def _person_name(hass: HomeAssistant, person: str) -> str:
    st = hass.states.get(person)
    name = st.attributes.get("friendly_name") if st is not None else None
    return str(name or person.split(".", 1)[-1])


def _handys_schema(hass: HomeAssistant, personen: list[str], bisher: dict[str, str]) -> vol.Schema:
    dienste = _notify_dienste(hass)
    optionen = [SelectOptionDict(value=d, label=d) for d in dienste]
    felder: dict[Any, Any] = {}
    for person in personen:
        vorschlag = bisher.get(person) or _handy_vorschlag(hass, person, dienste)
        felder[vol.Optional(person, description={"suggested_value": vorschlag} if vorschlag else {})] = SelectSelector(
            SelectSelectorConfig(options=optionen, custom_value=True, mode=SelectSelectorMode.DROPDOWN)
        )
    return vol.Schema(felder)


def _fein_schema(werte: dict[str, Any]) -> vol.Schema:
    def zahl(minimum: float, maximum: float, schritt: float, einheit: str | None = None) -> NumberSelector:
        return NumberSelector(
            NumberSelectorConfig(
                min=minimum, max=maximum, step=schritt, mode=NumberSelectorMode.BOX, unit_of_measurement=einheit
            )
        )

    def vorgabe(k: str) -> Any:
        return werte.get(k, STANDARD[k])

    return vol.Schema(
        {
            vol.Required(OPT_HYSTERESE, default=vorgabe(OPT_HYSTERESE)): zahl(1, 15, 0.5, "K"),
            vol.Required(OPT_KAPPE, default=vorgabe(OPT_KAPPE)): zahl(40, 60, 0.5, "°C"),
            vol.Required(OPT_MODELL_A, default=vorgabe(OPT_MODELL_A)): zahl(1, 40, 0.1, "K/h"),
            vol.Required(OPT_MODELL_B, default=vorgabe(OPT_MODELL_B)): zahl(0.01, 0.5, 0.01),
        }
    )


def _personen_liste(hass: HomeAssistant, personen: list[str], handys: dict[str, Any]) -> list[dict[str, str]]:
    return [
        {"person": p, "name": _person_name(hass, p), "notify": str(handys.get(p) or "").strip().removeprefix("notify.")}
        for p in personen
    ]


class _Schritte:
    """Gemeinsame Schritte von Einrichtung und Optionen."""

    hass: HomeAssistant
    _werte: dict[str, Any]
    _personen: list[str]

    def _wp_uebernehmen(self, eingabe: dict[str, Any]) -> None:
        for k in WP_FELDER:
            self._werte[k] = str(eingabe.get(k) or "").strip()

    def _bisherige_handys(self) -> dict[str, str]:
        return {
            p.get("person"): p.get("notify", "") for p in self._werte.get(OPT_PERSONEN) or [] if isinstance(p, dict)
        }

    def _personen_vorschlag(self) -> dict[str, Any]:
        return {
            OPT_PERSONEN: [p.get("person") for p in self._werte.get(OPT_PERSONEN) or [] if isinstance(p, dict)],
            OPT_LINK: self._werte.get(OPT_LINK, ""),
        }


class WarmwasserConfigFlow(_Schritte, ConfigFlow, domain=DOMAIN):
    VERSION = 1

    def __init__(self) -> None:
        self._werte: dict[str, Any] = {}
        self._personen: list[str] = []

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            errors = _wp_pruefen(user_input)
            if not errors:
                self._wp_uebernehmen(user_input)
                return await self.async_step_personen()
        return self.async_show_form(step_id="user", data_schema=_wp_schema(user_input or self._werte), errors=errors)

    async def async_step_personen(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        if user_input is not None:
            self._personen = [str(p) for p in user_input.get(OPT_PERSONEN) or []]
            self._werte[OPT_LINK] = str(user_input.get(OPT_LINK) or "").strip()
            if self._personen:
                return await self.async_step_handys()
            return self._fertig({})
        return self.async_show_form(step_id="personen", data_schema=_personen_schema(self._personen_vorschlag()))

    async def async_step_handys(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        if user_input is not None:
            return self._fertig(user_input)
        return self.async_show_form(
            step_id="handys",
            data_schema=_handys_schema(self.hass, self._personen, self._bisherige_handys()),
            description_placeholders={"personen": ", ".join(_person_name(self.hass, p) for p in self._personen)},
        )

    def _fertig(self, handys: dict[str, Any]) -> ConfigFlowResult:
        optionen = {**STANDARD, **self._werte, OPT_PERSONEN: _personen_liste(self.hass, self._personen, handys)}
        return self.async_create_entry(title=NAME, data={}, options=optionen)

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        return WarmwasserOptionsFlow()


class WarmwasserOptionsFlow(_Schritte, OptionsFlow):
    def __init__(self) -> None:
        self._werte: dict[str, Any] = {}
        self._personen: list[str] = []

    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        if not self._werte:
            self._werte = {**STANDARD, **dict(self.config_entry.options)}
        errors: dict[str, str] = {}
        if user_input is not None:
            errors = _wp_pruefen(user_input)
            if not errors:
                self._wp_uebernehmen(user_input)
                return await self.async_step_personen()
        return self.async_show_form(step_id="init", data_schema=_wp_schema(user_input or self._werte), errors=errors)

    async def async_step_personen(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        if user_input is not None:
            self._personen = [str(p) for p in user_input.get(OPT_PERSONEN) or []]
            self._werte[OPT_LINK] = str(user_input.get(OPT_LINK) or "").strip()
            if self._personen:
                return await self.async_step_handys()
            self._werte[OPT_PERSONEN] = []
            return await self.async_step_feinheiten()
        return self.async_show_form(step_id="personen", data_schema=_personen_schema(self._personen_vorschlag()))

    async def async_step_handys(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        if user_input is not None:
            self._werte[OPT_PERSONEN] = _personen_liste(self.hass, self._personen, user_input)
            return await self.async_step_feinheiten()
        return self.async_show_form(
            step_id="handys",
            data_schema=_handys_schema(self.hass, self._personen, self._bisherige_handys()),
            description_placeholders={"personen": ", ".join(_person_name(self.hass, p) for p in self._personen)},
        )

    async def async_step_feinheiten(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        if user_input is not None:
            for k in FEIN_FELDER:
                self._werte[k] = float(user_input.get(k, STANDARD[k]))
            return self.async_create_entry(data=dict(self._werte))
        return self.async_show_form(step_id="feinheiten", data_schema=_fein_schema(self._werte))
