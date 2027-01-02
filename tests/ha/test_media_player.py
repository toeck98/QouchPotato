"""Tests of the media player and of Wake-on-LAN."""

import asyncio
from collections.abc import Awaitable, Callable, Generator
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.qouchpotato.client import (
    CannotConnectError,
    QouchPotatoError,
    RequestError,
)
from homeassistant.components.media_player.const import MediaPlayerEntityFeature
from homeassistant.const import ATTR_SUPPORTED_FEATURES, STATE_OFF, STATE_UNAVAILABLE
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers.entity_component import DATA_INSTANCES
from homeassistant.util import dt as dt_util

from .common import REPORTED_MAC, WOL_MAC, FakeClient, call_entity, get_state, state_doc

PLAYER = "media_player.qouchpotato"
INTEGRATION = "custom_components.qouchpotato"
WOL_PORT = 9

type Setup = Callable[[], Awaitable[FakeClient]]


def media(**overrides: Any) -> dict[str, Any]:
    return {**state_doc()["media"], **overrides}


def packet(mac: str) -> bytes:
    return b"\xff" * 6 + bytes(int(part, 16) for part in mac.split(":")) * 16


def adapter(address: str, *, enabled: bool = True) -> dict[str, Any]:
    return {
        "name": address,
        "index": 0,
        "enabled": enabled,
        "auto": True,
        "default": enabled,
        "ipv4": [{"address": address, "network_prefix": 24}],
        "ipv6": [],
    }


@pytest.fixture(autouse=True)
def sendto() -> Generator[MagicMock]:
    """Replace the network; returns the ``sendto`` of the UDP socket."""
    adapters = [adapter("192.0.2.5"), adapter("198.51.100.5", enabled=False)]
    with (
        patch(f"{INTEGRATION}.wol.network.async_get_adapters", return_value=adapters),
        patch(f"{INTEGRATION}.wol.socket") as module,
    ):
        yield module.socket.return_value.__enter__.return_value.sendto


def set_options(hass: HomeAssistant, entry: MockConfigEntry, **options: str) -> None:
    hass.config_entries.async_update_entry(entry, options=options)


# ---- state -------------------------------------------------------------------


