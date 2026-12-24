"""Remote control: D-pad, navigation, media, volume and color keys."""

import asyncio
from collections.abc import Iterable
import re
from typing import Any, Final, override

from homeassistant.components.remote import RemoteEntity
from homeassistant.components.remote.const import (
    ATTR_DELAY_SECS,
    ATTR_NUM_REPEATS,
    DEFAULT_DELAY_SECS,
)
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import DOMAIN, REMOTE_KEYS
from .entity import QouchPotatoEntity
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime

PARALLEL_UPDATES = 1

#: Common names of other remote integrations.
ALIASES: Final = {
    "OK": "ENTER",
    "SELECT": "ENTER",
    "CENTER": "ENTER",
    "RETURN": "BACK",
    "PLAY": "PLAY_PAUSE",
    "PAUSE": "PLAY_PAUSE",
    "PREVIOUS": "PREV",
    "VOLUME_UP": "VOL_UP",
    "VOLUME_DOWN": "VOL_DOWN",
    "VOLUME_MUTE": "MUTE",
}


async def async_setup_entry(
    hass: HomeAssistant,
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the remote."""
    async_add_entities([QouchPotatoRemote(entry.runtime_data)])


def parse_key(command: str) -> str:
    """Return the key of a command such as ``up``, ``Vol Up`` or ``ok``."""
    name = re.sub(r"[\s-]+", "_", command.strip()).upper()
    key = ALIASES.get(name, name)
    if key not in REMOTE_KEYS:
        raise ServiceValidationError(
            translation_domain=DOMAIN,
            translation_key="unknown_command",
            translation_placeholders={
                "command": command,
                "commands": ", ".join(key.lower() for key in REMOTE_KEYS),
            },
        )
    return key


class QouchPotatoRemote(QouchPotatoEntity, RemoteEntity):
    """Presses the keys of the QouchPotato remote."""

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "remote")

    @property
    @override
    def is_on(self) -> bool:
        """Return True unless the TV is known to be off."""
        return self.runtime.powered

    @override
    async def async_turn_on(self, **kwargs: Any) -> None:
        """Switch the TV on."""
        await self.runtime.async_power("tv_on")

    @override
    async def async_turn_off(self, **kwargs: Any) -> None:
        """Switch the TV to standby."""
        await self.runtime.async_power("tv_standby")

    @override
    async def async_send_command(self, command: Iterable[str], **kwargs: Any) -> None:
        """Press keys one after the other."""
        # Everything is validated before the first key is pressed.
        keys = [parse_key(item) for item in command]
        delay: float = kwargs.get(ATTR_DELAY_SECS, DEFAULT_DELAY_SECS)
        first = True
        for _ in range(kwargs.get(ATTR_NUM_REPEATS, 1)):
            for key in keys:
                if not first:
                    await asyncio.sleep(delay)
                first = False
                await self.runtime.async_send_key(key)
