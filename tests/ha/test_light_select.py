"""Tests of the Ambilight light and of the selects."""

from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from homeassistant.const import STATE_OFF, STATE_ON, STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError

from .common import FakeClient, call_entity, get_state, profiles_doc, state_doc

PROFILE = "select.qouchpotato_jellyfin_profile"
LIGHT = "light.qouchpotato_ambilight"
COUNTRY = "select.qouchpotato_vpn_country"
MODE = "select.qouchpotato_ambilight_mode"
EFFECT = "select.qouchpotato_ambilight_effect"
AMBIENT_LIGHT = "select.qouchpotato_ambient_mode_light"
EFFECTS = ["Knight rider", "Rainbow"]

type Setup = Callable[[], Awaitable[FakeClient]]


def ambilight(**overrides: Any) -> dict[str, Any]:
    return {**state_doc()["ambilight"], "effects": EFFECTS, **overrides}


def vpn(**overrides: Any) -> dict[str, Any]:
    return {**state_doc()["vpn"], **overrides}


# ---- light -------------------------------------------------------------------


async def test_light_state(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    state = get_state(hass, LIGHT)
    assert state.state == STATE_ON
    assert state.attributes["brightness"] == 204
    assert state.attributes["effect"] == "ambilight"
    assert state.attributes["effect_list"] == ["ambilight", "bias_light"]
    assert state.attributes["supported_color_modes"] == ["brightness"]

    client.push(ambilight=ambilight(mode="effect", active_effect="Rainbow"))
    attributes = get_state(hass, LIGHT).attributes
    assert attributes["effect"] == "Rainbow"
    assert attributes["effect_list"] == ["ambilight", "bias_light", *EFFECTS]

    client.push(ambilight=ambilight(brightness=None))
    assert get_state(hass, LIGHT).attributes["brightness"] is None


@pytest.mark.parametrize("change", [{"enabled": False}, {"mode": "off"}])
async def test_light_is_off(
    hass: HomeAssistant, setup_integration: Setup, change: dict[str, Any]
) -> None:
    client = await setup_integration()
    client.push(ambilight=ambilight(**change))
    assert get_state(hass, LIGHT).state == STATE_OFF


async def test_light_needs_hyperion(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.push(ambilight=ambilight(reachable=False))
    for entity_id in (LIGHT, MODE, EFFECT):
        assert get_state(hass, entity_id).state == STATE_UNAVAILABLE


@pytest.mark.parametrize(
    ("enabled", "data", "params"),
    [
        (True, {}, {"enabled": True}),
        (False, {}, {"enabled": True}),
        (True, {"brightness": 128}, {"brightness": 50}),
        (True, {"brightness": 1}, {"brightness": 1}),
        (False, {"brightness": 255}, {"enabled": True, "brightness": 100}),
        (True, {"effect": "bias_light"}, {"mode": "bias_light"}),
        (False, {"effect": "Rainbow"}, {"mode": "effect", "effect": "Rainbow"}),
    ],
)
async def test_light_turn_on(
    hass: HomeAssistant,
    setup_integration: Setup,
    enabled: bool,
    data: dict[str, Any],
    params: dict[str, Any],
) -> None:
    client = await setup_integration()
    client.push(ambilight=ambilight(enabled=enabled))
    await call_entity(hass, LIGHT, "turn_on", **data)
    assert client.requests == [("ambilight.set", params)]


async def test_light_turn_off(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    await call_entity(hass, LIGHT, "turn_off")
    assert client.requests == [("ambilight.set", {"enabled": False})]


# ---- VPN country -------------------------------------------------------------


async def test_vpn_country(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    client.push(vpn=vpn(countries=["CH", "DE"]))
    state = get_state(hass, COUNTRY)
    assert state.state == "CH"
    assert state.attributes["options"] == ["CH", "DE"]
    await call_entity(hass, COUNTRY, "select_option", option="DE")
    assert client.requests == [("vpn.connect", {"country": "DE"})]

    client.push(vpn=vpn(connected=False, country=None))
    assert get_state(hass, COUNTRY).state == STATE_UNKNOWN
    client.push(vpn=vpn(countries=[]))
    assert get_state(hass, COUNTRY).state == STATE_UNAVAILABLE


# ---- Jellyfin profile --------------------------------------------------------


async def test_jellyfin_profile(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    assert hass.states.get(PROFILE) is None
    client.push(profiles=profiles_doc(names=()))
    await hass.async_block_till_done()
    assert hass.states.get(PROFILE) is None

    client.push(profiles=profiles_doc(active=None, names=("Anna", "Anna")))
    await hass.async_block_till_done()
    state = get_state(hass, PROFILE)
    assert state.state == STATE_UNKNOWN
    assert state.attributes["options"] == ["Anna", "Anna (2)"]
    await call_entity(hass, PROFILE, "select_option", option="Anna (2)")
    assert client.requests == [("jellyfin.set_active_profile", {"id": "a2"})]

    client.push(profiles=profiles_doc(active="a2"))
    assert get_state(hass, PROFILE).state == "Ben"
    client.push()
    assert get_state(hass, PROFILE).state == STATE_UNAVAILABLE


# ---- Ambilight ---------------------------------------------------------------


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        ({"mode": "ambilight"}, "ambilight"),
        ({"mode": "bias_light"}, "bias_light"),
        ({"mode": "effect", "active_effect": "Rainbow"}, "effect"),
        ({"enabled": False}, "off"),
        ({"mode": "future"}, STATE_UNKNOWN),
    ],
)
async def test_ambilight_mode(
    hass: HomeAssistant,
    setup_integration: Setup,
    change: dict[str, Any],
    expected: str,
) -> None:
    client = await setup_integration()
    client.push(ambilight=ambilight(**change))
    assert get_state(hass, MODE).state == expected


@pytest.mark.parametrize(
    ("change", "option", "params"),
    [
        ({}, "off", {"mode": "off"}),
        ({}, "effect", {"mode": "effect", "effect": "Knight rider"}),
        (
            {"mode": "effect", "active_effect": "Rainbow"},
            "effect",
            {"mode": "effect", "effect": "Rainbow"},
        ),
    ],
)
async def test_select_ambilight_mode(
    hass: HomeAssistant,
    setup_integration: Setup,
    change: dict[str, Any],
    option: str,
    params: dict[str, Any],
) -> None:
    client = await setup_integration()
    client.push(ambilight=ambilight(**change))
    await call_entity(hass, MODE, "select_option", option=option)
    assert client.requests == [("ambilight.set", params)]


async def test_effect_mode_without_effects(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    with pytest.raises(ServiceValidationError) as err:
        await call_entity(hass, MODE, "select_option", option="effect")
    assert err.value.translation_key == "no_effect"
    assert client.requests == []


async def test_ambilight_effect(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    assert get_state(hass, EFFECT).state == STATE_UNAVAILABLE

    client.push(ambilight=ambilight())
    state = get_state(hass, EFFECT)
    assert state.state == STATE_UNKNOWN
    assert state.attributes["options"] == EFFECTS

    client.push(ambilight=ambilight(mode="effect", active_effect="Rainbow"))
    assert get_state(hass, EFFECT).state == "Rainbow"
    await call_entity(hass, EFFECT, "select_option", option="Knight rider")
    assert client.requests == [
        ("ambilight.set", {"mode": "effect", "effect": "Knight rider"})
    ]


# ---- light of the screensaver ------------------------------------------------


@pytest.mark.usefixtures("entity_registry_enabled_by_default")
async def test_select_ambient_light(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    assert get_state(hass, AMBIENT_LIGHT).state == "grabber"
    await call_entity(hass, AMBIENT_LIGHT, "select_option", option="palette")
    client.async_patch_settings.assert_awaited_once_with(
        {"ambient": {"ambilight": "palette"}}
    )

    # An older daemon does not know the setting.
    client.async_get_settings.return_value = {"updates": {"auto_install": False}}
    client.disconnect()
    client.connect()
    await hass.async_block_till_done(wait_background_tasks=True)
    assert get_state(hass, AMBIENT_LIGHT).state == STATE_UNAVAILABLE
