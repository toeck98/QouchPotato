"""Diagnostic binary sensors of the QouchPotato appliance."""

from typing import Final, override

from homeassistant.components.binary_sensor import BinarySensorEntity
from homeassistant.components.binary_sensor.const import BinarySensorDeviceClass
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .entity import QouchPotatoEntity
from .runtime import (
    SERVICE_BROKER,
    SERVICE_HELPER,
    QouchPotatoConfigEntry,
    QouchPotatoRuntime,
)

PARALLEL_UPDATES = 0

SERVICE_KEYS: Final = {
    SERVICE_BROKER: "broker_problem",
    SERVICE_HELPER: "helper_problem",
}


async def async_setup_entry(
    hass: HomeAssistant,
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the binary sensors."""
    runtime = entry.runtime_data
    async_add_entities([QouchPotatoConnectionSensor(runtime)])
    added: set[str] = set()

    @callback
    def add_service_sensors() -> None:
        """Add a sensor for every component once the daemon reports it."""
        if new := runtime.services.keys() - added:
            added.update(new)
            async_add_entities(
                QouchPotatoServiceSensor(runtime, service) for service in sorted(new)
            )

    add_service_sensors()
    entry.async_on_unload(runtime.async_add_listener(add_service_sensors))


class QouchPotatoConnectionSensor(QouchPotatoEntity, BinarySensorEntity):
    """Whether Home Assistant is connected to the daemon."""

    _attr_device_class = BinarySensorDeviceClass.CONNECTIVITY
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the sensor."""
        super().__init__(runtime, "connection")

    @property
    @override
    def available(self) -> bool:
        """Return True: "disconnected" is a valid state of this sensor."""
        return True

    @property
    @override
    def is_on(self) -> bool:
        """Return True while connected."""
        return self.runtime.connected


class QouchPotatoServiceSensor(QouchPotatoEntity, BinarySensorEntity):
    """Problem with a native Windows component (broker service or helper)."""

    _attr_device_class = BinarySensorDeviceClass.PROBLEM
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, runtime: QouchPotatoRuntime, service: str) -> None:
        """Initialize the sensor."""
        super().__init__(runtime, SERVICE_KEYS[service])
        self._service = service

    @property
    @override
    def available(self) -> bool:
        """Return True while the daemon reports this component."""
        return super().available and self._service in self.runtime.services

    @property
    @override
    def is_on(self) -> bool | None:
        """Return True if the daemon cannot reach the component."""
        health = self.runtime.services.get(self._service)
        if health is None or health.reachable is None:
            return None
        return not health.reachable
