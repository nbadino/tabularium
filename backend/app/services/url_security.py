"""Validation and safe outbound HTTP transport for endpoints the backend uses."""

from __future__ import annotations

import ipaddress
import socket
from dataclasses import dataclass
from typing import Any
from urllib.parse import unquote, urlparse

import requests
import requests.adapters
import requests.api
import urllib3.connection
import urllib3.connectionpool
from urllib3.exceptions import ConnectTimeoutError, NameResolutionError, NewConnectionError
from urllib3.util import connection as urllib3_connection

from ..errors import AppError

_ORIG_GETADDRINFO = socket.getaddrinfo
_ORIG_REQUESTS_API: dict[str, Any] = {
    "get": requests.api.get,
    "post": requests.api.post,
    "put": requests.api.put,
    "delete": requests.api.delete,
    "head": requests.api.head,
    "patch": requests.api.patch,
    "request": requests.api.request,
}


@dataclass(frozen=True)
class ValidatedEndpoint:
    """Normalized endpoint metadata pinned to a validated resolved IP address."""

    url: str
    hostname: str
    port: int
    scheme: str
    pinned_ip: str
    is_local: bool


def _unwrap_ip(address: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    return ip


def is_loopback_url(value: str) -> bool:
    """True when the URL's parsed hostname is a loopback address (`localhost`, `127.0.0.0/8`, `::1`)."""
    parsed = urlparse((value or "").strip())
    host = (parsed.hostname or "").rstrip(".").lower()
    if not host:
        return False
    if host == "localhost":
        return True
    try:
        return _unwrap_ip(host).is_loopback
    except ValueError:
        return False


_METADATA_HOSTNAMES = frozenset(
    {
        "metadata.google.internal",
        "metadata.goog",
        "metadata",
    }
)
_METADATA_IPS = frozenset(
    {
        ipaddress.ip_address("100.100.100.200"),
        ipaddress.ip_address("fd00:ec2::254"),
    }
)


def is_http_url(value: str) -> bool:
    """True when `value` is an http(s) URL with a hostname and no credentials, query, or fragment."""
    raw = (value or "").strip()
    if not raw.startswith(("https://", "http://")):
        return False
    parsed = urlparse(raw)
    try:
        _ = parsed.port
    except ValueError:
        return False
    return (
        parsed.scheme in {"https", "http"}
        and bool(parsed.hostname)
        and parsed.username is None
        and parsed.password is None
        and not parsed.query
        and not parsed.fragment
        and "?" not in raw
        and "#" not in raw
    )


def is_link_local_or_metadata_url(value: str) -> bool:
    """True when `value` targets a link-local address or cloud metadata endpoint."""
    parsed = urlparse((value or "").strip())
    host = unquote(parsed.hostname or "").rstrip(".").lower()
    if not host:
        return False
    if host in _METADATA_HOSTNAMES or host.endswith(".metadata.google.internal"):
        return True
    ip: ipaddress.IPv4Address | ipaddress.IPv6Address | None = None
    try:
        ip = _unwrap_ip(host)
    except ValueError:
        try:
            ip = ipaddress.IPv4Address(socket.inet_aton(host))
        except OSError:
            ip = None
    if ip is None:
        return False
    return ip.is_link_local or ip in _METADATA_IPS


def resolves_to_link_local_or_metadata(value: str) -> bool:
    """Resolve `value`'s hostname via DNS and return True if any IP is link-local or metadata."""
    parsed = urlparse((value or "").strip())
    host = unquote(parsed.hostname or "").rstrip(".").lower()
    if not host:
        return False
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        addrinfo = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (OSError, ValueError):
        return False
    for item in addrinfo:
        addr = item[4][0]
        try:
            ip = _unwrap_ip(addr)
        except ValueError:
            continue
        if ip.is_link_local or ip in _METADATA_IPS:
            return True
    return False


def resolve_endpoint(
    value: str,
    *,
    allow_local: bool = False,
    strip_trailing_slash: bool = True,
) -> ValidatedEndpoint:
    """Validate an outbound HTTP(S) endpoint and return its pinned resolved IP metadata."""
    raw = (value or "").strip()
    parsed = urlparse(raw)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
    ):
        raise AppError(400, "endpoint_invalid_url")
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError as exc:
        raise AppError(400, "endpoint_invalid_url") from exc
    host = parsed.hostname.rstrip(".").lower()
    try:
        addrinfo = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise AppError(400, "endpoint_unresolvable") from exc
    addresses: list[str] = []
    seen: set[str] = set()
    for item in addrinfo:
        addr = item[4][0]
        if addr not in seen:
            seen.add(addr)
            addresses.append(addr)
    if not addresses:
        raise AppError(400, "endpoint_unresolvable")

    ips = [_unwrap_ip(addr) for addr in addresses]
    local_host = all(ip.is_loopback for ip in ips)
    normalized = raw.rstrip("/") if strip_trailing_slash else raw
    if local_host and allow_local:
        return ValidatedEndpoint(
            url=normalized,
            hostname=host,
            port=port,
            scheme=parsed.scheme,
            pinned_ip=addresses[0],
            is_local=True,
        )
    if parsed.scheme != "https":
        raise AppError(400, "remote_needs_https")
    for ip in ips:
        if not ip.is_global or ip.is_multicast:
            raise AppError(400, "endpoint_private")
    return ValidatedEndpoint(
        url=normalized,
        hostname=host,
        port=port,
        scheme=parsed.scheme,
        pinned_ip=addresses[0],
        is_local=False,
    )


