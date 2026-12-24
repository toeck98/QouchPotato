"""Wire protocol of the QouchPotato daemon: message parsing and JSON Patch.

Pure functions without I/O or Home Assistant imports. The shapes mirror the JSON
Schemas in ``packages/protocol/schema`` (checked by ``tests/ha/test_protocol.py``).
Unknown fields and unknown enum values are accepted, so a newer daemon keeps working;
missing or mistyped required fields raise :class:`ProtocolError`.
"""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
import json
import re
from typing import Any, Final

from .const import (
    CLIENT_KIND,
    CLIENT_NAME,
    PROTOCOL_VERSION,
    SUPPORTED_PROTOCOLS,
    WS_TOPICS,
)

type JsonObject = dict[str, Any]

RELEASE_SUMMARY_MAX: Final = 255
#: States in which the updater is working.
UPDATE_ACTIVE_STATES: Final = frozenset({"downloading", "verifying", "installing"})
#: A difference of one protocol generation is negotiated away, more is not supported.
MAX_PROTOCOL_GAP: Final = 1

_ARRAY_INDEX: Final = re.compile(r"0|[1-9][0-9]*")
_INVALID_ESCAPE: Final = re.compile(r"~(?![01])")


class ProtocolError(ValueError):
    """A message does not match the protocol."""


class JsonPatchError(ProtocolError):
    """A JSON Patch cannot be applied to the document."""


# ---------------------------------------------------------------------------
# Field access
# ---------------------------------------------------------------------------


def _object(value: Any, what: str) -> JsonObject:
    if not isinstance(value, dict):
        raise ProtocolError(f"{what} must be an object")
    return value


def _string(data: Mapping[str, Any], key: str) -> str:
    value = data.get(key)
    if not isinstance(value, str) or not value:
        raise ProtocolError(f"{key} must be a non-empty string")
    return value


def _optional_string(data: Mapping[str, Any], key: str) -> str | None:
    value = data.get(key)
    if value is not None and not isinstance(value, str):
        raise ProtocolError(f"{key} must be a string or null")
    return value


def _integer(data: Mapping[str, Any], key: str) -> int:
    value = data.get(key)
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ProtocolError(f"{key} must be a non-negative integer")
    return value


def _boolean(data: Mapping[str, Any], key: str) -> bool:
    value = data.get(key)
    if not isinstance(value, bool):
        raise ProtocolError(f"{key} must be a boolean")
    return value


# ---------------------------------------------------------------------------
# Data types
# ---------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class HealthInfo:
    """Public identity of a daemon (``GET /health``)."""

    version: str
    instance_id: str
    protocol_version: int


@dataclass(frozen=True, slots=True)
class PairingResult:
    """Device token issued for a pairing code."""

    device_id: str
    token: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class Capabilities:
    """What this daemon instance is and can do."""

    protocol_version: int
    instance_id: str
    version: str
    install_mode: str
    platform: str
    features: Mapping[str, bool]
    entries: Mapping[str, JsonObject]
    #: The daemon also publishes MQTT discovery (None: older daemon).
    mqtt_discovery: bool | None = None
    #: MAC address for Wake-on-LAN (None: unknown or older daemon).
    wol_mac: str | None = None


@dataclass(frozen=True, slots=True)
class UpdateResult:
    """Outcome of the last update attempt."""

    result: str
    from_version: str | None
    to_version: str | None
    finished_at: str | None
    failure: str | None


@dataclass(frozen=True, slots=True)
class UpdateStatus:
    """Self-update status (``state.updates``)."""

    state: str
    current_version: str
    latest_version: str | None
    release_url: str | None
    release_notes: str | None
    progress_pct: float | None
    can_install: bool
    install_mode: str
    install_pending: bool
    last_result: UpdateResult | None

    @property
    def active(self) -> bool:
        """Return True while an update is downloaded, verified or installed."""
        return self.state in UPDATE_ACTIVE_STATES


