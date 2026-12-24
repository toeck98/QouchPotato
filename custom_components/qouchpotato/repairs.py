"""Repair issues of the QouchPotato integration."""

from typing import TYPE_CHECKING

from homeassistant.components.repairs import ConfirmRepairFlow, RepairsFlow
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import issue_registry as ir

from .const import DOMAIN, PROTOCOL_VERSION
from .protocol import Capabilities, is_protocol_gap_unsupported

if TYPE_CHECKING:
    from .runtime import QouchPotatoConfigEntry

ISSUE_PROTOCOL_GAP = "protocol_gap"
ISSUE_MQTT_DUPLICATE = "mqtt_duplicate"


def _issue_id(kind: str, entry_id: str) -> str:
    return f"{kind}_{entry_id}"


@callback
def create_protocol_gap_issue(
    hass: HomeAssistant, entry: QouchPotatoConfigEntry, daemon_protocol: int
) -> None:
    """Report that daemon and integration speak too different protocol versions."""
    ir.async_create_issue(
        hass,
        DOMAIN,
        _issue_id(ISSUE_PROTOCOL_GAP, entry.entry_id),
        is_fixable=False,
        severity=ir.IssueSeverity.ERROR,
        translation_key=ISSUE_PROTOCOL_GAP,
        translation_placeholders={
            "name": entry.title,
            "daemon_protocol": str(daemon_protocol),
            "integration_protocol": str(PROTOCOL_VERSION),
        },
    )


@callback
def clear_protocol_gap_issue(hass: HomeAssistant, entry_id: str) -> None:
    """Remove the protocol issue."""
    ir.async_delete_issue(hass, DOMAIN, _issue_id(ISSUE_PROTOCOL_GAP, entry_id))


@callback
def async_check_protocol(
    hass: HomeAssistant, entry: QouchPotatoConfigEntry, capabilities: Capabilities
) -> None:
    """Create or clear the protocol issue for the version the daemon reports."""
    if is_protocol_gap_unsupported(capabilities.protocol_version):
        create_protocol_gap_issue(hass, entry, capabilities.protocol_version)
    else:
        clear_protocol_gap_issue(hass, entry.entry_id)


@callback
def create_mqtt_duplicate_issue(
    hass: HomeAssistant, entry: QouchPotatoConfigEntry
) -> None:
    """Report that the same appliance is also set up through MQTT discovery."""
    ir.async_create_issue(
        hass,
        DOMAIN,
        _issue_id(ISSUE_MQTT_DUPLICATE, entry.entry_id),
        is_fixable=False,
        severity=ir.IssueSeverity.WARNING,
        translation_key=ISSUE_MQTT_DUPLICATE,
        translation_placeholders={"name": entry.title},
    )


@callback
def clear_mqtt_duplicate_issue(hass: HomeAssistant, entry_id: str) -> None:
    """Remove the MQTT duplicate issue."""
    ir.async_delete_issue(hass, DOMAIN, _issue_id(ISSUE_MQTT_DUPLICATE, entry_id))


@callback
def async_check_mqtt_duplicate(
    hass: HomeAssistant, entry: QouchPotatoConfigEntry, capabilities: Capabilities
) -> None:
    """Create or clear the MQTT issue for what the daemon reports."""
    if capabilities.mqtt_discovery:
        create_mqtt_duplicate_issue(hass, entry)
    else:
        clear_mqtt_duplicate_issue(hass, entry.entry_id)


async def async_create_fix_flow(
    hass: HomeAssistant, issue_id: str, data: dict[str, str | int | float | None] | None
) -> RepairsFlow:
    """Return the fix flow (required by the repairs platform; no issue is fixable)."""
    return ConfirmRepairFlow()
