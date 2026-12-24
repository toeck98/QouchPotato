"""Tests of the media player for the background music."""

from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from custom_components.qouchpotato.client import RequestError
from custom_components.qouchpotato.music import parse_music_id
from homeassistant.components.media_player.const import MediaPlayerEntityFeature
from homeassistant.components.media_player.errors import BrowseError
from homeassistant.const import ATTR_SUPPORTED_FEATURES, STATE_UNAVAILABLE
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers.entity_component import DATA_INSTANCES

from .common import FakeClient, call_entity, get_state

MUSIC = "media_player.qouchpotato_music"
SONG = "aaaaaaaaaaa"

type Setup = Callable[[], Awaitable[FakeClient]]


def music(**overrides: Any) -> dict[str, Any]:
    return {
        "status": "ready",
        "state": "playing",
        "song_id": SONG,
        "title": "Song",
        "artist": "Artist",
        "album": "Album",
        "artwork_url": "/img/v1/music/cover?sig=1",
        "position_sec": 30,
        "position_at": "2026-12-24T10:00:00Z",
        "duration_sec": 200,
        "volume": 40,
        "muted": False,
        "shuffle": True,
        "repeat": "all",
        "source_label": "Evening",
        "resume_offer": False,
        "error": None,
        **overrides,
    }


def player(hass: HomeAssistant) -> Any:
    return hass.data[DATA_INSTANCES]["media_player"].get_entity(MUSIC)


async def test_added_once_set_up(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    assert hass.states.get(MUSIC) is None
    for status in ("off", "not_installed", "setup"):
        client.push(music=music(status=status))
        await hass.async_block_till_done()
        assert hass.states.get(MUSIC) is None
    client.push(music=music(status="offline", state="idle"))
    await hass.async_block_till_done()
    assert get_state(hass, MUSIC).state == "idle"
    client.push(music=music(status="off"))
    assert get_state(hass, MUSIC).state == STATE_UNAVAILABLE


async def test_state(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    client.push(music=music())
    await hass.async_block_till_done()
    state = get_state(hass, MUSIC)
    assert state.state == "playing"
    attributes = state.attributes
    assert attributes["device_class"] == "speaker"
    assert attributes["media_content_id"] == f"song/{SONG}"
    assert attributes["media_content_type"] == "music"
    assert attributes["media_title"] == "Song"
    assert attributes["media_artist"] == "Artist"
    assert attributes["media_album_name"] == "Album"
    assert attributes["media_playlist"] == "Evening"
    assert attributes["media_duration"] == 200
    assert attributes["media_position"] == 30
    assert attributes["volume_level"] == 0.4
    assert attributes["is_volume_muted"] is False
    assert attributes["shuffle"] is True
    assert attributes["repeat"] == "all"
    assert (
        player(hass).media_image_url
        == "http://192.0.2.10:8080/img/v1/music/cover?sig=1"
    )
    features = MediaPlayerEntityFeature(attributes[ATTR_SUPPORTED_FEATURES])
    assert MediaPlayerEntityFeature.SEEK in features

    client.push(
        music=music(
            state="paused",
            song_id=None,
            artwork_url=None,
            position_at=None,
            duration_sec=0,
            volume=None,
        )
    )
    state = get_state(hass, MUSIC)
    assert state.state == "paused"
    for key in ("media_content_id", "media_position", "volume_level"):
        assert key not in state.attributes
    features = MediaPlayerEntityFeature(state.attributes[ATTR_SUPPORTED_FEATURES])
    assert MediaPlayerEntityFeature.SEEK not in features


@pytest.mark.parametrize(
    ("service", "data", "request_"),
    [
        ("media_play", {}, ("music.transport", {"command": "play"})),
        ("media_pause", {}, ("music.transport", {"command": "pause"})),
        ("media_next_track", {}, ("music.transport", {"command": "next"})),
        ("media_previous_track", {}, ("music.transport", {"command": "previous"})),
        (
            "media_seek",
            {"seek_position": 12},
            ("music.transport", {"command": "seek", "position_sec": 12}),
        ),
        ("volume_set", {"volume_level": 0.29}, ("music.volume", {"volume": 29})),
        ("volume_up", {}, ("music.volume", {"volume": 50})),
        ("volume_mute", {"is_volume_muted": True}, ("music.volume", {"muted": True})),
        ("shuffle_set", {"shuffle": False}, ("music.mode", {"shuffle": False})),
        ("repeat_set", {"repeat": "off"}, ("music.mode", {"repeat": "none"})),
        ("repeat_set", {"repeat": "one"}, ("music.mode", {"repeat": "one"})),
        (
            "play_media",
            {
                "media_content_type": "music",
                "media_content_id": "https://music.youtube.com/playlist?list=PL1",
            },
            ("music.play", {"kind": "list", "id": "PL1"}),
        ),
    ],
)
async def test_commands(
    hass: HomeAssistant,
    setup_integration: Setup,
    service: str,
    data: dict[str, Any],
    request_: tuple[str, dict[str, Any]],
) -> None:
    client = await setup_integration()
    client.push(music=music())
    await hass.async_block_till_done()
    await call_entity(hass, MUSIC, service, **data)
    assert client.requests == [request_]


async def test_refused(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    client.push(music=music())
    await hass.async_block_till_done()
    client.async_request.side_effect = RequestError("music_busy", "Ein Film läuft")
    with pytest.raises(HomeAssistantError):
        await call_entity(hass, MUSIC, "media_play")
    client.async_request.reset_mock()
    with pytest.raises(ServiceValidationError):
        await call_entity(
            hass,
            MUSIC,
            "play_media",
            media_content_type="music",
            media_content_id="jf:e1",
        )
    client.async_request.assert_not_awaited()


async def test_browse(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    client.push(music=music())
    await hass.async_block_till_done()
    entity = player(hass)
    root = await entity.async_browse_media()
    assert [child.media_content_id for child in root.children] == [
        "favorites",
        "recent",
    ]
    client.async_get_music_library.return_value = {
        "favorites": [
            {"kind": "song", "id": SONG, "title": "Song", "subtitle": "Artist"},
            {"kind": "list", "id": "PL1", "title": "Evening", "subtitle": None},
            {"kind": "future", "id": "x1"},
            "broken",
        ]
    }
    folder = await entity.async_browse_media("qouchpotato", "favorites")
    assert [(c.media_content_id, c.title, c.can_play) for c in folder.children] == [
        (f"song/{SONG}", "Song – Artist", True),
        ("list/PL1", "Evening", True),
    ]
    assert (await entity.async_browse_media("qouchpotato", "recent")).children == []
    with pytest.raises(BrowseError):
        await entity.async_browse_media("qouchpotato", "other")


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (SONG, ("song", SONG)),
        ("list/PL1", ("list", "PL1")),
        (f"https://music.youtube.com/watch?v={SONG}", ("song", SONG)),
        (f"https://www.youtube.com/watch?v={SONG}&list=PL1", ("list", "PL1")),
        (f"https://youtu.be/{SONG}?si=x", ("song", SONG)),
        (f"https://example.com/watch?v={SONG}", None),
        (f"ftp://youtu.be/{SONG}", None),
        ("https://music.youtube.com/", None),
        ("http://[", None),
        ("song/../x", None),
    ],
)
def test_parse_music_id(value: str, expected: tuple[str, str] | None) -> None:
    assert parse_music_id(value) == expected
