"""Media player of the background music (YouTube Music)."""

from datetime import datetime
import re
from typing import Any, Final, override

from yarl import URL

from homeassistant.components.media_player import MediaPlayerEntity
from homeassistant.components.media_player.browse_media import BrowseMedia
from homeassistant.components.media_player.const import (
    MediaClass,
    MediaPlayerDeviceClass,
    MediaPlayerEntityFeature,
    MediaPlayerState,
    MediaType,
    RepeatMode,
)
from homeassistant.components.media_player.errors import BrowseError
from homeassistant.exceptions import ServiceValidationError
from homeassistant.util import dt as dt_util

from .const import DOMAIN
from .entity import QouchPotatoEntity
from .protocol import JsonObject
from .runtime import QouchPotatoRuntime

FEATURES: Final = (
    MediaPlayerEntityFeature.PLAY
    | MediaPlayerEntityFeature.PAUSE
    | MediaPlayerEntityFeature.NEXT_TRACK
    | MediaPlayerEntityFeature.PREVIOUS_TRACK
    | MediaPlayerEntityFeature.VOLUME_SET
    | MediaPlayerEntityFeature.VOLUME_STEP
    | MediaPlayerEntityFeature.VOLUME_MUTE
    | MediaPlayerEntityFeature.SHUFFLE_SET
    | MediaPlayerEntityFeature.REPEAT_SET
    | MediaPlayerEntityFeature.PLAY_MEDIA
    | MediaPlayerEntityFeature.BROWSE_MEDIA
)
STATES: Final = {
    "playing": MediaPlayerState.PLAYING,
    "paused": MediaPlayerState.PAUSED,
}
REPEAT_MODES: Final = {
    "none": RepeatMode.OFF,
    "all": RepeatMode.ALL,
    "one": RepeatMode.ONE,
}
#: The app plays; it starts by itself if it is not running.
USABLE: Final = frozenset({"offline", "starting", "ready"})

