"""Tests of the actions ``send_text`` and ``launch_app``."""

from collections.abc import Awaitable, Callable
from typing import Any

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry
import voluptuous as vol

from custom_components.qouchpotato.client import RequestError
from custom_components.qouchpotato.const import DOMAIN
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError

from .common import ENTRY_DATA, OTHER_INSTANCE_ID, FakeClient

type Setup = Callable[[], Awaitable[FakeClient]]


async def call(hass: HomeAssistant, service: str, **data: Any) -> None:
    await hass.services.async_call(DOMAIN, service, data, blocking=True)


@pytest.mark.parametrize(
    "case",
    [
        (
            "send_text",
            {"text": "Blade Runner"},
            ("input.text", {"text": "Blade Runner", "submit": False}),
        ),
        (
            "send_text",
            {"text": "x", "submit": True},
            ("input.text", {"text": "x", "submit": True}),
        ),
        ("launch_app", {"app": "steam"}, ("apps.launch", {"app": "steam"})),
    ],
)
async def test_actions(
    hass: HomeAssistant,
    mock_entry: MockConfigEntry,
    setup_integration: Setup,
    case: tuple[str, dict[str, Any], tuple[str, dict[str, Any]]],
) -> None:
    service, data, request_ = case
    client = await setup_integration()
    await call(hass, service, **data)
    await call(hass, service, config_entry_id=mock_entry.entry_id, **data)
    assert client.requests == [request_, request_]


@pytest.mark.parametrize(
    ("service", "data"),
    [
        ("send_text", {}),
        ("send_text", {"text": ""}),
        ("send_text", {"text": "x" * 4001}),
        ("launch_app", {}),
        ("launch_app", {"app": "netflix"}),
    ],
)
async def test_invalid_data(
    hass: HomeAssistant, setup_integration: Setup, service: str, data: dict[str, Any]
) -> None:
    client = await setup_integration()
    with pytest.raises(vol.Invalid):
        await call(hass, service, **data)
    assert client.requests == []


async def test_refused_action(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    client.async_request.side_effect = RequestError("app_missing", "Not installed")
    with pytest.raises(HomeAssistantError) as err:
        await call(hass, "launch_app", app="steam")
    assert err.value.translation_key == "request_refused"
    assert err.value.translation_placeholders == {"reason": "Not installed"}


async def test_several_appliances(
    hass: HomeAssistant, mock_entry: MockConfigEntry, setup_integration: Setup
) -> None:
    client = await setup_integration()
    other = MockConfigEntry(
        domain=DOMAIN,
        title="Bedroom",
        unique_id=OTHER_INSTANCE_ID,
        data=ENTRY_DATA,
        minor_version=2,
    )
    other.add_to_hass(hass)
    with pytest.raises(ServiceValidationError) as ambiguous:
        await call(hass, "launch_app", app="steam")
    assert ambiguous.value.translation_key == "entry_ambiguous"

    with pytest.raises(ServiceValidationError) as not_loaded:
        await call(hass, "launch_app", app="steam", config_entry_id=other.entry_id)
    assert not_loaded.value.translation_key == "entry_not_loaded"
    assert not_loaded.value.translation_placeholders == {"name": "Bedroom"}

    with pytest.raises(ServiceValidationError) as unknown:
        await call(hass, "launch_app", app="steam", config_entry_id="unknown")
    assert unknown.value.translation_key == "entry_not_found"

    assert client.requests == []
    await call(hass, "launch_app", app="steam", config_entry_id=mock_entry.entry_id)
    assert client.requests == [("apps.launch", {"app": "steam"})]


async def test_actions_remain_without_an_appliance(
    hass: HomeAssistant, mock_entry: MockConfigEntry, setup_integration: Setup
) -> None:
    await setup_integration()
    assert await hass.config_entries.async_remove(mock_entry.entry_id)
    with pytest.raises(ServiceValidationError) as err:
        await call(hass, "send_text", text="x")
    assert err.value.translation_key == "entry_not_found"
