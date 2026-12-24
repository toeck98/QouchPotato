"""Async REST and WebSocket client of the QouchPotato daemon.

The API token only ever travels in the ``Authorization`` header, never in a URL.
"""

import asyncio
from collections.abc import Awaitable, Callable, Coroutine
from dataclasses import dataclass
import time
from typing import Any, Final, Protocol

import aiohttp
from yarl import URL

from .const import (
    BYE_PROTOCOL_MISMATCH,
    BYE_TOKEN_REVOKED,
    BYE_UPDATE,
    LOGGER,
    PAIRING_ROLE,
    WS_PATH,
)
from .protocol import (
    Bye,
    Capabilities,
    ErrorMessage,
    Event,
    HealthInfo,
    HelloAck,
    JsonObject,
    PairingResult,
    Patch,
    ProtocolError,
    Response,
    ServerMessage,
    Snapshot,
    StateUpdated,
    apply_json_patch,
    hello_message,
    parse_capabilities,
    parse_health,
    parse_pairing_result,
    parse_server_message,
    parse_state,
    request_message,
    subscribe_message,
)

HTTP_TIMEOUT: Final = 10.0
#: Longest wait for the HELLO_ACK and for every requested SNAPSHOT.
HANDSHAKE_TIMEOUT: Final = 15.0
REQUEST_TIMEOUT: Final = 30.0
#: Starting Jellyfin Media Player and waiting for its session takes a while.
PLAY_TIMEOUT: Final = 40.0
HEARTBEAT: Final = 30.0
CLOSE_TIMEOUT: Final = 2.0

SETTINGS_PATH: Final = "/api/v1/settings"

BACKOFF_MIN: Final = 1.0
BACKOFF_MAX: Final = 60.0
#: After ``BYE update`` the daemon is replaced and usually back within a minute or two.
UPDATE_RECONNECT_DELAY: Final = 5.0
UPDATE_RECONNECT_WINDOW: Final = 300.0

#: Close code of a revoked token (the only sign of it before v2 is negotiated).
CLOSE_POLICY_VIOLATION: Final = 1008


class QouchPotatoError(Exception):
    """Base class of all client errors."""


class CannotConnectError(QouchPotatoError):
    """The daemon cannot be reached or did not answer as expected."""


class HostNotAllowedError(QouchPotatoError):
    """The daemon rejects this host name (``server.allowed_hosts``)."""


class UnsupportedDaemonError(QouchPotatoError):
    """The daemon is too old for this integration."""


class InvalidAuthError(QouchPotatoError):
    """The API token is not (or no longer) valid."""


class InvalidCodeError(QouchPotatoError):
    """The pairing code is wrong or expired."""


class PairingLockedError(QouchPotatoError):
    """There were too many pairing attempts."""


class TooManyDevicesError(QouchPotatoError):
    """The daemon does not accept further paired devices."""


class RequestError(QouchPotatoError):
    """The daemon refused a REQUEST."""

    def __init__(self, code: str, message: str) -> None:
        """Initialize the error."""
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


@dataclass(frozen=True, slots=True)
class Endpoint:
    """Address of a daemon."""

    host: str
    port: int
    use_tls: bool
    verify_ssl: bool

    def url(self, path: str) -> URL:
        """Return the URL of a path."""
        try:
            return URL.build(
                scheme="https" if self.use_tls else "http",
                host=self.host,
                port=self.port,
                path=path,
            )
        except ValueError as err:
            raise CannotConnectError("invalid host or port") from err

    @property
    def ssl(self) -> bool:
        """Return the ``ssl`` argument for aiohttp (False: accept any certificate)."""
        return self.verify_ssl or not self.use_tls


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _async_request(
    session: aiohttp.ClientSession,
    endpoint: Endpoint,
    method: str,
    path: str,
    *,
    token: str | None = None,
    body: JsonObject | None = None,
    params: dict[str, str] | None = None,
    timeout_s: float = HTTP_TIMEOUT,
) -> tuple[int, Any]:
    """Send a request; return the status and the JSON body (None if it is not JSON)."""
    url = endpoint.url(path)
    headers = _auth_headers(token) if token is not None else None
    try:
        async with (
            asyncio.timeout(timeout_s),
            session.request(
                method,
                url,
                json=body,
                params=params,
                headers=headers,
                ssl=endpoint.ssl,
                allow_redirects=False,
            ) as response,
        ):
            try:
                data = await response.json(content_type=None)
            except ValueError:
                data = None
            return response.status, data
    except (aiohttp.ClientError, TimeoutError, OSError) as err:
        raise CannotConnectError(f"{method} {path}: {type(err).__name__}") from err


