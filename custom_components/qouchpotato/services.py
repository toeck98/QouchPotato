"""Actions of the QouchPotato integration."""

from typing import TYPE_CHECKING, Final

from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant, ServiceCall, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import config_validation as cv

from .const import APPS, DOMAIN, MAX_TEXT_LENGTH
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime

if TYPE_CHECKING:
    # See config_flow.py.
    import probatio as vol
else:
    import voluptuous as vol

SERVICE_SEND_TEXT: Final = "send_text"
SERVICE_LAUNCH_APP: Final = "launch_app"
SERVICE_SWITCH_STEAM_ACCOUNT: Final = "switch_steam_account"

ATTR_CONFIG_ENTRY_ID: Final = "config_entry_id"
ATTR_TEXT: Final = "text"
ATTR_SUBMIT: Final = "submit"
ATTR_APP: Final = "app"
ATTR_ACCOUNT: Final = "account"

SEND_TEXT_SCHEMA: Final = vol.Schema(
    {
        vol.Optional(ATTR_CONFIG_ENTRY_ID): cv.string,
        vol.Required(ATTR_TEXT): vol.All(
            cv.string, vol.Length(min=1, max=MAX_TEXT_LENGTH)
        ),
        vol.Optional(ATTR_SUBMIT, default=False): cv.boolean,
    }
)
LAUNCH_APP_SCHEMA: Final = vol.Schema(
    {
        vol.Optional(ATTR_CONFIG_ENTRY_ID): cv.string,
        vol.Required(ATTR_APP): vol.In(list(APPS)),
    }
)
SWITCH_STEAM_ACCOUNT_SCHEMA: Final = vol.Schema(
    {
        vol.Optional(ATTR_CONFIG_ENTRY_ID): cv.string,
        vol.Required(ATTR_ACCOUNT): vol.All(cv.string, vol.Length(min=1, max=128)),
    }
)


@callback
def _get_runtime(call: ServiceCall) -> QouchPotatoRuntime:
    """Return the addressed appliance; the ID is optional if there is only one."""
    entries: list[QouchPotatoConfigEntry] = call.hass.config_entries.async_entries(
        DOMAIN, include_ignore=False, include_disabled=False
    )
    entry_id = call.data.get(ATTR_CONFIG_ENTRY_ID)
    if entry_id is not None:
        entries = [entry for entry in entries if entry.entry_id == entry_id]
    if not entries:
        raise ServiceValidationError(
            translation_domain=DOMAIN, translation_key="entry_not_found"
        )
    if len(entries) > 1:
        raise ServiceValidationError(
            translation_domain=DOMAIN, translation_key="entry_ambiguous"
        )
    entry = entries[0]
    if entry.state is not ConfigEntryState.LOADED:
        raise ServiceValidationError(
            translation_domain=DOMAIN,
            translation_key="entry_not_loaded",
            translation_placeholders={"name": entry.title},
        )
    return entry.runtime_data


async def _async_send_text(call: ServiceCall) -> None:
    await _get_runtime(call).async_command(
        "input.text", {"text": call.data[ATTR_TEXT], "submit": call.data[ATTR_SUBMIT]}
    )


async def _async_launch_app(call: ServiceCall) -> None:
    await _get_runtime(call).async_command("apps.launch", {"app": call.data[ATTR_APP]})


async def _async_switch_steam_account(call: ServiceCall) -> None:
    """Sign Steam in with another account, given by its SteamID64 or profile name."""
    runtime = _get_runtime(call)
    wanted: str = call.data[ATTR_ACCOUNT].strip()
    accounts = runtime.profiles.steam_accounts
    matches = [a for a in accounts if a.steam_id == wanted] or [
        a for a in accounts if a.persona.casefold() == wanted.casefold()
    ]
    # Profile names are not unique: then only the ID is.
    if len(matches) != 1:
        raise ServiceValidationError(
            translation_domain=DOMAIN,
            translation_key="unknown_steam_account",
            translation_placeholders={
                "account": wanted,
                "accounts": ", ".join(f"{a.persona} ({a.steam_id})" for a in accounts),
            },
        )
    await runtime.async_command(
        "steam.switch_account", {"steam_id": matches[0].steam_id}
    )


@callback
def async_setup_services(hass: HomeAssistant) -> None:
    """Register the actions."""
    hass.services.async_register(
        DOMAIN, SERVICE_SEND_TEXT, _async_send_text, schema=SEND_TEXT_SCHEMA
    )
    hass.services.async_register(
        DOMAIN, SERVICE_LAUNCH_APP, _async_launch_app, schema=LAUNCH_APP_SCHEMA
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_SWITCH_STEAM_ACCOUNT,
        _async_switch_steam_account,
        schema=SWITCH_STEAM_ACCOUNT_SCHEMA,
    )
