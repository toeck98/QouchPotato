"""Config flow of the QouchPotato integration."""

from collections.abc import Mapping
import re
from typing import TYPE_CHECKING, Any, Final, override

from yarl import URL

from homeassistant.config_entries import (
    SOURCE_REAUTH,
    ConfigFlow,
    ConfigFlowResult,
    OptionsFlowWithReload,
)
from homeassistant.const import (
    CONF_CODE,
    CONF_HOST,
    CONF_PORT,
    CONF_TOKEN,
    CONF_VERIFY_SSL,
)
from homeassistant.core import callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.selector import (
    BooleanSelector,
    NumberSelector,
    NumberSelectorConfig,
    NumberSelectorMode,
    SelectSelector,
    SelectSelectorConfig,
    TextSelector,
    TextSelectorConfig,
    TextSelectorType,
)
from homeassistant.helpers.service_info.zeroconf import ZeroconfServiceInfo

from .client import (
    CannotConnectError,
    Endpoint,
    HostNotAllowedError,
    InvalidAuthError,
    InvalidCodeError,
    PairingLockedError,
    QouchPotatoError,
    TooManyDevicesError,
    UnsupportedDaemonError,
    async_complete_pairing,
    async_get_capabilities,
    async_probe_health,
)
from .const import (
    CONF_PAIRED_DEVICE_ID,
    CONF_TLS,
    CONF_TURN_OFF_MODE,
    CONF_USE_TOKEN,
    CONF_VOLUME_MODE,
    CONF_WOL_MAC,
    DEFAULT_NAME,
    DEFAULT_PORT,
    DEFAULT_TURN_OFF_MODE,
    DEFAULT_VOLUME_MODE,
    DOMAIN,
    TURN_OFF_MODES,
    VOLUME_MODES,
)
from .protocol import HealthInfo
from .runtime import QouchPotatoConfigEntry

if TYPE_CHECKING:
    # Home Assistant 2026.10 replaced voluptuous by probatio and aliases the old name
    # at runtime. Importing the old name keeps the integration working on 2026.3.
    import probatio as vol
else:
    import voluptuous as vol

PAIRING_CODE: Final = re.compile(r"[0-9]{6}")
MAC_ADDRESS: Final = re.compile(r"[0-9a-f]{12}")
DEVICE_NAME_MAX: Final = 64

ERRORS: Final[dict[type[QouchPotatoError], str]] = {
    CannotConnectError: "cannot_connect",
    HostNotAllowedError: "host_not_allowed",
    UnsupportedDaemonError: "unsupported_version",
    InvalidAuthError: "invalid_auth",
    InvalidCodeError: "invalid_code",
    PairingLockedError: "pairing_locked",
    TooManyDevicesError: "too_many_devices",
}

ENDPOINT_SCHEMA: Final = vol.Schema(
    {
        vol.Required(CONF_HOST): TextSelector(),
        vol.Required(CONF_PORT, default=DEFAULT_PORT): vol.All(
            NumberSelector(
                NumberSelectorConfig(min=1, max=65535, mode=NumberSelectorMode.BOX)
            ),
            vol.Coerce(int),
        ),
        vol.Required(CONF_TLS, default=False): BooleanSelector(),
        vol.Required(CONF_VERIFY_SSL, default=True): BooleanSelector(),
    }
)
PAIR_SCHEMA: Final = vol.Schema(
    {
        vol.Optional(CONF_CODE): TextSelector(),
        vol.Optional(CONF_USE_TOKEN, default=False): BooleanSelector(),
    }
)
TOKEN_SCHEMA: Final = vol.Schema(
    {
        vol.Required(CONF_TOKEN): TextSelector(
            TextSelectorConfig(type=TextSelectorType.PASSWORD)
        )
    }
)
OPTIONS_SCHEMA: Final = vol.Schema(
    {
        vol.Required(CONF_TURN_OFF_MODE, default=DEFAULT_TURN_OFF_MODE): SelectSelector(
            SelectSelectorConfig(
                options=list(TURN_OFF_MODES), translation_key=CONF_TURN_OFF_MODE
            )
        ),
        vol.Required(CONF_VOLUME_MODE, default=DEFAULT_VOLUME_MODE): SelectSelector(
            SelectSelectorConfig(
                options=list(VOLUME_MODES), translation_key=CONF_VOLUME_MODE
            )
        ),
        vol.Optional(CONF_WOL_MAC): TextSelector(),
    }
)


def normalize_endpoint(user_input: Mapping[str, Any]) -> Endpoint:
    """Build the endpoint; a pasted URL such as ``http://htpc:8080/`` is accepted."""
    host = str(user_input[CONF_HOST]).strip()
    port = int(user_input[CONF_PORT])
    use_tls = bool(user_input[CONF_TLS])
    if "://" in host:
        try:
            url = URL(host)
            port = url.explicit_port or port
            if url.host:
                host = url.host
                use_tls = use_tls or url.scheme == "https"
        except ValueError:
            pass  # Reported as cannot_connect by the health check.
    return Endpoint(host.strip("[]"), port, use_tls, bool(user_input[CONF_VERIFY_SSL]))