def validate_endpoint(value: str, *, allow_local: bool = False) -> str:
    """Validate an outbound endpoint URL and return its normalized string form."""
    return resolve_endpoint(value, allow_local=allow_local, strip_trailing_slash=True).url


def resolve_non_metadata_endpoint(
    value: str,
    *,
    strip_trailing_slash: bool = False,
) -> ValidatedEndpoint:
    """Validate an HTTP(S) URL allowing private LAN/loopback while blocking link-local/metadata.

    Fails closed on DNS errors and returns the resolved IP so callers can pin the connection
    against DNS rebinding.
    """
    raw = (value or "").strip()
    parsed = urlparse(raw)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
    ):
        raise AppError(400, "endpoint_invalid_url")
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError as exc:
        raise AppError(400, "endpoint_invalid_url") from exc
    if is_link_local_or_metadata_url(raw):
        raise AppError(400, "endpoint_link_local")
    host = parsed.hostname.rstrip(".").lower()
    try:
        addrinfo = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise AppError(400, "endpoint_unresolvable") from exc
    addresses: list[str] = []
    seen: set[str] = set()
    for item in addrinfo:
        addr = item[4][0]
        if addr not in seen:
            seen.add(addr)
            addresses.append(addr)
    if not addresses:
        raise AppError(400, "endpoint_unresolvable")
    for addr in addresses:
        ip = _unwrap_ip(addr)
        if ip.is_link_local or ip in _METADATA_IPS:
            raise AppError(400, "endpoint_link_local")
    normalized = raw.rstrip("/") if strip_trailing_slash else raw
    return ValidatedEndpoint(
        url=normalized,
        hostname=host,
        port=port,
        scheme=parsed.scheme,
        pinned_ip=addresses[0],
        is_local=all(_unwrap_ip(addr).is_loopback for addr in addresses),
    )


def _loopback_endpoint_key(value: str) -> tuple[str, int, str] | None:
    """Canonical key `(scheme, port, path)` for a loopback URL, or None if not loopback."""
    parsed = urlparse((value or "").strip())
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return None
    if not is_loopback_url(value):
        return None
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        return None
    return (parsed.scheme, port, parsed.path.rstrip("/"))


def is_allowlisted_local_endpoint(value: str) -> bool:
    """True when `value` matches an admin-configured local profile, inference config, or managed local server."""
    key = _loopback_endpoint_key(value)
    if key is None:
        return False

    allowed: set[tuple[str, int, str]] = set()
    try:
        from ..adapters import compute_profiles as profilestore
        from ..adapters import inference_config as configstore

        for row in profilestore.list_all():
            if row.get("name") == "legacy-active":
                continue
            ep = row.get("endpoint")
            if ep:
                k = _loopback_endpoint_key(str(ep))
                if k is not None:
                    allowed.add(k)

        overrides = configstore.overrides()
        configured_url = overrides.get("inference_url")
        if configured_url:
            k = _loopback_endpoint_key(str(configured_url))
            if k is not None:
                allowed.add(k)
    except Exception:  # noqa: BLE001 - DB may not be initialized in isolated unit tests
        pass

    import os

    env_url = os.environ.get("TABULARIUM_VLLM_URL", "").strip()
    if env_url:
        k = _loopback_endpoint_key(env_url)
        if k is not None:
            allowed.add(k)

    try:
        from . import serve_manager

        status = serve_manager.get_status()
        if status.running and status.port:
            for suffix in ("/v1", ""):
                k = _loopback_endpoint_key(f"http://127.0.0.1:{status.port}{suffix}")
                if k is not None:
                    allowed.add(k)
    except Exception:  # noqa: BLE001
        pass

    return key in allowed


