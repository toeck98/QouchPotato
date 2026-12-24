"""Tests of the client against a scripted daemon on 127.0.0.1."""

import asyncio
from collections.abc import AsyncGenerator, Awaitable, Callable
from typing import Any

from aiohttp import ClientSession, WSCloseCode, web
from aiohttp.test_utils import TestServer
import pytest

from custom_components.qouchpotato import client as client_module
from custom_components.qouchpotato.client import (
    CannotConnectError,
    Endpoint,
    HostNotAllowedError,
    InvalidAuthError,
    InvalidCodeError,
    PairingLockedError,
    QouchPotatoClient,
    QouchPotatoError,
    RequestError,
    TooManyDevicesError,
    UnsupportedDaemonError,
    async_complete_pairing,
    async_get_capabilities,
    async_probe_health,
)
from custom_components.qouchpotato.protocol import Event, HelloAck

from .common import (
    INSTANCE_ID,
    OTHER_INSTANCE_ID,
    TOKEN,
    capabilities_doc,
    diagnostics_doc,
    settings_doc,
    state_doc,
    update_doc,
)

LOCALHOST = "127.0.0.1"


async def soon[T](awaitable: Awaitable[T]) -> T:
    """Fail instead of hanging forever."""
    return await asyncio.wait_for(awaitable, 5)


class Connection:
    """Server side of one WebSocket connection."""

    def __init__(self, ws: web.WebSocketResponse) -> None:
        self.ws = ws
        self.received: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.closed = asyncio.Event()

    async def expect(self, kind: str) -> dict[str, Any]:
        """Return the next message, which must be of this type."""
        message = await soon(self.received.get())
        assert message["type"] == kind
        return message

    async def send(self, kind: str, **fields: Any) -> None:
        await self.ws.send_json({"type": kind, **fields})

    async def handshake(self, protocol: int = 2, instance: str = INSTANCE_ID) -> None:
        """Accept the HELLO."""
        await self.expect("HELLO")
        await self.send(
            "HELLO_ACK",
            protocol_version=protocol,
            instance_id=instance,
            server_version="0.2.9",
            capabilities=capabilities_doc(instance_id=instance),
        )

    async def snapshot(self, seq: int = 1, **state: Any) -> None:
        """Answer a SUBSCRIBE."""
        await self.expect("SUBSCRIBE")
        await self.send("SNAPSHOT", seq=seq, state=state_doc(**state))

    async def patch(self, base_seq: int, seq: int, *ops: dict[str, Any]) -> None:
        await self.send("PATCH", base_seq=base_seq, seq=seq, ops=list(ops))


class FakeDaemon:
    """HTTP server with scripted answers."""

    def __init__(self) -> None:
        self.connections: asyncio.Queue[Connection] = asyncio.Queue()
        self.requests: list[tuple[str, str, str | None]] = []
        self.bodies: list[Any] = []
        self.ws_status: int | None = None
        self.answer: tuple[int, Any] = (200, {})
        app = web.Application()
        app.router.add_get("/ws", self._handle_ws)
        app.router.add_route("*", "/{path:.*}", self._handle_http)
        self.server = TestServer(app, host=LOCALHOST)

    def _record(self, request: web.Request) -> None:
        authorization = request.headers.get("Authorization")
        self.requests.append((request.method, request.path_qs, authorization))

    async def _handle_ws(self, request: web.Request) -> web.StreamResponse:
        self._record(request)
        if self.ws_status is not None:
            return web.Response(status=self.ws_status)
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        connection = Connection(ws)
        self.connections.put_nowait(connection)
        async for message in ws:
            connection.received.put_nowait(message.json())
        connection.closed.set()
        return ws

    async def _handle_http(self, request: web.Request) -> web.Response:
        self._record(request)
        if request.can_read_body:
            self.bodies.append(await request.json())
        status, body = self.answer
        if isinstance(body, str):
            return web.Response(status=status, text=body)
        return web.json_response(body, status=status)

    async def accept(self) -> Connection:
        return await soon(self.connections.get())

    @property
    def endpoint(self) -> Endpoint:
        assert self.server.port is not None
        return Endpoint(LOCALHOST, self.server.port, False, True)


