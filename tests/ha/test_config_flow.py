"""Tests of the config, reauth, reconfigure and options flows."""

from collections.abc import Generator
from ipaddress import ip_address
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.qouchpotato.client import (
    CannotConnectError,
    HostNotAllowedError,
    InvalidAuthError,
    InvalidCodeError,
    PairingLockedError,
    QouchPotatoError,
    TooManyDevicesError,
    UnsupportedDaemonError,
)
from custom_components.qouchpotato.config_flow import normalize_endpoint, normalize_mac
from custom_components.qouchpotato.const import (
    CONF_PAIRED_DEVICE_ID,
    CONF_TLS,
    CONF_USE_TOKEN,
    DOMAIN,
)
from custom_components.qouchpotato.protocol import (
    HealthInfo,
    PairingResult,
    parse_capabilities,
)
from homeassistant.config_entries import SOURCE_USER, SOURCE_ZEROCONF, ConfigFlowResult
from homeassistant.const import (
    CONF_CODE,
    CONF_HOST,
    CONF_PORT,
    CONF_TOKEN,
    CONF_VERIFY_SSL,
)
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.helpers.service_info.zeroconf import ZeroconfServiceInfo

from .common import (
    ENDPOINT_INPUT,
    ENTRY_DATA,
    HOST,
    INSTANCE_ID,
    NEW_TOKEN,
    OTHER_INSTANCE_ID,
    PORT,
    TOKEN,
    WOL_MAC,
    capabilities_doc,
)

FLOW = "custom_components.qouchpotato.config_flow"
CODE = "123456"

pytestmark = pytest.mark.usefixtures("mock_setup_entry")


@pytest.fixture(autouse=True)
def health() -> Generator[AsyncMock]:
    """Mock ``GET /health``."""
    with patch(
        f"{FLOW}.async_probe_health", return_value=HealthInfo("0.2.9", INSTANCE_ID, 2)
    ) as mock:
        yield mock


@pytest.fixture(autouse=True)
def pairing() -> Generator[AsyncMock]:
    """Mock the pairing request."""
    with patch(
        f"{FLOW}.async_complete_pairing",
        return_value=PairingResult(device_id="device-2", token=NEW_TOKEN),
    ) as mock:
        yield mock


@pytest.fixture(autouse=True)
def capabilities() -> Generator[AsyncMock]:
    """Mock the verification of a token."""
    with patch(
        f"{FLOW}.async_get_capabilities",
        return_value=parse_capabilities(capabilities_doc()),
    ) as mock:
        yield mock


def discovery(host: str = HOST, port: int = PORT, **txt: str) -> ZeroconfServiceInfo:
    """Return an mDNS announcement."""
    address = ip_address(host)
    return ZeroconfServiceInfo(
        ip_address=address,
        ip_addresses=[address],
        port=port,
        hostname="htpc.local.",
        type="_qouchpotato._tcp.local.",
        name="QouchPotato test._qouchpotato._tcp.local.",
        properties=txt,
    )


async def start_user(hass: HomeAssistant) -> ConfigFlowResult:
    return await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": SOURCE_USER}
    )


async def start_zeroconf(
    hass: HomeAssistant, info: ZeroconfServiceInfo
) -> ConfigFlowResult:
    return await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": SOURCE_ZEROCONF}, data=info
    )


async def submit(
    hass: HomeAssistant, result: ConfigFlowResult, user_input: dict[str, Any]
) -> ConfigFlowResult:
    return await hass.config_entries.flow.async_configure(result["flow_id"], user_input)


async def start_pairing(hass: HomeAssistant) -> ConfigFlowResult:
    """Return a user flow in the pairing step."""
    result = await submit(hass, await start_user(hass), ENDPOINT_INPUT)
    assert result["step_id"] == "pair"
    return result


# ---- user --------------------------------------------------------------------


