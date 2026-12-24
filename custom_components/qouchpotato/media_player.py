"""Media player: playback, volume, apps and power of the appliance."""

from datetime import datetime
from typing import Any, Final, override

from yarl import URL

from homeassistant.components.media_player import MediaPlayerEntity
from homeassistant.components.media_player.browse_media import BrowseMedia
from homeassistant.components.media_player.const import (
    MediaPlayerDeviceClass,
    MediaPlayerEntityFeature,
    MediaPlayerState,
    MediaType,
)
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.util import dt as dt_util

from .browse import IMAGE_PATH, async_browse, parse_play_target
from .const import (
    APP_STATES,
    APPS,
    CONF_TURN_OFF_MODE,
    CONF_VOLUME_MODE,
    DEFAULT_TURN_OFF_MODE,
    DEFAULT_VOLUME_MODE,
    DOMAIN,
    LOGGER,
    TURN_OFF_BOTH,
    TURN_OFF_SHUTDOWN,
    TURN_OFF_SLEEP,
    TURN_OFF_TV,
    VOLUME_NONE,
)
from .entity import QouchPotatoEntity
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime
from .wol import async_wake

PARALLEL_UPDATES = 1

BASE_FEATURES: Final = (
    MediaPlayerEntityFeature.TURN_ON
    | MediaPlayerEntityFeature.TURN_OFF
    | MediaPlayerEntityFeature.SELECT_SOURCE
    | MediaPlayerEntityFeature.PLAY
    | MediaPlayerEntityFeature.PAUSE
    | MediaPlayerEntityFeature.STOP
    | MediaPlayerEntityFeature.NEXT_TRACK
    | MediaPlayerEntityFeature.PREVIOUS_TRACK
    | MediaPlayerEntityFeature.PLAY_MEDIA
    | MediaPlayerEntityFeature.BROWSE_MEDIA
)
VOLUME_FEATURES: Final = (
    MediaPlayerEntityFeature.VOLUME_STEP | MediaPlayerEntityFeature.VOLUME_MUTE
)
STATES: Final = {
    "playing": MediaPlayerState.PLAYING,
    "paused": MediaPlayerState.PAUSED,
}