@dataclass(frozen=True, slots=True)
class JellyfinAccount:
    """A connected Jellyfin account (``state.profiles.jellyfin_accounts``)."""

    id: str
    name: str


@dataclass(frozen=True, slots=True)
class SteamAccount:
    """A local Steam account (``state.profiles.steam_accounts``)."""

    steam_id: str
    persona: str
    is_active: bool = False
    allow_auto_login: bool = False


@dataclass(frozen=True, slots=True)
class Gaming:
    """The running game (``state.gaming``)."""

    running_appid: int
    title: str | None = None
    started_at: str | None = None
    source: str | None = None
    account_id: str | None = None


@dataclass(frozen=True, slots=True)
class Profiles:
    """Viewer profiles (``state.profiles``), empty on older daemons."""

    jellyfin_active: str | None = None
    jellyfin_accounts: tuple[JellyfinAccount, ...] = ()
    steam_accounts: tuple[SteamAccount, ...] = ()

    @property
    def options(self) -> dict[str, str]:
        """Return the account ID of every label; equal names are numbered."""
        options: dict[str, str] = {}
        for account in self.jellyfin_accounts:
            label = account.name
            number = 1
            while label in options:
                number += 1
                label = f"{account.name} ({number})"
            options[label] = account.id
        return options

    def label(self, account_id: str | None) -> str | None:
        """Return the label of an account, None if it is unknown."""
        return next((k for k, v in self.options.items() if v == account_id), None)


@dataclass(frozen=True, slots=True)
class MediaRefs:
    """What daemons with profiles additionally report about the current media."""

    item_id: str | None = None
    artwork_url: str | None = None
    account_id: str | None = None


@dataclass(frozen=True, slots=True)
class HelloAck:
    """The daemon accepted the HELLO; ``protocol_version`` is the negotiated one."""

    protocol_version: int
    instance_id: str
    server_version: str
    capabilities: Capabilities


@dataclass(frozen=True, slots=True)
class Snapshot:
    """Complete state document of generation ``seq``."""

    seq: int
    state: JsonObject


@dataclass(frozen=True, slots=True)
class Patch:
    """Changes from generation ``base_seq`` to ``seq``."""

    seq: int
    base_seq: int
    ops: Sequence[JsonObject]


@dataclass(frozen=True, slots=True)
class StateUpdated:
    """Protocol v1 state push."""

    state: JsonObject


@dataclass(frozen=True, slots=True)
class Response:
    """Answer to a REQUEST."""

    id: str | int
    ok: bool
    result: Any
    error_code: str
    error_message: str


@dataclass(frozen=True, slots=True)
class Event:
    """Named event."""

    name: str
    payload: Any


@dataclass(frozen=True, slots=True)
class Bye:
    """The daemon is about to close the connection."""

    reason: str


@dataclass(frozen=True, slots=True)
class ErrorMessage:
    """Error reply to a message without request id."""

    code: str
    message: str


@dataclass(frozen=True, slots=True)
class Ignored:
    """Message this integration has no use for (or does not know yet)."""

    type: str


type ServerMessage = (
    HelloAck
    | Snapshot
    | Patch
    | StateUpdated
    | Response
    | Event
    | Bye
    | ErrorMessage
    | Ignored
)


# ---------------------------------------------------------------------------
# Parsing
# ---------------------------------------------------------------------------


def parse_health(value: Any) -> HealthInfo:
    """Parse ``GET /health``. Daemons up to 0.2.9 do not report their identity."""
    data = _object(value, "health")
    return HealthInfo(
        version=_string(data, "version"),
        instance_id=_string(data, "instance_id"),
        protocol_version=_integer(data, "protocol_version"),
    )


def parse_pairing_result(value: Any) -> PairingResult:
    """Parse the response of ``POST /api/v1/pairing/complete``."""
    data = _object(value, "pairing result")
    return PairingResult(
        device_id=_string(data, "device_id"), token=_string(data, "token")
    )


