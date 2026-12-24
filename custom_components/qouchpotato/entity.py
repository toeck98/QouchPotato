"""Base entity of the QouchPotato integration."""

from collections.abc import Callable, Mapping
from typing import Any, override

from yarl import URL

from homeassistant.const import CONF_HOST, CONF_PORT
from homeassistant.core import callback
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity import Entity
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .client import Endpoint
from .const import CONF_TLS, DEFAULT_NAME, DOMAIN
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime


@callback
def async_add_when(
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
    create: Callable[[QouchPotatoRuntime], Entity],
    condition: Callable[[QouchPotatoRuntime], bool],
) -> None:
    """Add an entity as soon as the daemon reports what it is about."""
    runtime = entry.runtime_data
    added = False

    @callback
    def add() -> None:
        nonlocal added
        if not added and condition(runtime):
            added = True
            async_add_entities([create(runtime)])

    entry.async_on_unload(runtime.async_add_listener(add))
    add()


@callback
def async_add_with_accounts(
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
    create: Callable[[QouchPotatoRuntime], Entity],
) -> None:
    """Add an entity as soon as the daemon reports a Jellyfin account."""
    async_add_when(
        entry,
        async_add_entities,
        create,
        lambda runtime: bool(runtime.profiles.jellyfin_accounts),
    )


class QouchPotatoEntity(Entity):
    """Entity that follows the runtime data."""

    _attr_has_entity_name = True
    _attr_should_poll = False

    def __init__(self, runtime: QouchPotatoRuntime, key: str) -> None:
        """Initialize the entity."""
        self.runtime = runtime
        self._attr_translation_key = key
        self._attr_unique_id = f"{runtime.instance_id}_{key}"
        data = runtime.entry.data
        endpoint = Endpoint(
            data[CONF_HOST], data[CONF_PORT], data.get(CONF_TLS, False), True
        )
        #: Base address of the daemon, for the relative URLs it reports.
        self.daemon_url = endpoint.url("/")
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, runtime.instance_id)},
            name=runtime.entry.title,
            manufacturer=DEFAULT_NAME,
            sw_version=runtime.capabilities.version,
            configuration_url=str(self.daemon_url),
        )

    def absolute_url(self, value: object) -> str | None:
        """Return the address of something the daemon reports, mostly relative."""
        if not isinstance(value, str):
            return None
        try:
            url = self.daemon_url.join(URL(value))
        except ValueError:
            return None
        return str(url) if url.scheme in ("http", "https") else None

    @property
    @override
    def available(self) -> bool:
        """Return True while the daemon is connected."""
        return self.runtime.connected

    @override
    async def async_added_to_hass(self) -> None:
        """Follow the runtime data."""
        await super().async_added_to_hass()
        self.async_on_remove(self.runtime.async_add_listener(self.async_write_ha_state))


class QouchPotatoAmbilightEntity(QouchPotatoEntity):
    """Entity that controls the Ambilight."""

    @property
    @override
    def available(self) -> bool:
        """Return True while the daemon reaches Hyperion."""
        return super().available and self.ambilight.get("reachable") is True

    @property
    def ambilight(self) -> Mapping[str, Any]:
        """Return the Ambilight part of the state."""
        return self.runtime.block("ambilight")

    @property
    def mode(self) -> str:
        """Return the active mode, ``off`` while the LEDs are switched off."""
        mode = self.ambilight.get("mode")
        if self.ambilight.get("enabled") is not True or not isinstance(mode, str):
            return "off"
        return mode

    @property
    def effects(self) -> list[str]:
        """Return the names of the effects Hyperion offers."""
        effects = self.ambilight.get("effects")
        return list(effects) if isinstance(effects, list) else []

    @property
    def active_effect(self) -> str | None:
        """Return the name of the running effect."""
        effect = self.ambilight.get("active_effect")
        return effect if self.mode == "effect" and isinstance(effect, str) else None