async def test_user_flow(
    hass: HomeAssistant,
    health: AsyncMock,
    pairing: AsyncMock,
    mock_setup_entry: AsyncMock,
) -> None:
    result = await start_user(hass)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "user"
    assert result["errors"] == {}

    result = await submit(hass, result, ENDPOINT_INPUT)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "pair"
    assert health.call_args.args == (HOST, PORT, False, True)

    result = await submit(hass, result, {CONF_CODE: " 123-456 "})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == "QouchPotato"
    assert result["data"] == {
        **ENDPOINT_INPUT,
        CONF_TOKEN: NEW_TOKEN,
        CONF_PAIRED_DEVICE_ID: "device-2",
    }
    assert result["result"].unique_id == INSTANCE_ID
    assert pairing.call_args.args == (HOST, PORT)
    assert (
        pairing.call_args.kwargs.items()
        >= {
            "use_tls": False,
            "verify_ssl": True,
            "code": CODE,
            "device_name": f"Home Assistant ({hass.config.location_name})",
        }.items()
    )
    await hass.async_block_till_done()
    assert len(mock_setup_entry.mock_calls) == 1


@pytest.mark.parametrize(
    ("error", "key"),
    [
        (CannotConnectError(), "cannot_connect"),
        (HostNotAllowedError(), "host_not_allowed"),
        (UnsupportedDaemonError(), "unsupported_version"),
    ],
)
async def test_user_flow_recovers_from_errors(
    hass: HomeAssistant, health: AsyncMock, error: QouchPotatoError, key: str
) -> None:
    health.side_effect = error
    result = await submit(hass, await start_user(hass), ENDPOINT_INPUT)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "user"
    assert result["errors"] == {"base": key}

    health.side_effect = None
    result = await submit(hass, result, ENDPOINT_INPUT)
    assert result["step_id"] == "pair"


async def test_user_flow_updates_a_known_appliance(
    hass: HomeAssistant, mock_entry: MockConfigEntry
) -> None:
    result = await submit(
        hass, await start_user(hass), {**ENDPOINT_INPUT, CONF_HOST: "192.0.2.99"}
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "already_configured"
    assert mock_entry.data == {**ENTRY_DATA, CONF_HOST: "192.0.2.99"}


# ---- pairing -----------------------------------------------------------------


@pytest.mark.parametrize(
    "user_input", [{}, {CONF_CODE: "12345"}, {CONF_CODE: "12345a"}]
)
async def test_malformed_code_is_not_sent(
    hass: HomeAssistant, pairing: AsyncMock, user_input: dict[str, Any]
) -> None:
    result = await submit(hass, await start_pairing(hass), user_input)
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {CONF_CODE: "invalid_code"}
    pairing.assert_not_called()


@pytest.mark.parametrize(
    ("error", "errors"),
    [
        (InvalidCodeError(), {CONF_CODE: "invalid_code"}),
        (PairingLockedError(), {"base": "pairing_locked"}),
        (TooManyDevicesError(), {"base": "too_many_devices"}),
        (CannotConnectError(), {"base": "cannot_connect"}),
    ],
)
async def test_pairing_recovers_from_errors(
    hass: HomeAssistant,
    pairing: AsyncMock,
    error: QouchPotatoError,
    errors: dict[str, str],
) -> None:
    pairing.side_effect = error
    result = await submit(hass, await start_pairing(hass), {CONF_CODE: CODE})
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "pair"
    assert result["errors"] == errors

    pairing.side_effect = None
    result = await submit(hass, result, {CONF_CODE: CODE})
    assert result["type"] is FlowResultType.CREATE_ENTRY


async def test_device_name_is_limited(hass: HomeAssistant, pairing: AsyncMock) -> None:
    hass.config.location_name = "Home\n" + "x" * 100
    await submit(hass, await start_pairing(hass), {CONF_CODE: CODE})
    name = pairing.call_args.kwargs["device_name"]
    assert len(name) == 64
    assert name.startswith("Home Assistant (Homexxx")


async def test_manual_token(
    hass: HomeAssistant, pairing: AsyncMock, capabilities: AsyncMock
) -> None:
    result = await submit(hass, await start_pairing(hass), {CONF_USE_TOKEN: True})
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "token"

    capabilities.side_effect = InvalidAuthError()
    result = await submit(hass, result, {CONF_TOKEN: "wrong"})
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"base": "invalid_auth"}

    capabilities.side_effect = None
    result = await submit(hass, result, {CONF_TOKEN: f" {TOKEN} "})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_TOKEN] == TOKEN
    assert result["data"][CONF_PAIRED_DEVICE_ID] is None
    pairing.assert_not_called()


