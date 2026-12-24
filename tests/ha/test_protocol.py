"""Tests of the message parser and the JSON Patch implementation."""

from copy import deepcopy
import json
from typing import Any

import pytest

from custom_components.qouchpotato import const
from custom_components.qouchpotato.protocol import (
    Bye,
    ErrorMessage,
    Event,
    HelloAck,
    Ignored,
    JsonPatchError,
    MediaRefs,
    Patch,
    Profiles,
    ProtocolError,
    Response,
    Snapshot,
    StateUpdated,
    apply_json_patch,
    hello_message,
    is_protocol_gap_unsupported,
    parse_capabilities,
    parse_health,
    parse_media_refs,
    parse_pairing_result,
    parse_pointer,
    parse_profiles,
    parse_server_message,
    parse_state,
    parse_update_status,
    request_message,
    subscribe_message,
    summarize_release_notes,
)

from .common import (
    INSTANCE_ID,
    TOKEN,
    WOL_MAC,
    capabilities_doc,
    profiles_doc,
    state_doc,
    update_doc,
)
from .json_schema import load_schema, schema_errors

LAST_RESULT = {
    "result": "failed",
    "from_version": "0.2.9",
    "to_version": "0.3.0",
    "finished_at": "2026-12-02T10:00:00Z",
    "failure": "handoff_failed",
    "message": None,
}
SERVER_MESSAGES: list[tuple[dict[str, Any], type]] = [
    (
        {
            "type": "HELLO_ACK",
            "protocol_version": 2,
            "instance_id": INSTANCE_ID,
            "server_version": "0.2.9",
            "capabilities": capabilities_doc(),
        },
        HelloAck,
    ),
    ({"type": "SNAPSHOT", "seq": 0, "state": state_doc(update_doc())}, Snapshot),
    (
        {
            "type": "PATCH",
            "seq": 2,
            "base_seq": 1,
            "ops": [
                {"op": "replace", "path": "/active_app", "value": "youtube"},
                {"op": "add", "path": "/updates", "value": update_doc()},
                {"op": "remove", "path": "/updates"},
            ],
        },
        Patch,
    ),
    ({"type": "STATE_UPDATED", "payload": state_doc()}, StateUpdated),
    (
        {
            "type": "RESPONSE",
            "id": 1,
            "ok": True,
            "result": {"status": "started", "updates": update_doc()},
        },
        Response,
    ),
    (
        {
            "type": "RESPONSE",
            "id": "a",
            "ok": False,
            "error": {"code": "up_to_date", "message": "Nothing to install"},
        },
        Response,
    ),
    (
        {
            "type": "EVENT",
            "name": "toast",
            "payload": {},
            "ts": "2026-12-02T10:00:00Z",
        },
        Event,
    ),
    (
        {
            "type": "EVENT",
            "name": "remote_key",
            "payload": {"key": "RED", "source": "cec"},
            "ts": "2026-12-02T10:00:00Z",
        },
        Event,
    ),
    ({"type": "BYE", "reason": "update"}, Bye),
    ({"type": "PONG"}, Ignored),
]


# ---- fixtures of these tests against packages/protocol/schema ----------------


def test_documents_match_the_schemas() -> None:
    updates = update_doc(last_result=LAST_RESULT, progress_pct=12.5)
    capabilities = capabilities_doc(
        integrations={"mqtt_discovery": True}, network={"wol_mac": WOL_MAC}
    )
    assert schema_errors(load_schema("capabilities"), capabilities_doc()) == []
    assert schema_errors(load_schema("capabilities"), capabilities) == []
    assert schema_errors(load_schema("update-status"), updates) == []
    assert schema_errors(load_schema("daemon-state"), state_doc(updates)) == []


@pytest.mark.parametrize(
    ("message", "expected"), SERVER_MESSAGES, ids=lambda value: str(value)[:30]
)
def test_server_messages(message: dict[str, Any], expected: type) -> None:
    assert schema_errors(load_schema("ws-server-message"), message) == []
    assert isinstance(parse_server_message(json.dumps(message)), expected)


