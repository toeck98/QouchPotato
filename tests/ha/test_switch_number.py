"""Tests of the switches and numbers."""

from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from custom_components.qouchpotato.client import (
    CannotConnectError,
    QouchPotatoError,
    RequestError,
)
from homeassistant.const import STATE_OFF, STATE_ON, STATE_UNAVAILABLE, EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers import entity_registry as er

from .common import FakeClient, call_entity, get_state, settings_doc, state_doc

VPN = "switch.qouchpotato_vpn"
INHIBITOR = "switch.qouchpotato_ambient_inhibitor"
AUTO_UPDATE = "switch.qouchpotato_automatic_updates"
IDLE_TIMEOUT = "number.qouchpotato_ambient_idle_timeout"
TV_STANDBY = "number.qouchpotato_tv_standby_after_ambient_mode"
AUTO_AMBIENT = "switch.qouchpotato_automatic_ambient_mode"
CACHE_BUDGET = "number.qouchpotato_trailer_cache_budget"

type Setup = Callable[[], Awaitable[FakeClient]]


def vpn(**overrides: Any) -> dict[str, Any]:
    return {**state_doc()["vpn"], "countries": ["CH", "DE"], **overrides}


async def reconnect(hass: HomeAssistant, client: FakeClient) -> None:
    client.disconnect()
    client.connect()
    await hass.async_block_till_done(wait_background_tasks=True)


# ---- VPN ---------------------------------------------------------------------


