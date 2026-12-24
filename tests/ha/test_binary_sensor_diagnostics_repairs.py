"""Tests of binary sensors, diagnostics, repairs and the translations."""

from collections.abc import Awaitable, Callable
import json
from pathlib import Path
import re
from typing import Any

from pytest_homeassistant_custom_component.common import MockConfigEntry

import custom_components.qouchpotato as integration
from custom_components.qouchpotato.client import CannotConnectError
from custom_components.qouchpotato.config_flow import ERRORS
from custom_components.qouchpotato.const import DOMAIN, TURN_OFF_MODES, VOLUME_MODES
from custom_components.qouchpotato.diagnostics import async_get_config_entry_diagnostics
from custom_components.qouchpotato.repairs import (
    async_create_fix_flow,
    clear_mqtt_duplicate_issue,
    create_mqtt_duplicate_issue,
)
from homeassistant.components.repairs import ConfirmRepairFlow
from homeassistant.const import (
    ATTR_DEVICE_CLASS,
    STATE_OFF,
    STATE_ON,
    STATE_UNAVAILABLE,
    STATE_UNKNOWN,
)
from homeassistant.core import HomeAssistant
from homeassistant.helpers import issue_registry as ir

from .common import (
    HOST,
    INSTANCE_ID,
    TOKEN,
    WOL_MAC,
    FakeClient,
    diagnostics_doc,
    update_doc,
)

CONNECTION = "binary_sensor.qouchpotato_connection"
BROKER = "binary_sensor.qouchpotato_broker_service"
HELPER = "binary_sensor.qouchpotato_windows_helper"
INTEGRATION_DIR = Path(integration.__file__).parent

type Setup = Callable[[], Awaitable[FakeClient]]


def state_of(hass: HomeAssistant, entity_id: str) -> str | None:
    state = hass.states.get(entity_id)
    return state.state if state else None


async def reconnect(hass: HomeAssistant, client: FakeClient) -> None:
    client.listener.on_disconnected(updating=False)
    client.connect()
    await hass.async_block_till_done(wait_background_tasks=True)


# ---- binary sensors ----------------------------------------------------------


