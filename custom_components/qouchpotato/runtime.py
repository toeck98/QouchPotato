"""Runtime data of a config entry: the latest state pushed by the daemon."""

import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Final

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import CALLBACK_TYPE, HomeAssistant, callback
from homeassistant.helpers import device_registry as dr

from .client import QouchPotatoClient, QouchPotatoError
from .const import DOMAIN, LOGGER
from .protocol import (
    Capabilities,
    Event,
    HelloAck,
    JsonObject,
    ProtocolError,
    UpdateStatus,
    parse_update_status,
)
from .repairs import async_check_protocol, create_protocol_gap_issue

type QouchPotatoConfigEntry = ConfigEntry[QouchPotatoRuntime]

SERVICE_BROKER: Final = "broker"
SERVICE_HELPER: Final = "win_helper"
MONITORED_SERVICES: Final = (SERVICE_BROKER, SERVICE_HELPER)


@dataclass(frozen=True, slots=True)
class ServiceHealth:
    """Status of a native Windows component the daemon depends on."""

    reachable: bool | None
    version: str | None


@dataclass(eq=False)
class QouchPotatoRuntime:
    """Everything the entities need; implements ``client.ClientListener``."""

    hass: HomeAssistant
    entry: QouchPotatoConfigEntry
    instance_id: str
    capabilities: Capabilities
    client: QouchPotatoClient = field(init=False)
    state: JsonObject | None = None
    update_status: UpdateStatus | None = None
    #: Native components that are configured on the appliance.
    services: dict[str, ServiceHealth] = field(default_factory=dict)
    connected: bool = False
    #: The daemon said ``BYE update`` and has not come back yet.
    updating: bool = False
    auth_failed: bool = False
    #: Set by the first state, or as soon as there will not be one.
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    _listeners: set[Callable[[], None]] = field(default_factory=set)

    @callback
    def async_add_listener(self, listener: Callable[[], None]) -> CALLBACK_TYPE:
        """Call the listener after every change; returns the unsubscribe function."""
        self._listeners.add(listener)

        @callback
        def remove() -> None:
            self._listeners.discard(listener)

        return remove

    @callback
    def _notify(self) -> None:
        for listener in tuple(self._listeners):
            listener()

    # ---- ClientListener ------------------------------------------------------

    @callback
    def on_connected(self, hello: HelloAck) -> None:
        """Store the capabilities and the (possibly new) version of the daemon."""
        self.capabilities = hello.capabilities
        async_check_protocol(self.hass, self.entry, hello.capabilities)
        registry = dr.async_get(self.hass)
        device = registry.async_get_device_by_identifier(
            (DOMAIN, self.instance_id), self.entry.entry_id
        )
        if device is not None and device.sw_version != hello.server_version:
            registry.async_update_device(device.id, sw_version=hello.server_version)

    @callback
    def on_state(self, state: JsonObject) -> None:
        """Store a new state document."""
        reconnected = not self.connected
        self.state = state
        self.connected = True
        self.updating = False
        self._set_update_status(state.get("updates"))
        self.ready.set()
        self._notify()
        if reconnected:
            self.entry.async_create_background_task(
                self.hass, self.async_refresh_services(), f"{DOMAIN} services"
            )

    @callback
    def on_event(self, event: Event) -> None:
        """Handle a named event (none of today's events concern an entity)."""
        LOGGER.debug("Event %s", event.name)

    @callback
    def on_disconnected(self, *, updating: bool) -> None:
        """Mark the daemon as unreachable; the last known state is kept."""
        if not self.connected and self.updating == updating:
            return
        self.connected = False
        self.updating = updating
        self._notify()

    @callback
    def on_auth_failed(self) -> None:
        """Ask the user to pair again."""
        self.auth_failed = True
        self.ready.set()
        self.entry.async_start_reauth(self.hass)

    @callback
    def on_protocol_mismatch(self) -> None:
        """Tell the user that daemon and integration do not fit together."""
        create_protocol_gap_issue(
            self.hass, self.entry, self.capabilities.protocol_version
        )

    # ---- updates and services ------------------------------------------------

    @callback
    def _set_update_status(self, value: object) -> None:
        if value is None:
            self.update_status = None
            return
        try:
            self.update_status = parse_update_status(value)
        except ProtocolError as err:
            # Unknown is honest, an outdated "up to date" would not be.
            LOGGER.debug("Ignoring an invalid update status: %s", err)
            self.update_status = None

    @callback
    def async_set_install_pending(self) -> None:
        """Show a deferred install right away; the next state confirms it."""
        if self.update_status is not None and not self.update_status.install_pending:
            self.update_status = replace(self.update_status, install_pending=True)
            self._notify()

    async def async_refresh_services(self) -> None:
        """Read the health of broker and helper from the daemon's diagnostics."""
        if not self.connected:
            return
        try:
            report = await self.client.async_get_diagnostics()
        except QouchPotatoError as err:
            LOGGER.debug("Cannot read the daemon diagnostics: %s", err)
            return
        reported = (report or {}).get("services")
        if not isinstance(reported, dict):
            reported = {}
        services: dict[str, ServiceHealth] = {}
        for key in MONITORED_SERVICES:
            service = reported.get(key)
            if not isinstance(service, dict) or service.get("configured") is not True:
                continue
            reachable = service.get("reachable")
            version = service.get("version")
            services[key] = ServiceHealth(
                reachable=reachable if isinstance(reachable, bool) else None,
                version=version if isinstance(version, str) else None,
            )
        if services != self.services:
            self.services = services
            self._notify()
