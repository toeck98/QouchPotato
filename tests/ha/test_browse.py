"""Tests of the media browser and of starting catalog items."""

from collections.abc import Awaitable, Callable
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.typing import WebSocketGenerator

from custom_components.qouchpotato.browse import PlayTarget, parse_play_target
from custom_components.qouchpotato.client import CannotConnectError, RequestError
from custom_components.qouchpotato.protocol import parse_capabilities
from homeassistant.components.media_player import DATA_COMPONENT
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError

from .common import FakeClient, call_entity, capabilities_doc, profiles_doc

PLAYER = "media_player.qouchpotato"
STEAM_ID = "7656119" + "0" * 9 + "1"
IMAGE = "/img/v1/jf/abc?exp=1&sig=x"

type Setup = Callable[[], Awaitable[FakeClient]]


def item(**overrides: Any) -> dict[str, Any]:
    return {
        "id": "jf:e1",
        "provider": "jellyfin",
        "kind": "episode",
        "title": "Ozark",
        "subtitle": "S1 · E2 – Pilot",
        "badges": [],
        "images": {"thumb": {"url": IMAGE}},
        "actions": ["resume", "details"],
        **overrides,
    }


def row(row_id: str, *items: Any, provider: str = "jellyfin") -> dict[str, Any]:
    return {
        "id": row_id,
        "title": row_id.title(),
        "layout": "poster",
        "provider": provider,
        "items": list(items),
    }


@pytest.fixture
async def client(setup_integration: Setup) -> FakeClient:
    fake = await setup_integration()
    steam = {"steam_id": STEAM_ID, "persona": "Alex", "is_active": True}
    fake.push(profiles={**profiles_doc(), "steam_accounts": [steam]})
    return fake


@pytest.fixture
def account() -> str:
    account_id: str = profiles_doc()["jellyfin_accounts"][0]["id"]
    return account_id


@pytest.fixture
async def browse(
    hass: HomeAssistant, client: FakeClient, hass_ws_client: WebSocketGenerator
) -> Callable[[str | None], Awaitable[dict[str, Any]]]:
    ws = await hass_ws_client(hass)

    async def call(media_id: str | None) -> dict[str, Any]:
        message: dict[str, Any] = {
            "type": "media_player/browse_media",
            "entity_id": PLAYER,
        }
        if media_id is not None:
            message |= {"media_content_type": "x", "media_content_id": media_id}
        await ws.send_json_auto_id(message)
        response: dict[str, Any] = await ws.receive_json()
        return response

    return call


def ids(response: dict[str, Any]) -> list[str]:
    assert response["success"], response
    return [child["media_content_id"] for child in response["result"]["children"]]


async def test_browse(client: FakeClient, browse: Any, account: str) -> None:
    accounts = profiles_doc()["jellyfin_accounts"]
    root = await browse(None)
    assert ids(root) == [
        *(f"jellyfin/{a['id']}" for a in accounts),
        f"steam/{STEAM_ID}",
    ]
    assert root["result"]["children"][-1]["title"] == "Steam: Alex"

    client.async_get_catalog.return_value = [
        row("steam_recent", provider="steam"),
        row(
            "next",
            item(),
            item(id="jf:s1", kind="series", subtitle=None, actions=["details"]),
            item(id="jf:x", images={"thumb": {"url": "http://192.0.2.1/x?y"}}),
            item(kind="future"),
            "broken",
        ),
        {"provider": "jellyfin"},
    ]
    folder = f"jellyfin/{account}"
    assert ids(await browse(folder)) == [
        f"{folder}/home/next",
        f"{folder}/movies",
        f"{folder}/series",
    ]
    client.async_get_catalog.assert_awaited_with("home", account)
    movies = await browse(f"{folder}/movies")
    assert movies["result"]["title"] == "Movies"
    assert ids(movies) == [f"{folder}/movies/next"]
    client.async_get_catalog.assert_awaited_with("movies", account)

    result = await browse(f"{folder}/home/next")
    assert ids(result) == [f"play/{account}/{i}" for i in ("jf:e1", "jf:s1", "jf:x")]
    episode, series, foreign = result["result"]["children"]
    assert episode["title"] == "Ozark – S1 · E2 – Pilot"
    assert episode["can_play"]
    assert "/api/media_player_proxy/" in episode["thumbnail"]
    assert series["title"] == "Ozark"
    assert not series["can_play"]
    assert foreign["thumbnail"] is None

    assert ids(await browse(f"steam/{STEAM_ID}")) == [
        f"steam/{STEAM_ID}/games/steam_recent"
    ]


