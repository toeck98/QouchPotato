"""Diagnostics of the QouchPotato integration.

Only selected fields are exported: the state document also contains the public IP
address, media titles and Bluetooth device names, which do not belong into a bug
report. Free texts are left out because they may contain paths of the appliance.
"""

from dataclasses import asdict
from typing import Any, Final

from homeassistant.components.diagnostics import REDACTED, async_redact_data
from homeassistant.const import CONF_HOST, CONF_TOKEN
from homeassistant.core import HomeAssistant

from .const import CONF_PAIRED_DEVICE_ID, CONF_WOL_MAC
from .protocol import JsonObject, UpdateStatus
from .runtime import QouchPotatoConfigEntry

TO_REDACT: Final = {CONF_HOST, CONF_TOKEN, CONF_PAIRED_DEVICE_ID, CONF_WOL_MAC}
STATE_FIELDS: Final = {
    "media": ("state", "source"),
    "music": ("status", "state"),
    "vpn": ("connected", "mode"),
    "ambilight": ("reachable", "enabled", "mode"),
    "bluetooth": ("available", "powered", "scanning"),
    "activity": ("manual_inhibitor",),
}


def _state_summary(state: JsonObject | None) -> JsonObject | None:
    if state is None:
        return None
    summary: JsonObject = {
        "active_app": state.get("active_app"),
        "tv_cec_connected": state.get("tv_cec_connected"),
    }
    for block, keys in STATE_FIELDS.items():
        value = state.get(block)
        if isinstance(value, dict):
            summary[block] = {key: value.get(key) for key in keys}
    return summary


def _update_summary(status: UpdateStatus | None) -> JsonObject | None:
    if status is None:
        return None
    summary = asdict(status)
    del summary["release_notes"]
    return summary


def _scrub(value: Any, secrets: tuple[str, ...]) -> Any:
    """Replace secrets that ended up inside other strings."""
    if isinstance(value, str):
        for secret in secrets:
            value = value.replace(secret, REDACTED)
        return value
    if isinstance(value, dict):
        return {key: _scrub(item, secrets) for key, item in value.items()}
    if isinstance(value, list):
        return [_scrub(item, secrets) for item in value]
    return value


async def async_get_config_entry_diagnostics(
    hass: HomeAssistant, entry: QouchPotatoConfigEntry
) -> dict[str, Any]:
    """Return redacted diagnostics for a config entry."""
    runtime = entry.runtime_data
    capabilities = runtime.capabilities
    data: JsonObject = {
        "entry": {
            "data": async_redact_data(dict(entry.data), TO_REDACT),
            "options": async_redact_data(dict(entry.options), TO_REDACT),
        },
        "connected": runtime.connected,
        "updating": runtime.updating,
        "daemon": {
            "version": capabilities.version,
            "protocol_version": capabilities.protocol_version,
            "install_mode": capabilities.install_mode,
            "platform": capabilities.platform,
            "features": dict(capabilities.features),
            "mqtt_discovery": capabilities.mqtt_discovery,
            "wol_mac_known": capabilities.wol_mac is not None,
            "capabilities": {
                key: {
                    "available": value.get("available"),
                    "degraded": value.get("degraded", False),
                    "source": value.get("source"),
                }
                for key, value in capabilities.entries.items()
            },
        },
        "services": {key: asdict(value) for key, value in runtime.services.items()},
        "updates": _update_summary(runtime.update_status),
        "state": _state_summary(runtime.state),
    }
    secrets = (
        runtime.instance_id,
        *filter(None, (runtime.wol_mac, capabilities.wol_mac)),
        *(
            value
            for key in TO_REDACT
            if (value := entry.data.get(key) or entry.options.get(key))
        ),
    )
    scrubbed: dict[str, Any] = _scrub(data, secrets)
    return scrubbed
