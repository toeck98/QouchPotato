"""The QouchPotato integration."""

import asyncio
from collections.abc import Coroutine
from datetime import datetime, timedelta
from typing import Any, Final

from homeassistant.const import (
    CONF_HOST,
    CONF_PORT,
    CONF_TOKEN,
    CONF_VERIFY_SSL,
    EVENT_HOMEASSISTANT_STOP,
    Platform,
)
from homeassistant.core import Event, HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.event import async_track_time_interval
from homeassistant.loader import async_get_integration

from .client import (
    Endpoint,
    InvalidAuthError,
    QouchPotatoClient,
    QouchPotatoError,
    async_get_capabilities,
)
from .const import CONF_TLS, DOMAIN
from .repairs import (
    async_check_protocol,
    clear_mqtt_duplicate_issue,
    clear_protocol_gap_issue,
)
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime

PLATFORMS: Final = [Platform.UPDATE, Platform.BINARY_SENSOR]
#: Longest wait for the first state during the setup.
SETUP_TIMEOUT: Final = 20.0
SERVICES_INTERVAL: Final = timedelta(minutes=5)


async def async_setup_entry(hass: HomeAssistant, entry: QouchPotatoConfigEntry) -> bool:
    """Set up QouchPotato from a config entry."""
    verify_ssl = entry.data.get(CONF_VERIFY_SSL, True)
    session = async_get_clientsession(hass, verify_ssl)
    endpoint = Endpoint(
        host=entry.data[CONF_HOST],
        port=entry.data[CONF_PORT],
        use_tls=entry.data.get(CONF_TLS, False),
        verify_ssl=verify_ssl,
    )
    token: str = entry.data[CONF_TOKEN]
    try:
        capabilities = await async_get_capabilities(session, endpoint, token)
    except InvalidAuthError as err:
        raise ConfigEntryAuthFailed(
            translation_domain=DOMAIN, translation_key="invalid_auth"
        ) from err
    except QouchPotatoError as err:
        raise ConfigEntryNotReady(
            translation_domain=DOMAIN, translation_key="cannot_connect"
        ) from err
    if capabilities.instance_id != entry.unique_id:
        raise ConfigEntryNotReady(
            translation_domain=DOMAIN, translation_key="wrong_instance"
        )
    async_check_protocol(hass, entry, capabilities)

    integration = await async_get_integration(hass, DOMAIN)
    runtime = QouchPotatoRuntime(
        hass=hass,
        entry=entry,
        instance_id=capabilities.instance_id,
        capabilities=capabilities,
    )
    client = QouchPotatoClient(
        session,
        endpoint,
        token,
        instance_id=capabilities.instance_id,
        client_version=str(integration.version),
        listener=runtime,
    )
    runtime.client = client
    entry.runtime_data = runtime

    def create_task(coro: Coroutine[Any, Any, None]) -> asyncio.Task[None]:
        return entry.async_create_background_task(hass, coro, f"{DOMAIN} connection")

    # Also runs if the setup fails below.
    entry.async_on_unload(client.async_close)
    client.start(create_task)
    try:
        async with asyncio.timeout(SETUP_TIMEOUT):
            await runtime.ready.wait()
    except TimeoutError as err:
        raise ConfigEntryNotReady(
            translation_domain=DOMAIN, translation_key="cannot_connect"
        ) from err
    if runtime.auth_failed:
        raise ConfigEntryAuthFailed(
            translation_domain=DOMAIN, translation_key="invalid_auth"
        )

    async def refresh_services(_now: datetime) -> None:
        await runtime.async_refresh_services()

    async def close_on_stop(_event: Event) -> None:
        await client.async_close()

    entry.async_on_unload(
        async_track_time_interval(
            hass, refresh_services, SERVICES_INTERVAL, cancel_on_shutdown=True
        )
    )
    entry.async_on_unload(
        hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, close_on_stop)
    )
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(
    hass: HomeAssistant, entry: QouchPotatoConfigEntry
) -> bool:
    """Unload a config entry; the connection is closed by the unload callbacks."""
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)


async def async_remove_entry(
    hass: HomeAssistant, entry: QouchPotatoConfigEntry
) -> None:
    """Remove the repair issues together with the entry."""
    clear_protocol_gap_issue(hass, entry.entry_id)
    clear_mqtt_duplicate_issue(hass, entry.entry_id)