#: ``media_content_id``: kind and ID as in ``music.play``.
MEDIA_ID: Final = re.compile(r"(song|list)/([A-Za-z0-9_-]{2,128})")
SONG_ID: Final = re.compile(r"[A-Za-z0-9_-]{11}")
LIST_ID: Final = re.compile(r"[A-Za-z0-9_-]{2,128}")
LINK_HOSTS: Final = frozenset(
    {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"}
)
SHORT_HOST: Final = "youtu.be"
#: Folders of the media browser: key in the library and title.
FOLDERS: Final = {"favorites": "Favorites", "recent": "Recently played"}
KINDS: Final = {
    "song": (MediaClass.TRACK, MediaType.TRACK),
    "list": (MediaClass.PLAYLIST, MediaType.PLAYLIST),
}


def music_usable(runtime: QouchPotatoRuntime) -> bool:
    """Return True if the music is set up on the appliance."""
    return runtime.block("music").get("status") in USABLE


def parse_music_id(value: str) -> tuple[str, str] | None:
    """Return kind and ID of a ``media_content_id``, a link or the ID of a song."""
    value = value.strip()
    if match := MEDIA_ID.fullmatch(value):
        return match[1], match[2]
    if SONG_ID.fullmatch(value):
        return "song", value
    try:
        url = URL(value)
    except ValueError:
        return None
    if url.scheme not in ("http", "https"):
        return None
    if url.host == SHORT_HOST:
        song = url.path.removeprefix("/")
    elif url.host in LINK_HOSTS:
        song = url.query.get("v", "")
    else:
        return None
    playlist = url.query.get("list", "")
    if LIST_ID.fullmatch(playlist):
        return "list", playlist
    return ("song", song) if SONG_ID.fullmatch(song) else None


def _folder(
    title: str, media_id: str, children: list[BrowseMedia] | None = None
) -> BrowseMedia:
    return BrowseMedia(
        media_class=MediaClass.DIRECTORY,
        media_content_id=media_id,
        media_content_type=DOMAIN,
        title=title,
        can_play=False,
        can_expand=True,
        children=children,
    )


def _entry(item: object) -> BrowseMedia | None:
    if not isinstance(item, dict):
        return None
    media_id = f"{item.get('kind')}/{item.get('id')}"
    if not MEDIA_ID.fullmatch(media_id):
        return None
    media_class, media_type = KINDS[item["kind"]]
    title = str(item.get("title") or item["id"])
    subtitle = item.get("subtitle")
    return BrowseMedia(
        media_class=media_class,
        media_content_id=media_id,
        media_content_type=media_type,
        title=f"{title} – {subtitle}" if subtitle else title,
        can_play=True,
        can_expand=False,
    )


class QouchPotatoMusicPlayer(QouchPotatoEntity, MediaPlayerEntity):
    """The music that plays in the background, independent of the screen."""

    _attr_device_class = MediaPlayerDeviceClass.SPEAKER
    _attr_media_content_type = MediaType.MUSIC
    _attr_supported_features = FEATURES

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "music")

    def _get(self, key: str) -> Any:
        return self.runtime.block("music").get(key)

    def _text(self, key: str) -> str | None:
        value = self._get(key)
        return value if isinstance(value, str) else None

    def _flag(self, key: str) -> bool | None:
        value = self._get(key)
        return value if isinstance(value, bool) else None

    def _seconds(self, key: str) -> int | None:
        value = self._get(key)
        return int(value) if isinstance(value, int | float) else None

    @property
    @override
    def available(self) -> bool:
        """Return True while the music can be controlled."""
        return super().available and music_usable(self.runtime)

    @property
    @override
    def state(self) -> MediaPlayerState:
        """Return the playback state."""
        return STATES.get(str(self._get("state")), MediaPlayerState.IDLE)

    @property
    @override
    def supported_features(self) -> MediaPlayerEntityFeature:
        """Return the features; seeking needs a song with a known duration."""
        if self.media_duration:
            return FEATURES | MediaPlayerEntityFeature.SEEK
        return FEATURES

    # ---- media ---------------------------------------------------------------

    @property
    @override
    def media_content_id(self) -> str | None:
        """Return the song in the form ``play_media`` takes."""
        song = self._get("song_id")
        return f"song/{song}" if song else None

    @property
    @override
    def media_title(self) -> str | None:
        """Return the title."""
        return self._text("title")

    @property
    @override
    def media_artist(self) -> str | None:
        """Return the artist."""
        return self._text("artist")

    @property
    @override
    def media_album_name(self) -> str | None:
        """Return the album."""
        return self._text("album")

    @property
    @override
    def media_playlist(self) -> str | None:
        """Return what was started last."""
        return self._text("source_label")

    @property
    @override
    def media_image_url(self) -> str | None:
        """Return the cover; Home Assistant proxies it."""
        return self.absolute_url(self._get("artwork_url"))

    @property
    @override
    def media_duration(self) -> int | None:
        """Return the duration in seconds."""
        return self._seconds("duration_sec") or None

    @property
    @override
    def media_position(self) -> int | None:
        """Return the position at :attr:`media_position_updated_at`."""
        if self.media_position_updated_at is None:
            return None
        return self._seconds("position_sec")

    @property
    @override
    def media_position_updated_at(self) -> datetime | None:
        """Return when the position was valid."""
        position_at = self._get("position_at")
        return dt_util.parse_datetime(position_at) if position_at else None

    @property
    @override
    def volume_level(self) -> float | None:
        """Return the volume of the music, not that of the appliance."""
        volume = self._get("volume")
        return volume / 100 if isinstance(volume, int) else None

    @property
    @override
    def is_volume_muted(self) -> bool | None:
        """Return True while the music is muted."""
        return self._flag("muted")

    @property
    @override
    def shuffle(self) -> bool | None:
        """Return True while the order is random."""
        return self._flag("shuffle")

    @property
    @override
    def repeat(self) -> RepeatMode | None:
        """Return what is repeated."""
        return REPEAT_MODES.get(str(self._get("repeat")))

    # ---- commands ------------------------------------------------------------

    async def _async_transport(self, command: str, **params: Any) -> None:
        await self.runtime.async_command(
            "music.transport", {"command": command, **params}
        )

    @override
    async def async_media_play(self) -> None:
        """Start or resume the music."""
        await self._async_transport("play")

    @override
    async def async_media_pause(self) -> None:
        """Pause the music."""
        await self._async_transport("pause")

    @override
    async def async_media_next_track(self) -> None:
        """Skip to the next song."""
        await self._async_transport("next")

    @override
    async def async_media_previous_track(self) -> None:
        """Go back to the previous song."""
        await self._async_transport("previous")

    @override
    async def async_media_seek(self, position: float) -> None:
        """Jump to a position in seconds."""
        await self._async_transport("seek", position_sec=position)

    @override
    async def async_set_volume_level(self, volume: float) -> None:
        """Set the volume of the music."""
        await self.runtime.async_command(
            "music.volume", {"volume": round(volume * 100)}
        )

    @override
    async def async_mute_volume(self, mute: bool) -> None:
        """Mute the music."""
        await self.runtime.async_command("music.volume", {"muted": mute})

    @override
    async def async_set_shuffle(self, shuffle: bool) -> None:
        """Switch the random order."""
        await self.runtime.async_command("music.mode", {"shuffle": shuffle})

    @override
    async def async_set_repeat(self, repeat: RepeatMode) -> None:
        """Choose what is repeated."""
        mode = next(key for key, value in REPEAT_MODES.items() if value == repeat)
        await self.runtime.async_command("music.mode", {"repeat": mode})

    # ---- library -------------------------------------------------------------

    @override
    async def async_browse_media(
        self,
        media_content_type: MediaType | str | None = None,
        media_content_id: str | None = None,
    ) -> BrowseMedia:
        """Browse the favourites and what was played recently."""
        if not media_content_id:
            children = [_folder(title, key) for key, title in FOLDERS.items()]
            return _folder("YouTube Music", "", children)
        if media_content_id not in FOLDERS:
            raise BrowseError(
                translation_domain=DOMAIN,
                translation_key="unknown_media",
                translation_placeholders={"media": media_content_id},
            )
        library = await self.runtime.async_get_music_library()
        items = library.get(media_content_id)
        entries = [_entry(item) for item in items] if isinstance(items, list) else []
        return _folder(
            FOLDERS[media_content_id],
            media_content_id,
            [entry for entry in entries if entry is not None],
        )

    @override
    async def async_play_media(
        self, media_type: MediaType | str, media_id: str, **kwargs: Any
    ) -> None:
        """Play a song, an album or a playlist: an entry of the browser or a link."""
        target = parse_music_id(media_id)
        if target is None:
            raise ServiceValidationError(
                translation_domain=DOMAIN,
                translation_key="unknown_media",
                translation_placeholders={"media": media_id},
            )
        kind, item_id = target
        request: JsonObject = {"kind": kind, "id": item_id}
        await self.runtime.async_command("music.play", request)
