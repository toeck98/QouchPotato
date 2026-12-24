"""Update entity: self-update of the QouchPotato appliance."""

from dataclasses import asdict
from typing import Any, override

from homeassistant.components.update import UpdateEntity, UpdateEntityFeature
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .client import QouchPotatoError, RequestError
from .const import DEFAULT_NAME, DOMAIN
from .entity import QouchPotatoEntity
from .protocol import summarize_release_notes
from .runtime import QouchPotatoConfigEntry, QouchPotatoRuntime

PARALLEL_UPDATES = 0


async def async_setup_entry(
    hass: HomeAssistant,
    entry: QouchPotatoConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the update entity."""
    async_add_entities([QouchPotatoUpdateEntity(entry.runtime_data)])


class QouchPotatoUpdateEntity(QouchPotatoEntity, UpdateEntity):
    """Shows new releases and starts their installation on the appliance.

    Without a known latest version the state is ``unknown``, never "up to date".
    """

    _attr_entity_category = EntityCategory.CONFIG
    _attr_title = DEFAULT_NAME

    def __init__(self, runtime: QouchPotatoRuntime) -> None:
        """Initialize the entity."""
        super().__init__(runtime, "update")

    @property
    @override
    def available(self) -> bool:
        """Stay available while the daemon is offline to install an update."""
        return self.runtime.connected or self.runtime.updating

    @property
    @override
    def installed_version(self) -> str | None:
        """Return the running version."""
        if status := self.runtime.update_status:
            return status.current_version
        return self.runtime.capabilities.version

    @property
    @override
    def latest_version(self) -> str | None:
        """Return the newest release, None while it is unknown."""
        status = self.runtime.update_status
        return status.latest_version if status else None

    @property
    @override
    def release_summary(self) -> str | None:
        """Return the first line of the release notes."""
        status = self.runtime.update_status
        return summarize_release_notes(status.release_notes) if status else None

    @property
    @override
    def release_url(self) -> str | None:
        """Return the release page."""
        status = self.runtime.update_status
        return status.release_url if status else None

    @property
    @override
    def supported_features(self) -> UpdateEntityFeature:
        """Offer the installation only while the daemon would accept it."""
        features = UpdateEntityFeature.RELEASE_NOTES | UpdateEntityFeature.PROGRESS
        status = self.runtime.update_status
        if status is not None and status.can_install:
            features |= UpdateEntityFeature.INSTALL
        return features

    @property
    @override
    def in_progress(self) -> bool:
        """Return True until the updated daemon is back."""
        status = self.runtime.update_status
        return self.runtime.updating or (status is not None and status.active)

    @property
    @override
    def update_percentage(self) -> float | None:
        """Return the download progress."""
        status = self.runtime.update_status
        if self.runtime.updating or status is None or status.state != "downloading":
            return None
        return status.progress_pct

    @property
    @override
    def extra_state_attributes(self) -> dict[str, Any]:
        """Return details of the update process."""
        status = self.runtime.update_status
        if status is None:
            return {
                "phase": None,
                "install_mode": self.runtime.capabilities.install_mode,
                "install_pending": False,
                "last_result": None,
            }
        return {
            "phase": "installing" if self.runtime.updating else status.state,
            "install_mode": status.install_mode,
            "install_pending": status.install_pending,
            "last_result": asdict(status.last_result) if status.last_result else None,
        }

    @override
    async def async_release_notes(self) -> str | None:
        """Return the complete release notes (Markdown)."""
        status = self.runtime.update_status
        return status.release_notes if status else None

    @override
    async def async_install(
        self, version: str | None, backup: bool, **kwargs: Any
    ) -> None:
        """Install the latest release; the daemon decides when it is a good moment."""
        try:
            result = await self.runtime.client.async_install_update()
        except RequestError as err:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="update_refused",
                translation_placeholders={"reason": err.message or err.code},
            ) from err
        except QouchPotatoError as err:
            if self.runtime.updating:
                return  # The daemon went down for the update before it answered.
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="cannot_connect"
            ) from err
        if isinstance(result, dict) and result.get("status") == "deferred":
            self.runtime.async_set_install_pending()