@pytest.mark.parametrize(
    "message",
    [
        hello_message("0.2.9"),
        subscribe_message(),
        request_message(1, "updates.install"),
        request_message(2, "media.transport", {"action": "seek", "position_s": 1.5}),
        request_message(3, "input.key", {"key": "MUTE", "target": "cec"}),
        request_message(4, "system.power", {"action": "tv_standby"}),
        request_message(5, "apps.launch", {"app": "steam"}),
        request_message(
            6, "activity.set_manual_inhibitor", {"active": True, "reason": "test"}
        ),
    ],
)
def test_client_messages_match_the_schema(message: dict[str, Any]) -> None:
    assert schema_errors(load_schema("ws-client-message"), message) == []


def test_constants_match_the_schemas() -> None:
    state = load_schema("daemon-state")["properties"]
    assert state["active_app"]["enum"] == list(const.APP_STATES)
    capabilities = load_schema("capabilities")["properties"]
    assert set(capabilities["install_mode"]["enum"]) == set(const.INSTALL_MODES)
    client = json.dumps(load_schema("ws-client-message"))
    assert json.dumps(list(const.REMOTE_KEYS)) in client


def test_profiles_and_media_refs() -> None:
    profiles = profiles_doc()
    media = {
        **state_doc()["media"],
        "item_id": "jf:1",
        "artwork_url": "/api/v1/images/jf/1",
        "account_id": "a1",
    }
    document = state_doc(update_doc(), profiles=profiles, media=media)
    assert schema_errors(load_schema("daemon-state"), document) == []
    parsed = parse_profiles({**profiles, "future": True})
    assert parsed.jellyfin_active == "a1"
    assert parsed.options == {"Anna": "a1", "Ben": "a2"}
    assert parsed.label("a2") == "Ben"
    assert parsed.label("gone") is None
    assert parse_media_refs(media) == MediaRefs(
        item_id="jf:1", artwork_url="/api/v1/images/jf/1", account_id="a1"
    )


@pytest.mark.parametrize(
    "value",
    [
        None,
        [],
        {},
        {"jellyfin_active": 1, "jellyfin_accounts": "none"},
        {"jellyfin_accounts": [None, {"id": "a1"}, {"name": "Anna"}]},
    ],
)
def test_unusable_profiles_are_left_out(value: Any) -> None:
    assert parse_profiles(value) == Profiles()


def test_older_daemons_report_no_media_refs() -> None:
    assert parse_media_refs(state_doc()["media"]) == MediaRefs()
    assert parse_media_refs({"item_id": 1, "account_id": ""}) == MediaRefs()


def test_validator_detects_violations() -> None:
    schema = load_schema("update-status")
    assert schema_errors(schema, update_doc(state="nope"))
    assert schema_errors(schema, update_doc(progress_pct=101))
    assert schema_errors(schema, update_doc(last_check_at="yesterday"))
    assert schema_errors(schema, {})
    with pytest.raises(NotImplementedError):
        schema_errors({"unevaluatedItems": False}, [])


@pytest.mark.parametrize(
    ("name", "parse", "document"),
    [
        ("capabilities", parse_capabilities, capabilities_doc()),
        ("update-status", parse_update_status, update_doc()),
    ],
)
def test_parser_needs_nothing_the_schema_does_not_guarantee(
    name: str, parse: Any, document: dict[str, Any]
) -> None:
    schema = load_schema(name)
    parse({key: document[key] for key in schema["required"]})


# ---- parsing -----------------------------------------------------------------


def test_hello_ack() -> None:
    message = parse_server_message(json.dumps(SERVER_MESSAGES[0][0]))
    assert isinstance(message, HelloAck)
    assert message.protocol_version == 2
    assert message.capabilities.instance_id == INSTANCE_ID
    assert message.capabilities.features["pairing"] is True
    assert message.capabilities.entries["cec"]["available"] is True