async def test_manual_token_of_another_instance(
    hass: HomeAssistant, capabilities: AsyncMock
) -> None:
    capabilities.return_value = parse_capabilities(
        capabilities_doc(instance_id=OTHER_INSTANCE_ID)
    )
    result = await submit(hass, await start_pairing(hass), {CONF_USE_TOKEN: True})
    result = await submit(hass, result, {CONF_TOKEN: TOKEN})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "wrong_instance"


# ---- zeroconf ----------------------------------------------------------------


async def test_zeroconf_flow(hass: HomeAssistant, health: AsyncMock) -> None:
    result = await start_zeroconf(hass, discovery(id=INSTANCE_ID, tls="0"))
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "zeroconf_confirm"
    assert result["description_placeholders"] == {"host": HOST}
    health.assert_not_called()

    health.side_effect = CannotConnectError()
    result = await submit(hass, result, {})
    assert result["step_id"] == "zeroconf_confirm"
    assert result["errors"] == {"base": "cannot_connect"}

    health.side_effect = None
    result = await submit(hass, result, {})
    assert result["step_id"] == "pair"
    result = await submit(hass, result, {CONF_CODE: CODE})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_HOST] == HOST
    assert result["result"].unique_id == INSTANCE_ID


async def test_zeroconf_with_tls(hass: HomeAssistant, health: AsyncMock) -> None:
    result = await start_zeroconf(hass, discovery(id=INSTANCE_ID, tls="1"))
    await submit(hass, result, {})
    assert health.call_args.args == (HOST, PORT, True, True)


