"""Sensors: active app, installation type and public IP address."""

from collections.abc import Callable
from dataclasses import dataclass
from typing import Final, override

from homeassistant.components.sensor import SensorEntity, SensorEntityDescription
from homeassistant.components.sensor.const import SensorDeviceClass
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import APPS, INSTALL_MODES
from .entity import QouchPotatoEntity
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime

PARALLEL_UPDATES = 0


@dataclass(frozen=True, kw_only=True)
class QouchPotatoSensorDescription(SensorEntityDescription):
    """Describes a sensor."""

    value: Callable[[QouchPotatoRuntime], str | None]


SENSORS: Final = (
    QouchPotatoSensorDescription(
        key="active_app",
        device_class=SensorDeviceClass.ENUM,
        options=list(APPS),
        value=lambda runtime: runtime.active_app,
    ),
    QouchPotatoSensorDescription(
        key="install_mode",
        device_class=SensorDeviceClass.ENUM,
        options=list(INSTALL_MODES),
        entity_category=EntityCategory.DIAGNOSTIC,
        entity_registry_enabled_default=False,
        value=lambda runtime: runtime.capabilities.install_mode,
    ),
    QouchPotatoSensorDescription(
        key="public_ip",
        entity_category=EntityCategory.DIAGNOSTIC,
        # Personal data: only recorded if the user asks for it.
        entity_registry_enabled_default=False,
        value=lambda runtime: runtime.block("vpn").get("ip"),
    ),
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the sensors."""
    async_add_entities(
        QouchPotatoSensor(entry.runtime_data, description) for description in SENSORS
    )


class QouchPotatoSensor(QouchPotatoEntity, SensorEntity):
    """A value reported by the daemon."""

    entity_description: QouchPotatoSensorDescription

    def __init__(
        self, runtime: QouchPotatoRuntime, description: QouchPotatoSensorDescription
    ) -> None:
        """Initialize the entity."""
        super().__init__(runtime, description.key)
        self.entity_description = description

    @property
    @override
    def native_value(self) -> str | None:
        """Return the value; a value of a newer daemon is unknown, not an error."""
        value = self.entity_description.value(self.runtime)
        options = self.entity_description.options
        return None if options is not None and value not in options else value