def test_optional_capabilities() -> None:
    capabilities = parse_capabilities(capabilities_doc())
    assert capabilities.mqtt_discovery is None
    assert capabilities.wol_mac is None
    capabilities = parse_capabilities(
        capabilities_doc(
            integrations={"mqtt_discovery": True}, network={"wol_mac": WOL_MAC}
        )
    )
    assert capabilities.mqtt_discovery is True
    assert capabilities.wol_mac == WOL_MAC
    capabilities = parse_capabilities(
        capabilities_doc(integrations={}, network={"wol_mac": None})
    )
    assert capabilities.mqtt_discovery is None
    assert capabilities.wol_mac is None


def test_error_message() -> None:
    raw = '{"type":"ERROR","payload":{"error":"bad_message"}}'
    assert parse_server_message(raw) == ErrorMessage("bad_message", "")


def test_unknown_message_type_is_ignored() -> None:
    assert parse_server_message('{"type":"FUTURE"}') == Ignored("FUTURE")


def test_response_without_error_details() -> None:
    message = parse_server_message('{"type":"RESPONSE","id":1,"ok":false}')
    assert isinstance(message, Response)
    assert message.error_code == "unknown"


@pytest.mark.parametrize(
    "raw",
    [
        "not json",
        "[]",
        "{}",
        '{"type":"SNAPSHOT","seq":-1,"state":{}}',
        '{"type":"SNAPSHOT","seq":true,"state":{}}',
        '{"type":"SNAPSHOT","seq":1,"state":{}}',
        '{"type":"PATCH","seq":1,"base_seq":0,"ops":{}}',
        '{"type":"PATCH","seq":1,"base_seq":0,"ops":[1]}',
        '{"type":"RESPONSE","id":true,"ok":true}',
        '{"type":"RESPONSE","id":1,"ok":1}',
        '{"type":"ERROR"}',
        '{"type":"BYE"}',
    ],
)
def test_invalid_messages(raw: str) -> None:
    with pytest.raises(ProtocolError):
        parse_server_message(raw)


def test_health() -> None:
    document = {
        "ok": True,
        "status": "ok",
        "version": "0.2.9",
        "instance_id": INSTANCE_ID,
        "protocol_version": 2,
    }
    assert parse_health(document).instance_id == INSTANCE_ID
    with pytest.raises(ProtocolError):
        parse_health({"status": "ok", "version": "0.2.8"})


def test_pairing_result_hides_the_token() -> None:
    result = parse_pairing_result({"device_id": "device-1", "token": TOKEN})
    assert result.token == TOKEN
    assert TOKEN not in repr(result)


def test_state_is_validated() -> None:
    assert parse_state(state_doc())["active_app"] == "launcher"
    for change in ({"active_app": None}, {"tv_cec_connected": 1}, {"vpn": []}):
        with pytest.raises(ProtocolError):
            parse_state(state_doc(**change))


def test_update_status() -> None:
    status = parse_update_status(
        update_doc(state="downloading", progress_pct=50, last_result=LAST_RESULT)
    )
    assert status.active
    assert status.progress_pct == 50
    assert status.last_result is not None
    assert status.last_result.failure == "handoff_failed"
    assert not parse_update_status(update_doc()).active


def test_empty_latest_version_is_unknown() -> None:
    assert parse_update_status(update_doc(latest_version="")).latest_version is None


@pytest.mark.parametrize(
    "change",
    [
        {"progress_pct": 101},
        {"progress_pct": True},
        {"progress_pct": "5"},
        {"can_install": None},
        {"latest_version": 3},
        {"last_result": "failed"},
    ],
)
def test_invalid_update_status(change: dict[str, Any]) -> None:
    with pytest.raises(ProtocolError):
        parse_update_status(update_doc(**change))