async def test_browse_twitch(
    hass: HomeAssistant, client: FakeClient, mock_entry: MockConfigEntry
) -> None:
    mock_entry.runtime_data.capabilities = parse_capabilities(
        capabilities_doc(features={"twitch": True})
    )
    entity = hass.data[DATA_COMPONENT].get_entity(PLAYER)
    assert entity is not None
    root = await entity.async_browse_media()
    assert root.children is not None
    assert (root.children[-1].title, root.children[-1].media_content_id) == (
        "Twitch",
        "twitch/tv",
    )
    stream = item(id="tw:anna", kind="stream", actions=["play"])
    client.async_get_catalog.return_value = [row("followed", stream, provider="twitch")]
    folder = await entity.async_browse_media("x", "twitch/tv/live/followed")
    client.async_get_catalog.assert_awaited_with("live", "tv")
    assert folder.children is not None
    assert folder.children[0].can_play
    assert folder.children[0].media_content_id == "play/tv/tw:anna"


async def test_browse_unknown(client: FakeClient, browse: Any, account: str) -> None:
    for media_id in (
        "x",
        "jellyfin/nobody",
        f"jellyfin/{account}/games",
        f"jellyfin/{account}/home/gone",
    ):
        response = await browse(media_id)
        assert not response["success"]
    client.async_get_catalog.side_effect = CannotConnectError("x")
    assert not (await browse(f"jellyfin/{account}"))["success"]


async def test_browse_image(hass: HomeAssistant, client: FakeClient) -> None:
    entity = hass.data[DATA_COMPONENT].get_entity(PLAYER)
    assert entity is not None
    fetch = AsyncMock(return_value=(b"x", "image/webp"))
    with patch.object(entity, "_async_fetch_image", fetch):
        assert await entity.async_get_browse_image("x", "x", IMAGE) == (
            b"x",
            "image/webp",
        )
        fetch.assert_awaited_once()
        assert fetch.await_args is not None
        assert fetch.await_args.args[0].endswith(IMAGE)
        for bad in (
            None,
            "http://192.0.2.1/img/v1/jf/a?b",
            "//192.0.2.1/img/v1/jf/a?b",
            "/api/v1/state?x",
            "/img/v1/jf/../../../api/v1/state?x",
            "/img/v1/jf/..?x",
        ):
            assert await entity.async_get_browse_image("x", "x", bad) == (None, None)
        fetch.assert_awaited_once()


@pytest.mark.parametrize(
    ("media_id", "expected"),
    [
        ("jf:e1", PlayTarget("jf:e1", None)),
        ("play/a-1/steam:440", PlayTarget("steam:440", "a-1")),
        ("play//jf:e1", None),
        ("play/a-1", None),
        ("jellyfin/a-1", None),
        ("https://example.com/a.mp3", None),
        ("media-source://media_source/local/a.mp3", None),
    ],
)
def test_parse_play_target(media_id: str, expected: PlayTarget | None) -> None:
    assert parse_play_target(media_id) == expected


async def play(hass: HomeAssistant, media_id: str) -> None:
    await call_entity(
        hass,
        PLAYER,
        "play_media",
        media_content_type="video",
        media_content_id=media_id,
    )


async def test_play_media_uses_the_account(
    hass: HomeAssistant, client: FakeClient
) -> None:
    await play(hass, "play/a-1/jf:e1")
    await play(hass, f"play/{STEAM_ID}/steam:440")
    await play(hass, "jf:e1")
    assert [call.args[0] for call in client.async_play.await_args_list] == [
        {"id": "jf:e1", "profile": "a-1"},
        {"id": "steam:440", "profile": STEAM_ID, "confirm": True},
        {"id": "jf:e1"},
    ]


async def test_play_media_errors(hass: HomeAssistant, client: FakeClient) -> None:
    with pytest.raises(ServiceValidationError) as unknown:
        await play(hass, "https://example.com/a.mp3")
    assert unknown.value.translation_key == "unknown_media"
    client.async_play.assert_not_awaited()

    client.async_play.return_value = {
        "ok": True,
        "started": False,
        "confirmation": {"kind": "steam_account", "persona": "Sam"},
    }
    with pytest.raises(HomeAssistantError) as switch:
        await play(hass, "steam:440")
    assert switch.value.translation_key == "steam_switch_required"
    assert switch.value.translation_placeholders == {"account": "Sam"}

    for error, key in (
        (RequestError("conflict", "No"), "request_refused"),
        (CannotConnectError("x"), "cannot_connect"),
    ):
        client.async_play.side_effect = error
        with pytest.raises(HomeAssistantError) as failed:
            await play(hass, "jf:e1")
        assert failed.value.translation_key == key
