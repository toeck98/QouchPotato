"""Media browser: the catalog of the appliance, separately for every account.

``media_content_id`` of a folder is ``<provider>/<account>[/<section>[/<row>]]``, that
of an item ``play/<account>/<item>``, so playing it uses the account it was found under.
"""

from collections.abc import Callable
from dataclasses import dataclass
import re
from typing import Any, Final

from homeassistant.components.media_player.browse_media import BrowseMedia
from homeassistant.components.media_player.const import MediaClass, MediaType
from homeassistant.components.media_player.errors import BrowseError

from .const import DEFAULT_NAME, DOMAIN
from .protocol import JsonObject
from .runtime import QouchPotatoRuntime

JELLYFIN: Final = "jellyfin"
STEAM: Final = "steam"
TWITCH: Final = "twitch"
#: The first section is shown right in the folder of the account.
SECTIONS: Final[dict[str, dict[str, str]]] = {
    JELLYFIN: {"home": "", "movies": "Movies", "series": "TV shows"},
    STEAM: {"games": ""},
    TWITCH: {"live": ""},
}
#: Signed artwork of the daemon; nothing else is fetched for the browser.
IMAGE_PATH: Final = re.compile(r"/img/v1/[\w-]+/[^/?#\\]+\?[^#\\]+", re.ASCII)
PLAY_PREFIX: Final = "play/"
ITEM_ID: Final = re.compile(r"(jf|steam|tw|ytm):\S{1,250}")
KINDS: Final[dict[str, tuple[MediaClass, MediaType]]] = {
    "movie": (MediaClass.MOVIE, MediaType.MOVIE),
    "episode": (MediaClass.EPISODE, MediaType.EPISODE),
    "series": (MediaClass.TV_SHOW, MediaType.TVSHOW),
    "game": (MediaClass.GAME, MediaType.GAME),
    "stream": (MediaClass.CHANNEL, MediaType.CHANNEL),
    "playlist": (MediaClass.PLAYLIST, MediaType.PLAYLIST),
    "track": (MediaClass.TRACK, MediaType.TRACK),
}

type ThumbnailUrl = Callable[[str, str, str], str]


@dataclass(frozen=True, slots=True)
class PlayTarget:
    """What to play, and the account it was chosen for."""

    item_id: str
    account: str | None


def parse_play_target(media_id: str) -> PlayTarget | None:
    """Return the target of a ``media_content_id``, None if it is not one of ours."""
    item_id = media_id
    account = None
    if media_id.startswith(PLAY_PREFIX):
        account, _, item_id = media_id.removeprefix(PLAY_PREFIX).partition("/")
        if not account:
            return None
    return PlayTarget(item_id, account) if ITEM_ID.fullmatch(item_id) else None


def _folder(
    title: str, path: str, children: list[BrowseMedia] | None = None
) -> BrowseMedia:
    return BrowseMedia(
        media_class=MediaClass.DIRECTORY,
        media_content_id=path,
        media_content_type=DOMAIN,
        title=title,
        can_play=False,
        can_expand=True,
        children=children,
    )


def _accounts(runtime: QouchPotatoRuntime) -> dict[str, str]:
    """Return the name of every account folder."""
    profiles = runtime.profiles
    folders = {
        f"{JELLYFIN}/{account_id}": f"Jellyfin: {label}"
        for label, account_id in profiles.options.items()
    }
    for account in profiles.steam_accounts:
        folders[f"{STEAM}/{account.steam_id}"] = f"Steam: {account.persona}"
    # One account for the whole appliance; without it the folder is empty.
    if runtime.capabilities.features.get(TWITCH):
        folders[f"{TWITCH}/tv"] = "Twitch"
    return folders


def _title(item: JsonObject) -> str:
    title = str(item.get("title") or "")
    subtitle = item.get("subtitle")
    return f"{title} – {subtitle}" if subtitle else title


def _item(
    item: JsonObject, account: str, thumbnail_url: ThumbnailUrl
) -> BrowseMedia | None:
    item_id = item.get("id")
    kind = KINDS.get(str(item.get("kind")))
    if not isinstance(item_id, str) or kind is None:
        return None
    media_class, media_type = kind
    media_id = f"{PLAY_PREFIX}{account}/{item_id}"
    images = item.get("images")
    thumbnail = None
    if isinstance(images, dict):
        for name in ("poster", "thumb", "backdrop"):
            image = images.get(name)
            url = image.get("url") if isinstance(image, dict) else None
            if isinstance(url, str) and IMAGE_PATH.fullmatch(url):
                thumbnail = thumbnail_url(media_type, media_id, url)
                break
    actions = item.get("actions")
    return BrowseMedia(
        media_class=media_class,
        media_content_id=media_id,
        media_content_type=media_type,
        title=_title(item),
        can_play=isinstance(actions, list)
        and ("play" in actions or "resume" in actions),
        can_expand=False,
        thumbnail=thumbnail,
    )


async def _async_rows(
    runtime: QouchPotatoRuntime, provider: str, account: str, section: str
) -> list[dict[str, Any]]:
    rows = await runtime.async_get_catalog(section, account)
    return [
        row
        for row in rows
        if row.get("provider") == provider
        and isinstance(row.get("id"), str)
        and isinstance(row.get("items"), list)
    ]


async def async_browse(
    runtime: QouchPotatoRuntime, media_id: str | None, thumbnail_url: ThumbnailUrl
) -> BrowseMedia:
    """Return a folder of the media browser."""
    accounts = _accounts(runtime)
    if not media_id:
        children = [_folder(title, path) for path, title in accounts.items()]
        return _folder(DEFAULT_NAME, "", children)

    provider, _, rest = media_id.partition("/")
    account, _, rest = rest.partition("/")
    section, _, row_id = rest.partition("/")
    root = f"{provider}/{account}"
    sections = SECTIONS.get(provider, {})
    if root not in accounts or (section and section not in sections):
        raise BrowseError(
            translation_domain=DOMAIN,
            translation_key="unknown_media",
            translation_placeholders={"media": media_id},
        )

    main = next(iter(sections))
    rows = await _async_rows(runtime, provider, account, section or main)
    if row_id:
        row = next((row for row in rows if row["id"] == row_id), None)
        if row is None:
            raise BrowseError(
                translation_domain=DOMAIN,
                translation_key="unknown_media",
                translation_placeholders={"media": media_id},
            )
        items = [
            child
            for item in row["items"]
            if isinstance(item, dict)
            and (child := _item(item, account, thumbnail_url)) is not None
        ]
        return _folder(str(row.get("title") or row_id), media_id, items)

    children = [
        _folder(
            str(row.get("title") or row["id"]), f"{root}/{section or main}/{row['id']}"
        )
        for row in rows
    ]
    if not section:
        children += [
            _folder(title, f"{root}/{name}")
            for name, title in sections.items()
            if title
        ]
    return _folder(sections.get(section) or accounts[root], media_id, children)
