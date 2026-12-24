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
# Form field only, never stored.
CONF_USE_TOKEN: Final = "use_token"

# Config entry options.
CONF_TURN_OFF_MODE: Final = "turn_off_mode"
CONF_VOLUME_MODE: Final = "volume_mode"
CONF_WOL_MAC: Final = "wol_mac"

# Actions of POST /api/v1/system/power that switch something off.
TURN_OFF_MODES: Final = ("tv_standby", "suspend", "poweroff")
DEFAULT_TURN_OFF_MODE: Final = "tv_standby"
# "keys": the VOL_UP / VOL_DOWN / MUTE remote keys; "none": no volume control.
VOLUME_MODES: Final = ("keys", "none")
DEFAULT_VOLUME_MODE: Final = "keys"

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