async def test_zeroconf_updates_the_address(
    hass: HomeAssistant, mock_entry: MockConfigEntry
) -> None:
    result = await start_zeroconf(
        hass, discovery(host="192.0.2.99", port=8081, id=INSTANCE_ID)
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "already_configured"
    assert mock_entry.data == {
        **ENTRY_DATA,
        CONF_HOST: "192.0.2.99",
        CONF_PORT: 8081,
    }


async def test_zeroconf_without_id(hass: HomeAssistant) -> None:
    result = await start_zeroconf(hass, discovery())
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "invalid_discovery"


async def test_zeroconf_with_a_wrong_id(hass: HomeAssistant, health: AsyncMock) -> None:
    health.return_value = HealthInfo("0.2.9", OTHER_INSTANCE_ID, 2)
    result = await start_zeroconf(hass, discovery(id=INSTANCE_ID))
    result = await submit(hass, result, {})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "wrong_instance"


# ---- reauth ------------------------------------------------------------------


async def test_reauth(
    hass: HomeAssistant, mock_entry: MockConfigEntry, health: AsyncMock
) -> None:
    entry_id = mock_entry.entry_id
    result = await mock_entry.start_reauth_flow(hass)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "reauth_confirm"

    health.side_effect = CannotConnectError()
    result = await submit(hass, result, {})
    assert result["step_id"] == "reauth_confirm"
    assert result["errors"] == {"base": "cannot_connect"}

    health.side_effect = None
    result = await submit(hass, result, {})
    assert result["step_id"] == "pair"
    result = await submit(hass, result, {CONF_CODE: CODE})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reauth_successful"
    await hass.async_block_till_done()

    # The same entry with the same unique ID keeps its devices and entities.
    entries = hass.config_entries.async_entries(DOMAIN)
    assert [(e.entry_id, e.unique_id) for e in entries] == [(entry_id, INSTANCE_ID)]
    assert mock_entry.data == {
        **ENTRY_DATA,
        CONF_TOKEN: NEW_TOKEN,
        CONF_PAIRED_DEVICE_ID: "device-2",
    }


async def test_reauth_with_another_instance(
    hass: HomeAssistant, mock_entry: MockConfigEntry, health: AsyncMock
) -> None:
    health.return_value = HealthInfo("0.2.9", OTHER_INSTANCE_ID, 2)
    result = await mock_entry.start_reauth_flow(hass)
    result = await submit(hass, result, {})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "wrong_instance"
    assert mock_entry.data == ENTRY_DATA


# ---- reconfigure -------------------------------------------------------------


async def test_reconfigure(
    hass: HomeAssistant, mock_entry: MockConfigEntry, health: AsyncMock
) -> None:
    result = await mock_entry.start_reconfigure_flow(hass)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "reconfigure"
    new = {
        CONF_HOST: "htpc.local",
        CONF_PORT: 8443,
        CONF_TLS: True,
        CONF_VERIFY_SSL: False,
    }

    health.side_effect = CannotConnectError()
    result = await submit(hass, result, new)
    assert result["errors"] == {"base": "cannot_connect"}

    health.side_effect = None
    result = await submit(hass, result, new)
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reconfigure_successful"
    assert mock_entry.data == {**ENTRY_DATA, **new}
    await hass.async_block_till_done()


async def test_reconfigure_with_another_instance(
    hass: HomeAssistant, mock_entry: MockConfigEntry, health: AsyncMock
) -> None:
    health.return_value = HealthInfo("0.2.9", OTHER_INSTANCE_ID, 2)
    result = await mock_entry.start_reconfigure_flow(hass)
    result = await submit(hass, result, ENDPOINT_INPUT)
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "wrong_instance"
    assert mock_entry.data == ENTRY_DATA


# ---- options -----------------------------------------------------------------


async def test_options(hass: HomeAssistant, mock_entry: MockConfigEntry) -> None:
    options = hass.config_entries.options
    result = await options.async_init(mock_entry.entry_id)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "init"

    values = {"turn_off_mode": "poweroff", "volume_mode": "none"}
    result = await options.async_configure(
        result["flow_id"], {**values, "wol_mac": "not a mac"}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"wol_mac": "invalid_mac"}

    result = await options.async_configure(
        result["flow_id"], {**values, "wol_mac": WOL_MAC.replace(":", "-")}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert mock_entry.options == {**values, "wol_mac": WOL_MAC}
    await hass.async_block_till_done()


async def test_options_without_mac(
    hass: HomeAssistant, mock_entry: MockConfigEntry
) -> None:
    options = hass.config_entries.options
    result = await options.async_init(mock_entry.entry_id)
    result = await options.async_configure(result["flow_id"], {})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert mock_entry.options == {
        "turn_off_mode": "cec_standby",
        "volume_mode": "windows",
    }
    await hass.async_block_till_done()


# ---- helpers -----------------------------------------------------------------


@pytest.mark.parametrize(
    ("host", "expected"),
    [
        (" htpc.local ", ("htpc.local", 8080, False)),
        ("[2001:db8::1]", ("2001:db8::1", 8080, False)),
        ("http://htpc.local/", ("htpc.local", 8080, False)),
        ("https://htpc.local:8443/remote/", ("htpc.local", 8443, True)),
        ("file:///htpc", ("file:///htpc", 8080, False)),
        ("http://htpc:port", ("http://htpc:port", 8080, False)),
    ],
)
def test_normalize_endpoint(host: str, expected: tuple[str, int, bool]) -> None:
    endpoint = normalize_endpoint({**ENDPOINT_INPUT, CONF_HOST: host})
    assert (endpoint.host, endpoint.port, endpoint.use_tls) == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("02-02-02-AA-BB-CC", "02:02:02:aa:bb:cc"),
        ("0202.02aa.bbcc", "02:02:02:aa:bb:cc"),
        ("02:02", None),
        ("zz:02:02:aa:bb:cc", None),
    ],
)
def test_normalize_mac(value: str, expected: str | None) -> None:
    assert normalize_mac(value) == expected
