"""Tests of setup, unload and the runtime data."""

from collections.abc import Awaitable, Callable
from datetime import timedelta
from unittest.mock import AsyncMock, patch

import pytest
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_fire_time_changed,
)

from custom_components.qouchpotato.client import (
    CannotConnectError,
    HostNotAllowedError,
    InvalidAuthError,
)
from custom_components.qouchpotato.const import DOMAIN
from custom_components.qouchpotato.protocol import Event, parse_capabilities
from homeassistant.config_entries import SOURCE_REAUTH, ConfigEntryState
from homeassistant.const import EVENT_HOMEASSISTANT_STOP, STATE_OFF
from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr, issue_registry as ir
from homeassistant.util import dt as dt_util

from .common import (
    ENTRY_DATA,
    HOST,
    INSTANCE_ID,
    OTHER_INSTANCE_ID,
    PORT,
    REPORTED_MAC,
    TOKEN,
    WOL_MAC,
    FakeClient,
    capabilities_doc,
)

type Setup = Callable[[], Awaitable[FakeClient]]


def reauth_flows(hass: HomeAssistant) -> int:
    """Return the number of reauth flows in progress."""
    flows = hass.config_entries.flow.async_progress_by_handler(DOMAIN)
    return sum(flow["context"]["source"] == SOURCE_REAUTH for flow in flows)


async def test_setup_and_unload(
    hass: HomeAssistant,
    mock_entry: MockConfigEntry,
    setup_integration: Setup,
    device_registry: dr.DeviceRegistry,
) -> None:
    client = await setup_integration()
    assert mock_entry.state is ConfigEntryState.LOADED
    assert (client.endpoint.host, client.endpoint.port) == (HOST, PORT)
    assert client.token == TOKEN
    assert client.instance_id == INSTANCE_ID
    device = device_registry.async_get_device_by_identifier(
        (DOMAIN, INSTANCE_ID), mock_entry.entry_id
    )
    assert device is not None
    assert device.manufacturer == "QouchPotato"
    assert device.sw_version == "0.2.9"

    assert await hass.config_entries.async_unload(mock_entry.entry_id)
    assert mock_entry.state is ConfigEntryState.NOT_LOADED
    client.async_close.assert_awaited()