def parse_capabilities(value: Any) -> Capabilities:
    """Parse ``GET /api/v1/capabilities`` / ``HELLO_ACK.capabilities``."""
    data = _object(value, "capabilities")
    _boolean(data, "auth_required")
    features = _object(data.get("features"), "features")
    entries = _object(data.get("capabilities", {}), "capability entries")
    integrations = _object(data.get("integrations", {}), "integrations")
    network = _object(data.get("network", {}), "network")
    mqtt_discovery = integrations.get("mqtt_discovery")
    return Capabilities(
        protocol_version=_integer(data, "protocol_version"),
        instance_id=_string(data, "instance_id"),
        version=_string(data, "version"),
        install_mode=_string(data, "install_mode"),
        platform=_string(data, "platform"),
        features={k: v for k, v in features.items() if isinstance(v, bool)},
        entries={k: v for k, v in entries.items() if isinstance(v, dict)},
        mqtt_discovery=mqtt_discovery if isinstance(mqtt_discovery, bool) else None,
        wol_mac=_optional_string(network, "wol_mac") or None,
    )


def parse_state(value: Any) -> JsonObject:
    """Validate the skeleton of a state document and return it unchanged."""
    data = _object(value, "state")
    _string(data, "active_app")
    _boolean(data, "tv_cec_connected")
    for key in ("media", "vpn", "ambilight"):
        _object(data.get(key), key)
    return data


def _text(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def parse_profiles(value: Any) -> Profiles:
    """Parse ``state.profiles``; never fails, unusable parts are left out."""
    if not isinstance(value, dict):
        return Profiles()
    accounts = value.get("jellyfin_accounts")
    if not isinstance(accounts, list):
        accounts = []
    steam = value.get("steam_accounts")
    if not isinstance(steam, list):
        steam = []
    return Profiles(
        jellyfin_active=_text(value.get("jellyfin_active")),
        jellyfin_accounts=tuple(
            JellyfinAccount(id=account_id, name=name)
            for account in accounts
            if isinstance(account, dict)
            and (account_id := _text(account.get("id")))
            and (name := _text(account.get("name")))
        ),
        steam_accounts=tuple(
            SteamAccount(
                steam_id=steam_id,
                persona=persona,
                is_active=account.get("is_active") is True,
                allow_auto_login=account.get("allow_auto_login") is True,
            )
            for account in steam
            if isinstance(account, dict)
            and (steam_id := _text(account.get("steam_id")))
            and (persona := _text(account.get("persona")))
        ),
    )


def parse_gaming(value: Any) -> Gaming | None:
    """Parse ``state.gaming``; None without a running game or if it is unusable."""
    if not isinstance(value, dict):
        return None
    appid = value.get("running_appid")
    if not isinstance(appid, int) or isinstance(appid, bool) or appid <= 0:
        return None
    return Gaming(
        running_appid=appid,
        title=_text(value.get("title")),
        started_at=_text(value.get("started_at")),
        source=_text(value.get("source")),
        account_id=_text(value.get("account_id")),
    )


def parse_media_refs(media: Mapping[str, Any]) -> MediaRefs:
    """Parse the optional references of ``state.media``; never fails."""
    return MediaRefs(
        item_id=_text(media.get("item_id")),
        artwork_url=_text(media.get("artwork_url")),
        account_id=_text(media.get("account_id")),
    )


def _parse_update_result(value: Any) -> UpdateResult | None:
    if value is None:
        return None
    data = _object(value, "last_result")
    return UpdateResult(
        result=_string(data, "result"),
        from_version=_optional_string(data, "from_version"),
        to_version=_optional_string(data, "to_version"),
        finished_at=_optional_string(data, "finished_at"),
        failure=_optional_string(data, "failure"),
    )


def _parse_progress(value: Any) -> float | None:
    if value is None:
        return None
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or not 0 <= value <= 100
    ):
        raise ProtocolError("progress_pct must be a number from 0 to 100 or null")
    return value


