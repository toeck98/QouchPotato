"""Runtime data of a config entry: the latest state pushed by the daemon."""

import asyncio
from collections.abc import Callable, Generator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from typing import Any, Final

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import CALLBACK_TYPE, HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import device_registry as dr

from .client import (
    CannotConnectError,
    QouchPotatoClient,
    QouchPotatoError,
    RequestError,
)
from .const import (
    CONF_LAST_SEEN,
    CONF_VOLUME_MODE,
    CONF_WOL_MAC,
    DEFAULT_VOLUME_MODE,
    DOMAIN,
    GAMING_APPS,
    LOGGER,
    VOLUME_CEC,
    VOLUME_KEYS,
)
from .protocol import (
    Capabilities,
    Event,
    Gaming,
    HelloAck,
    JsonObject,
    MediaRefs,
    Profiles,
    ProtocolError,
    UpdateStatus,
    parse_gaming,
    parse_media_refs,
    parse_profiles,
    parse_update_status,
)
from .repairs import (
    async_check_mqtt_duplicate,
    async_check_protocol,
    create_protocol_gap_issue,
)

type QouchPotatoConfigEntry = ConfigEntry[QouchPotatoRuntime]

SERVICE_BROKER: Final = "broker"
SERVICE_HELPER: Final = "win_helper"
MONITORED_SERVICES: Final = (SERVICE_BROKER, SERVICE_HELPER)

#: An appliance that falls asleep often does not get around to answering.
POWER_DOWN_TIMEOUT: Final = 10.0
POWER_DOWN_ACTIONS: Final = frozenset({"suspend", "poweroff"})


@contextmanager
def translated_errors() -> Generator[None]:
    """Turn the errors of the client into translated Home Assistant errors."""
    try:
        yield
    except RequestError as err:
        raise HomeAssistantError(
            translation_domain=DOMAIN,
            translation_key="request_refused",
            translation_placeholders={"reason": err.message or err.code},
        ) from err
    except QouchPotatoError as err:
        raise HomeAssistantError(
            translation_domain=DOMAIN, translation_key="cannot_connect"
        ) from err


