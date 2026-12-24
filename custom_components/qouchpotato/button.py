"""Buttons: one-time actions of the appliance."""

from dataclasses import dataclass, field
from typing import Final, override

from homeassistant.components.button import ButtonEntity, ButtonEntityDescription
from homeassistant.components.button.const import ButtonDeviceClass
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .entity import QouchPotatoEntity
from .protocol import JsonObject
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime

PARALLEL_UPDATES = 1


@dataclass(frozen=True, kw_only=True)
class QouchPotatoButtonDescription(ButtonEntityDescription):
    """Describes the REQUEST behind a button."""

    method: str
    params: JsonObject | None = field(default=None, hash=False)
    #: Feature flag of the daemon; the button is unavailable without it.
    feature: str | None = None


BUTTONS: Final = (
    QouchPotatoButtonDescription(
        key="check_updates",
        device_class=ButtonDeviceClass.UPDATE,
        entity_category=EntityCategory.CONFIG,
        method="updates.check",
    ),
    QouchPotatoButtonDescription(
        key="tv_standby", method="system.power", params={"action": "tv_standby"}
    ),
    # Older daemons do not report these features; none restarts itself yet.
    QouchPotatoButtonDescription(
        key="start_ambient", method="ambient.start", feature="ambient"
    ),
    QouchPotatoButtonDescription(
        key="restart_daemon",
        device_class=ButtonDeviceClass.RESTART,
        entity_category=EntityCategory.CONFIG,
        method="system.restart_daemon",
        feature="daemon_restart",
    ),
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the buttons."""
    async_add_entities(
        QouchPotatoButton(entry.runtime_data, description) for description in BUTTONS
    )


class QouchPotatoButton(QouchPotatoEntity, ButtonEntity):
    """Sends a REQUEST when pressed."""

    entity_description: QouchPotatoButtonDescription

    def __init__(
        self, runtime: QouchPotatoRuntime, description: QouchPotatoButtonDescription
    ) -> None:
        """Initialize the entity."""
        super().__init__(runtime, description.key)
        self.entity_description = description

    @property
    @override
    def available(self) -> bool:
        """Return True while the daemon supports the action."""
        feature = self.entity_description.feature
        return super().available and (
            feature is None or self.runtime.capabilities.features.get(feature, False)
        )

    @override
    async def async_press(self) -> None:
        """Run the action."""
        description = self.entity_description
        await self.runtime.async_command(description.method, description.params)
