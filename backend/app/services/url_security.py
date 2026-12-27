"""Validation of the HTTP endpoints the backend uses."""

from __future__ import annotations

import ipaddress
import socket
from urllib.parse import urlparse

from ..errors import AppError


def validate_endpoint(value: str, *, allow_local: bool = True) -> str:
    parsed = urlparse((value or "").strip())
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
    ):
        raise AppError(400, "endpoint_invalid_url")
    host = parsed.hostname.rstrip(".").lower()
    try:
        addresses = {
            item[4][0]
            for item in socket.getaddrinfo(
                host,
                parsed.port or (443 if parsed.scheme == "https" else 80),
                type=socket.SOCK_STREAM,
            )
        }
    except OSError as exc:
        raise AppError(400, "endpoint_unresolvable") from exc
    local_host = host in {"localhost", "127.0.0.1", "::1"} or all(
        ipaddress.ip_address(a).is_loopback for a in addresses
    )
    if local_host and allow_local:
        return value.strip().rstrip("/")
    if parsed.scheme != "https":
        raise AppError(400, "remote_needs_https")
    for address in addresses:
        ip = ipaddress.ip_address(address)
        if (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_reserved
            or ip.is_unspecified
        ):
            raise AppError(400, "endpoint_private")
    return value.strip().rstrip("/")
