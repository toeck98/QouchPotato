"""Sensors: apps, games, installation, public IP, Jellyfin account, certificate."""

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Final, override

from homeassistant.components.sensor import SensorEntity, SensorEntityDescription
from homeassistant.components.sensor.const import SensorDeviceClass
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.util import dt as dt_util

from .const import APP_STATES, INSTALL_MODES
from .entity import QouchPotatoEntity, async_add_when, async_add_with_accounts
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
        options=list(APP_STATES),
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
    async_add_entities([RunningGameSensor(entry.runtime_data)])
    async_add_with_accounts(entry, async_add_entities, JellyfinAccountSensor)
    async_add_when(
        entry,
        async_add_entities,
        CertificateSensor,
        lambda runtime: runtime.tls is not None,
    )


class CertificateSensor(QouchPotatoEntity, SensorEntity):
    """When the certificate of the HTTPS listener expires."""

    _attr_device_class = SensorDeviceClass.TIMESTAMP
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "certificate_expiry")

    @property
    @override
    def native_value(self) -> datetime | None:
        """Return the end of validity, unknown without a usable certificate."""
        not_after = (self.runtime.tls or {}).get("not_after")
        return dt_util.parse_datetime(not_after) if isinstance(not_after, str) else None

    @property
    @override
    def extra_state_attributes(self) -> dict[str, Any]:
        """Return why the certificate files are not used, if so."""
        return {"error": (self.runtime.tls or {}).get("error")}


class RunningGameSensor(QouchPotatoEntity, SensorEntity):
    """Title of the running game, unknown while none runs."""

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "running_game")

    @property
    @override
    def native_value(self) -> str | None:
        """Return the title of the game."""
        game = self.runtime.gaming
        return game.title[:255] if game and game.title else None

    @property
    @override
    def extra_state_attributes(self) -> dict[str, Any] | None:
        """Return details of the game."""
        game = self.runtime.gaming
        if game is None:
            return None
        return {
            "appid": game.running_appid,
            "source": game.source,
            "started_at": game.started_at,
            "account_id": game.account_id,
        }


class JellyfinAccountSensor(QouchPotatoEntity, SensorEntity):
    """Jellyfin account that is playing, else the active profile."""

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "jellyfin_account")

    @property
    @override
    def available(self) -> bool:
        """Return True while accounts are connected."""
        return super().available and bool(self.runtime.profiles.jellyfin_accounts)

    @property
    @override
    def native_value(self) -> str | None:
        """Return the name of the account."""
        profiles = self.runtime.profiles
        playing = self.runtime.media_refs.account_id
        return profiles.label(playing or profiles.jellyfin_active)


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