def normalize_mac(value: str) -> str | None:
    """Return ``aa:bb:cc:dd:ee:ff``, None if the value is not a MAC address."""
    digits = re.sub(r"[-:.\s]", "", value).lower()
    if not MAC_ADDRESS.fullmatch(digits):
        return None
    return ":".join(digits[i : i + 2] for i in range(0, 12, 2))


class QouchPotatoConfigFlow(ConfigFlow, domain=DOMAIN):
    """Discover, pair, re-pair and reconfigure an appliance."""

    VERSION = 1

    _endpoint: Endpoint
    _instance_id: str

    @staticmethod
    @callback
    @override
    def async_get_options_flow(
        config_entry: QouchPotatoConfigEntry,
    ) -> QouchPotatoOptionsFlow:
        """Return the options flow."""
        return QouchPotatoOptionsFlow()

    # ---- helpers -------------------------------------------------------------

    async def _async_probe(self, endpoint: Endpoint) -> HealthInfo:
        return await async_probe_health(
            endpoint.host,
            endpoint.port,
            endpoint.use_tls,
            endpoint.verify_ssl,
            session=async_get_clientsession(self.hass, endpoint.verify_ssl),
        )

    @staticmethod
    def _endpoint_data(endpoint: Endpoint) -> dict[str, Any]:
        return {
            CONF_HOST: endpoint.host,
            CONF_PORT: endpoint.port,
            CONF_TLS: endpoint.use_tls,
            CONF_VERIFY_SSL: endpoint.verify_ssl,
        }

    def _device_name(self) -> str:
        """Return the name shown in the device list on the TV."""
        location = "".join(c for c in self.hass.config.location_name if c.isprintable())
        return f"Home Assistant ({location})"[:DEVICE_NAME_MAX].strip()

    def _async_finish(self, token: str, device_id: str | None) -> ConfigFlowResult:
        """Store the token in the new entry or in the one that lost its token."""
        credentials = {CONF_TOKEN: token, CONF_PAIRED_DEVICE_ID: device_id}
        if self.source == SOURCE_REAUTH:
            # Unique ID and entry stay the same, so do all devices and entities.
            return self.async_update_reload_and_abort(
                self._get_reauth_entry(), data_updates=credentials
            )
        return self.async_create_entry(
            title=DEFAULT_NAME,
            data={**self._endpoint_data(self._endpoint), **credentials},
        )

    # ---- discovery and manual setup ------------------------------------------

    @override
    async def async_step_zeroconf(
        self, discovery_info: ZeroconfServiceInfo
    ) -> ConfigFlowResult:
        """Handle an appliance found through mDNS (or a changed address of one)."""
        properties = discovery_info.properties
        instance_id = properties.get("id")
        if not instance_id:
            return self.async_abort(reason="invalid_discovery")
        host = discovery_info.host
        port = discovery_info.port or DEFAULT_PORT
        await self.async_set_unique_id(instance_id)
        self._abort_if_unique_id_configured(updates={CONF_HOST: host, CONF_PORT: port})
        self._instance_id = instance_id
        self._endpoint = Endpoint(host, port, properties.get("tls") == "1", True)
        self.context["title_placeholders"] = {"name": f"{DEFAULT_NAME} ({host})"}
        return await self.async_step_zeroconf_confirm()

    async def async_step_zeroconf_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Ask whether the discovered appliance should be set up."""
        errors: dict[str, str] = {}
        if user_input is not None:
            try:
                health = await self._async_probe(self._endpoint)
            except QouchPotatoError as err:
                errors["base"] = ERRORS[type(err)]
            else:
                if health.instance_id != self._instance_id:
                    return self.async_abort(reason="wrong_instance")
                return await self.async_step_pair()
        return self.async_show_form(
            step_id="zeroconf_confirm",
            description_placeholders={"host": self._endpoint.host},
            errors=errors,
        )

    @override
    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Handle a manually entered address."""
        errors: dict[str, str] = {}
        if user_input is not None:
            endpoint = normalize_endpoint(user_input)
            try:
                health = await self._async_probe(endpoint)
            except QouchPotatoError as err:
                errors["base"] = ERRORS[type(err)]
            else:
                await self.async_set_unique_id(
                    health.instance_id, raise_on_progress=False
                )
                self._abort_if_unique_id_configured(
                    updates=self._endpoint_data(endpoint)
                )
                self._endpoint = endpoint
                self._instance_id = health.instance_id
                return await self.async_step_pair()
        return self.async_show_form(
            step_id="user",
            data_schema=self.add_suggested_values_to_schema(
                ENDPOINT_SCHEMA, user_input
            ),
            errors=errors,
        )

    # ---- pairing -------------------------------------------------------------

    async def async_step_pair(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Exchange the code shown on the TV for a token."""
        errors: dict[str, str] = {}
        if user_input is not None:
            if user_input.get(CONF_USE_TOKEN):
                return await self.async_step_token()
            code = re.sub(r"[\s-]", "", user_input.get(CONF_CODE, ""))
            if not PAIRING_CODE.fullmatch(code):
                # Not sent: every wrong code counts against the limit of the daemon.
                errors[CONF_CODE] = "invalid_code"
            else:
                endpoint = self._endpoint
                try:
                    result = await async_complete_pairing(
                        endpoint.host,
                        endpoint.port,
                        use_tls=endpoint.use_tls,
                        verify_ssl=endpoint.verify_ssl,
                        code=code,
                        device_name=self._device_name(),
                        session=async_get_clientsession(self.hass, endpoint.verify_ssl),
                    )
                except InvalidCodeError:
                    errors[CONF_CODE] = "invalid_code"
                except QouchPotatoError as err:
                    errors["base"] = ERRORS[type(err)]
                else:
                    return self._async_finish(result.token, result.device_id)
        return self.async_show_form(
            step_id="pair", data_schema=PAIR_SCHEMA, errors=errors
        )

    async def async_step_token(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Use an existing API token instead of a pairing code (advanced)."""
        errors: dict[str, str] = {}
        if user_input is not None:
            token = user_input[CONF_TOKEN].strip()
            endpoint = self._endpoint
            session = async_get_clientsession(self.hass, endpoint.verify_ssl)
            try:
                capabilities = await async_get_capabilities(session, endpoint, token)
            except QouchPotatoError as err:
                errors["base"] = ERRORS[type(err)]
            else:
                if capabilities.instance_id != self._instance_id:
                    return self.async_abort(reason="wrong_instance")
                return self._async_finish(token, None)
        return self.async_show_form(
            step_id="token", data_schema=TOKEN_SCHEMA, errors=errors
        )

    # ---- existing entries ----------------------------------------------------

    async def async_step_reauth(
        self, entry_data: Mapping[str, Any]
    ) -> ConfigFlowResult:
        """Handle a rejected or revoked token."""
        self._endpoint = Endpoint(
            entry_data[CONF_HOST],
            entry_data[CONF_PORT],
            entry_data.get(CONF_TLS, False),
            entry_data.get(CONF_VERIFY_SSL, True),
        )
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Make sure the same appliance answers, then pair again."""
        errors: dict[str, str] = {}
        if user_input is not None:
            try:
                health = await self._async_probe(self._endpoint)
            except QouchPotatoError as err:
                errors["base"] = ERRORS[type(err)]
            else:
                await self.async_set_unique_id(
                    health.instance_id, raise_on_progress=False
                )
                self._abort_if_unique_id_mismatch(reason="wrong_instance")
                self._instance_id = health.instance_id
                return await self.async_step_pair()
        return self.async_show_form(step_id="reauth_confirm", errors=errors)

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Change the address of an appliance."""
        errors: dict[str, str] = {}
        entry = self._get_reconfigure_entry()
        if user_input is not None:
            endpoint = normalize_endpoint(user_input)
            try:
                health = await self._async_probe(endpoint)
            except QouchPotatoError as err:
                errors["base"] = ERRORS[type(err)]
            else:
                await self.async_set_unique_id(
                    health.instance_id, raise_on_progress=False
                )
                self._abort_if_unique_id_mismatch(reason="wrong_instance")
                return self.async_update_reload_and_abort(
                    entry, data_updates=self._endpoint_data(endpoint)
                )
        return self.async_show_form(
            step_id="reconfigure",
            data_schema=self.add_suggested_values_to_schema(
                ENDPOINT_SCHEMA, user_input or entry.data
            ),
            errors=errors,
        )


class QouchPotatoOptionsFlow(OptionsFlowWithReload):
    """Options for controlling the appliance."""

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Show and store the options."""
        errors: dict[str, str] = {}
        if user_input is not None:
            options = dict(user_input)
            wol_mac = options.pop(CONF_WOL_MAC, "").strip()
            if not wol_mac:
                return self.async_create_entry(data=options)
            if mac := normalize_mac(wol_mac):
                return self.async_create_entry(data={**options, CONF_WOL_MAC: mac})
            errors[CONF_WOL_MAC] = "invalid_mac"
        return self.async_show_form(
            step_id="init",
            data_schema=self.add_suggested_values_to_schema(
                OPTIONS_SCHEMA, user_input or self.config_entry.options
            ),
            errors=errors,
        )