async def test_vpn_reconnects_to_the_previous_country(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.push(vpn=vpn(country="DE"))
    assert get_state(hass, VPN).state == STATE_ON
    await call_entity(hass, VPN, "turn_off")
    client.push(vpn=vpn(connected=False, country=None))
    assert get_state(hass, VPN).state == STATE_OFF
    await call_entity(hass, VPN, "turn_on")
    assert client.requests == [
        ("vpn.disconnect", None),
        ("vpn.connect", {"country": "DE"}),
    ]


async def test_vpn_connects_to_the_first_country(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.push(vpn=vpn(connected=False, country=None))
    await call_entity(hass, VPN, "turn_on")
    assert client.requests == [("vpn.connect", {"country": "CH"})]


async def test_vpn_without_countries(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.push(vpn=vpn(connected=False, country=None, countries=[]))
    with pytest.raises(ServiceValidationError) as err:
        await call_entity(hass, VPN, "turn_on")
    assert err.value.translation_key == "no_vpn_country"
    assert client.requests == []


# ---- ambient inhibitor -------------------------------------------------------


async def test_inhibitor(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    # Not reported before the first use.
    assert get_state(hass, INHIBITOR).state == STATE_OFF
    client.push(activity={"manual_inhibitor": True})
    assert get_state(hass, INHIBITOR).state == STATE_ON

    await call_entity(hass, INHIBITOR, "turn_on")
    await call_entity(hass, INHIBITOR, "turn_off")
    method = "activity.set_manual_inhibitor"
    assert client.requests == [
        (method, {"active": True, "reason": "Home Assistant"}),
        (method, {"active": False, "reason": "Home Assistant"}),
    ]


# ---- settings ----------------------------------------------------------------


async def test_auto_update(
    hass: HomeAssistant, setup_integration: Setup, entity_registry: er.EntityRegistry
) -> None:
    client = await setup_integration()
    assert get_state(hass, AUTO_UPDATE).state == STATE_OFF
    entry = entity_registry.async_get(AUTO_UPDATE)
    assert entry is not None
    assert entry.entity_category is EntityCategory.CONFIG

    client.async_patch_settings.return_value = settings_doc(auto_install=True)
    await call_entity(hass, AUTO_UPDATE, "turn_on")
    client.async_patch_settings.assert_awaited_once_with(
        {"updates": {"auto_install": True}}
    )
    assert get_state(hass, AUTO_UPDATE).state == STATE_ON

    client.async_patch_settings.return_value = settings_doc()
    await call_entity(hass, AUTO_UPDATE, "turn_off")
    assert get_state(hass, AUTO_UPDATE).state == STATE_OFF


async def test_automatic_ambient_mode(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    assert get_state(hass, AUTO_AMBIENT).state == STATE_ON
    settings = settings_doc()
    settings["ambient"]["enabled"] = False
    client.async_patch_settings.return_value = settings
    await call_entity(hass, AUTO_AMBIENT, "turn_off")
    client.async_patch_settings.assert_awaited_once_with(
        {"ambient": {"enabled": False}}
    )
    assert get_state(hass, AUTO_AMBIENT).state == STATE_OFF


async def test_unknown_settings(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    client.async_get_settings.side_effect = CannotConnectError()
    await reconnect(hass, client)
    assert get_state(hass, AUTO_UPDATE).state == STATE_OFF

    client.async_get_settings.side_effect = None
    client.async_get_settings.return_value = None
    await reconnect(hass, client)
    assert get_state(hass, AUTO_UPDATE).state == STATE_UNAVAILABLE


@pytest.mark.parametrize(
    ("error", "key"),
    [
        (RequestError("forbidden", "No access"), "settings_read_only"),
        (RequestError("validation_error", ""), "request_refused"),
        (CannotConnectError(), "cannot_connect"),
    ],
)
async def test_failed_setting(
    hass: HomeAssistant, setup_integration: Setup, error: QouchPotatoError, key: str
) -> None:
    client = await setup_integration()
    client.async_patch_settings.side_effect = error
    with pytest.raises(HomeAssistantError) as err:
        await call_entity(hass, AUTO_UPDATE, "turn_on")
    assert err.value.translation_key == key
    assert get_state(hass, AUTO_UPDATE).state == STATE_OFF


async def test_numbers_are_disabled_by_default(
    setup_integration: Setup, entity_registry: er.EntityRegistry
) -> None:
    await setup_integration()
    for entity_id in (IDLE_TIMEOUT, TV_STANDBY, CACHE_BUDGET):
        entry = entity_registry.async_get(entity_id)
        assert entry is not None
        assert entry.disabled_by is er.RegistryEntryDisabler.INTEGRATION
        assert entry.entity_category is EntityCategory.CONFIG


@pytest.mark.usefixtures("entity_registry_enabled_by_default")
async def test_numbers(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    assert float(get_state(hass, IDLE_TIMEOUT).state) == 10
    assert get_state(hass, IDLE_TIMEOUT).attributes["unit_of_measurement"] == "min"
    assert float(get_state(hass, CACHE_BUDGET).state) == 5
    assert get_state(hass, CACHE_BUDGET).attributes["unit_of_measurement"] == "GB"

    await call_entity(hass, IDLE_TIMEOUT, "set_value", value=15)
    patch = client.async_patch_settings.call_args.args[0]
    assert patch == {"ambient": {"idle_start_minutes": 15}}
    # The daemon only accepts an integer.
    assert isinstance(patch["ambient"]["idle_start_minutes"], int)

    assert float(get_state(hass, TV_STANDBY).state) == 120
    await call_entity(hass, TV_STANDBY, "set_value", value=0)
    patch = client.async_patch_settings.call_args.args[0]
    assert patch == {"ambient": {"tv_standby_after_min": 0}}

    await call_entity(hass, CACHE_BUDGET, "set_value", value=2.5)
    patch = client.async_patch_settings.call_args.args[0]
    assert patch == {"trailers": {"max_cache_gb": 2.5}}


@pytest.mark.usefixtures("entity_registry_enabled_by_default")
async def test_number_of_an_unknown_setting(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.async_get_settings.return_value = {"updates": {"auto_install": False}}
    await reconnect(hass, client)
    assert get_state(hass, IDLE_TIMEOUT).state == STATE_UNAVAILABLE
    assert get_state(hass, AUTO_UPDATE).state == STATE_OFF
