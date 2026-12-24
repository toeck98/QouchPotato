"""Wake-on-LAN: the only way to reach an appliance that is asleep or switched off."""

from collections.abc import Iterable
from ipaddress import IPv4Interface
import re
import socket
from typing import Final

from homeassistant.components import network
from homeassistant.core import HomeAssistant

from .const import LOGGER

WOL_PORT: Final = 9
#: Reaches the local network even if Home Assistant does not know its subnet.
LIMITED_BROADCAST: Final = "255.255.255.255"

_MAC_ADDRESS: Final = re.compile(r"[0-9a-f]{12}")


def normalize_mac(value: str) -> str | None:
    """Return ``aa:bb:cc:dd:ee:ff``, None if the value is not a MAC address."""
    digits = re.sub(r"[-:.\s]", "", value).lower()
    if not _MAC_ADDRESS.fullmatch(digits):
        return None
    return ":".join(digits[i : i + 2] for i in range(0, 12, 2))


def magic_packet(mac: str) -> bytes:
    """Build the magic packet for a normalized MAC address."""
    return b"\xff" * 6 + bytes.fromhex(mac.replace(":", "")) * 16


def _send(packet: bytes, addresses: Iterable[str]) -> None:
    """Send the packet to every address; fails only if none of them worked."""
    error: OSError | None = None
    sent = False
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        for address in addresses:
            try:
                sock.sendto(packet, (address, WOL_PORT))
                sent = True
            except OSError as err:
                LOGGER.debug("Cannot send a magic packet to %s: %s", address, err)
                error = err
    if error is not None and not sent:
        raise error


async def _async_broadcast_addresses(hass: HomeAssistant) -> list[str]:
    """Return the limited broadcast address and the one of every enabled subnet.

    The helper of the network integration leaves the subnets out if only the default
    adapter is enabled, but some routers and switches drop the limited broadcast.
    """
    addresses = {LIMITED_BROADCAST}
    for adapter in await network.async_get_adapters(hass):
        if adapter["enabled"]:
            for ip in adapter["ipv4"]:
                interface = IPv4Interface(f"{ip['address']}/{ip['network_prefix']}")
                addresses.add(str(interface.network.broadcast_address))
    return sorted(addresses)


async def async_wake(hass: HomeAssistant, mac: str) -> None:
    """Send the magic packet to all subnets of Home Assistant; raises OSError."""
    addresses = await _async_broadcast_addresses(hass)
    await hass.async_add_executor_job(_send, magic_packet(mac), addresses)