async def test_client_is_closed_on_stop(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    hass.bus.async_fire(EVENT_HOMEASSISTANT_STOP)
    await hass.async_block_till_done()
    client.async_close.assert_awaited_once()


async def test_setup_with_a_rejected_token(
    hass: HomeAssistant, mock_entry: MockConfigEntry, mock_capabilities: AsyncMock
) -> None:
    mock_capabilities.side_effect = InvalidAuthError()
    assert not await hass.config_entries.async_setup(mock_entry.entry_id)
    await hass.async_block_till_done()
    assert mock_entry.state is ConfigEntryState.SETUP_ERROR
    assert reauth_flows(hass) == 1


async def test_setup_retries_while_offline(
    hass: HomeAssistant, mock_entry: MockConfigEntry, mock_capabilities: AsyncMock
) -> None:
    mock_capabilities.side_effect = CannotConnectError()
    assert not await hass.config_entries.async_setup(mock_entry.entry_id)
    assert mock_entry.state is ConfigEntryState.SETUP_RETRY


async def test_setup_while_offline_with_a_known_appliance(
    hass: HomeAssistant,
    mock_entry: MockConfigEntry,
    mock_capabilities: AsyncMock,
    setup_integration: Setup,
) -> None:
    """The media player must exist to turn the appliance on."""
    client = await setup_integration()
    client.connect(network={"wol_mac": REPORTED_MAC})
    assert mock_entry.data["last_seen"] == {
        "protocol_version": 2,
        "version": "0.2.9",
        "install_mode": "system",
        "platform": "win32",
        "wol_mac": REPORTED_MAC,
    }
    assert await hass.config_entries.async_unload(mock_entry.entry_id)

    mock_capabilities.side_effect = CannotConnectError()
    with patch.object(FakeClient, "connect", lambda _client: None):
        offline = await setup_integration()
    assert mock_entry.state is ConfigEntryState.LOADED
    assert offline is not client
    assert offline.instance_id == INSTANCE_ID
    assert mock_entry.runtime_data.wol_mac == WOL_MAC
    state = hass.states.get("media_player.qouchpotato")
    assert state is not None
    assert state.state == STATE_OFF

    offline.connect()
    await hass.async_block_till_done(wait_background_tasks=True)
    state = hass.states.get("media_player.qouchpotato")
    assert state is not None
    assert state.state == "playing"
    # A daemon that does not know its address does not delete the known one.
    assert mock_entry.data["last_seen"]["wol_mac"] == REPORTED_MAC


async def test_other_errors_do_not_use_the_known_appliance(
    hass: HomeAssistant, mock_entry: MockConfigEntry, mock_capabilities: AsyncMock
) -> None:
    last_seen = {
        "protocol_version": 2,
        "version": "0.2.9",
        "install_mode": "system",
        "platform": "win32",
        "wol_mac": None,
    }
    hass.config_entries.async_update_entry(
        mock_entry, data={**mock_entry.data, "last_seen": last_seen}
    )
    mock_capabilities.side_effect = HostNotAllowedError()
    assert not await hass.config_entries.async_setup(mock_entry.entry_id)
    assert mock_entry.state is ConfigEntryState.SETUP_RETRY


@pytest.mark.parametrize(
    ("old", "new"),
    [
        (
            {"turn_off_mode": "tv_standby", "volume_mode": "keys"},
            {"turn_off_mode": "cec_standby", "volume_mode": "windows"},
        ),
        (
            {"turn_off_mode": "suspend", "volume_mode": "none", "wol_mac": WOL_MAC},
            {"turn_off_mode": "pc_sleep", "volume_mode": "none", "wol_mac": WOL_MAC},
        ),
        ({"turn_off_mode": "poweroff"}, {"turn_off_mode": "poweroff"}),
        ({}, {}),
    ],
)
async def test_migration_renames_options(
    hass: HomeAssistant,
    clients: list[FakeClient],
    old: dict[str, str],
    new: dict[str, str],
) -> None:
    entry = MockConfigEntry(
        domain=DOMAIN,
        unique_id=INSTANCE_ID,
        data=ENTRY_DATA,
        options=old,
        version=1,
        minor_version=1,
    )
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert entry.minor_version == 2
    assert entry.options == new


async def test_entry_of_a_newer_version(
    hass: HomeAssistant, clients: list[FakeClient]
) -> None:
    entry = MockConfigEntry(
        domain=DOMAIN, unique_id=INSTANCE_ID, data=ENTRY_DATA, version=2
    )
    entry.add_to_hass(hass)
    assert not await hass.config_entries.async_setup(entry.entry_id)
    assert entry.state is ConfigEntryState.MIGRATION_ERROR


async def test_setup_with_another_instance(
    hass: HomeAssistant, mock_entry: MockConfigEntry, mock_capabilities: AsyncMock
) -> None:
    mock_capabilities.return_value = parse_capabilities(
        capabilities_doc(instance_id=OTHER_INSTANCE_ID)
    )
    assert not await hass.config_entries.async_setup(mock_entry.entry_id)
    assert mock_entry.state is ConfigEntryState.SETUP_RETRY


async def test_setup_without_a_state(
    hass: HomeAssistant, mock_entry: MockConfigEntry, clients: list[FakeClient]
) -> None:
    with (
        patch("custom_components.qouchpotato.SETUP_TIMEOUT", 0.01),
        patch.object(FakeClient, "connect", lambda _client: None),
    ):
        assert not await hass.config_entries.async_setup(mock_entry.entry_id)
    assert mock_entry.state is ConfigEntryState.SETUP_RETRY
    clients[0].async_close.assert_awaited_once()


async def test_token_revoked_during_the_setup(
    hass: HomeAssistant, mock_entry: MockConfigEntry, clients: list[FakeClient]
) -> None:
    with patch.object(
        FakeClient, "connect", lambda client: client.listener.on_auth_failed()
    ):
        assert not await hass.config_entries.async_setup(mock_entry.entry_id)
    await hass.async_block_till_done()
    assert mock_entry.state is ConfigEntryState.SETUP_ERROR
    assert reauth_flows(hass) == 1


async def test_token_revoked_later(
    hass: HomeAssistant, mock_entry: MockConfigEntry, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.listener.on_disconnected(updating=False)
    client.listener.on_auth_failed()
    await hass.async_block_till_done()
    assert mock_entry.state is ConfigEntryState.LOADED
    assert reauth_flows(hass) == 1


async def test_new_daemon_version_updates_the_device(
    hass: HomeAssistant,
    mock_entry: MockConfigEntry,
    setup_integration: Setup,
    device_registry: dr.DeviceRegistry,
) -> None:
    client = await setup_integration()
    client.listener.on_disconnected(updating=True)
    client.connect(version="0.3.0")
    await hass.async_block_till_done(wait_background_tasks=True)
    device = device_registry.async_get_device_by_identifier(
        (DOMAIN, INSTANCE_ID), mock_entry.entry_id
    )
    assert device is not None
    assert device.sw_version == "0.3.0"


async def test_events_are_accepted(setup_integration: Setup) -> None:
    client = await setup_integration()
    client.listener.on_event(Event("toast", {}))


async def test_services_are_refreshed_periodically(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.async_get_diagnostics.assert_awaited_once()
    client.async_get_settings.assert_awaited_once()

    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(minutes=5, seconds=1))
    await hass.async_block_till_done(wait_background_tasks=True)
    assert client.async_get_diagnostics.await_count == 2

    client.listener.on_disconnected(updating=False)
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(minutes=10, seconds=2))
    await hass.async_block_till_done(wait_background_tasks=True)
    assert client.async_get_diagnostics.await_count == 2
    assert client.async_get_settings.await_count == 2


@pytest.mark.parametrize("protocol", [0, 4])
async def test_protocol_gap_issue(
    hass: HomeAssistant,
    mock_entry: MockConfigEntry,
    setup_integration: Setup,
    issue_registry: ir.IssueRegistry,
    protocol: int,
) -> None:
    issue_id = f"protocol_gap_{mock_entry.entry_id}"
    client = await setup_integration()
    assert issue_registry.async_get_issue(DOMAIN, issue_id) is None

    client.connect(protocol_version=protocol)
    issue = issue_registry.async_get_issue(DOMAIN, issue_id)
    assert issue is not None
    assert issue.translation_placeholders == {
        "name": "QouchPotato",
        "daemon_protocol": str(protocol),
        "integration_protocol": "2",
    }

    client.connect(protocol_version=3)
    assert issue_registry.async_get_issue(DOMAIN, issue_id) is None

    client.listener.on_protocol_mismatch()
    assert issue_registry.async_get_issue(DOMAIN, issue_id) is not None
    await hass.async_block_till_done(wait_background_tasks=True)
    assert await hass.config_entries.async_remove(mock_entry.entry_id)
    assert issue_registry.async_get_issue(DOMAIN, issue_id) is None