async def async_setup_entry(
    hass: HomeAssistant,
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the media player."""
    async_add_entities([QouchPotatoMediaPlayer(entry.runtime_data)])


class QouchPotatoMediaPlayer(QouchPotatoEntity, MediaPlayerEntity):
    """The appliance itself (its name is the name of the device)."""

    _attr_name = None
    _attr_device_class = MediaPlayerDeviceClass.TV

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "player")
        self._attr_source_list = list(APPS.values())

    @property
    @override
    def available(self) -> bool:
        """Return True: an unreachable appliance is off and can be turned on."""
        return True

    @property
    @override
    def state(self) -> MediaPlayerState:
        """Return the playback state."""
        if not self.runtime.powered:
            return MediaPlayerState.OFF
        playback = self.runtime.block("media").get("state")
        return STATES.get(str(playback), MediaPlayerState.IDLE)

    @property
    @override
    def supported_features(self) -> MediaPlayerEntityFeature:
        """Return the features; seeking needs media with a known duration."""
        features = BASE_FEATURES
        volume_mode = self.runtime.entry.options.get(
            CONF_VOLUME_MODE, DEFAULT_VOLUME_MODE
        )
        if volume_mode != VOLUME_NONE:
            features |= VOLUME_FEATURES
        if self.media_duration:
            features |= MediaPlayerEntityFeature.SEEK
        return features

    # ---- media ---------------------------------------------------------------

    @property
    @override
    def media_title(self) -> str | None:
        """Return the title."""
        return self.runtime.block("media").get("title")

    @property
    @override
    def media_artist(self) -> str | None:
        """Return the artist or the name of the series."""
        return self.runtime.block("media").get("artist_or_series")

    @property
    @override
    def media_image_url(self) -> str | None:
        """Return the artwork of the media; Home Assistant proxies it."""
        artwork = self.runtime.media_refs.artwork_url
        if artwork is None:
            return None
        try:
            url = self.daemon_url.join(URL(artwork))
        except ValueError:
            return None
        return str(url) if url.scheme in ("http", "https") else None

    @property
    @override
    def media_duration(self) -> int | None:
        """Return the duration in seconds."""
        return self.runtime.block("media").get("duration_sec") or None

    @property
    @override
    def media_position(self) -> int | None:
        """Return the position at :attr:`media_position_updated_at`."""
        if self.media_position_updated_at is None:
            return None
        return self.runtime.block("media").get("position_sec")

    @property
    @override
    def media_position_updated_at(self) -> datetime | None:
        """Return when the position was valid."""
        position_at = self.runtime.block("media").get("position_at")
        return dt_util.parse_datetime(position_at) if position_at else None

    @property
    @override
    def app_id(self) -> str | None:
        """Return the ID of the app in the foreground."""
        return self.runtime.active_app

    @property
    @override
    def app_name(self) -> str | None:
        """Return the name of the app in the foreground."""
        return self.source

    @property
    @override
    def source(self) -> str | None:
        """Return the app in the foreground."""
        app = self.runtime.active_app
        return APP_STATES.get(app, app) if app else None

    # ---- commands ------------------------------------------------------------

    async def _async_transport(self, action: str) -> None:
        await self.runtime.async_command("media.transport", {"action": action})

    @override
    async def async_media_play(self) -> None:
        """Start or resume the playback."""
        await self._async_transport("play")

    @override
    async def async_media_pause(self) -> None:
        """Pause the playback."""
        await self._async_transport("pause")

    @override
    async def async_media_stop(self) -> None:
        """Stop the playback."""
        await self._async_transport("stop")

    @override
    async def async_media_next_track(self) -> None:
        """Skip to the next track."""
        await self._async_transport("next")

    @override
    async def async_media_previous_track(self) -> None:
        """Go back to the previous track."""
        await self._async_transport("previous")

    @override
    async def async_media_seek(self, position: float) -> None:
        """Jump to a position in seconds."""
        await self.runtime.async_command(
            "media.transport", {"action": "seek", "position_s": position}
        )

    @override
    async def async_volume_up(self) -> None:
        """Raise the volume."""
        await self.runtime.async_send_key("VOL_UP")

    @override
    async def async_volume_down(self) -> None:
        """Lower the volume."""
        await self.runtime.async_send_key("VOL_DOWN")

    @override
    async def async_mute_volume(self, mute: bool) -> None:
        """Press the mute key; it toggles and the result is not reported."""
        await self.runtime.async_send_key("MUTE")

    @override
    async def async_select_source(self, source: str) -> None:
        """Bring an app to the foreground."""
        for app, name in APPS.items():
            if source in (app, name):
                await self.runtime.async_command("apps.launch", {"app": app})
                return
        raise ServiceValidationError(
            translation_domain=DOMAIN,
            translation_key="unknown_source",
            translation_placeholders={"source": source},
        )

    # ---- catalog -------------------------------------------------------------

    @override
    async def async_browse_media(
        self,
        media_content_type: MediaType | str | None = None,
        media_content_id: str | None = None,
    ) -> BrowseMedia:
        """Browse the catalog of every account."""
        return await async_browse(
            self.runtime, media_content_id, self.get_browse_image_url
        )

    @override
    async def async_get_browse_image(
        self,
        media_content_type: str,
        media_content_id: str,
        media_image_id: str | None = None,
    ) -> tuple[bytes | None, str | None]:
        """Return artwork; Home Assistant proxies it for the media browser."""
        # The ID comes back from the browser: only artwork of the daemon is fetched.
        if media_image_id is None or not IMAGE_PATH.fullmatch(media_image_id):
            return None, None
        url = self.daemon_url.join(URL(media_image_id))
        if not IMAGE_PATH.fullmatch(url.raw_path_qs):
            return None, None
        return await self._async_fetch_image(str(url))

    @override
    async def async_play_media(
        self, media_type: MediaType | str, media_id: str, **kwargs: Any
    ) -> None:
        """Start an item of the catalog.

        Items of the media browser play with the account they were found under; for a
        bare item ID (``jf:…``, ``steam:…``) the appliance chooses.
        """
        target = parse_play_target(media_id)
        if target is None:
            raise ServiceValidationError(
                translation_domain=DOMAIN,
                translation_key="unknown_media",
                translation_placeholders={"media": media_id},
            )
        request: dict[str, Any] = {"id": target.item_id}
        if target.account is not None:
            request["profile"] = target.account
            if target.item_id.startswith("steam:"):
                # Choosing the account includes signing Steam in with it.
                request["confirm"] = True
        result = await self.runtime.async_play(request)
        confirmation = result.get("confirmation")
        if isinstance(confirmation, dict):
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="steam_switch_required",
                translation_placeholders={"account": str(confirmation.get("persona"))},
            )

    @override
    async def async_turn_on(self) -> None:
        """Wake the appliance (Wake-on-LAN) and, if it is running, the TV."""
        runtime = self.runtime
        mac = runtime.wol_mac
        if mac is None and not runtime.connected:
            raise ServiceValidationError(
                translation_domain=DOMAIN, translation_key="no_wol_mac"
            )
        if mac is not None:
            try:
                await async_wake(self.hass, mac)
            except OSError as err:
                if not runtime.connected:
                    raise HomeAssistantError(
                        translation_domain=DOMAIN,
                        translation_key="wol_failed",
                        translation_placeholders={"error": str(err)},
                    ) from err
                LOGGER.debug("Cannot send a magic packet: %s", err)
        if not runtime.connected:
            return
        try:
            await runtime.async_power("tv_on")
        except HomeAssistantError as err:
            if mac is None:
                raise
            # It may just have fallen asleep: the magic packet is on its way.
            LOGGER.warning("The appliance was woken up, but not the TV: %s", err)

    @override
    async def async_turn_off(self) -> None:
        """Switch off what the options say."""
        runtime = self.runtime
        if not runtime.connected:
            return
        mode = runtime.entry.options.get(CONF_TURN_OFF_MODE, DEFAULT_TURN_OFF_MODE)
        if mode == TURN_OFF_TV:
            await runtime.async_power("tv_standby")
        elif mode == TURN_OFF_BOTH:
            try:
                await runtime.async_power("tv_standby")
            except HomeAssistantError as err:
                LOGGER.warning("The TV could not be switched to standby: %s", err)
        if mode in (TURN_OFF_SLEEP, TURN_OFF_BOTH):
            await runtime.async_power("suspend")
        elif mode == TURN_OFF_SHUTDOWN:
            await runtime.async_power("poweroff")