def parse_update_status(value: Any) -> UpdateStatus:
    """Parse an update status document."""
    data = _object(value, "updates")
    return UpdateStatus(
        state=_string(data, "state"),
        current_version=_string(data, "current_version"),
        # An empty version is as unknown as a missing one, never "up to date".
        latest_version=_optional_string(data, "latest_version") or None,
        release_url=_optional_string(data, "release_url"),
        release_notes=_optional_string(data, "release_notes"),
        progress_pct=_parse_progress(data.get("progress_pct")),
        can_install=_boolean(data, "can_install"),
        install_mode=_string(data, "install_mode"),
        install_pending=_boolean(data, "install_pending"),
        last_result=_parse_update_result(data.get("last_result")),
    )


def _parse_response(data: JsonObject) -> Response:
    request_id = data.get("id")
    if isinstance(request_id, bool) or not isinstance(request_id, str | int):
        raise ProtocolError("id must be a string or an integer")
    error = _object(data.get("error", {}), "error")
    return Response(
        id=request_id,
        ok=_boolean(data, "ok"),
        result=data.get("result"),
        error_code=_optional_string(error, "code") or "unknown",
        error_message=_optional_string(error, "message") or "",
    )


def _parse_patch(data: JsonObject) -> Patch:
    ops = data.get("ops")
    if not isinstance(ops, list):
        raise ProtocolError("ops must be an array")
    return Patch(
        seq=_integer(data, "seq"),
        base_seq=_integer(data, "base_seq"),
        ops=[_object(op, "patch operation") for op in ops],
    )


def parse_server_message(raw: str) -> ServerMessage:
    """Parse one WebSocket text message."""
    try:
        value = json.loads(raw)
    except ValueError as err:
        raise ProtocolError("message is not valid JSON") from err
    data = _object(value, "message")
    kind = _string(data, "type")
    match kind:
        case "HELLO_ACK":
            return HelloAck(
                protocol_version=_integer(data, "protocol_version"),
                instance_id=_string(data, "instance_id"),
                server_version=_string(data, "server_version"),
                capabilities=parse_capabilities(data.get("capabilities")),
            )
        case "SNAPSHOT":
            return Snapshot(_integer(data, "seq"), parse_state(data.get("state")))
        case "PATCH":
            return _parse_patch(data)
        case "STATE_UPDATED":
            return StateUpdated(parse_state(data.get("payload")))
        case "RESPONSE":
            return _parse_response(data)
        case "EVENT":
            return Event(_string(data, "name"), data.get("payload"))
        case "BYE":
            return Bye(_string(data, "reason"))
        case "ERROR":
            payload = _object(data.get("payload"), "payload")
            return ErrorMessage(
                _string(payload, "error"), _optional_string(payload, "message") or ""
            )
        case _:
            return Ignored(kind)


# ---------------------------------------------------------------------------
# Client messages
# ---------------------------------------------------------------------------


def hello_message(client_version: str) -> JsonObject:
    """Build the HELLO that negotiates protocol v2."""
    return {
        "type": "HELLO",
        "protocol_version": PROTOCOL_VERSION,
        "client_name": CLIENT_NAME,
        "client_version": client_version[:64],
        "client_kind": CLIENT_KIND,
    }


def subscribe_message() -> JsonObject:
    """Build the SUBSCRIBE; every one is answered with a fresh SNAPSHOT."""
    return {"type": "SUBSCRIBE", "topics": list(WS_TOPICS)}


def request_message(
    request_id: int, method: str, params: JsonObject | None = None
) -> JsonObject:
    """Build a REQUEST."""
    message: JsonObject = {"type": "REQUEST", "id": request_id, "method": method}
    if params is not None:
        message["params"] = params
    return message