class Listener:
    """Records what the client reports."""

    def __init__(self) -> None:
        self.hellos: list[HelloAck] = []
        self.events: asyncio.Queue[Event] = asyncio.Queue()
        self.states: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.disconnects: asyncio.Queue[bool] = asyncio.Queue()
        self.auth_failed = asyncio.Event()
        self.protocol_mismatch = asyncio.Event()

    def on_connected(self, hello: HelloAck) -> None:
        self.hellos.append(hello)

    def on_state(self, state: dict[str, Any]) -> None:
        self.states.put_nowait(state)

    def on_event(self, event: Event) -> None:
        self.events.put_nowait(event)

    def on_disconnected(self, *, updating: bool) -> None:
        self.disconnects.put_nowait(updating)

    def on_auth_failed(self) -> None:
        self.auth_failed.set()

    def on_protocol_mismatch(self) -> None:
        self.protocol_mismatch.set()


class FakeTime:
    """Clock that only advances while the client sleeps; stops after ``limit``."""

    def __init__(self) -> None:
        self.now = 1000.0
        self.delays: list[float] = []
        self.limit = 1000
        self.limit_reached = asyncio.Event()

    def clock(self) -> float:
        return self.now

    async def sleep(self, delay: float) -> None:
        self.delays.append(delay)
        self.now += delay
        if len(self.delays) >= self.limit:
            self.limit_reached.set()
            await asyncio.Event().wait()
        await asyncio.sleep(0)


@pytest.fixture
async def daemon(socket_enabled: None) -> AsyncGenerator[FakeDaemon]:
    fake = FakeDaemon()
    await fake.server.start_server()
    yield fake
    await fake.server.close()


@pytest.fixture
async def session(daemon: FakeDaemon) -> AsyncGenerator[ClientSession]:
    async with ClientSession() as client_session:
        yield client_session


@pytest.fixture
def listener() -> Listener:
    return Listener()


@pytest.fixture
def fake_time() -> FakeTime:
    return FakeTime()


@pytest.fixture
async def client(
    daemon: FakeDaemon, session: ClientSession, listener: Listener, fake_time: FakeTime
) -> AsyncGenerator[QouchPotatoClient]:
    ws_client = QouchPotatoClient(
        session,
        daemon.endpoint,
        TOKEN,
        instance_id=INSTANCE_ID,
        client_version="0.2.9",
        listener=listener,
        sleep=fake_time.sleep,
        clock=fake_time.clock,
    )
    yield ws_client
    await ws_client.async_close()


@pytest.fixture
def connect(
    daemon: FakeDaemon, client: QouchPotatoClient, listener: Listener
) -> Callable[[], Awaitable[Connection]]:
    """Return a function that starts the client and completes the handshake."""

    async def start() -> Connection:
        client.start(asyncio.create_task)
        connection = await daemon.accept()
        await connection.handshake()
        await connection.snapshot()
        await soon(listener.states.get())
        return connection

    return start


type Connect = Callable[[], Awaitable[Connection]]


# ---- WebSocket ---------------------------------------------------------------


