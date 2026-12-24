"""Tests of the sensors and buttons."""

from collections.abc import Awaitable, Callable

import pytest

from homeassistant.const import STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import HomeAssistant
from homeassistant.helpers import entity_registry as er

from .common import FakeClient, call_entity, get_state, profiles_doc, state_doc

JELLYFIN_ACCOUNT = "sensor.qouchpotato_jellyfin_account"
ACTIVE_APP = "sensor.qouchpotato_active_app"
INSTALL_MODE = "sensor.qouchpotato_installation_type"
PUBLIC_IP = "sensor.qouchpotato_public_ip_address"
CHECK_UPDATES = "button.qouchpotato_check_for_updates"
TV_STANDBY = "button.qouchpotato_tv_standby"
START_AMBIENT = "button.qouchpotato_start_ambient_mode"
RESTART_DAEMON = "button.qouchpotato_restart_daemon"

type Setup = Callable[[], Awaitable[FakeClient]]


# ---- sensors -----------------------------------------------------------------


async def test_active_app(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    assert get_state(hass, ACTIVE_APP).state == "launcher"
    client.push(active_app="steam")
    assert get_state(hass, ACTIVE_APP).state == "steam"
    client.push(active_app="future")
    assert get_state(hass, ACTIVE_APP).state == STATE_UNKNOWN
    client.disconnect()
    assert get_state(hass, ACTIVE_APP).state == STATE_UNAVAILABLE


async def test_diagnostic_sensors_are_disabled_by_default(
    setup_integration: Setup, entity_registry: er.EntityRegistry
) -> None:
    await setup_integration()
    for entity_id in (INSTALL_MODE, PUBLIC_IP):
        entry = entity_registry.async_get(entity_id)
        assert entry is not None
        assert entry.disabled_by is er.RegistryEntryDisabler.INTEGRATION


@pytest.mark.usefixtures("entity_registry_enabled_by_default")
async def test_diagnostic_sensors(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    assert get_state(hass, INSTALL_MODE).state == "system"
    assert get_state(hass, PUBLIC_IP).state == "198.51.100.7"
    client.push(vpn={**state_doc()["vpn"], "ip": None})
    assert get_state(hass, PUBLIC_IP).state == STATE_UNKNOWN


async def test_jellyfin_account(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    assert hass.states.get(JELLYFIN_ACCOUNT) is None

    client.push(profiles=profiles_doc())
    await hass.async_block_till_done()
    assert get_state(hass, JELLYFIN_ACCOUNT).state == "Anna"
    media = {**state_doc()["media"], "account_id": "a2"}
    client.push(profiles=profiles_doc(), media=media)
    assert get_state(hass, JELLYFIN_ACCOUNT).state == "Ben"
    client.push(profiles=profiles_doc(active=None))
    assert get_state(hass, JELLYFIN_ACCOUNT).state == STATE_UNKNOWN
    client.push()
    assert get_state(hass, JELLYFIN_ACCOUNT).state == STATE_UNAVAILABLE


# ---- buttons -----------------------------------------------------------------


@pytest.mark.parametrize(
    ("entity_id", "request_"),
    [
        (CHECK_UPDATES, ("updates.check", None)),
        (TV_STANDBY, ("system.power", {"action": "tv_standby"})),
    ],
)
async def test_buttons(
    hass: HomeAssistant,
    setup_integration: Setup,
    entity_id: str,
    request_: tuple[str, dict[str, str] | None],
) -> None:
    client = await setup_integration()
    await call_entity(hass, entity_id, "press")
    assert client.requests == [request_]


@pytest.mark.parametrize(
    ("entity_id", "feature", "method"),
    [
        (START_AMBIENT, "ambient", "ambient.start"),
        (RESTART_DAEMON, "daemon_restart", "system.restart_daemon"),
    ],
)
async def test_buttons_of_future_daemons(
    hass: HomeAssistant,
    setup_integration: Setup,
    entity_id: str,
    feature: str,
    method: str,
) -> None:
    client = await setup_integration()
    assert get_state(hass, entity_id).state == STATE_UNAVAILABLE
    # Actions skip unavailable entities.
    await call_entity(hass, entity_id, "press")
    assert client.requests == []

    client.disconnect()
    client.connect(features={feature: True})
    await hass.async_block_till_done(wait_background_tasks=True)
    assert get_state(hass, entity_id).state == STATE_UNKNOWN
    await call_entity(hass, entity_id, "press")
    assert client.requests == [(method, None)]