async def test_connection_sensor(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    state = hass.states.get(CONNECTION)
    assert state is not None
    assert state.state == STATE_ON
    assert state.attributes[ATTR_DEVICE_CLASS] == "connectivity"
    client.listener.on_disconnected(updating=False)
    assert state_of(hass, CONNECTION) == STATE_OFF
    assert state_of(hass, BROKER) == STATE_UNAVAILABLE


async def test_service_sensors(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    assert state_of(hass, BROKER) == STATE_OFF
    assert state_of(hass, HELPER) == STATE_OFF

    client.async_get_diagnostics.return_value = diagnostics_doc(
        broker=False, helper=None
    )
    await reconnect(hass, client)
    assert state_of(hass, BROKER) == STATE_ON
    assert state_of(hass, HELPER) == STATE_UNKNOWN

    client.async_get_diagnostics.side_effect = CannotConnectError()
    await reconnect(hass, client)
    assert state_of(hass, BROKER) == STATE_ON

    client.async_get_diagnostics.side_effect = None
    client.async_get_diagnostics.return_value = None
    await reconnect(hass, client)
    assert state_of(hass, BROKER) == STATE_UNAVAILABLE


async def test_service_sensors_are_only_added_when_configured(
    hass: HomeAssistant,
    mock_entry: MockConfigEntry,
    clients: list[FakeClient],
    setup_integration: Setup,
) -> None:
    client = await setup_integration()
    client.async_get_diagnostics.return_value = diagnostics_doc(configured=False)
    await reconnect(hass, client)
    assert mock_entry.runtime_data.services == {}
    assert state_of(hass, BROKER) == STATE_UNAVAILABLE


# ---- diagnostics -------------------------------------------------------------


async def test_diagnostics_contain_no_private_data(
    hass: HomeAssistant, mock_entry: MockConfigEntry, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.push(update_doc(release_url=f"http://{HOST}/{INSTANCE_ID}"))
    result = await async_get_config_entry_diagnostics(hass, mock_entry)
    assert result["connected"] is True
    assert result["daemon"]["version"] == "0.2.9"
    assert result["daemon"]["capabilities"]["cec"]["available"] is True
    assert result["services"]["broker"]["reachable"] is True
    assert result["updates"]["latest_version"] == "0.3.0"
    assert result["state"]["vpn"] == {"connected": True, "mode": "wireguard_service"}
    assert result["entry"]["options"]["turn_off_mode"] == "suspend"

    dump = json.dumps(result)
    for private in (
        TOKEN,
        HOST,
        INSTANCE_ID,
        WOL_MAC,
        "device-1",
        "198.51.100.7",
        "Private",
    ):
        assert private not in dump


async def test_diagnostics_without_state(
    hass: HomeAssistant, mock_entry: MockConfigEntry, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.push(None)
    mock_entry.runtime_data.state = None
    result = await async_get_config_entry_diagnostics(hass, mock_entry)
    assert result["state"] is None
    assert result["updates"] is None


# ---- repairs -----------------------------------------------------------------


async def test_mqtt_duplicate_issue(
    hass: HomeAssistant, mock_entry: MockConfigEntry, issue_registry: ir.IssueRegistry
) -> None:
    issue_id = f"mqtt_duplicate_{mock_entry.entry_id}"
    create_mqtt_duplicate_issue(hass, mock_entry)
    issue = issue_registry.async_get_issue(DOMAIN, issue_id)
    assert issue is not None
    assert issue.severity is ir.IssueSeverity.WARNING
    clear_mqtt_duplicate_issue(hass, mock_entry.entry_id)
    assert issue_registry.async_get_issue(DOMAIN, issue_id) is None


async def test_fix_flow(hass: HomeAssistant) -> None:
    flow = await async_create_fix_flow(hass, "any", None)
    assert isinstance(flow, ConfirmRepairFlow)


# ---- translations ------------------------------------------------------------


def load_json(name: str) -> dict[str, Any]:
    content: dict[str, Any] = json.loads(
        (INTEGRATION_DIR / name).read_text(encoding="utf-8")
    )
    return content


def flatten(value: Any, path: str = "") -> dict[str, str]:
    if not isinstance(value, dict):
        return {path: value}
    result: dict[str, str] = {}
    for key, item in value.items():
        result |= flatten(item, f"{path}.{key}" if path else key)
    return result


def test_translations_are_complete() -> None:
    strings = flatten(load_json("strings.json"))
    assert flatten(load_json("translations/en.json")) == strings
    german = flatten(load_json("translations/de.json"))
    assert german.keys() == strings.keys()
    for key, text in strings.items():
        assert german[key]
        placeholders = re.findall(r"{\w+}", text)
        assert sorted(re.findall(r"{\w+}", german[key])) == sorted(placeholders), key


def test_every_key_used_in_the_code_is_translated() -> None:
    strings = load_json("strings.json")
    config = strings["config"]
    source = (INTEGRATION_DIR / "config_flow.py").read_text(encoding="utf-8")
    steps = set(re.findall(r'step_id="(\w+)"', source))
    assert steps == config["step"].keys() | strings["options"]["step"].keys()
    assert set(ERRORS.values()) == config["error"].keys()
    assert set(re.findall(r'reason="(\w+)"', source)) <= config["abort"].keys()
    selectors = strings["selector"]
    assert selectors["turn_off_mode"]["options"].keys() == set(TURN_OFF_MODES)
    assert selectors["volume_mode"]["options"].keys() == set(VOLUME_MODES)

    python = "".join(
        path.read_text(encoding="utf-8") for path in INTEGRATION_DIR.glob("*.py")
    )
    used = set(re.findall(r'translation_key="(\w+)"', python))
    assert used == strings["exceptions"].keys()


def test_icons_belong_to_entities() -> None:
    entities = load_json("strings.json")["entity"]
    icons = load_json("icons.json")["entity"]
    for platform, keys in icons.items():
        assert keys.keys() == entities[platform].keys()


def test_manifest_version_matches_the_release() -> None:
    root = Path(__file__).parents[2]
    manifest = root / ".github" / ".release-please-manifest.json"
    released = json.loads(manifest.read_text(encoding="utf-8"))["."]
    assert load_json("manifest.json")["version"] == released