async def test_handshake_and_patches(
    daemon: FakeDaemon, client: QouchPotatoClient, listener: Listener
) -> None:
    client.start(asyncio.create_task)
    connection = await daemon.accept()
    # Every connection starts with protocol v1, which must not count as state.
    await connection.send("STATE_UPDATED", payload=state_doc(active_app="steam"))
    hello = await connection.expect("HELLO")
    assert hello["protocol_version"] == 2
    assert hello["client_kind"] == "ha"
    await connection.send(
        "HELLO_ACK",
        protocol_version=2,
        instance_id=INSTANCE_ID,
        server_version="0.2.9",
        capabilities=capabilities_doc(),
    )
    subscribe = await connection.expect("SUBSCRIBE")
    assert subscribe["topics"] == ["state", "updates", "events"]
    await connection.send("SNAPSHOT", seq=7, state=state_doc())
    assert (await soon(listener.states.get()))["active_app"] == "launcher"

    await connection.patch(
        7, 8, {"op": "replace", "path": "/active_app", "value": "youtube"}
    )
    assert (await soon(listener.states.get()))["active_app"] == "youtube"
    await connection.patch(8, 9, {"op": "add", "path": "/updates", "value": {"a": 1}})
    assert (await soon(listener.states.get()))["updates"] == {"a": 1}
    assert listener.states.empty()
    assert [h.server_version for h in listener.hellos] == ["0.2.9"]


async def test_token_is_only_sent_in_the_header(
    daemon: FakeDaemon, client: QouchPotatoClient, connect: Connect
) -> None:
    await connect()
    daemon.answer = (200, {"ok": True, "diagnostics": diagnostics_doc()})
    await client.async_get_diagnostics()
    assert daemon.requests == [
        ("GET", "/ws", f"Bearer {TOKEN}"),
        ("GET", "/api/v1/diagnostics", f"Bearer {TOKEN}"),
    ]


async def test_sequence_gap_requests_a_new_snapshot(
    listener: Listener, connect: Connect
) -> None:
    connection = await connect()
    op = {"op": "replace", "path": "/active_app", "value": "steam"}
    await connection.patch(5, 6, op)
    await connection.expect("SUBSCRIBE")
    # Outdated until the SNAPSHOT arrives.
    await connection.patch(6, 7, op)
    await connection.send("SNAPSHOT", seq=9, state=state_doc(active_app="jellyfin"))
    assert (await soon(listener.states.get()))["active_app"] == "jellyfin"
    await connection.patch(9, 10, op)
    assert (await soon(listener.states.get()))["active_app"] == "steam"


@pytest.mark.parametrize(
    "op",
    [
        {"op": "remove", "path": "/missing"},
        {"op": "remove", "path": "/active_app"},
    ],
    ids=["not applicable", "invalid result"],
)
async def test_bad_patch_requests_a_new_snapshot(
    listener: Listener, connect: Connect, op: dict[str, Any]
) -> None:
    connection = await connect()
    await connection.patch(1, 2, op)
    await connection.snapshot(seq=3, active_app="steam")
    assert (await soon(listener.states.get()))["active_app"] == "steam"


async def test_invalid_messages_are_survived(
    listener: Listener, connect: Connect
) -> None:
    connection = await connect()
    await connection.ws.send_bytes(b"binary")
    await connection.send("PATCH", seq="broken")
    await connection.expect("SUBSCRIBE")
    # A second one while the SNAPSHOT is outstanding does not subscribe again.
    await connection.ws.send_str("not json")
    await connection.send("ERROR", payload={"error": "bad_message"})
    await connection.send("SNAPSHOT", seq=3, state=state_doc())
    await soon(listener.states.get())
    assert connection.received.empty()


async def test_protocol_v1_fallback(
    daemon: FakeDaemon, client: QouchPotatoClient, listener: Listener
) -> None:
    client.start(asyncio.create_task)
    connection = await daemon.accept()
    await connection.handshake(protocol=1)
    await connection.send("STATE_UPDATED", payload=state_doc(active_app="steam"))
    assert (await soon(listener.states.get()))["active_app"] == "steam"
    assert connection.received.empty()
    with pytest.raises(RequestError) as err:
        await client.async_install_update()
    assert err.value.code == "unsupported"


async def test_events_are_forwarded(listener: Listener, connect: Connect) -> None:
    connection = await connect()
    await connection.send("EVENT", name="toast", payload={"a": 1}, ts="now")
    assert await soon(listener.events.get()) == Event("toast", {"a": 1})


