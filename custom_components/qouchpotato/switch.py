"""Switches: VPN, ambient inhibitor, screensaver and automatic updates."""

from typing import Any, Final, override

from homeassistant.components.switch import SwitchEntity
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import DOMAIN
from .entity import QouchPotatoEntity
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime

PARALLEL_UPDATES = 1

#: Key of the entity, section and name of the setting.
SETTING_SWITCHES: Final = (
    ("auto_update", "updates", "auto_install"),
    ("ambient_enabled", "ambient", "enabled"),
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the switches."""
    runtime = entry.runtime_data
    async_add_entities(
        [
            QouchPotatoVpnSwitch(runtime),
            QouchPotatoInhibitorSwitch(runtime),
            *(
                QouchPotatoSettingSwitch(runtime, *switch)
                for switch in SETTING_SWITCHES
            ),
        ]
    )


class QouchPotatoVpnSwitch(QouchPotatoEntity, SwitchEntity):
    """The VPN connection of the appliance."""

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "vpn")
        self._last_country: str | None = None

    @property
    @override
    def is_on(self) -> bool:
        """Return True while the VPN is connected."""
        return self.runtime.block("vpn").get("connected") is True

    @override
    async def async_turn_on(self, **kwargs: Any) -> None:
        """Connect to the previous country, or to the first one."""
        countries = self.runtime.vpn_countries
        country = self.runtime.block("vpn").get("country") or self._last_country
        if country not in countries:
            country = next(iter(countries), None)
        if country is None:
            raise ServiceValidationError(
                translation_domain=DOMAIN, translation_key="no_vpn_country"
            )
        await self.runtime.async_command("vpn.connect", {"country": country})

    @override
    async def async_turn_off(self, **kwargs: Any) -> None:
        """Disconnect."""
        self._last_country = self.runtime.block("vpn").get("country")
        await self.runtime.async_command("vpn.disconnect")


class QouchPotatoInhibitorSwitch(QouchPotatoEntity, SwitchEntity):
    """Blocks the ambient mode and automatic updates while it is on."""

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "ambient_inhibitor")

    @property
    @override
    def is_on(self) -> bool:
        """Return True while blocked (not reported before the first use)."""
        return self.runtime.block("activity").get("manual_inhibitor") is True

    async def _async_set(self, active: bool) -> None:
        await self.runtime.async_command(
            "activity.set_manual_inhibitor",
            {"active": active, "reason": "Home Assistant"},
        )

    @override
    async def async_turn_on(self, **kwargs: Any) -> None:
        """Block."""
        await self._async_set(True)

    @override
    async def async_turn_off(self, **kwargs: Any) -> None:
        """Allow again."""
        await self._async_set(False)


class QouchPotatoSettingSwitch(QouchPotatoEntity, SwitchEntity):
    """Something the appliance does by itself while it is idle."""

    _attr_entity_category = EntityCategory.CONFIG

    def __init__(
        self, runtime: QouchPotatoRuntime, key: str, section: str, setting: str
    ) -> None:
        """Initialize the entity."""
        super().__init__(runtime, key)
        self._section = section
        self._setting = setting

    @property
    @override
    def available(self) -> bool:
        """Return True while the setting is known."""
        return super().available and self.is_on is not None

    @property
    @override
    def is_on(self) -> bool | None:
        """Return the setting."""
        value = self.runtime.setting(self._section, self._setting)
        return value if isinstance(value, bool) else None

    @override
    async def async_turn_on(self, **kwargs: Any) -> None:
        """Turn it on."""
        await self.runtime.async_change_setting(self._section, self._setting, True)

    @override
    async def async_turn_off(self, **kwargs: Any) -> None:
        """Turn it off."""
        await self.runtime.async_change_setting(self._section, self._setting, False)
