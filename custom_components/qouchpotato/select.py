"""Selects: VPN country, Ambilight, Jellyfin profile, light of the screensaver."""

from typing import Final, override

from homeassistant.components.select import SelectEntity
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import DOMAIN
from .entity import (
    QouchPotatoAmbilightEntity,
    QouchPotatoEntity,
    async_add_with_accounts,
)
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime

PARALLEL_UPDATES = 1

AMBILIGHT_MODES: Final = ("ambilight", "bias_light", "effect", "off")
#: packages/protocol/src/settings.ts
AMBIENT_LIGHT_MODES: Final = ("grabber", "palette", "bias_light", "keep", "off")


async def async_setup_entry(
    hass: HomeAssistant,
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the selects."""
    runtime = entry.runtime_data
    async_add_entities(
        [
            QouchPotatoVpnCountrySelect(runtime),
            QouchPotatoAmbilightModeSelect(runtime),
            QouchPotatoAmbilightEffectSelect(runtime),
            QouchPotatoAmbientLightSelect(runtime),
        ]
    )
    async_add_with_accounts(entry, async_add_entities, JellyfinProfileSelect)


class JellyfinProfileSelect(QouchPotatoEntity, SelectEntity):
    """Jellyfin account whose content the launcher shows."""

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "jellyfin_profile")

    @property
    @override
    def available(self) -> bool:
        """Return True while accounts are connected."""
        return super().available and bool(self.options)

    @property
    @override
    def options(self) -> list[str]:
        """Return the names of the accounts."""
        return list(self.runtime.profiles.options)

    @property
    @override
    def current_option(self) -> str | None:
        """Return the active account, unknown while all accounts are shown."""
        profiles = self.runtime.profiles
        return profiles.label(profiles.jellyfin_active)

    @override
    async def async_select_option(self, option: str) -> None:
        """Switch the profile; the daemon refuses accounts protected by a PIN."""
        await self.runtime.async_command(
            "jellyfin.set_active_profile",
            {"id": self.runtime.profiles.options[option]},
        )


class QouchPotatoVpnCountrySelect(QouchPotatoEntity, SelectEntity):
    """Country of the VPN; selecting one connects."""

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "vpn_country")

    @property
    @override
    def available(self) -> bool:
        """Return True while the daemon offers countries."""
        return super().available and bool(self.options)

    @property
    @override
    def options(self) -> list[str]:
        """Return the configured countries."""
        return self.runtime.vpn_countries

    @property
    @override
    def current_option(self) -> str | None:
        """Return the country the VPN is connected to."""
        country = self.runtime.block("vpn").get("country")
        return country if country in self.options else None

    @override
    async def async_select_option(self, option: str) -> None:
        """Connect to a country."""
        await self.runtime.async_command("vpn.connect", {"country": option})


class QouchPotatoAmbilightModeSelect(QouchPotatoAmbilightEntity, SelectEntity):
    """Mode of the LEDs behind the TV."""

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "ambilight_mode")
        self._attr_options = list(AMBILIGHT_MODES)

    @property
    @override
    def current_option(self) -> str | None:
        """Return the active mode."""
        return self.mode if self.mode in AMBILIGHT_MODES else None

    @override
    async def async_select_option(self, option: str) -> None:
        """Change the mode."""
        params = {"mode": option}
        if option == "effect":
            # The daemon needs a name: keep the running effect or start the first one.
            effect = self.active_effect or next(iter(self.effects), None)
            if effect is None:
                raise ServiceValidationError(
                    translation_domain=DOMAIN, translation_key="no_effect"
                )
            params["effect"] = effect
        await self.runtime.async_command("ambilight.set", params)


class QouchPotatoAmbilightEffectSelect(QouchPotatoAmbilightEntity, SelectEntity):
    """Effect of Hyperion; selecting one switches to the effect mode."""

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "ambilight_effect")

    @property
    @override
    def available(self) -> bool:
        """Return True while Hyperion offers effects."""
        return super().available and bool(self.effects)

    @property
    @override
    def options(self) -> list[str]:
        """Return the effects."""
        return self.effects

    @property
    @override
    def current_option(self) -> str | None:
        """Return the running effect."""
        return self.active_effect if self.active_effect in self.effects else None

    @override
    async def async_select_option(self, option: str) -> None:
        """Start an effect."""
        await self.runtime.async_command(
            "ambilight.set", {"mode": "effect", "effect": option}
        )


class QouchPotatoAmbientLightSelect(QouchPotatoEntity, SelectEntity):
    """What the LEDs behind the TV do during the screensaver."""

    _attr_entity_category = EntityCategory.CONFIG
    _attr_entity_registry_enabled_default = False

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "ambient_light")
        self._attr_options = list(AMBIENT_LIGHT_MODES)

    @property
    @override
    def available(self) -> bool:
        """Return True while the setting is known."""
        return super().available and self.current_option is not None

    @property
    @override
    def current_option(self) -> str | None:
        """Return the setting."""
        value = self.runtime.setting("ambient", "ambilight")
        return value if value in AMBIENT_LIGHT_MODES else None

    @override
    async def async_select_option(self, option: str) -> None:
        """Change the setting."""
        await self.runtime.async_change_setting("ambient", "ambilight", option)
