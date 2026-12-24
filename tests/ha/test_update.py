"""Tests of the update entity."""

from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from custom_components.qouchpotato.client import CannotConnectError, RequestError
from homeassistant.components.update import (
    DATA_COMPONENT,
    DOMAIN as UPDATE_DOMAIN,
    SERVICE_INSTALL,
    UpdateEntityFeature,
)
from homeassistant.const import (
    ATTR_ENTITY_ID,
    ATTR_SUPPORTED_FEATURES,
    STATE_OFF,
    STATE_ON,
    STATE_UNAVAILABLE,
    STATE_UNKNOWN,
)
from homeassistant.core import HomeAssistant, State
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er

from .common import INSTANCE_ID, FakeClient, update_doc

ENTITY_ID = "update.qouchpotato_software"

type Setup = Callable[[], Awaitable[FakeClient]]


def get_state(hass: HomeAssistant) -> State:
    state = hass.states.get(ENTITY_ID)
    assert state is not None
    return state


async def install(hass: HomeAssistant) -> None:
    await hass.services.async_call(
        UPDATE_DOMAIN, SERVICE_INSTALL, {ATTR_ENTITY_ID: ENTITY_ID}, blocking=True
    )


async def test_available_update(
    hass: HomeAssistant,
    setup_integration: Setup,
    entity_registry: er.EntityRegistry,
) -> None:
    await setup_integration()
    state = get_state(hass)
    assert state.state == STATE_ON
    assert state.attributes["installed_version"] == "0.2.9"
    assert state.attributes["latest_version"] == "0.3.0"
    assert state.attributes["release_summary"] == "## Features"
    assert state.attributes["release_url"].endswith("/v0.3.0")
    assert state.attributes["in_progress"] is False
    assert state.attributes["phase"] == "available"
    assert state.attributes["install_mode"] == "system"
    assert state.attributes["install_pending"] is False
    assert state.attributes["last_result"] is None
    entry = entity_registry.async_get(ENTITY_ID)
    assert entry is not None
    assert entry.unique_id == f"{INSTANCE_ID}_update"


async def test_unknown_latest_version(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.push(update_doc(state="idle", latest_version=None))
    assert get_state(hass).state == STATE_UNKNOWN
    client.push(update_doc(state="up_to_date", latest_version="0.2.9"))
    assert get_state(hass).state == STATE_OFF


@pytest.mark.parametrize("updates", [None, {"state": "broken"}])
async def test_missing_update_status(
    hass: HomeAssistant, setup_integration: Setup, updates: dict[str, Any] | None
) -> None:
    client = await setup_integration()
    client.push(updates)
    state = get_state(hass)
    assert state.state == STATE_UNKNOWN
    assert state.attributes["installed_version"] == "0.2.9"
    assert state.attributes["release_summary"] is None
    assert state.attributes["release_url"] is None
    assert state.attributes["phase"] is None
    assert not (state.attributes[ATTR_SUPPORTED_FEATURES] & UpdateEntityFeature.INSTALL)


async def test_release_notes(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    notes = "x" * 300 + "\nmore"
    client.push(update_doc(release_notes=notes))
    assert len(get_state(hass).attributes["release_summary"]) == 255
    entity = hass.data[DATA_COMPONENT].get_entity(ENTITY_ID)
    assert entity is not None
    assert await entity.async_release_notes() == notes
    client.push(None)
    assert await entity.async_release_notes() is None


@pytest.mark.parametrize("can_install", [True, False])
async def test_supported_features(
    hass: HomeAssistant, setup_integration: Setup, can_install: bool
) -> None:
    client = await setup_integration()
    client.push(update_doc(can_install=can_install))
    expected = UpdateEntityFeature.RELEASE_NOTES | UpdateEntityFeature.PROGRESS
    if can_install:
        expected |= UpdateEntityFeature.INSTALL
    assert get_state(hass).attributes[ATTR_SUPPORTED_FEATURES] == expected


async def test_progress_survives_the_restart_of_the_daemon(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.push(update_doc(state="downloading", progress_pct=42.5))
    attributes = get_state(hass).attributes
    assert attributes["in_progress"] is True
    assert attributes["update_percentage"] == 42.5

    for phase in ("verifying", "installing"):
        client.push(update_doc(state=phase, progress_pct=100))
        attributes = get_state(hass).attributes
        assert attributes["in_progress"] is True
        assert attributes["update_percentage"] is None

    client.listener.on_disconnected(updating=True)
    state = get_state(hass)
    assert state.state == STATE_ON
    assert state.attributes["in_progress"] is True
    assert state.attributes["phase"] == "installing"

    client.connect(
        update_doc(
            state="up_to_date",
            current_version="0.3.0",
            last_result={
                "result": "success",
                "from_version": "0.2.9",
                "to_version": "0.3.0",
                "finished_at": None,
                "failure": None,
                "message": None,
            },
        ),
        version="0.3.0",
    )
    state = get_state(hass)
    assert state.state == STATE_OFF
    assert state.attributes["in_progress"] is False
    assert state.attributes["last_result"]["result"] == "success"
    await hass.async_block_till_done(wait_background_tasks=True)


async def test_unavailable_after_the_update_window(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.listener.on_disconnected(updating=True)
    client.listener.on_disconnected(updating=True)
    assert get_state(hass).state == STATE_ON
    client.listener.on_disconnected(updating=False)
    assert get_state(hass).state == STATE_UNAVAILABLE


async def test_install(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    await install(hass)
    client.async_install_update.assert_awaited_once_with()
    assert get_state(hass).attributes["install_pending"] is False


async def test_deferred_install(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    client.async_install_update.return_value = {"status": "deferred"}
    await install(hass)
    assert get_state(hass).attributes["install_pending"] is True
    # A second request does not change anything.
    await install(hass)
    assert get_state(hass).attributes["install_pending"] is True


async def test_refused_install(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    client.async_install_update.side_effect = RequestError(
        "insufficient_disk", "Not enough space"
    )
    with pytest.raises(HomeAssistantError) as err:
        await install(hass)
    assert err.value.translation_key == "update_refused"
    assert err.value.translation_placeholders == {"reason": "Not enough space"}


async def test_connection_lost_during_the_install_request(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.async_install_update.side_effect = CannotConnectError()
    with pytest.raises(HomeAssistantError) as err:
        await install(hass)
    assert err.value.translation_key == "cannot_connect"

    async def update_starts() -> None:
        client.listener.on_disconnected(updating=True)
        raise CannotConnectError

    client.async_install_update.side_effect = update_starts
    await install(hass)
    assert get_state(hass).attributes["in_progress"] is True