async def test_bye_update_reconnects_fast(
    daemon: FakeDaemon, listener: Listener, fake_time: FakeTime, connect: Connect
) -> None:
    connection = await connect()
    await connection.send("BYE", reason="update")
    assert await soon(listener.disconnects.get()) is True

    connection = await daemon.accept()
    assert fake_time.delays == [5]
    await connection.handshake()
    await connection.snapshot(active_app="youtube")
    await soon(listener.states.get())

    # The update is over: the next disconnect is an ordinary one.
    await connection.ws.close()
    assert await soon(listener.disconnects.get()) is False


async def test_update_window_expires(
    daemon: FakeDaemon, listener: Listener, fake_time: FakeTime, connect: Connect
) -> None:
    connection = await connect()
    daemon.ws_status = 503
    fake_time.limit = 62
    await connection.send("BYE", reason="update")
    await soon(fake_time.limit_reached.wait())
    assert fake_time.delays == [5] * 60 + [1, 2]
    updating = [listener.disconnects.get_nowait() for _ in range(62)]
    assert updating == [True] * 60 + [False] * 2


async def test_backoff(
    daemon: FakeDaemon, client: QouchPotatoClient, fake_time: FakeTime
) -> None:
    daemon.ws_status = 500
    fake_time.limit = 9
    client.start(asyncio.create_task)
    await soon(fake_time.limit_reached.wait())
    assert fake_time.delays == [1, 2, 4, 8, 16, 32, 60, 60, 60]


async def test_backoff_restarts_after_a_connection(
    daemon: FakeDaemon,
    client: QouchPotatoClient,
    listener: Listener,
    fake_time: FakeTime,
) -> None:
    client.start(asyncio.create_task)
    for _ in range(2):
        connection = await daemon.accept()
        await connection.ws.close()
    connection = await daemon.accept()
    await connection.handshake()
    await connection.snapshot()
    await soon(listener.states.get())
    await connection.ws.close()
    await daemon.accept()
    assert fake_time.delays == [1, 2, 1]


async def test_unauthorized_stops_the_client(
    daemon: FakeDaemon,
    client: QouchPotatoClient,
    listener: Listener,
    fake_time: FakeTime,
) -> None:
    daemon.ws_status = 401
    client.start(asyncio.create_task)
    await soon(listener.auth_failed.wait())
    await asyncio.sleep(0)
    assert len(daemon.requests) == 1
    assert fake_time.delays == []


async def test_bye_token_revoked_stops_the_client(
    listener: Listener, fake_time: FakeTime, connect: Connect
) -> None:
    connection = await connect()
    await connection.send("BYE", reason="token_revoked")
    await soon(listener.auth_failed.wait())
    assert await soon(listener.disconnects.get()) is False
    assert fake_time.delays == []


async def test_close_code_of_a_revoked_token(
    listener: Listener, connect: Connect
) -> None:
    connection = await connect()
    await connection.ws.close(code=WSCloseCode.POLICY_VIOLATION)
    await soon(listener.auth_failed.wait())


async def test_protocol_mismatch_is_reported(
    listener: Listener, connect: Connect
) -> None:
    connection = await connect()
    await connection.send("BYE", reason="protocol_mismatch")
    await soon(listener.protocol_mismatch.wait())
    assert not listener.auth_failed.is_set()


async def test_foreign_instance_is_rejected(
    daemon: FakeDaemon,
    client: QouchPotatoClient,
    listener: Listener,
    fake_time: FakeTime,
) -> None:
    fake_time.limit = 1
    client.start(asyncio.create_task)
    connection = await daemon.accept()
    await connection.handshake(instance=OTHER_INSTANCE_ID)
    await soon(fake_time.limit_reached.wait())
    assert listener.hellos == []
    assert listener.states.empty()