def cached_capabilities(entry: QouchPotatoConfigEntry) -> Capabilities | None:
    """Return what is known about an appliance that is switched off."""
    last_seen = entry.data.get(CONF_LAST_SEEN)
    if last_seen is None or entry.unique_id is None:
        return None
    return Capabilities(
        instance_id=entry.unique_id, features={}, entries={}, **last_seen
    )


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
    #: HTTPS listener with its certificate, None unless it is switched on.
    tls: JsonObject | None = None
    #: Runtime settings of the daemon, None while unknown.
    settings: JsonObject | None = None
    connected: bool = False
    #: The daemon said ``BYE update`` and has not come back yet.
    updating: bool = False
    auth_failed: bool = False
    #: HDMI-CEC has reported the TV as switched on at least once.
    tv_seen: bool = False
    #: Set by the first state, or as soon as there will not be one.
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    _listeners: set[Callable[[], None]] = field(default_factory=set)
    _event_listeners: set[Callable[[Event], None]] = field(default_factory=set)

    # ---- state ---------------------------------------------------------------

    def block(self, name: str) -> Mapping[str, Any]:
        """Return a part of the state, empty if the daemon does not report it."""
        value = (self.state or {}).get(name)
        return value if isinstance(value, dict) else {}

    @property
    def active_app(self) -> str | None:
        """Return the app in the foreground."""
        app = (self.state or {}).get("active_app")
        return app if isinstance(app, str) else None

    @property
    def vpn_countries(self) -> list[str]:
        """Return the countries the VPN offers."""
        countries = self.block("vpn").get("countries")
        return list(countries) if isinstance(countries, list) else []

    @property
    def profiles(self) -> Profiles:
        """Return the viewer profiles."""
        return parse_profiles((self.state or {}).get("profiles"))

    @property
    def gaming(self) -> Gaming | None:
        """Return the running game."""
        return parse_gaming((self.state or {}).get("gaming"))

    @property
    def is_gaming(self) -> bool:
        """Return True while a game runs.

        Without game detection (older daemons) the app in the foreground decides, as
        it does for EmulationStation, whose games are not reported.
        """
        if "gaming" not in (self.state or {}):
            return self.active_app in GAMING_APPS
        return self.gaming is not None or self.active_app in {
            "emulationstation",
            "moonlight",
        }

    @property
    def media_refs(self) -> MediaRefs:
        """Return item, artwork and account of the current media."""
        return parse_media_refs(self.block("media"))

    @property
    def tv_on(self) -> bool:
        """Return True if HDMI-CEC reports that the TV is switched on."""
        return (self.state or {}).get("tv_cec_connected") is True

    @property
    def powered(self) -> bool:
        """Return False if the appliance or the TV is switched off.

        Without HDMI-CEC the TV is never seen, then only the appliance counts.
        """
        return self.connected and (self.tv_on or not self.tv_seen)

    @property
    def wol_mac(self) -> str | None:
        """Return the configured or reported MAC address for Wake-on-LAN."""
        last_seen: Mapping[str, Any] = self.entry.data.get(CONF_LAST_SEEN, {})
        mac: str | None = (
            self.entry.options.get(CONF_WOL_MAC)
            or self.capabilities.wol_mac
            or last_seen.get(CONF_WOL_MAC)
        )
        return mac

    @callback
    def async_add_listener(self, listener: Callable[[], None]) -> CALLBACK_TYPE:
        """Call the listener after every change; returns the unsubscribe function."""
        self._listeners.add(listener)

        @callback
        def remove() -> None:
            self._listeners.discard(listener)

        return remove

    @callback
    def async_add_event_listener(
        self, listener: Callable[[Event], None]
    ) -> CALLBACK_TYPE:
        """Call the listener for every named event of the daemon."""
        self._event_listeners.add(listener)

        @callback
        def remove() -> None:
            self._event_listeners.discard(listener)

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
        async_check_mqtt_duplicate(self.hass, self.entry, hello.capabilities)
        self._remember(hello.capabilities)
        registry = dr.async_get(self.hass)
        device = registry.async_get_device_by_identifier(
            (DOMAIN, self.instance_id), self.entry.entry_id
        )
        if device is not None and device.sw_version != hello.server_version:
            registry.async_update_device(device.id, sw_version=hello.server_version)

    @callback
    def _remember(self, capabilities: Capabilities) -> None:
        """Keep what is needed to start (and wake) while the appliance is off."""
        data = self.entry.data
        previous = data.get(CONF_LAST_SEEN, {})
        last_seen = {
            "protocol_version": capabilities.protocol_version,
            "version": capabilities.version,
            "install_mode": capabilities.install_mode,
            "platform": capabilities.platform,
            CONF_WOL_MAC: capabilities.wol_mac or previous.get(CONF_WOL_MAC),
        }
        if last_seen != previous:
            self.hass.config_entries.async_update_entry(
                self.entry, data={**data, CONF_LAST_SEEN: last_seen}
            )

    @callback
    def on_state(self, state: JsonObject) -> None:
        """Store a new state document."""
        reconnected = not self.connected
        self.state = state
        self.connected = True
        self.updating = False
        self.tv_seen = self.tv_seen or self.tv_on
        self._set_update_status(state.get("updates"))
        self.ready.set()
        self._notify()
        if reconnected:
            self.entry.async_create_background_task(
                self.hass, self.async_refresh(), f"{DOMAIN} refresh"
            )

    @callback
    def on_event(self, event: Event) -> None:
        """Forward a named event."""
        LOGGER.debug("Event %s", event.name)
        for listener in tuple(self._event_listeners):
            listener(event)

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

    async def async_refresh(self) -> None:
        """Read what the daemon does not push."""
        await self.async_refresh_services()
        await self.async_refresh_settings()

    async def async_refresh_settings(self) -> None:
        """Read the runtime settings."""
        if not self.connected:
            return
        try:
            settings = await self.client.async_get_settings()
        except QouchPotatoError as err:
            LOGGER.debug("Cannot read the settings: %s", err)
            return
        self._set_settings(settings)

    @callback
    def _set_settings(self, settings: JsonObject | None) -> None:
        if settings != self.settings:
            self.settings = settings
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
        tls = reported.get("tls")
        if not isinstance(tls, dict):
            tls = None
        if services != self.services or tls != self.tls:
            self.services = services
            self.tls = tls
            self._notify()

    # ---- commands ------------------------------------------------------------

    async def async_command(self, method: str, params: JsonObject | None = None) -> Any:
        """Send a REQUEST; failures become translated Home Assistant errors."""
        with translated_errors():
            return await self.client.async_request(method, params)

    async def async_get_catalog(self, section: str, profile: str) -> list[JsonObject]:
        """Return the rows of a catalog section as one account sees them."""
        with translated_errors():
            return await self.client.async_get_catalog(section, profile)

    async def async_get_music_library(self) -> JsonObject:
        """Return the favourites and what was played recently."""
        with translated_errors():
            return await self.client.async_get_music_library()

    async def async_play(self, request: JsonObject) -> JsonObject:
        """Start a catalog item."""
        with translated_errors():
            return await self.client.async_play(request)

    async def async_send_key(self, key: str) -> None:
        """Press a remote key; volume keys go where the options say."""
        params = {"key": key}
        volume_mode = self.entry.options.get(CONF_VOLUME_MODE, DEFAULT_VOLUME_MODE)
        if key in VOLUME_KEYS and volume_mode == VOLUME_CEC:
            params["target"] = "cec"
        await self.async_command("input.key", params)

    async def async_power(self, action: str) -> None:
        """Run a power action; losing the connection is how a power-down succeeds."""
        params = {"action": action}
        if action not in POWER_DOWN_ACTIONS or not self.connected:
            await self.async_command("system.power", params)
            return
        try:
            async with asyncio.timeout(POWER_DOWN_TIMEOUT):
                await self.async_command("system.power", params)
        except TimeoutError:
            LOGGER.debug("No answer to %s: the appliance is going down", action)
        except HomeAssistantError as err:
            if not isinstance(err.__cause__, CannotConnectError):
                raise
            LOGGER.debug("Connection lost during %s", action)

    async def async_change_setting(self, section: str, key: str, value: Any) -> None:
        """Change one runtime setting."""
        try:
            settings = await self.client.async_patch_settings({section: {key: value}})
        except RequestError as err:
            if err.code == "forbidden":
                raise HomeAssistantError(
                    translation_domain=DOMAIN, translation_key="settings_read_only"
                ) from err
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="request_refused",
                translation_placeholders={"reason": err.message or err.code},
            ) from err
        except QouchPotatoError as err:
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="cannot_connect"
            ) from err
        self._set_settings(settings)

    def setting(self, section: str, key: str) -> Any:
        """Return one runtime setting, None if it is unknown."""
        values = (self.settings or {}).get(section)
        return values.get(key) if isinstance(values, dict) else None