async def test_playing(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    client.push(
        active_app="jellyfin",
        media=media(
            artist_or_series="Series",
            position_sec=30,
            duration_sec=90,
            position_at="2026-12-24T10:00:00Z",
        ),
    )
    state = get_state(hass, PLAYER)
    assert state.state == "playing"
    attributes = state.attributes
    assert attributes["device_class"] == "tv"
    assert attributes["media_title"] == "Private Title"
    assert attributes["media_artist"] == "Series"
    assert attributes["media_duration"] == 90
    assert attributes["media_position"] == 30
    assert attributes["media_position_updated_at"] == dt_util.parse_datetime(
        "2026-12-24T10:00:00Z"
    )
    assert attributes["source"] == "Jellyfin"
    assert attributes["app_id"] == "jellyfin"
    assert attributes["app_name"] == "Jellyfin"
    assert attributes["source_list"] == [
        "Launcher",
        "YouTube",
        "Jellyfin",
        "Twitch",
        "Steam",
        "EmulationStation",
        "Moonlight",
        "Windows desktop",
    ]


@pytest.mark.parametrize(
    ("artwork", "url"),
    [
        ("/api/v1/images/x?sig=1", "http://192.0.2.10:8080/api/v1/images/x?sig=1"),
        ("https://images.example/cover.webp", "https://images.example/cover.webp"),
        ("file:///etc/passwd", None),
        ("http://[", None),
        (None, None),
    ],
)
async def test_artwork(
    hass: HomeAssistant,
    setup_integration: Setup,
    artwork: str | None,
    url: str | None,
) -> None:
    client = await setup_integration()
    client.push(media=media(artwork_url=artwork))
    player: Any = hass.data[DATA_INSTANCES]["media_player"].get_entity(PLAYER)
    assert player.media_image_url == url
    picture = get_state(hass, PLAYER).attributes.get("entity_picture")
    if url is None:
        assert picture is None
    else:
        assert picture.startswith(f"/api/media_player_proxy/{PLAYER}?")


@pytest.mark.parametrize(
    ("playback", "expected"),
    [("playing", "playing"), ("paused", "paused"), ("idle", "idle"), ("new", "idle")],
)
async def test_playback_states(
    hass: HomeAssistant, setup_integration: Setup, playback: str, expected: str
) -> None:
    client = await setup_integration()
    client.push(media=media(state=playback))
    assert get_state(hass, PLAYER).state == expected


async def test_media_without_position_and_unknown_app(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.push(active_app="future", media=media(duration_sec=None))
    attributes = get_state(hass, PLAYER).attributes
    assert "media_position" not in attributes
    assert "media_duration" not in attributes
    assert attributes["source"] == "future"
    features = MediaPlayerEntityFeature(attributes[ATTR_SUPPORTED_FEATURES])
    assert MediaPlayerEntityFeature.SEEK not in features


async def test_off_while_unreachable(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.disconnect()
    state = get_state(hass, PLAYER)
    assert state.state == STATE_OFF
    features = MediaPlayerEntityFeature(state.attributes[ATTR_SUPPORTED_FEATURES])
    assert MediaPlayerEntityFeature.TURN_ON in features
    assert get_state(hass, "remote.qouchpotato_remote").state == STATE_UNAVAILABLE


async def test_off_while_the_tv_is_off(
    hass: HomeAssistant, mock_entry: MockConfigEntry, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.push(tv_cec_connected=False)
    assert get_state(hass, PLAYER).state == STATE_OFF
    # Without HDMI-CEC the TV is never reported as on: that says nothing.
    mock_entry.runtime_data.tv_seen = False
    client.push(tv_cec_connected=False)
    assert get_state(hass, PLAYER).state == "playing"


# ---- playback, volume and apps -----------------------------------------------


@pytest.mark.parametrize(
    ("service", "data", "params"),
    [
        ("media_play", {}, {"action": "play"}),
        ("media_pause", {}, {"action": "pause"}),
        ("media_stop", {}, {"action": "stop"}),
        ("media_next_track", {}, {"action": "next"}),
        ("media_previous_track", {}, {"action": "previous"}),
        # The fake daemon is playing.
        ("media_play_pause", {}, {"action": "pause"}),
        (
            "media_seek",
            {"seek_position": 1.5},
            {"action": "seek", "position_s": 1.5},
        ),
    ],
)
async def test_transport(
    hass: HomeAssistant,
    setup_integration: Setup,
    service: str,
    data: dict[str, Any],
    params: dict[str, Any],
) -> None:
    client = await setup_integration()
    await call_entity(hass, PLAYER, service, **data)
    assert client.requests == [("media.transport", params)]


@pytest.mark.parametrize(
    ("volume_mode", "target"), [("windows", {}), ("cec", {"target": "cec"})]
)
async def test_volume(
    hass: HomeAssistant,
    mock_entry: MockConfigEntry,
    setup_integration: Setup,
    volume_mode: str,
    target: dict[str, str],
) -> None:
    set_options(hass, mock_entry, volume_mode=volume_mode)
    client = await setup_integration()
    await call_entity(hass, PLAYER, "volume_up")
    await call_entity(hass, PLAYER, "volume_down")
    await call_entity(hass, PLAYER, "volume_mute", is_volume_muted=True)
    assert client.requests == [
        ("input.key", {"key": key, **target}) for key in ("VOL_UP", "VOL_DOWN", "MUTE")
    ]


async def test_no_volume_control(
    hass: HomeAssistant, mock_entry: MockConfigEntry, setup_integration: Setup
) -> None:
    set_options(hass, mock_entry, volume_mode="none")
    await setup_integration()
    features = MediaPlayerEntityFeature(
        get_state(hass, PLAYER).attributes[ATTR_SUPPORTED_FEATURES]
    )
    assert MediaPlayerEntityFeature.VOLUME_STEP not in features
    assert MediaPlayerEntityFeature.VOLUME_MUTE not in features


@pytest.mark.parametrize("source", ["YouTube", "youtube"])
async def test_select_source(
    hass: HomeAssistant, setup_integration: Setup, source: str
) -> None:
    client = await setup_integration()
    await call_entity(hass, PLAYER, "select_source", source=source)
    assert client.requests == [("apps.launch", {"app": "youtube"})]


async def test_select_unknown_source(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    with pytest.raises(ServiceValidationError) as err:
        await call_entity(hass, PLAYER, "select_source", source="HDMI 1")
    assert err.value.translation_key == "unknown_source"
    assert client.requests == []


@pytest.mark.parametrize(
    ("error", "key", "placeholders"),
    [
        (RequestError("busy", "Not now"), "request_refused", {"reason": "Not now"}),
        (RequestError("busy", ""), "request_refused", {"reason": "busy"}),
        (CannotConnectError(), "cannot_connect", None),
    ],
)
async def test_failed_commands(
    hass: HomeAssistant,
    setup_integration: Setup,
    error: QouchPotatoError,
    key: str,
    placeholders: dict[str, str] | None,
) -> None:
    client = await setup_integration()
    client.async_request.side_effect = error
    with pytest.raises(HomeAssistantError) as err:
        await call_entity(hass, PLAYER, "media_play")
    assert err.value.translation_key == key
    assert err.value.translation_placeholders == placeholders


# ---- turn on -----------------------------------------------------------------


async def test_turn_on_while_off_sends_the_magic_packet(
    hass: HomeAssistant, setup_integration: Setup, sendto: MagicMock
) -> None:
    client = await setup_integration()
    client.disconnect()
    await call_entity(hass, PLAYER, "turn_on")
    assert len(packet(WOL_MAC)) == 102
    # The disabled network adapter is left out.
    assert [call.args for call in sendto.call_args_list] == [
        (packet(WOL_MAC), ("192.0.2.255", WOL_PORT)),
        (packet(WOL_MAC), ("255.255.255.255", WOL_PORT)),
    ]
    assert client.requests == []


async def test_turn_on_while_running_also_wakes_the_tv(
    hass: HomeAssistant, setup_integration: Setup, sendto: MagicMock
) -> None:
    client = await setup_integration()
    await call_entity(hass, PLAYER, "turn_on")
    assert sendto.call_count == 2
    assert client.requests == [("system.power", {"action": "tv_on"})]


async def test_turn_on_uses_the_reported_address(
    hass: HomeAssistant,
    mock_entry: MockConfigEntry,
    setup_integration: Setup,
    sendto: MagicMock,
) -> None:
    set_options(hass, mock_entry)
    client = await setup_integration()
    client.disconnect()
    client.connect(network={"wol_mac": REPORTED_MAC})
    client.disconnect()
    await call_entity(hass, PLAYER, "turn_on")
    assert sendto.call_args.args[0] == packet(REPORTED_MAC)
    await hass.async_block_till_done(wait_background_tasks=True)


async def test_turn_on_without_an_address(
    hass: HomeAssistant,
    mock_entry: MockConfigEntry,
    setup_integration: Setup,
    sendto: MagicMock,
) -> None:
    set_options(hass, mock_entry)
    client = await setup_integration()
    await call_entity(hass, PLAYER, "turn_on")
    assert client.requests == [("system.power", {"action": "tv_on"})]

    client.async_request.side_effect = RequestError("cec_unavailable", "No CEC")
    with pytest.raises(HomeAssistantError) as refused:
        await call_entity(hass, PLAYER, "turn_on")
    assert refused.value.translation_key == "request_refused"

    client.disconnect()
    with pytest.raises(ServiceValidationError) as unknown:
        await call_entity(hass, PLAYER, "turn_on")
    assert unknown.value.translation_key == "no_wol_mac"
    sendto.assert_not_called()


async def test_turn_on_without_cec(
    hass: HomeAssistant, setup_integration: Setup, sendto: MagicMock
) -> None:
    client = await setup_integration()
    client.async_request.side_effect = RequestError("cec_unavailable", "No CEC")
    await call_entity(hass, PLAYER, "turn_on")
    assert sendto.call_count == 2


async def test_turn_on_with_network_errors(
    hass: HomeAssistant, setup_integration: Setup, sendto: MagicMock
) -> None:
    client = await setup_integration()
    sendto.side_effect = OSError("unreachable")
    await call_entity(hass, PLAYER, "turn_on")
    assert client.requests == [("system.power", {"action": "tv_on"})]

    client.disconnect()
    with pytest.raises(HomeAssistantError) as err:
        await call_entity(hass, PLAYER, "turn_on")
    assert err.value.translation_key == "wol_failed"
    assert err.value.translation_placeholders == {"error": "unreachable"}

    # One working subnet is enough.
    sendto.side_effect = [OSError("unreachable"), 102]
    await call_entity(hass, PLAYER, "turn_on")


# ---- turn off ----------------------------------------------------------------


@pytest.mark.parametrize(
    ("mode", "actions"),
    [
        ("cec_standby", ["tv_standby"]),
        ("pc_sleep", ["suspend"]),
        ("both", ["tv_standby", "suspend"]),
        ("poweroff", ["poweroff"]),
    ],
)
async def test_turn_off(
    hass: HomeAssistant,
    mock_entry: MockConfigEntry,
    setup_integration: Setup,
    mode: str,
    actions: list[str],
) -> None:
    set_options(hass, mock_entry, turn_off_mode=mode)
    client = await setup_integration()
    await call_entity(hass, PLAYER, "turn_off")
    assert client.requests == [
        ("system.power", {"action": action}) for action in actions
    ]
    client.disconnect()
    await call_entity(hass, PLAYER, "turn_off")
    assert len(client.requests) == len(actions)


async def test_turn_off_both_without_cec(
    hass: HomeAssistant, mock_entry: MockConfigEntry, setup_integration: Setup
) -> None:
    set_options(hass, mock_entry, turn_off_mode="both")
    client = await setup_integration()
    client.async_request.side_effect = [RequestError("cec_unavailable", "No CEC"), {}]
    await call_entity(hass, PLAYER, "turn_off")
    assert client.requests[-1] == ("system.power", {"action": "suspend"})


async def test_lost_connection_while_going_to_sleep_is_a_success(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    client.async_request.side_effect = CannotConnectError()
    await call_entity(hass, PLAYER, "turn_off")

    async def no_answer(*_args: object) -> None:
        await asyncio.Event().wait()

    client.async_request.side_effect = no_answer
    with patch(f"{INTEGRATION}.runtime.POWER_DOWN_TIMEOUT", 0.01):
        await call_entity(hass, PLAYER, "turn_off")


async def test_refused_sleep(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    client.async_request.side_effect = RequestError("rate_limited", "Too many")
    with pytest.raises(HomeAssistantError) as err:
        await call_entity(hass, PLAYER, "turn_off")
    assert err.value.translation_key == "request_refused"