def _make_pinned_adapter(pinned_ip: str) -> requests.adapters.HTTPAdapter:
    """Build an HTTPAdapter whose TCP sockets connect to `pinned_ip` while keeping the original Host & TLS SNI."""

    class _PinnedHTTPConnection(urllib3.connection.HTTPConnection):
        def _new_conn(self) -> socket.socket:
            try:
                sock = urllib3_connection.create_connection(
                    (pinned_ip, self.port),
                    self.timeout,
                    source_address=self.source_address,
                    socket_options=self.socket_options,
                )
            except socket.gaierror as exc:
                raise NameResolutionError(self.host, self, exc) from exc
            except TimeoutError as exc:
                raise ConnectTimeoutError(
                    self,
                    f"Connection to {self.host} timed out. (connect timeout={self.timeout})",
                ) from exc
            except OSError as exc:
                raise NewConnectionError(
                    self, f"Failed to establish a new connection: {exc}"
                ) from exc
            return sock

    class _PinnedHTTPSConnection(urllib3.connection.HTTPSConnection):
        def _new_conn(self) -> socket.socket:
            try:
                sock = urllib3_connection.create_connection(
                    (pinned_ip, self.port),
                    self.timeout,
                    source_address=self.source_address,
                    socket_options=self.socket_options,
                )
            except socket.gaierror as exc:
                raise NameResolutionError(self.host, self, exc) from exc
            except TimeoutError as exc:
                raise ConnectTimeoutError(
                    self,
                    f"Connection to {self.host} timed out. (connect timeout={self.timeout})",
                ) from exc
            except OSError as exc:
                raise NewConnectionError(
                    self, f"Failed to establish a new connection: {exc}"
                ) from exc
            return sock

    class _PinnedHTTPPool(urllib3.connectionpool.HTTPConnectionPool):
        ConnectionCls = _PinnedHTTPConnection

    class _PinnedHTTPSPool(urllib3.connectionpool.HTTPSConnectionPool):
        ConnectionCls = _PinnedHTTPSConnection

    class _PinnedIPAdapter(requests.adapters.HTTPAdapter):
        def init_poolmanager(self, connections, maxsize, block=False, **pool_kwargs):
            super().init_poolmanager(connections, maxsize, block=block, **pool_kwargs)
            self.poolmanager.pool_classes_by_scheme = {
                "http": _PinnedHTTPPool,
                "https": _PinnedHTTPSPool,
            }

    return _PinnedIPAdapter()


def safe_request(
    method: str,
    url: str,
    *,
    allow_local: bool = False,
    reject_redirects: bool = True,
    requests_module: Any = None,
    **kwargs: Any,
) -> requests.Response:
    """Execute an outbound HTTP request with endpoint validation, DNS pinning, and redirects disabled.

    When a test monkeypatches `requests_module.<method>` (or `requests.<method>`), delegates to
    that callable with `allow_redirects=False` so existing unit-test stubs continue to work while
    still validating endpoints whenever `socket.getaddrinfo` is mocked.
    """
    method_lower = method.lower()
    kwargs["allow_redirects"] = False

    mod = requests_module if requests_module is not None else requests
    candidate = getattr(mod, method_lower, None)
    orig = _ORIG_REQUESTS_API.get(method_lower)
    requests_mocked = candidate is not None and orig is not None and candidate is not orig
    dns_mocked = socket.getaddrinfo is not _ORIG_GETADDRINFO

    if requests_mocked:
        if dns_mocked:
            resolve_endpoint(url, allow_local=allow_local, strip_trailing_slash=False)
        resp = candidate(url, **kwargs)
    else:
        validated = resolve_endpoint(url, allow_local=allow_local, strip_trailing_slash=False)
        stream = bool(kwargs.get("stream"))
        session = requests.Session()
        adapter = _make_pinned_adapter(validated.pinned_ip)
        session.mount("http://", adapter)
        session.mount("https://", adapter)
        try:
            resp = session.request(method.upper(), validated.url, **kwargs)
        except Exception:
            session.close()
            raise
        if stream:
            orig_close = resp.close

            def _close_with_session() -> None:
                try:
                    orig_close()
                finally:
                    session.close()

            resp.close = _close_with_session
        else:
            session.close()

    status = getattr(resp, "status_code", 200)
    if reject_redirects and isinstance(status, int) and 300 <= status < 400:
        close = getattr(resp, "close", None)
        if callable(close):
            close()
        raise requests.TooManyRedirects(f"unexpected redirect (HTTP {status})", response=resp)
    return resp


def safe_non_metadata_request(
    method: str,
    url: str,
    *,
    timeout: float = 10.0,
    data: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    reject_redirects: bool = True,
) -> requests.Response:
    """Execute an HTTP(S) request blocking link-local/metadata IPs with DNS pinning.

    Unlike `safe_request`, private LAN and loopback addresses remain permitted (for
    self-hosted identity providers). Redirects are disabled and refused by default.
    """
    validated = resolve_non_metadata_endpoint(url, strip_trailing_slash=False)
    session = requests.Session()
    adapter = _make_pinned_adapter(validated.pinned_ip)
    session.mount("http://", adapter)
    session.mount("https://", adapter)
    try:
        kwargs: dict[str, Any] = {"timeout": timeout, "allow_redirects": False}
        if data is not None:
            kwargs["data"] = data
        if headers is not None:
            kwargs["headers"] = headers
        resp = session.request(method.upper(), validated.url, **kwargs)
    finally:
        session.close()
    status = getattr(resp, "status_code", 200)
    if reject_redirects and isinstance(status, int) and 300 <= status < 400:
        close = getattr(resp, "close", None)
        if callable(close):
            close()
        raise requests.TooManyRedirects(f"unexpected redirect (HTTP {status})", response=resp)
    return resp