# ---------------------------------------------------------------------------
# Versions and texts
# ---------------------------------------------------------------------------


def is_protocol_gap_unsupported(daemon_protocol: int) -> bool:
    """Return True if the daemon is more than one generation ahead or behind."""
    return abs(daemon_protocol - max(SUPPORTED_PROTOCOLS)) > MAX_PROTOCOL_GAP


def summarize_release_notes(text: str | None) -> str | None:
    """Return the first non-empty line of the release notes, at most 255 characters."""
    for line in (text or "").splitlines():
        if summary := line.strip():
            if len(summary) > RELEASE_SUMMARY_MAX:
                return summary[: RELEASE_SUMMARY_MAX - 1].rstrip() + "…"
            return summary
    return None


# ---------------------------------------------------------------------------
# JSON Patch (RFC 6902: add, replace, remove; pointers: RFC 6901)
# ---------------------------------------------------------------------------


def parse_pointer(pointer: str) -> list[str]:
    """Split a JSON Pointer into unescaped reference tokens."""
    if pointer == "":
        return []
    if not pointer.startswith("/"):
        raise JsonPatchError(f"invalid JSON pointer {pointer!r}")
    if _INVALID_ESCAPE.search(pointer):
        raise JsonPatchError(f"invalid escape in JSON pointer {pointer!r}")
    return [
        token.replace("~1", "/").replace("~0", "~") for token in pointer[1:].split("/")
    ]


def _array_index(token: str, length: int, *, insert: bool) -> int:
    if insert and token == "-":
        return length
    if not _ARRAY_INDEX.fullmatch(token):
        raise JsonPatchError(f"invalid array index {token!r}")
    index = int(token)
    if index > length or (index == length and not insert):
        raise JsonPatchError(f"array index {index} is out of bounds")
    return index


def _apply_to_array(node: list[Any], tokens: list[str], op: str, value: Any) -> Any:
    copy = list(node)
    is_target = len(tokens) == 1
    index = _array_index(tokens[0], len(copy), insert=is_target and op == "add")
    if not is_target:
        copy[index] = _apply_at(copy[index], tokens[1:], op, value)
    elif op == "add":
        copy.insert(index, value)
    elif op == "remove":
        del copy[index]
    else:
        copy[index] = value
    return copy


def _apply_to_object(node: JsonObject, tokens: list[str], op: str, value: Any) -> Any:
    key = tokens[0]
    is_target = len(tokens) == 1
    if key not in node and not (is_target and op == "add"):
        raise JsonPatchError(f"member {key!r} does not exist")
    copy = dict(node)
    if not is_target:
        copy[key] = _apply_at(copy[key], tokens[1:], op, value)
    elif op == "remove":
        del copy[key]
    else:
        copy[key] = value
    return copy


def _apply_at(node: Any, tokens: list[str], op: str, value: Any) -> Any:
    if isinstance(node, list):
        return _apply_to_array(node, tokens, op, value)
    if isinstance(node, dict):
        return _apply_to_object(node, tokens, op, value)
    raise JsonPatchError("path traverses a value that is not a container")


def apply_json_patch(document: Any, ops: Sequence[Mapping[str, Any]]) -> Any:
    """Apply the operations in order and return the new document.

    The input is never modified. If any operation is invalid, nothing is applied and
    :class:`JsonPatchError` is raised.
    """
    for operation in ops:
        op = operation.get("op")
        path = operation.get("path")
        if op not in ("add", "replace", "remove"):
            raise JsonPatchError(f"unsupported operation {op!r}")
        if not isinstance(path, str):
            raise JsonPatchError("path must be a string")
        if op != "remove" and "value" not in operation:
            raise JsonPatchError(f"{op} needs a value")
        value = operation.get("value")
        if tokens := parse_pointer(path):
            document = _apply_at(document, tokens, op, value)
        elif op == "remove":
            raise JsonPatchError("cannot remove the document root")
        else:
            document = value
    return document