def _error_code(data: Any) -> Any:
    return data.get("error") if isinstance(data, dict) else None


def _raise_if_refused(status: int, data: Any) -> None:
    """Raise what the daemon says about a request it understood."""
    code = _error_code(data)
    if status >= 400 and status != 401 and isinstance(code, str):
        raise RequestError(code, str(data.get("message") or ""))


def _raise_for_status(status: int, data: Any, path: str) -> None:
    if status == 401:
        raise InvalidAuthError("the API token was rejected")
    if status == 400 and _error_code(data) == "invalid_host":
        raise HostNotAllowedError("the daemon does not accept this host name")
    if not 200 <= status < 300:
        raise CannotConnectError(f"{path}: HTTP {status}")


async def async_probe_health(
    host: str,
    port: int,
    use_tls: bool,
    verify_ssl: bool,
    *,
    session: aiohttp.ClientSession,
) -> HealthInfo:
    """Read the public identity of a daemon (``GET /health``)."""
    path = "/health"
    endpoint = Endpoint(host, port, use_tls, verify_ssl)
    status, data = await _async_request(session, endpoint, "GET", path)
    _raise_for_status(status, data, path)
    if not isinstance(data, dict) or data.get("status") != "ok":
        raise CannotConnectError("this is not a QouchPotato daemon")
    try:
        return parse_health(data)
    except ProtocolError as err:
        raise UnsupportedDaemonError(str(err)) from err


async def async_complete_pairing(
    host: str,
    port: int,
    *,
    use_tls: bool,
    verify_ssl: bool,
    code: str,
    device_name: str,
    session: aiohttp.ClientSession,
) -> PairingResult:
    """Exchange the 6-digit code shown on the TV for a device token."""
    path = "/api/v1/pairing/complete"
    endpoint = Endpoint(host, port, use_tls, verify_ssl)
    body = {"code": code, "device_name": device_name, "role": PAIRING_ROLE}
    status, data = await _async_request(session, endpoint, "POST", path, body=body)
    if status == 401:
        raise InvalidCodeError("the pairing code is wrong or expired")
    if status == 429:
        raise PairingLockedError("too many pairing attempts")
    if status == 409 and _error_code(data) == "too_many_devices":
        raise TooManyDevicesError("too many paired devices")
    _raise_for_status(status, data, path)
    try:
        return parse_pairing_result(data)
    except ProtocolError as err:
        raise CannotConnectError(str(err)) from err


async def async_get_capabilities(
    session: aiohttp.ClientSession, endpoint: Endpoint, token: str
) -> Capabilities:
    """Read the capabilities; also the cheapest way to verify a token."""
    path = "/api/v1/capabilities"
    status, data = await _async_request(session, endpoint, "GET", path, token=token)
    _raise_for_status(status, data, path)
    try:
        return parse_capabilities(data)
    except ProtocolError as err:
        raise CannotConnectError(str(err)) from err


def _parse_settings(status: int, data: Any) -> JsonObject | None:
    _raise_for_status(status, data, SETTINGS_PATH)
    settings = data.get("settings") if isinstance(data, dict) else None
    return settings if isinstance(settings, dict) else None


async def _async_close_ws(ws: aiohttp.ClientWebSocketResponse) -> None:
    """Close a WebSocket without leaving its heartbeat timer behind."""
    try:
        await ws.close()
    finally:
        # Data received around the close can leave a heartbeat reset queued, which
        # re-arms the timer that close() just cancelled: let it run, then cancel.
        await asyncio.sleep(0)
        ws._cancel_heartbeat()


