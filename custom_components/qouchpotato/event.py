"""Event: keys pressed on the remote of the TV (HDMI-CEC)."""

from typing import override

from homeassistant.components.event import EventDeviceClass, EventEntity
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import EVENT_REMOTE_KEY, REMOTE_KEYS
from .entity import QouchPotatoEntity
from .protocol import Event
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime

PARALLEL_UPDATES = 0


async def async_setup_entry(
    hass: HomeAssistant,
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the event entity."""
    async_add_entities([QouchPotatoRemoteKeyEvent(entry.runtime_data)])


class QouchPotatoRemoteKeyEvent(QouchPotatoEntity, EventEntity):
    """Fires for every key of the TV remote."""

    _attr_device_class = EventDeviceClass.BUTTON
    _attr_entity_registry_enabled_default = False

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "remote_key")
        self._attr_event_types = [key.lower() for key in REMOTE_KEYS]

    @override
    async def async_added_to_hass(self) -> None:
        """Listen to the events of the daemon."""
        await super().async_added_to_hass()
        self.async_on_remove(self.runtime.async_add_event_listener(self._handle_event))

    @callback
    def _handle_event(self, event: Event) -> None:
        if event.name != EVENT_REMOTE_KEY or not isinstance(event.payload, dict):
            return
        key = str(event.payload.get("key")).lower()
        if key not in self.event_types:
            return  # A key this version does not know yet.
        self._trigger_event(key)
        self.async_write_ha_state()
