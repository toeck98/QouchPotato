"""Constants of the QouchPotato integration."""

import logging
from typing import Final

DOMAIN: Final = "qouchpotato"
LOGGER: Final = logging.getLogger(__package__)

DEFAULT_NAME: Final = "QouchPotato"
DEFAULT_PORT: Final = 8080

# Config entry data (host, port, verify_ssl and token use the Home Assistant constants).
CONF_TLS: Final = "tls"
CONF_PAIRED_DEVICE_ID: Final = "paired_device_id"
# What the appliance reported last: lets the integration start while it is off.
CONF_LAST_SEEN: Final = "last_seen"
# Form field only, never stored.
CONF_USE_TOKEN: Final = "use_token"

# Config entry options.
CONF_TURN_OFF_MODE: Final = "turn_off_mode"
CONF_VOLUME_MODE: Final = "volume_mode"
CONF_WOL_MAC: Final = "wol_mac"

TURN_OFF_TV: Final = "cec_standby"
TURN_OFF_SLEEP: Final = "pc_sleep"
TURN_OFF_BOTH: Final = "both"
TURN_OFF_SHUTDOWN: Final = "poweroff"
TURN_OFF_MODES: Final = (
    TURN_OFF_TV,
    TURN_OFF_SLEEP,
    TURN_OFF_BOTH,
    TURN_OFF_SHUTDOWN,
)
DEFAULT_TURN_OFF_MODE: Final = TURN_OFF_TV
VOLUME_WINDOWS: Final = "windows"
VOLUME_CEC: Final = "cec"
VOLUME_NONE: Final = "none"
VOLUME_MODES: Final = (VOLUME_WINDOWS, VOLUME_CEC, VOLUME_NONE)
DEFAULT_VOLUME_MODE: Final = VOLUME_WINDOWS

# Commands and events (packages/protocol/src/constants.ts).
APPS: Final = {
    "launcher": "Launcher",
    "youtube": "YouTube",
    "jellyfin": "Jellyfin",
    "twitch": "Twitch",
    "steam": "Steam",
    "emulationstation": "EmulationStation",
    "moonlight": "Moonlight",
    # Closes the launcher and shows Windows; launching anything else comes back.
    "desktop": "Windows desktop",
}
# ``state.active_app`` also reports apps that cannot be launched.
APP_STATES: Final = {
    **{k: v for k, v in APPS.items() if k != "desktop"},
    "steam_game": "Steam game",
    "desktop": APPS["desktop"],
}
GAMING_APPS: Final = frozenset({"steam", "emulationstation", "moonlight", "steam_game"})
INSTALL_MODES: Final = ("system", "user", "dev")
VOLUME_KEYS: Final = frozenset({"VOL_UP", "VOL_DOWN", "MUTE"})
REMOTE_KEYS: Final = (
    "UP",
    "DOWN",
    "LEFT",
    "RIGHT",
    "ENTER",
    "BACK",
    "HOME",
    "PLAY_PAUSE",
    "STOP",
    "NEXT",
    "PREV",
    "VOL_UP",
    "VOL_DOWN",
    "MUTE",
    "RED",
    "GREEN",
    "YELLOW",
    "BLUE",
)
EVENT_REMOTE_KEY: Final = "remote_key"
MAX_TEXT_LENGTH: Final = 4000

# WebSocket protocol (packages/protocol/src/constants.ts).
PROTOCOL_VERSION: Final = 2
SUPPORTED_PROTOCOLS: Final = (1, 2)
WS_PATH: Final = "/ws"
# Today's daemon has no separate "updates" topic (the status is part of "state") and
# ignores topics it does not know.
WS_TOPICS: Final = ("state", "updates", "events")
CLIENT_NAME: Final = "Home Assistant"
CLIENT_KIND: Final = "ha"
PAIRING_ROLE: Final = "ha"

BYE_UPDATE: Final = "update"
BYE_TOKEN_REVOKED: Final = "token_revoked"
BYE_PROTOCOL_MISMATCH: Final = "protocol_mismatch"
