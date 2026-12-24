"""Tests of the remote entity and of the remote key event."""

from collections.abc import Awaitable, Callable
from typing import Any

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.qouchpotato.const import REMOTE_KEYS
from custom_components.qouchpotato.protocol import Event
from custom_components.qouchpotato.remote import parse_key
from homeassistant.const import STATE_OFF, STATE_ON, STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import entity_registry as er

from .common import FakeClient, call_entity, get_state

REMOTE = "remote.qouchpotato_remote"
REMOTE_KEY = "event.qouchpotato_remote_key"

type Setup = Callable[[], Awaitable[FakeClient]]


# ---- remote ------------------------------------------------------------------


@pytest.mark.parametrize("key", REMOTE_KEYS)
def test_every_key_is_a_command(key: str) -> None:
    assert parse_key(key) == key
    assert parse_key(key.lower()) == key


@pytest.mark.parametrize(
    ("command", "key"),
    [("ok", "ENTER"), ("Vol Up", "VOL_UP"), (" play-pause ", "PLAY_PAUSE")],
)
def test_aliases(command: str, key: str) -> None:
    assert parse_key(command) == key


async def test_send_command(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    commands = ["up", "ok", "back", "home", "red"]
    await call_entity(
        hass, REMOTE, "send_command", command=commands, num_repeats=2, delay_secs=0
    )
    keys = ["UP", "ENTER", "BACK", "HOME", "RED"]
    assert client.requests == [("input.key", {"key": key}) for key in keys * 2]


async def test_volume_follows_the_options(
    hass: HomeAssistant, mock_entry: MockConfigEntry, setup_integration: Setup
) -> None:
    hass.config_entries.async_update_entry(mock_entry, options={"volume_mode": "cec"})
    client = await setup_integration()
    await call_entity(
        hass, REMOTE, "send_command", command=["mute", "up"], delay_secs=0
    )
    assert client.requests == [
        ("input.key", {"key": "MUTE", "target": "cec"}),
        ("input.key", {"key": "UP"}),
    ]


async def test_unknown_command_sends_nothing(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    with pytest.raises(ServiceValidationError) as err:
        await call_entity(hass, REMOTE, "send_command", command=["up", "netflix"])
    assert err.value.translation_key == "unknown_command"
    assert err.value.translation_placeholders is not None
    assert err.value.translation_placeholders["command"] == "netflix"
    assert client.requests == []


async def test_power(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    assert get_state(hass, REMOTE).state == STATE_ON
    await call_entity(hass, REMOTE, "turn_off")
    client.push(tv_cec_connected=False)
    assert get_state(hass, REMOTE).state == STATE_OFF
    await call_entity(hass, REMOTE, "turn_on")
    assert client.requests == [
        ("system.power", {"action": "tv_standby"}),
        ("system.power", {"action": "tv_on"}),
    ]
    client.disconnect()
    assert get_state(hass, REMOTE).state == STATE_UNAVAILABLE


# ---- event -------------------------------------------------------------------


async def test_event_is_disabled_by_default(
    setup_integration: Setup, entity_registry: er.EntityRegistry
) -> None:
    await setup_integration()
    entry = entity_registry.async_get(REMOTE_KEY)
    assert entry is not None
    assert entry.disabled_by is er.RegistryEntryDisabler.INTEGRATION


@pytest.mark.usefixtures("entity_registry_enabled_by_default")
async def test_remote_key_event(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    state = get_state(hass, REMOTE_KEY)
    assert state.state == STATE_UNKNOWN
    assert state.attributes["event_types"] == [key.lower() for key in REMOTE_KEYS]

    client.listener.on_event(Event("remote_key", {"key": "RED", "source": "cec"}))
    state = get_state(hass, REMOTE_KEY)
    assert state.state != STATE_UNKNOWN
    assert state.attributes["event_type"] == "red"


@pytest.mark.usefixtures("entity_registry_enabled_by_default")
@pytest.mark.parametrize(
    ("name", "payload"),
    [
        ("toast", {"key": "RED"}),
        ("remote_key", None),
        ("remote_key", {}),
        ("remote_key", {"key": "FUTURE"}),
    ],
)
async def test_other_events_are_ignored(
    hass: HomeAssistant, setup_integration: Setup, name: str, payload: Any
) -> None:
    client = await setup_integration()
    client.listener.on_event(Event(name, payload))
    assert get_state(hass, REMOTE_KEY).state == STATE_UNKNOWN