async def test_silent_daemon_times_out(
    daemon: FakeDaemon,
    client: QouchPotatoClient,
    fake_time: FakeTime,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(client_module, "HANDSHAKE_TIMEOUT", 0.05)
    fake_time.limit = 1
    client.start(asyncio.create_task)
    await daemon.accept()
    await soon(fake_time.limit_reached.wait())


async def test_close(client: QouchPotatoClient, connect: Connect) -> None:
    await client.async_close()
    connection = await connect()
    await client.async_close()
    await client.async_close()
    with pytest.raises(CannotConnectError):
        await client.async_install_update()
    await soon(connection.closed.wait())


# ---- requests ----------------------------------------------------------------


async def test_install_update(client: QouchPotatoClient, connect: Connect) -> None:
    connection = await connect()
    task = asyncio.create_task(client.async_install_update())
    request = await connection.expect("REQUEST")
    assert request["method"] == "updates.install"
    assert "params" not in request
    result = {"status": "deferred", "updates": update_doc()}
    await connection.send("RESPONSE", id=999, ok=True)
    await connection.send("RESPONSE", id=request["id"], ok=True, result=result)
    assert await soon(task) == result


async def test_request_with_params(client: QouchPotatoClient, connect: Connect) -> None:
    connection = await connect()
    params = {"action": "seek", "position_s": 90}
    task = asyncio.create_task(client.async_request("media.transport", params))
    request = await connection.expect("REQUEST")
    assert (request["method"], request["params"]) == ("media.transport", params)
    await connection.send("RESPONSE", id=request["id"], ok=True, result={"a": 1})
    assert await soon(task) == {"a": 1}


async def test_refused_request(client: QouchPotatoClient, connect: Connect) -> None:
    connection = await connect()
    task = asyncio.create_task(client.async_install_update())
    request = await connection.expect("REQUEST")
    error = {"code": "up_to_date", "message": "Nothing to install"}
    await connection.send("RESPONSE", id=request["id"], ok=False, error=error)
    with pytest.raises(RequestError) as err:
        await soon(task)
    assert err.value.code == "up_to_date"
    assert err.value.message == "Nothing to install"


async def test_request_fails_with_the_connection(
    client: QouchPotatoClient, connect: Connect
) -> None:
    connection = await connect()
    task = asyncio.create_task(client.async_install_update())
    await connection.expect("REQUEST")
    await connection.ws.close()
    with pytest.raises(CannotConnectError):
        await soon(task)


async def test_request_times_out(
    client: QouchPotatoClient, connect: Connect, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(client_module, "REQUEST_TIMEOUT", 0.05)
    await connect()
    with pytest.raises(CannotConnectError):
        await soon(client.async_install_update())


# ---- REST --------------------------------------------------------------------


def health_doc(**overrides: Any) -> dict[str, Any]:
    return {
        "ok": True,
        "status": "ok",
        "version": "0.2.9",
        "instance_id": INSTANCE_ID,
        "protocol_version": 2,
        "uptime_sec": 1,
        **overrides,
    }


async def test_probe_health(daemon: FakeDaemon, session: ClientSession) -> None:
    daemon.answer = (200, health_doc())
    port = daemon.endpoint.port
    health = await async_probe_health(LOCALHOST, port, False, True, session=session)
    assert health.instance_id == INSTANCE_ID
    assert health.version == "0.2.9"
    assert daemon.requests == [("GET", "/health", None)]


@pytest.mark.parametrize(
    ("answer", "error"),
    [
        ((200, {"ok": True, "status": "ok", "version": "1"}), UnsupportedDaemonError),
        ((200, {"hello": "world"}), CannotConnectError),
        ((200, "<html>"), CannotConnectError),
        ((200, []), CannotConnectError),
        ((302, {}), CannotConnectError),
        ((400, {"error": "invalid_host"}), HostNotAllowedError),
        ((500, {}), CannotConnectError),
    ],
)
async def test_probe_health_errors(
    daemon: FakeDaemon,
    session: ClientSession,
    answer: tuple[int, Any],
    error: type[QouchPotatoError],
) -> None:
    daemon.answer = answer
    port = daemon.endpoint.port
    with pytest.raises(error):
        await async_probe_health(LOCALHOST, port, False, True, session=session)


async def test_unreachable_daemon(daemon: FakeDaemon, session: ClientSession) -> None:
    port = daemon.endpoint.port
    await daemon.server.close()
    with pytest.raises(CannotConnectError):
        await async_probe_health(LOCALHOST, port, False, True, session=session)


async def test_complete_pairing(daemon: FakeDaemon, session: ClientSession) -> None:
    daemon.answer = (201, {"device_id": "device-1", "token": TOKEN, "role": "ha"})
    port = daemon.endpoint.port
    result = await async_complete_pairing(
        LOCALHOST,
        port,
        use_tls=False,
        verify_ssl=True,
        code="123456",
        device_name="Home",
        session=session,
    )
    assert (result.device_id, result.token) == ("device-1", TOKEN)
    assert daemon.requests == [("POST", "/api/v1/pairing/complete", None)]
    assert daemon.bodies == [{"code": "123456", "device_name": "Home", "role": "ha"}]


@pytest.mark.parametrize(
    ("answer", "error"),
    [
        ((401, {"error": "invalid_code"}), InvalidCodeError),
        ((429, {"error": "pairing_locked"}), PairingLockedError),
        ((429, {"error": "rate_limited"}), PairingLockedError),
        ((409, {"error": "too_many_devices"}), TooManyDevicesError),
        ((400, {"error": "invalid_host"}), HostNotAllowedError),
        ((400, {"error": "validation_error"}), CannotConnectError),
        ((201, {"device_id": "device-1"}), CannotConnectError),
    ],
)
async def test_complete_pairing_errors(
    daemon: FakeDaemon,
    session: ClientSession,
    answer: tuple[int, Any],
    error: type[QouchPotatoError],
) -> None:
    daemon.answer = answer
    port = daemon.endpoint.port
    with pytest.raises(error):
        await async_complete_pairing(
            LOCALHOST,
            port,
            use_tls=False,
            verify_ssl=True,
            code="123456",
            device_name="Home",
            session=session,
        )


async def test_capabilities(daemon: FakeDaemon, session: ClientSession) -> None:
    daemon.answer = (200, capabilities_doc())
    capabilities = await async_get_capabilities(session, daemon.endpoint, TOKEN)
    assert capabilities.instance_id == INSTANCE_ID
    assert daemon.requests == [("GET", "/api/v1/capabilities", f"Bearer {TOKEN}")]

    daemon.answer = (401, {"error": "unauthorized"})
    with pytest.raises(InvalidAuthError):
        await async_get_capabilities(session, daemon.endpoint, TOKEN)
    daemon.answer = (200, {})
    with pytest.raises(CannotConnectError):
        await async_get_capabilities(session, daemon.endpoint, TOKEN)


async def test_diagnostics(daemon: FakeDaemon, client: QouchPotatoClient) -> None:
    daemon.answer = (200, {"ok": True, "diagnostics": diagnostics_doc()})
    assert await client.async_get_diagnostics() == diagnostics_doc()
    for answer in ((403, {}), (404, {}), (503, {}), (200, []), (200, {"ok": True})):
        daemon.answer = answer
        assert await client.async_get_diagnostics() is None
    daemon.answer = (500, {})
    with pytest.raises(CannotConnectError):
        await client.async_get_diagnostics()


async def test_get_settings(daemon: FakeDaemon, client: QouchPotatoClient) -> None:
    daemon.answer = (200, {"ok": True, "settings": settings_doc()})
    assert await client.async_get_settings() == settings_doc()
    assert daemon.requests == [("GET", "/api/v1/settings", f"Bearer {TOKEN}")]
    for answer in ((403, {}), (404, {}), (503, {}), (200, []), (200, {"ok": True})):
        daemon.answer = answer
        assert await client.async_get_settings() is None
    daemon.answer = (500, {})
    with pytest.raises(CannotConnectError):
        await client.async_get_settings()


async def test_patch_settings(daemon: FakeDaemon, client: QouchPotatoClient) -> None:
    patch = {"updates": {"auto_install": True}}
    daemon.answer = (200, {"ok": True, "settings": settings_doc(auto_install=True)})
    settings = await client.async_patch_settings(patch)
    assert settings == settings_doc(auto_install=True)
    assert daemon.requests == [("PATCH", "/api/v1/settings", f"Bearer {TOKEN}")]
    assert daemon.bodies == [patch]


@pytest.mark.parametrize(
    ("answer", "error"),
    [
        ((403, {"error": "forbidden", "message": "No access"}), RequestError),
        ((400, {"error": "validation_error"}), RequestError),
        ((400, {}), CannotConnectError),
        ((401, {"error": "unauthorized"}), InvalidAuthError),
        ((503, {"error": "settings_unavailable"}), CannotConnectError),
    ],
)
async def test_patch_settings_errors(
    daemon: FakeDaemon,
    client: QouchPotatoClient,
    answer: tuple[int, Any],
    error: type[QouchPotatoError],
) -> None:
    daemon.answer = answer
    with pytest.raises(error):
        await client.async_patch_settings({"updates": {"auto_install": True}})


def test_endpoint() -> None:
    assert str(Endpoint("htpc.local", 8080, False, True).url("/ws")) == (
        "http://htpc.local:8080/ws"
    )
    assert str(Endpoint("2001:db8::1", 443, True, True).url("/ws")) == (
        "https://[2001:db8::1]/ws"
    )
    assert Endpoint(LOCALHOST, 1, True, True).ssl is True
    assert Endpoint(LOCALHOST, 1, True, False).ssl is False
    assert Endpoint(LOCALHOST, 1, False, False).ssl is True
    with pytest.raises(CannotConnectError):
        Endpoint("not a host/", 8080, False, True).url("/ws")


async def test_catalog(daemon: FakeDaemon, client: QouchPotatoClient) -> None:
    daemon.answer = (200, {"rows": [{"id": "a"}, "broken"]})
    assert await client.async_get_catalog("home", "a-1") == [{"id": "a"}]
    daemon.answer = (200, [])
    assert await client.async_get_catalog("home", "a-1") == []
    daemon.answer = (200, {"ok": True, "started": True})
    assert await client.async_play({"id": "jf:e1"}) == {"ok": True, "started": True}
    assert daemon.bodies == [{"id": "jf:e1"}]
    daemon.answer = (200, [])
    assert await client.async_play({"id": "jf:e1"}) == {}


async def test_music_library(daemon: FakeDaemon, client: QouchPotatoClient) -> None:
    daemon.answer = (200, {"ok": True, "favorites": [], "recent": []})
    assert (await client.async_get_music_library())["favorites"] == []
    daemon.answer = (200, [])
    assert await client.async_get_music_library() == {}
    daemon.answer = (403, {"error": "forbidden", "message": "No access"})
    with pytest.raises(RequestError, match="No access"):
        await client.async_get_music_library()


async def test_catalog_errors(daemon: FakeDaemon, client: QouchPotatoClient) -> None:
    daemon.answer = (503, {"error": "provider_unavailable", "message": "No server"})
    with pytest.raises(RequestError, match="No server"):
        await client.async_get_catalog("home", "a-1")
    with pytest.raises(RequestError, match="No server"):
        await client.async_play({"id": "jf:e1"})
    daemon.answer = (500, {})
    with pytest.raises(CannotConnectError):
        await client.async_play({"id": "jf:e1"})
