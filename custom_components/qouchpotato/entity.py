"""Base entity of the QouchPotato integration."""

from typing import override

from homeassistant.const import CONF_HOST, CONF_PORT
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity import Entity

from .client import Endpoint
from .const import CONF_TLS, DEFAULT_NAME, DOMAIN
from .runtime import QouchPotatoRuntime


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
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, runtime.instance_id)},
            name=runtime.entry.title,
            manufacturer=DEFAULT_NAME,
            sw_version=runtime.capabilities.version,
            configuration_url=str(endpoint.url("/")),
        )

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
