"""Numbers: rarely changed runtime settings of the daemon."""

from dataclasses import dataclass
from typing import Final, override

from homeassistant.components.number import NumberEntity, NumberEntityDescription
from homeassistant.components.number.const import NumberDeviceClass, NumberMode
from homeassistant.const import EntityCategory, UnitOfInformation, UnitOfTime
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .entity import QouchPotatoEntity
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime

PARALLEL_UPDATES = 1


@dataclass(frozen=True, kw_only=True)
class QouchPotatoNumberDescription(NumberEntityDescription):
    """Describes a setting (limits: packages/protocol/src/settings.ts)."""

    section: str
    setting: str
    integer: bool = False


NUMBERS: Final = (
    QouchPotatoNumberDescription(
        key="ambient_idle_timeout",
        section="ambient",
        setting="idle_start_minutes",
        integer=True,
        device_class=NumberDeviceClass.DURATION,
        native_unit_of_measurement=UnitOfTime.MINUTES,
        native_min_value=1,
        native_max_value=240,
        native_step=1,
    ),
    QouchPotatoNumberDescription(
        key="ambient_tv_standby",
        section="ambient",
        setting="tv_standby_after_min",
        integer=True,
        device_class=NumberDeviceClass.DURATION,
        native_unit_of_measurement=UnitOfTime.MINUTES,
        native_min_value=0,
        native_max_value=1440,
        native_step=5,
    ),
    QouchPotatoNumberDescription(
        key="trailer_cache_budget",
        section="trailers",
        setting="max_cache_gb",
        device_class=NumberDeviceClass.DATA_SIZE,
        native_unit_of_measurement=UnitOfInformation.GIGABYTES,
        native_min_value=0.5,
        native_max_value=1000,
        native_step=0.5,
    ),
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the numbers."""
    async_add_entities(
        QouchPotatoNumber(entry.runtime_data, description) for description in NUMBERS
    )


class QouchPotatoNumber(QouchPotatoEntity, NumberEntity):
    """A numeric setting of the daemon."""

    entity_description: QouchPotatoNumberDescription
    _attr_entity_category = EntityCategory.CONFIG
    _attr_entity_registry_enabled_default = False
    _attr_mode = NumberMode.BOX

    def __init__(
        self, runtime: QouchPotatoRuntime, description: QouchPotatoNumberDescription
    ) -> None:
        """Initialize the entity."""
        super().__init__(runtime, description.key)
        self.entity_description = description

    @property
    @override
    def available(self) -> bool:
        """Return True while the setting is known."""
        return super().available and self.native_value is not None

    @property
    @override
    def native_value(self) -> float | None:
        """Return the setting."""
        description = self.entity_description
        value = self.runtime.setting(description.section, description.setting)
        return value if isinstance(value, int | float) else None

    @override
    async def async_set_native_value(self, value: float) -> None:
        """Change the setting."""
        description = self.entity_description
        await self.runtime.async_change_setting(
            description.section,
            description.setting,
            round(value) if description.integer else value,
        )
