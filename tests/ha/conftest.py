"""Fixtures for the tests of the QouchPotato integration."""

from collections.abc import Awaitable, Callable, Generator
from unittest.mock import AsyncMock, patch

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.qouchpotato.const import DOMAIN
from custom_components.qouchpotato.protocol import parse_capabilities
from homeassistant.core import HomeAssistant

from .common import ENTRY_DATA, ENTRY_OPTIONS, INSTANCE_ID, FakeClient, capabilities_doc

INTEGRATION = "custom_components.qouchpotato"


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(enable_custom_integrations: None) -> None:
    """Load the integration from this repository."""


@pytest.fixture
def mock_entry(hass: HomeAssistant) -> MockConfigEntry:
    """Return a config entry that is not set up yet."""
    entry = MockConfigEntry(
        domain=DOMAIN,
        title="QouchPotato",
        unique_id=INSTANCE_ID,
        data=ENTRY_DATA,
        options=ENTRY_OPTIONS,
        minor_version=2,
    )
    entry.add_to_hass(hass)
    return entry


@pytest.fixture
def mock_capabilities() -> Generator[AsyncMock]:
    """Mock the REST request at the start of the setup."""
    with patch(
        f"{INTEGRATION}.async_get_capabilities",
        return_value=parse_capabilities(capabilities_doc()),
    ) as mock:
        yield mock


@pytest.fixture
def clients(mock_capabilities: AsyncMock) -> Generator[list[FakeClient]]:
    """Replace the WebSocket client; returns all created instances."""
    created: list[FakeClient] = []

    def create(*args: object, **kwargs: object) -> FakeClient:
        client = FakeClient(*args, **kwargs)
        created.append(client)
        return client

    with patch(f"{INTEGRATION}.QouchPotatoClient", side_effect=create):
        yield created


@pytest.fixture
def setup_integration(
    hass: HomeAssistant, mock_entry: MockConfigEntry, clients: list[FakeClient]
) -> Callable[[], Awaitable[FakeClient]]:
    """Return a function that sets up the entry and returns the connected client."""

    async def setup() -> FakeClient:
        assert await hass.config_entries.async_setup(mock_entry.entry_id)
        await hass.async_block_till_done(wait_background_tasks=True)
        return clients[-1]

    return setup


@pytest.fixture
def entity_registry_enabled_by_default() -> Generator[None]:
    """Enable all entities, also those that are disabled by default."""
    with patch(
        "homeassistant.helpers.entity.Entity.entity_registry_enabled_default",
        return_value=True,
    ):
        yield


@pytest.fixture
def mock_setup_entry() -> Generator[AsyncMock]:
    """Do not really set up entries created by a config flow."""
    with patch(f"{INTEGRATION}.async_setup_entry", return_value=True) as mock:
        yield mock
