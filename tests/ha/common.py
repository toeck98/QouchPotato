"""Test data and fakes shared by the tests of the integration."""

import asyncio
from collections.abc import Callable, Coroutine
from typing import Any
from unittest.mock import AsyncMock

from custom_components.qouchpotato.client import Endpoint
from custom_components.qouchpotato.const import (
    CONF_PAIRED_DEVICE_ID,
    CONF_TLS,
    CONF_WOL_MAC,
)
from custom_components.qouchpotato.protocol import (
    HelloAck,
    parse_capabilities,
    parse_state,
)
from homeassistant.const import CONF_HOST, CONF_PORT, CONF_TOKEN, CONF_VERIFY_SSL

INSTANCE_ID = "test-instance"
OTHER_INSTANCE_ID = "other-instance"
HOST = "192.0.2.10"
PORT = 8080
# Built at runtime: secret scanners must not find literal tokens in the tests.
TOKEN = "test-" + "tok-" * 4 + "end"
NEW_TOKEN = "test-" + "new-" * 4 + "end"
WOL_MAC = ":".join(["02"] * 6)

ENDPOINT_INPUT = {
    CONF_HOST: HOST,
    CONF_PORT: PORT,
    CONF_TLS: False,
    CONF_VERIFY_SSL: True,
}
ENTRY_DATA = {**ENDPOINT_INPUT, CONF_TOKEN: TOKEN, CONF_PAIRED_DEVICE_ID: "device-1"}
ENTRY_OPTIONS = {
    "turn_off_mode": "suspend",
    "volume_mode": "keys",
    CONF_WOL_MAC: WOL_MAC,
}


def capabilities_doc(**overrides: Any) -> dict[str, Any]:
    """Return a ``GET /api/v1/capabilities`` document."""
    return {
        "protocol_version": 2,
        "instance_id": INSTANCE_ID,
        "version": "0.2.9",
        "install_mode": "system",
        "platform": "win32",
        "auth_required": True,
        "features": {
            "pairing": True,
            "self_update": True,
            "broker": True,
            "trailers": False,
            "immich": False,
            "ytmusic": False,
            "twitch": False,
        },
        "capabilities": {"cec": {"available": True, "source": "libcec"}},
        **overrides,
    }


def update_doc(**overrides: Any) -> dict[str, Any]:
    """Return a ``state.updates`` document with an available update."""
    return {
        "state": "available",
        "current_version": "0.2.9",
        "latest_version": "0.3.0",
        "release_url": "https://github.com/toeck98/QouchPotato/releases/tag/v0.3.0",
        "release_notes": "\n## Features\n\n- Home Assistant",
        "published_at": "2026-12-01T10:00:00Z",
        "installer_asset": None,
        "installer_size": None,
        "progress_pct": None,
        "can_install": True,
        "install_mode": "system",
        "reason": None,
        "last_check_at": "2026-12-02T10:00:00Z",
        "last_result": None,
        "blocked_versions": [],
        "deferred_source": None,
        "install_pending": False,
        **overrides,
    }


def state_doc(
    updates: dict[str, Any] | None = None, **overrides: Any
) -> dict[str, Any]:
    """Return a daemon state document."""
    state: dict[str, Any] = {
        "active_app": "launcher",
        "tv_cec_connected": True,
        "media": {
            "state": "playing",
            "title": "Private Title",
            "artist_or_series": None,
            "position_sec": 1,
            "duration_sec": 2,
            "position_at": None,
            "playback_rate": 1,
        },
        "vpn": {
            "connected": True,
            "provider": "nordvpn",
            "mode": "wireguard_service",
            "country": "CH",
            "city": None,
            "ip": "198.51.100.7",
            "isp": "Private ISP",
            "countries": ["CH"],
        },
        "ambilight": {
            "reachable": True,
            "enabled": True,
            "grabber_active": True,
            "brightness": 80,
            "mode": "ambilight",
            "active_effect": None,
            "effects": [],
            "color_rgb": [1, 2, 3],
        },
        "bluetooth": {
            "available": True,
            "powered": True,
            "scanning": False,
            "devices": [
                {
                    "id": WOL_MAC,
                    "name": "Private Gamepad",
                    "category": "gamepad",
                    "paired": True,
                    "connected": True,
                    "battery_percent": 50,
                    "rssi": None,
                }
            ],
        },
        **overrides,
    }
    if updates is not None:
        state["updates"] = updates
    return state


def diagnostics_doc(
    *, broker: bool | None = True, helper: bool | None = True, configured: bool = True
) -> dict[str, Any]:
    """Return the ``diagnostics`` part of ``GET /api/v1/diagnostics``."""
    return {
        "services": {
            "broker": {
                "configured": configured,
                "reachable": broker,
                "version": "0.2.9",
            },
            "win_helper": {
                "configured": configured,
                "reachable": helper,
                "version": None,
            },
        }
    }


def hello_ack(**overrides: Any) -> HelloAck:
    """Return the parsed HELLO_ACK."""
    capabilities = parse_capabilities(capabilities_doc(**overrides))
    return HelloAck(
        protocol_version=min(capabilities.protocol_version, 2),
        instance_id=capabilities.instance_id,
        server_version=capabilities.version,
        capabilities=capabilities,
    )


class FakeClient:
    """Stands in for ``QouchPotatoClient``; the test pushes the messages."""

    def __init__(self, session: Any, endpoint: Endpoint, token: str, **kwargs: Any):
        self.endpoint = endpoint
        self.token = token
        self.instance_id: str = kwargs["instance_id"]
        self.client_version: str = kwargs["client_version"]
        self.listener: Any = kwargs["listener"]
        self.async_close = AsyncMock()
        self.async_install_update = AsyncMock(
            return_value={"status": "started", "updates": update_doc()}
        )
        self.async_get_diagnostics = AsyncMock(return_value=diagnostics_doc())
        self.on_start: Callable[[FakeClient], None] = FakeClient.connect

    def start(
        self,
        create_task: Callable[[Coroutine[Any, Any, None]], asyncio.Task[None]],
    ) -> None:
        self.on_start(self)

    def connect(self, updates: dict[str, Any] | None = None, **hello: Any) -> None:
        """Simulate a successful (re-)connect."""
        self.listener.on_connected(hello_ack(**hello))
        self.push(update_doc() if updates is None else updates)

    def push(self, updates: dict[str, Any] | None) -> None:
        """Simulate a state change."""
        self.listener.on_state(parse_state(state_doc(updates)))
