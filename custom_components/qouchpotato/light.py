"""Light: the Ambilight behind the TV (Hyperion)."""

from typing import Any, Final, override

from homeassistant.components.light import LightEntity
from homeassistant.components.light.const import (
    ATTR_BRIGHTNESS,
    ATTR_EFFECT,
    ColorMode,
    LightEntityFeature,
)
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.util.color import brightness_to_value, value_to_brightness

from .entity import QouchPotatoAmbilightEntity
from .protocol import JsonObject
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime

PARALLEL_UPDATES = 1

BRIGHTNESS_SCALE: Final = (1, 100)
#: Modes offered as effects in front of the effects of Hyperion.
EFFECT_MODES: Final = ("ambilight", "bias_light")


async def async_setup_entry(
    hass: HomeAssistant,
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the light."""
    async_add_entities([QouchPotatoLight(entry.runtime_data)])


class QouchPotatoLight(QouchPotatoAmbilightEntity, LightEntity):
    """The LEDs behind the TV."""

    _attr_color_mode = ColorMode.BRIGHTNESS
    _attr_supported_features = LightEntityFeature.EFFECT

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "ambilight")
        self._attr_supported_color_modes = {ColorMode.BRIGHTNESS}

    @property
    @override
    def is_on(self) -> bool:
        """Return True while the LEDs are on."""
        return self.mode != "off"

    @property
    @override
    def brightness(self) -> int | None:
        """Return the brightness from 1 to 255."""
        value = self.ambilight.get("brightness")
        if not isinstance(value, int | float):
            return None
        return value_to_brightness(BRIGHTNESS_SCALE, value)

    @property
    @override
    def effect_list(self) -> list[str]:
        """Return the modes and the effects Hyperion currently offers."""
        return [*EFFECT_MODES, *self.effects]

    @property
    @override
    def effect(self) -> str | None:
        """Return the active mode or effect."""
        return self.active_effect if self.mode == "effect" else self.mode

    @override
    async def async_turn_on(self, **kwargs: Any) -> None:
        """Switch the LEDs on or change them."""
        patch: JsonObject = {}
        effect = kwargs.get(ATTR_EFFECT)
        if effect in EFFECT_MODES:
            patch["mode"] = effect
        elif effect is not None:
            patch |= {"mode": "effect", "effect": effect}
        elif not self.is_on:
            patch["enabled"] = True
        if (brightness := kwargs.get(ATTR_BRIGHTNESS)) is not None:
            value = round(brightness_to_value(BRIGHTNESS_SCALE, brightness))
            patch["brightness"] = max(1, value)
        await self.runtime.async_command("ambilight.set", patch or {"enabled": True})

    @override
    async def async_turn_off(self, **kwargs: Any) -> None:
        """Switch the LEDs off."""
        await self.runtime.async_command("ambilight.set", {"enabled": False})