@pytest.mark.parametrize(
    ("daemon_protocol", "unsupported"),
    [(0, True), (1, False), (2, False), (3, False), (4, True)],
)
def test_protocol_gap(daemon_protocol: int, unsupported: bool) -> None:
    assert is_protocol_gap_unsupported(daemon_protocol) is unsupported


# ---- release notes -----------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "summary"),
    [
        (None, None),
        ("", None),
        (" \n\t\n", None),
        ("\n\n  ## Features  \n- more", "## Features"),
        ("x" * 255, "x" * 255),
        ("x" * 256, "x" * 254 + "…"),
    ],
)
def test_summarize_release_notes(text: str | None, summary: str | None) -> None:
    assert summarize_release_notes(text) == summary


# ---- JSON Patch --------------------------------------------------------------


@pytest.mark.parametrize(
    ("document", "op", "expected"),
    [
        ({"a": 1}, {"op": "add", "path": "/b", "value": 2}, {"a": 1, "b": 2}),
        ({"a": 1}, {"op": "add", "path": "/a", "value": None}, {"a": None}),
        ({"a": 1}, {"op": "replace", "path": "/a", "value": 2}, {"a": 2}),
        ({"a": 1, "b": 2}, {"op": "remove", "path": "/a"}, {"b": 2}),
        ({"a": [1, 3]}, {"op": "add", "path": "/a/1", "value": 2}, {"a": [1, 2, 3]}),
        ({"a": [1]}, {"op": "add", "path": "/a/-", "value": 2}, {"a": [1, 2]}),
        ({"a": [1, 2]}, {"op": "remove", "path": "/a/0"}, {"a": [2]}),
        ({"a": [1, 2]}, {"op": "replace", "path": "/a/1", "value": 3}, {"a": [1, 3]}),
        (
            {"a": [{"b": {"c": 1}}]},
            {"op": "replace", "path": "/a/0/b/c", "value": 2},
            {"a": [{"b": {"c": 2}}]},
        ),
        ({"a/b": {"~": 1}}, {"op": "remove", "path": "/a~1b/~0"}, {"a/b": {}}),
        ({"": 1}, {"op": "replace", "path": "/", "value": 2}, {"": 2}),
        ({"a": 1}, {"op": "replace", "path": "", "value": [1]}, [1]),
    ],
)
def test_json_patch(document: Any, op: dict[str, Any], expected: Any) -> None:
    before = deepcopy(document)
    assert apply_json_patch(document, [op]) == expected
    assert document == before


@pytest.mark.parametrize(
    "op",
    [
        {"op": "move", "path": "/a", "from": "/b"},
        {"op": "add", "path": 1, "value": 1},
        {"op": "add", "path": "/a"},
        {"op": "add", "path": "a", "value": 1},
        {"op": "add", "path": "/~2", "value": 1},
        {"op": "remove", "path": ""},
        {"op": "remove", "path": "/missing"},
        {"op": "replace", "path": "/missing", "value": 1},
        {"op": "add", "path": "/missing/x", "value": 1},
        {"op": "add", "path": "/n/x", "value": 1},
        {"op": "add", "path": "/list/2", "value": 1},
        {"op": "replace", "path": "/list/1", "value": 1},
        {"op": "remove", "path": "/list/-"},
        {"op": "add", "path": "/list/01", "value": 1},
        {"op": "add", "path": "/list/-/x", "value": 1},
    ],
)
def test_json_patch_errors_leave_the_document_unchanged(op: dict[str, Any]) -> None:
    document = {"n": 1, "list": [1]}
    first = {"op": "replace", "path": "/n", "value": 2}
    with pytest.raises(JsonPatchError):
        apply_json_patch(document, [first, op])
    assert document == {"n": 1, "list": [1]}


def test_parse_pointer() -> None:
    assert parse_pointer("") == []
    assert parse_pointer("/a~1b/m~0n/0") == ["a/b", "m~n", "0"]