class ClientListener(Protocol):
    """Receives everything the WebSocket client learns."""

    def on_connected(self, hello: HelloAck) -> None:
        """Handle an accepted HELLO (the state follows)."""

    def on_state(self, state: JsonObject) -> None:
        """Handle a new state document."""

    def on_event(self, event: Event) -> None:
        """Handle a named event."""

    def on_disconnected(self, *, updating: bool) -> None:
        """Handle a failed or lost connection (updating: an update is installed)."""

    def on_auth_failed(self) -> None:
        """Handle a rejected or revoked token; the client has stopped."""

    def on_protocol_mismatch(self) -> None:
        """Handle a daemon that refuses to talk to this client version."""


class QouchPotatoClient:
    """Keeps one WebSocket connection to the daemon open and the state in sync."""

    def __init__(
        self,
        session: aiohttp.ClientSession,
        endpoint: Endpoint,
        token: str,
        *,
        instance_id: str,
        client_version: str,
        listener: ClientListener,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        """Initialize the client; nothing happens until :meth:`start`."""
        self._session = session
        self._endpoint = endpoint
        self._token = token
        self._instance_id = instance_id
        self._client_version = client_version
        self._listener = listener
        self._sleep = sleep
        self._clock = clock
        self._task: asyncio.Task[None] | None = None
        self._was_connected = False
        self._update_deadline: float | None = None
        self._request_id = 0
        self._pending: dict[str | int, asyncio.Future[Response]] = {}
        # Per connection:
        self._ws: aiohttp.ClientWebSocketResponse | None = None
        self._timeout: asyncio.Timeout | None = None
        self._negotiated = 0
        self._state: JsonObject | None = None
        self._seq: int | None = None
        self._bye: str | None = None

    # ---- lifecycle -----------------------------------------------------------

    def start(
        self,
        create_task: Callable[[Coroutine[Any, Any, None]], asyncio.Task[None]],
    ) -> None:
        """Run the connection loop in a background task."""
        self._task = create_task(self.async_run())

    async def async_close(self) -> None:
        """Close the connection and stop reconnecting. Idempotent."""
        task, self._task = self._task, None
        if task is not None and not task.done():
            task.cancel()
            await asyncio.wait([task])

    async def async_run(self) -> None:
        """Connect, and reconnect until cancelled or the token turns out invalid."""
        delay = BACKOFF_MIN
        while True:
            was_synced = False
            reason = "connection closed"
            try:
                await self._async_connect_once()
            except InvalidAuthError as err:
                self._connection_lost(str(err))
                self._listener.on_auth_failed()
                return
            except (
                QouchPotatoError,
                aiohttp.ClientError,
                TimeoutError,
                OSError,
            ) as err:
                reason = str(err) or type(err).__name__
            finally:
                was_synced = self._state is not None
                self._reset_connection()

            bye, self._bye = self._bye, None
            if bye == BYE_PROTOCOL_MISMATCH:
                self._listener.on_protocol_mismatch()
            if bye == BYE_UPDATE:
                self._update_deadline = self._clock() + UPDATE_RECONNECT_WINDOW
            if was_synced:
                delay = BACKOFF_MIN

            if (
                self._update_deadline is not None
                and self._clock() < self._update_deadline
            ):
                self._connection_lost("installing an update", updating=True)
                await self._sleep(UPDATE_RECONNECT_DELAY)
                continue
            self._update_deadline = None
            self._connection_lost(reason)
            await self._sleep(delay)
            delay = min(delay * 2, BACKOFF_MAX)

    def _connection_lost(self, reason: str, *, updating: bool = False) -> None:
        # Logged once per outage, not for every failed attempt.
        if self._was_connected:
            self._was_connected = False
            LOGGER.info("Connection to the daemon lost: %s", reason)
        else:
            LOGGER.debug("Not connected: %s", reason)
        self._listener.on_disconnected(updating=updating)

    def _reset_connection(self) -> None:
        self._ws = None
        self._timeout = None
        self._negotiated = 0
        self._state = None
        self._seq = None
        for future in self._pending.values():
            if not future.done():
                future.set_exception(CannotConnectError("connection lost"))
        self._pending.clear()

    # ---- one connection ------------------------------------------------------

    async def _async_connect_once(self) -> None:
        try:
            async with asyncio.timeout(HTTP_TIMEOUT):
                ws = await self._session.ws_connect(
                    self._endpoint.url(WS_PATH),
                    headers=_auth_headers(self._token),
                    heartbeat=HEARTBEAT,
                    ssl=self._endpoint.ssl,
                    timeout=aiohttp.ClientWSTimeout(ws_close=CLOSE_TIMEOUT),
                )
        except aiohttp.WSServerHandshakeError as err:
            if err.status == 401:
                raise InvalidAuthError("the API token was rejected") from err
            raise CannotConnectError(f"{WS_PATH}: HTTP {err.status}") from err
        try:
            self._ws = ws
            await ws.send_json(hello_message(self._client_version))
            async with asyncio.timeout(HANDSHAKE_TIMEOUT) as self._timeout:
                await self._async_receive(ws)
        finally:
            await _async_close_ws(ws)
        if self._bye == BYE_TOKEN_REVOKED or ws.close_code == CLOSE_POLICY_VIOLATION:
            raise InvalidAuthError("the API token was revoked")

    async def _async_receive(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        async for frame in ws:
            if frame.type is not aiohttp.WSMsgType.TEXT:
                continue
            try:
                message = parse_server_message(frame.data)
            except ProtocolError as err:
                LOGGER.debug("Ignoring an invalid message: %s", err)
                # It may have been a PATCH: start over from a complete state. If a
                # SNAPSHOT is outstanding already, its timeout ends the connection.
                if self._seq is not None:
                    await self._async_subscribe(ws)
                continue
            await self._async_handle(ws, message)
            if self._bye is not None:
                return

    async def _async_handle(
        self, ws: aiohttp.ClientWebSocketResponse, message: ServerMessage
    ) -> None:
        match message:
            case HelloAck():
                await self._async_handle_hello(ws, message)
            case Snapshot(seq=seq, state=state) if self._negotiated >= 2:
                self._seq = seq
                self._publish(state)
            case Patch():
                await self._async_handle_patch(ws, message)
            case StateUpdated(state=state) if self._negotiated == 1:
                self._publish(state)
            case Response():
                future = self._pending.get(message.id)
                if future is not None and not future.done():
                    future.set_result(message)
            case Event():
                self._listener.on_event(message)
            case Bye(reason=reason):
                LOGGER.debug("The daemon says goodbye: %s", reason)
                self._bye = reason
            case ErrorMessage(code=code, message=text):
                LOGGER.debug("The daemon reports an error: %s: %s", code, text)
            case _:
                # For example the v1 STATE_UPDATED every connection starts with.
                pass

    async def _async_handle_hello(
        self, ws: aiohttp.ClientWebSocketResponse, hello: HelloAck
    ) -> None:
        if hello.instance_id != self._instance_id:
            # The address belongs to another appliance now.
            raise CannotConnectError("another QouchPotato instance answered")
        self._negotiated = hello.protocol_version
        self._listener.on_connected(hello)
        if self._negotiated >= 2:
            await self._async_subscribe(ws)

    async def _async_handle_patch(
        self, ws: aiohttp.ClientWebSocketResponse, patch: Patch
    ) -> None:
        if self._seq is None:
            return  # Still waiting for the SNAPSHOT.
        if patch.base_seq != self._seq:
            LOGGER.debug("Missed a state change: %s != %s", patch.base_seq, self._seq)
            await self._async_subscribe(ws)
            return
        try:
            state = parse_state(apply_json_patch(self._state, patch.ops))
        except ProtocolError as err:
            LOGGER.debug("Cannot apply a state change: %s", err)
            await self._async_subscribe(ws)
            return
        self._seq = patch.seq
        self._publish(state)

    async def _async_subscribe(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        """(Re-)start the state stream; PATCHes are ignored until the SNAPSHOT."""
        self._seq = None
        if self._timeout is not None:
            now = asyncio.get_running_loop().time()
            self._timeout.reschedule(now + HANDSHAKE_TIMEOUT)
        await ws.send_json(subscribe_message())

    def _publish(self, state: JsonObject) -> None:
        if self._timeout is not None:
            self._timeout.reschedule(None)
        self._state = state
        self._update_deadline = None
        if not self._was_connected:
            self._was_connected = True
            LOGGER.info("Connected to the daemon")
        self._listener.on_state(state)

    # ---- requests ------------------------------------------------------------

    async def async_request(self, method: str, params: JsonObject | None = None) -> Any:
        """Send a v2 REQUEST and return its result."""
        ws = self._ws
        if ws is None or self._state is None:
            raise CannotConnectError("not connected")
        if self._negotiated < 2:
            raise RequestError("unsupported", "the daemon only speaks protocol v1")
        self._request_id += 1
        request_id = self._request_id
        future: asyncio.Future[Response] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        try:
            async with asyncio.timeout(REQUEST_TIMEOUT):
                await ws.send_json(request_message(request_id, method, params))
                response = await future
        except (aiohttp.ClientError, TimeoutError, OSError) as err:
            raise CannotConnectError(f"{method}: {type(err).__name__}") from err
        finally:
            self._pending.pop(request_id, None)
        if not response.ok:
            raise RequestError(response.error_code, response.error_message)
        return response.result

    async def async_install_update(self) -> Any:
        """Ask the daemon to install the latest release (it takes no parameters)."""
        return await self.async_request("updates.install")

    async def async_get_diagnostics(self) -> JsonObject | None:
        """Return the daemon's diagnostics, None if it does not offer any."""
        path = "/api/v1/diagnostics"
        status, data = await _async_request(
            self._session, self._endpoint, "GET", path, token=self._token
        )
        if status in (403, 404, 503):
            return None
        _raise_for_status(status, data, path)
        report = data.get("diagnostics") if isinstance(data, dict) else None
        return report if isinstance(report, dict) else None

    async def async_get_settings(self) -> JsonObject | None:
        """Return the runtime settings, None if the daemon does not offer them."""
        status, data = await _async_request(
            self._session, self._endpoint, "GET", SETTINGS_PATH, token=self._token
        )
        if status in (403, 404, 503):
            return None
        return _parse_settings(status, data)

    async def async_patch_settings(self, patch: JsonObject) -> JsonObject | None:
        """Change runtime settings; raises RequestError if the daemon refuses."""
        status, data = await _async_request(
            self._session,
            self._endpoint,
            "PATCH",
            SETTINGS_PATH,
            token=self._token,
            body=patch,
        )
        if status < 500:
            _raise_if_refused(status, data)
        return _parse_settings(status, data)

    async def async_get_catalog(self, section: str, profile: str) -> list[JsonObject]:
        """Return the rows of a catalog section as one account sees them."""
        path = f"/api/v1/catalog/{section}"
        status, data = await _async_request(
            self._session,
            self._endpoint,
            "GET",
            path,
            token=self._token,
            params={"profile": profile},
        )
        _raise_if_refused(status, data)
        _raise_for_status(status, data, path)
        rows = data.get("rows") if isinstance(data, dict) else None
        if not isinstance(rows, list):
            return []
        return [row for row in rows if isinstance(row, dict)]

    async def async_get_music_library(self) -> JsonObject:
        """Return the favourites and what was played recently."""
        path = "/api/v1/music/library"
        status, data = await _async_request(
            self._session, self._endpoint, "GET", path, token=self._token
        )
        _raise_if_refused(status, data)
        _raise_for_status(status, data, path)
        return data if isinstance(data, dict) else {}

    async def async_play(self, request: JsonObject) -> JsonObject:
        """Start a catalog item; raises RequestError if the daemon refuses."""
        path = "/api/v1/catalog/play"
        status, data = await _async_request(
            self._session,
            self._endpoint,
            "POST",
            path,
            token=self._token,
            body=request,
            timeout_s=PLAY_TIMEOUT,
        )
        _raise_if_refused(status, data)
        _raise_for_status(status, data, path)
        return data if isinstance(data, dict) else {}
