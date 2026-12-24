"""Tests of the running game, the gaming sensor and the Steam accounts."""

from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from custom_components.qouchpotato.const import DOMAIN
from custom_components.qouchpotato.protocol import (
    Gaming,
    SteamAccount,
    parse_gaming,
    parse_profiles,
)
from homeassistant.const import STATE_OFF, STATE_ON, STATE_UNKNOWN
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError

from .common import FakeClient, get_state, profiles_doc, state_doc
from .json_schema import load_schema, schema_errors

RUNNING_GAME = "sensor.qouchpotato_running_game"
ACTIVE_APP = "sensor.qouchpotato_active_app"
GAMING = "binary_sensor.qouchpotato_gaming"
PLAYER = "media_player.qouchpotato"
STEAM_ID = "7656119" + "0" * 9 + "1"

type Setup = Callable[[], Awaitable[FakeClient]]


def gaming_doc(**overrides: Any) -> dict[str, Any]:
    """Return a ``state.gaming`` document."""
    return {
        "running_appid": 440,
        "title": "Team Fortress 2",
        "started_at": "2026-01-02T03:04:05.000Z",
        "source": "steam",
        "account_id": STEAM_ID,
        **overrides,
    }


def test_state_with_steam_matches_the_schema() -> None:
    profiles = {
        **profiles_doc(),
        "steam_accounts": [
            {
                "steam_id": STEAM_ID,
                "persona": "Alex",
                "is_active": True,
                "allow_auto_login": False,
            }
        ],
    }
    for gaming in (gaming_doc(), None):
        document = state_doc(profiles=profiles, gaming=gaming, active_app="steam_game")
        assert schema_errors(load_schema("daemon-state"), document) == []


def test_parse_steam_accounts() -> None:
    account = {"steam_id": STEAM_ID, "persona": "Alex", "is_active": True, "x": 1}
    parsed = parse_profiles({"steam_accounts": [account, "broken", {"persona": "x"}]})
    assert parsed.steam_accounts == (
        SteamAccount(steam_id=STEAM_ID, persona="Alex", is_active=True),
    )
    assert parse_profiles({"steam_accounts": "broken"}).steam_accounts == ()
    assert parse_profiles(profiles_doc()).steam_accounts == ()


@pytest.mark.parametrize(
    "value",
    [
        None,
        "broken",
        {},
        {"running_appid": 0},
        {"running_appid": True},
        {"running_appid": "440"},
    ],
)
def test_parse_unusable_gaming(value: object) -> None:
    assert parse_gaming(value) is None


def test_parse_gaming() -> None:
    assert parse_gaming({**gaming_doc(), "future": 1}) == Gaming(
        running_appid=440,
        title="Team Fortress 2",
        started_at="2026-01-02T03:04:05.000Z",
        source="steam",
        account_id=STEAM_ID,
    )
    assert parse_gaming({"running_appid": 1}) == Gaming(running_appid=1)


async def test_running_game(hass: HomeAssistant, setup_integration: Setup) -> None:
    client = await setup_integration()
    assert get_state(hass, RUNNING_GAME).state == STATE_UNKNOWN

    client.push(gaming=gaming_doc(), active_app="steam_game")
    game = get_state(hass, RUNNING_GAME)
    assert game.state == "Team Fortress 2"
    assert game.attributes["appid"] == 440
    assert game.attributes["source"] == "steam"
    assert game.attributes["started_at"] == "2026-01-02T03:04:05.000Z"
    assert game.attributes["account_id"] == STEAM_ID
    assert get_state(hass, GAMING).state == STATE_ON
    assert get_state(hass, ACTIVE_APP).state == "steam_game"
    assert get_state(hass, PLAYER).attributes["source"] == "Steam game"

    client.push(gaming=gaming_doc(title=None))
    assert get_state(hass, RUNNING_GAME).state == STATE_UNKNOWN
    assert get_state(hass, GAMING).state == STATE_ON

    client.push(gaming=None)
    game = get_state(hass, RUNNING_GAME)
    assert game.state == STATE_UNKNOWN
    assert "appid" not in game.attributes


@pytest.mark.parametrize(
    ("state", "expected"),
    [
        # With game detection Big Picture alone is not gaming.
        ({"gaming": None, "active_app": "steam"}, STATE_OFF),
        ({"gaming": None, "active_app": "emulationstation"}, STATE_ON),
        ({"gaming": gaming_doc(), "active_app": "launcher"}, STATE_ON),
        # Older daemons.
        ({"active_app": "steam"}, STATE_ON),
    ],
)
async def test_gaming_sensor(
    hass: HomeAssistant,
    setup_integration: Setup,
    state: dict[str, Any],
    expected: str,
) -> None:
    client = await setup_integration()
    client.push(**state)
    assert get_state(hass, GAMING).state == expected


def account_doc(number: int, persona: str) -> dict[str, Any]:
    """Return an entry of ``state.profiles.steam_accounts``."""
    return {
        "steam_id": f"{STEAM_ID[:-1]}{number}",
        "persona": persona,
        "is_active": number == 1,
        "allow_auto_login": True,
    }


async def test_switch_steam_account(
    hass: HomeAssistant, setup_integration: Setup
) -> None:
    client = await setup_integration()
    accounts = [account_doc(1, "Alex"), account_doc(2, "Sam"), account_doc(3, "sam")]
    client.push(profiles={**profiles_doc(), "steam_accounts": accounts})
    await hass.async_block_till_done()

    async def switch(account: str) -> None:
        await hass.services.async_call(
            DOMAIN, "switch_steam_account", {"account": account}, blocking=True
        )

    await switch(" alex ")
    await switch(accounts[2]["steam_id"])
    assert client.requests == [
        ("steam.switch_account", {"steam_id": accounts[0]["steam_id"]}),
        ("steam.switch_account", {"steam_id": accounts[2]["steam_id"]}),
    ]
    # Unknown, and a name two accounts have.
    for name in ("Kim", "Sam"):
        with pytest.raises(ServiceValidationError) as err:
            await switch(name)
        assert err.value.translation_key == "unknown_steam_account"
    assert len(client.requests) == 2


@pytest.mark.parametrize("phase", ["shutting_down", "waiting_for_login", "failed"])
def test_state_with_a_steam_switch_matches_the_schema(phase: str) -> None:
    switch = {
        "phase": phase,
        "steam_id": STEAM_ID,
        "persona": "Alex",
        "started_at": "2026-01-02T03:04:05.000Z",
        "message": "x",
    }
    document = state_doc(steam_switch=switch)
    assert schema_errors(load_schema("daemon-state"), document) == []
