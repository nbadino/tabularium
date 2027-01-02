"""Cloud & SSH tunnel management, automated directly from the UI.

Lets the user:
1. Start and stop a local SSH tunnel with one click (no terminal).
2. Talk to the Vast.ai and RunPod APIs to list, start, pause and manage GPU instances directly
   from the interface.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
import shlex
import signal
import socket
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

from .. import config
from ..adapters import jobs as jobstore
from ..models import monkeyocrv2 as reference
from . import process_probe

# In-memory singleton state for the active SSH tunnel
_ACTIVE_TUNNEL_PROC: subprocess.Popen | None = None
_ACTIVE_TUNNEL_INFO: dict[str, Any] = {}
_ACTIVE_TUNNEL_JOB_ID: int | None = None


@dataclass
class TunnelStatus:
    running: bool
    host: str | None = None
    port: int | None = None
    user: str | None = None
    local_port: int = 8888
    remote_port: int = 8888
    native_local_port: int | None = None
    native_remote_port: int | None = None
    pid: int | None = None
    error: str | None = None


def _known_hosts_option() -> str:
    """`UserKnownHostsFile` with the path in quotes.

    ssh reads the value as a **list of files separated by spaces**, not as a single path. If the
    data root contains a space (on macOS a `~/Library/CloudStorage/OneDrive-.../University of
    X/...` is normal, and so is `C:/Users/First Last/...` on Windows) the path is split into
    several non-existent names: ssh finds no host key and refuses with

        No ED25519 host key is known for [host]:port
        and you have requested strict checking.

    even when the `known_hosts` is correct and contains the right key. The quotes are for ssh's
    parser, not for the shell: the arguments are already passed to subprocess as a list.
    """
    return f'UserKnownHostsFile="{config.SSH_KNOWN_HOSTS}"'


def _pid_alive(pid: int | None) -> bool:
    if not pid or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        # A zombie process still accepts kill(pid, 0), but can no longer forward any connection.
        # Treating it as alive left the `ssh_tunnel` job running forever and kept a local
        # endpoint that was already dead.
        if process_probe.is_zombie(pid):
            return False
        return True
    except (OSError, ProcessLookupError):
        return False


def _is_ssh_process(pid: int) -> bool:
    """Avoid signalling a PID recycled after a backend restart."""
    if os.name != "posix":
        return False
    command = process_probe.process_cmdline(pid)
    if command is None:
        return False
    return Path(command.split(" ", 1)[0]).name == "ssh" or " ssh " in f" {command} "


def _persist_tunnel_job(info: dict[str, Any], pid: int) -> int:
    jobstore.stop_running("ssh_tunnel")
    return jobstore.start_tunnel_job(
        owner_id=info.get("owner_id"),
        pid=pid,
        process_group=os.getpgid(pid) if hasattr(os, "getpgid") else pid,
        command=info,
    )


def _update_tunnel_job(job_id: int | None, state: str, error: str | None = None) -> None:
    if job_id is None:
        return
    jobstore.touch(job_id, state, error=error)


def _persisted_tunnel() -> tuple[int, dict[str, Any]] | None:
    row = jobstore.latest_running("ssh_tunnel", columns="id, pid, process_group, command_json")
    if row is None:
        return None
    pid = int(row["pid"] or 0)
    if not _pid_alive(pid):
        _update_tunnel_job(int(row["id"]), "failed", "SSH process no longer present")
        return None
    try:
        info = json.loads(row["command_json"] or "{}")
    except (TypeError, ValueError):
        _update_tunnel_job(int(row["id"]), "failed", "parametri tunnel corrotti")
        return None
    info["pid"] = pid
    info["process_group"] = int(row["process_group"] or pid)
    return int(row["id"]), info


def get_tunnel_status() -> TunnelStatus:
    """Return the current state of the SSH tunnel managed by the app."""
    global _ACTIVE_TUNNEL_PROC, _ACTIVE_TUNNEL_INFO, _ACTIVE_TUNNEL_JOB_ID
    if _ACTIVE_TUNNEL_PROC is not None:
        poll_res = _ACTIVE_TUNNEL_PROC.poll()
        if poll_res is None:
            return TunnelStatus(
                running=True,
                host=_ACTIVE_TUNNEL_INFO.get("host"),
                port=_ACTIVE_TUNNEL_INFO.get("port"),
                user=_ACTIVE_TUNNEL_INFO.get("user"),
                local_port=_ACTIVE_TUNNEL_INFO.get("local_port", 8888),
                remote_port=_ACTIVE_TUNNEL_INFO.get("remote_port", 8888),
                native_local_port=_ACTIVE_TUNNEL_INFO.get("native_local_port"),
                native_remote_port=_ACTIVE_TUNNEL_INFO.get("native_remote_port"),
                pid=_ACTIVE_TUNNEL_PROC.pid,
            )
        else:
            # Processo terminato
            _update_tunnel_job(
                _ACTIVE_TUNNEL_JOB_ID, "failed", f"Process ended with code {poll_res}"
            )
            _ACTIVE_TUNNEL_PROC = None
            _ACTIVE_TUNNEL_JOB_ID = None
            err = _ACTIVE_TUNNEL_INFO.get("last_error")
            return TunnelStatus(running=False, error=err or f"Process ended with code {poll_res}")
    recovered = _persisted_tunnel()
    if recovered is not None:
        job_id, info = recovered
        _ACTIVE_TUNNEL_JOB_ID = job_id
        return TunnelStatus(
            running=True,
            host=info.get("host"),
            port=info.get("port"),
            user=info.get("user"),
            local_port=info.get("local_port", 8888),
            remote_port=info.get("remote_port", 8888),
            native_local_port=info.get("native_local_port"),
            native_remote_port=info.get("native_remote_port"),
            pid=info.get("pid"),
        )
    return TunnelStatus(running=False)


def start_ssh_tunnel(
    host: str,
    port: int,
    user: str = "root",
    key_path: str | None = None,
    local_port: int = 8888,
    remote_port: int = 8888,
    native_remote_port: int | None = None,
    owner_id: int | None = None,
) -> TunnelStatus:
    """Start a background SSH tunnel forwarding 127.0.0.1:local_port to remote_port."""
    global _ACTIVE_TUNNEL_PROC, _ACTIVE_TUNNEL_INFO, _ACTIVE_TUNNEL_JOB_ID

    # If a tunnel is already active, stop it first
    stop_ssh_tunnel()

    host = str(host or "").strip()
    user = str(user or "root").strip() or "root"
    if not _HOSTNAME.fullmatch(host):
        raise ValueError("Invalid SSH host.")
    if not _SSH_USER.fullmatch(user):
        raise ValueError("Invalid SSH user.")
    port = int(port)
    if not (0 < port < 65536):
        raise ValueError("Invalid SSH port.")
    validated_key: Path | None = None
    if key_path is not None and str(key_path).strip():
        raw_key = str(key_path).strip()
        if any(ch in raw_key for ch in ("\r", "\n", "\x00")) or raw_key.startswith("-"):
            raise ValueError("Invalid SSH key path.")
        resolved_key = Path(raw_key).expanduser().resolve()
        dedicated_key = ssh_key_path().resolve()
        user_ssh_dir = (Path.home() / ".ssh").resolve()
        allowed = (
            resolved_key == dedicated_key
            or resolved_key.is_relative_to(dedicated_key.parent)
            or resolved_key.is_relative_to(user_ssh_dir)
        )
        if not allowed:
            raise ValueError("Invalid SSH key path.")
        if resolved_key.exists():
            validated_key = resolved_key
    local_port = int(local_port)
    if local_port == 0:
        # Let the system choose a free port. The frontend uses this mode so as not to fail when
        # 8888 is already taken by a local runtime or by an earlier tunnel left outside our
        # process.
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(("127.0.0.1", 0))
            local_port = int(probe.getsockname()[1])
    if not (0 < local_port < 65536):
        raise ValueError("Invalid local port.")
    remote_port = int(remote_port)
    if not (0 < remote_port < 65536):
        raise ValueError("Invalid remote port.")

    # Arguments of the SSH command
    native_local_port = None
    if native_remote_port is not None:
        native_remote_port = int(native_remote_port)
        if not (0 < native_remote_port < 65536) or native_remote_port == remote_port:
            raise ValueError("Invalid native runner port.")
        # Keep the sidecar local endpoint independent: the OS may have taken
        # local_port+1 since the primary forward was allocated.
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(("127.0.0.1", 0))
            native_local_port = int(probe.getsockname()[1])

    cmd = [
        "ssh",
        # Some distributions/containers install an ssh_config.d with symlinks not owned by root;
        # OpenSSH then refuses the whole configuration before even reading our parameters. The
        # tunnel uses only explicit options, so ignoring the global config is safe and makes the
        # connection reproducible after a restart.
        "-F",
        "/dev/null",
        "-N",  # Do not run remote commands
        "-L",
        f"{local_port}:127.0.0.1:{remote_port}",
        "-p",
        str(port),
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        _known_hosts_option(),
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ConnectTimeout=10",
    ]
    if native_local_port is not None and native_remote_port is not None:
        cmd.extend(["-L", f"{native_local_port}:127.0.0.1:{native_remote_port}"])

    if validated_key is not None:
        cmd.extend(["-i", str(validated_key)])
    elif ssh_key_path().exists():
        # Without an explicit key the app's dedicated one is used: it is the one provisioning
        # attaches to the instance. Falling back to the user's personal keys works only if they
        # authorised them on Vast themselves.
        cmd.extend(["-i", str(ssh_key_path())])
    else:
        # Se presente ~/.ssh/id_rsa o id_ed25519, usalo automaticamente
        for default_key in ["~/.ssh/id_rsa", "~/.ssh/id_ed25519", "~/.ssh/id_ecdsa"]:
            p = Path(default_key).expanduser()
            if p.exists():
                cmd.extend(["-i", str(p)])
                break

    target = f"{user}@{host}"
    cmd.extend(["--", target])

    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            preexec_fn=os.setsid if hasattr(os, "setsid") else None,
        )
    except Exception as exc:
        raise RuntimeError(f"Cannot start the SSH command: {exc}") from exc

    # Short wait to see whether it fails at once (e.g. port taken or connection refused)
    time.sleep(0.6)
    poll_res = proc.poll()
    if poll_res is not None:
        _, stderr = proc.communicate()
        _ACTIVE_TUNNEL_PROC = None
        _ACTIVE_TUNNEL_INFO = {"last_error": stderr.strip() or f"SSH error (code {poll_res})"}
        raise RuntimeError(f"SSH tunnel start failed: {stderr.strip() or f'code {poll_res}'}")

    _ACTIVE_TUNNEL_PROC = proc
    _ACTIVE_TUNNEL_INFO = {
        "host": host,
        "port": port,
        "user": user,
        "local_port": local_port,
        "remote_port": remote_port,
        "native_local_port": native_local_port,
        "native_remote_port": native_remote_port,
        "key_path": key_path,
        "owner_id": owner_id,
    }
    _ACTIVE_TUNNEL_JOB_ID = _persist_tunnel_job(_ACTIVE_TUNNEL_INFO, proc.pid)

    return get_tunnel_status()


def stop_ssh_tunnel() -> TunnelStatus:
    """Stop the background SSH tunnel."""
    global _ACTIVE_TUNNEL_PROC, _ACTIVE_TUNNEL_INFO, _ACTIVE_TUNNEL_JOB_ID
    job_id = _ACTIVE_TUNNEL_JOB_ID
    pid: int | None = None
    process_group: int | None = None
    if _ACTIVE_TUNNEL_PROC is not None:
        pid = _ACTIVE_TUNNEL_PROC.pid
        try:
            process_group = os.getpgid(pid) if hasattr(os, "getpgid") else pid
        except OSError:
            # The process may end between poll and getpgid. Stopping a tunnel already dead must
            # still clean up the state, not block opening the next one.
            process_group = pid
        try:
            if hasattr(os, "killpg") and hasattr(os, "getpgid"):
                try:
                    os.killpg(os.getpgid(_ACTIVE_TUNNEL_PROC.pid), signal.SIGTERM)
                except Exception:
                    _ACTIVE_TUNNEL_PROC.terminate()
            else:
                _ACTIVE_TUNNEL_PROC.terminate()
            _ACTIVE_TUNNEL_PROC.wait(timeout=2.0)
        except Exception:
            try:
                _ACTIVE_TUNNEL_PROC.kill()
            except Exception:
                pass
        _ACTIVE_TUNNEL_PROC = None
    else:
        recovered = _persisted_tunnel()
        if recovered is not None:
            job_id, info = recovered
            pid = int(info.get("pid") or 0)
            process_group = int(info.get("process_group") or pid)
            if pid and _is_ssh_process(pid):
                try:
                    if hasattr(os, "killpg"):
                        os.killpg(process_group, signal.SIGTERM)
                    else:
                        os.kill(pid, signal.SIGTERM)
                except OSError:
                    pass
            elif pid:
                _update_tunnel_job(
                    job_id, "failed", "Persisted PID cannot be verified as an SSH process"
                )
                raise RuntimeError(
                    "The persisted tunnel was not stopped: its PID cannot be verified as an SSH process"
                )
    _update_tunnel_job(job_id, "stopped")
    _ACTIVE_TUNNEL_JOB_ID = None
    _ACTIVE_TUNNEL_INFO = {}
    return get_tunnel_status()


def reconcile_tunnel() -> None:
    """At startup, restore the tunnel that was active before the restart.

    Without it, an app restart leaves cloud inference "connected" in words but without the road:
    the tunnel lived in the dead process and the user would have to remember to reopen it by
    hand. It is best-effort: if the host no longer answers (instance destroyed) the app starts
    anyway and the job stays marked as failed. The job must be read BEFORE any liveness check:
    `_persisted_tunnel` marks the stale one as 'failed' and would erase the intent to restore.
    """
    row = jobstore.latest_of_kind("ssh_tunnel", columns="id, pid, state, error, command_json")
    if row is None:
        return  # never started, or explicitly stopped/seen failing
    # A failed start or the death of the process is not an explicit stop: we keep the intent and
    # try again at the next boot.
    # The Italian prefixes are those that versions up to this one stored in the jobs table.
    retryable_failure = row["state"] == "failed" and str(row["error"] or "").startswith(
        (
            "SSH tunnel start failed",
            "SSH process no longer present",
            "Avvio tunnel SSH fallito",
            "processo SSH non più presente",
        )
    )
    if row["state"] != "running" and not retryable_failure:
        return
    try:
        info = json.loads(row["command_json"] or "{}")
    except (TypeError, ValueError):
        return
    # Did SSH survive the app's restart? Then it must not be killed and recreated.
    pid = int(row["pid"] or 0)
    if pid and _pid_alive(pid) and _is_ssh_process(pid):
        return
    host = str(info.get("host") or "").strip()
    if not host:
        return
    last_error: Exception | None = None
    # After a restart Vast can take a few seconds to reopen the SSH port. A single attempt
    # turned a normal cold start into "connection lost" and forced the user to repeat the
    # wizard. We retry a limited number of times, without blocking the app indefinitely.
    for attempt in range(3):
        try:
            tunnel_options = {
                "user": str(info.get("user") or "root"),
                "key_path": info.get("key_path"),
                "local_port": int(info.get("local_port") or 8888),
                "remote_port": int(info.get("remote_port") or 8888),
                "owner_id": info.get("owner_id"),
            }
            if info.get("native_remote_port"):
                tunnel_options["native_remote_port"] = int(info["native_remote_port"])
            status = start_ssh_tunnel(host, int(info.get("port") or 22), **tunnel_options)
            # Keep the inference client aligned with the port really restored, even if the
            # browser had kept an earlier config or the system had chosen a dynamic port.
            from . import inference

            inference.save_inference_config(
                {
                    "url": f"http://127.0.0.1:{status.local_port}/v1",
                    "provider": "vast",
                }
            )
            return
        except Exception as exc:  # noqa: BLE001
            last_error = exc
            if attempt < 2:
                time.sleep(2.0)
    _update_tunnel_job(int(row["id"]), "failed", str(last_error or "tunnel restore failed"))


# The provider-side verbs and the state each leaves the resource in: one table for
# every caller, so a `delete` is recorded as the terminal `deleted`, never as a raw
# verb that the job row would read as still open.
CONTROL_STATES: dict[str, str] = {"start": "running", "stop": "stopped", "delete": "deleted"}
VANISHED_REASON = "instance no longer listed by the provider"


def track_cloud_resource(
    provider: str,
    remote_id: str | int,
    *,
    owner_id: int | None = None,
    hourly_rate: float | None = None,
    state: str = "running",
    metadata: dict[str, Any] | None = None,
    adopt: bool = True,
) -> None:
    """Record a billable resource without storing credentials.

    `adopt=False` only refreshes a resource that already has a row, so a background
    lookup never opens a row it will not close.
    """
    remote_id = str(remote_id).strip()
    if not remote_id:
        return
    cost = dict(metadata or {})
    if hourly_rate is not None and float(hourly_rate) >= 0:
        cost["hourly_rate"] = float(hourly_rate)
    terminal = state in {"stopped", "deleted", "failed"}
    jobstore.cloud_upsert(
        owner_id=owner_id,
        provider=provider,
        remote_id=remote_id,
        state=state,
        cost=cost,
        terminal=terminal,
        create=adopt,
    )


def reconcile_cloud_resources() -> list[str]:
    """Close the open Vast rows whose instance the provider no longer lists.

    Runs at startup so a row left "running" by a destroy that was never recorded (or
    by a restart in the middle of one) heals on the next deploy. An unreachable
    provider or a missing key proves nothing, so the rows are left as they are.
    """
    from . import vault  # noqa: PLC0415

    if not jobstore.cloud_open_ids("vast"):
        return []
    api_key = vault.get("vault:vast_api_key")
    if not api_key:
        return []
    before = jobstore.cloud_open_ids("vast")
    try:
        list_vast_instances(api_key)
    except Exception as exc:  # noqa: BLE001
        logging.getLogger(__name__).warning("cloud resource reconcile skipped: %s", exc)
        return []
    return sorted(before - jobstore.cloud_open_ids("vast"))


def cloud_resource_cost(provider: str, remote_id: str | int) -> dict[str, float] | None:
    """Compute the resource's estimated cost from its persisted record."""
    usage = jobstore.cloud_usage(provider, str(remote_id))
    if usage is None:
        return None
    hours, rate = usage
    return {"hours": hours, "hourly_rate": rate, "estimated_usd": hours * rate}


def _with_cost(provider: str, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    for item in items:
        if item.get("id") is None:
            continue
        estimate = cloud_resource_cost(provider, item["id"])
        if estimate is not None:
            item["cost_estimate"] = estimate
    return items


# --- VAST.AI API INTEGRATION --------------------------------------------------

# Vast.ai's official PyTorch images, from the most recent toolkit to the oldest (tags verified
# on hub.docker.com/r/vastai/pytorch). The offer declares `cuda_max_good`, that is, the highest
# CUDA the host's driver supports: knowing it *before* renting lets you choose the right image
# instead of making up for it at runtime by installing toolkits on the instance.
VAST_CUDA_IMAGES: tuple[tuple[float, str], ...] = (
    (13.0, "vastai/pytorch:cuda-13.0.3-auto"),
    (12.9, "vastai/pytorch:cuda-12.9.2-auto"),
    (12.8, "vastai/pytorch:cuda-12.8.1-auto"),
    (12.6, "vastai/pytorch:cuda-12.6.3-auto"),
    (12.4, "vastai/pytorch:cuda-12.4.1-auto"),
)

# sm_120 GPUs (Blackwell) cannot be compiled for with older toolkits: nvcc does not recognise
# the capability and FlashInfer refuses to build the kernels.
MIN_CUDA_FOR_BLACKWELL = 12.9


def vast_image_for(cuda_max_good: float | None, *, minimum: float = MIN_CUDA_FOR_BLACKWELL) -> str:
    """Most recent image the host's driver supports, not below the minimum.

    Without `cuda_max_good` we stay on the minimum: it is the value that makes new GPUs work
    too, and drivers that do not support it are rare by now.
    """
    try:
        ceiling = float(cuda_max_good) if cuda_max_good is not None else 0.0
    except (TypeError, ValueError):
        ceiling = 0.0
    if ceiling <= 0:
        return next(
            image
            for version, image in VAST_CUDA_IMAGES
            if version <= minimum + 1e-9 or version == minimum
        )
    for version, image in VAST_CUDA_IMAGES:
        if version <= ceiling + 1e-9 and version >= minimum - 1e-9:
            return image
    # Host too old for the required minimum: its highest image is taken anyway, and the script's
    # preflight will say what is wrong.
    for version, image in VAST_CUDA_IMAGES:
        if version <= ceiling + 1e-9:
            return image
    return VAST_CUDA_IMAGES[-1][1]


# Every image Tabularium rents is linux/amd64 only: the registry manifests of
# ghcr.io/nbadino/tabularium-train-* (all profiles) and of
# paddlepaddle/paddle:3.3.0-gpu-cuda12.6-cudnn9.5 carry a single amd64 config
# (checked 2026-11-16), and the runtime-provisioned recipes pip-install x86_64
# wheels (flash-attn `linux_x86_64`, paddlepaddle-gpu, vLLM). An arm64 host
# (NVIDIA GB10 / DGX Spark, a Grace-Hopper GH200) can never start them: a GB10
# was rented for PaddleOCR-VL training and sat in `loading`. Vast's offers carry
# `cpu_arch` ("amd64", "arm64") as a filterable field: vast-cli `search offers`
# help and `offers_fields`.
VAST_CPU_ARCH = "amd64"
_X86_CPU_ARCHES = frozenset({"amd64", "x86_64", "x86-64", "x64"})
# Defence in depth when the provider omits `cpu_arch`: NVIDIA's Grace superchips
# (GB10, GH200, GB200, GB300) are named G<B|H><digits> and always have an ARM CPU.
_GRACE_GPU_NAME = re.compile(r"^\s*G[BH]\d", re.IGNORECASE)

# The first CUDA toolkit that can target Blackwell (sm_100, sm_120, sm_121) is
# 12.8: PyTorch added Blackwell in 2.7 with its cu128 wheels, and PaddleOCR-VL
# sends Blackwell users to a cu129 build and a separate `-sm120` image. An image
# built on an older toolkit (torch 2.6.0+cu124, paddle cuda12.6) has no kernels
# for those GPUs, whatever the host driver supports.
BLACKWELL_FIRST_TOOLKIT = 12.8
BLACKWELL_COMPUTE_CAP = 1000  # Vast encodes 10.0 as 1000

# `gpu_ram`/`cpu_ram` are MB in Vast's catalogue; the official CLI converts GB
# with a factor of 1000 (`offers_mult` in vast-cli). The query and the local
# check below share it, so the two never disagree on a threshold.
VAST_MB_PER_GB = 1000.0


def non_x86_cpu_arch(cpu_arch: Any, gpu_name: Any = None) -> str | None:
    """The host's CPU architecture when it is not x86_64, else `None`.

    `cpu_arch` comes from the offer; when the provider leaves it out, a Grace
    superchip name still betrays an ARM host.
    """
    arch = str(cpu_arch or "").strip().lower()
    if arch:
        return None if arch in _X86_CPU_ARCHES else arch
    if _GRACE_GPU_NAME.match(str(gpu_name or "")):
        return "arm64"
    return None


# NVIDIA's CMP ("Cryptocurrency Mining Processor") line is sold as a "Dedicated
# GPU for Professional Mining" (https://www.nvidia.com/en-us/cmp/); the Linux
# driver names them "NVIDIA CMP 30HX/40HX/50HX/70HX/90HX" (supportedchips.html),
# and Vast lists the GA100-based "CMP 170HX" with 40-64 GB and sm_8.0. They pass
# every numeric filter and are the cheapest, but have no display outputs, a
# narrowed PCIe link and throttled FP16/FMA throughput: a training rented one on
# 2026-11-16 (instance 60981030). Neither training nor serving rents them.
_MINING_GPU_NAME = re.compile(r"^\s*(?:NVIDIA\s+)?CMP\s*\d+\s*HX\b", re.IGNORECASE)


def mining_gpu(gpu_name: Any) -> bool:
    """True for an NVIDIA CMP mining card (by the offer's `gpu_name`)."""
    return bool(_MINING_GPU_NAME.match(str(gpu_name or "")))


VAST_API_BASE = "https://console.vast.ai/api/v0"
# Vast.ai is migrating route by route, not all at once: as of 2026-09 only the instances
# collection has moved to v1 (v0 answers 410 deprecated_endpoint), while `users/current`, `ssh`
# and `search/asks` exist only on v0 — verified by probing both versions.
VAST_API_V1 = "https://console.vast.ai/api/v1"


# Vast.ai's datacenter ("Secure Cloud") hosts. The search filter is `datacenter`
# (official vast-cli, `search offers`: "show only datacenter offers"); each offer
# carries `hosting_type`, 1 for a datacenter host and 0 for a community one, as the
# live `/search/asks/` answer shows with the filter on and off.
VAST_HOSTING_DATACENTER = 1


def is_datacenter_offer(hosting_type: Any) -> bool:
    """True only for an offer the provider labels datacenter; unknown is not."""
    try:
        return int(hosting_type) == VAST_HOSTING_DATACENTER
    except (TypeError, ValueError):
        return False


# A rented instance that never starts its container. The official vast-cli
# (`wait_for_instance`, used by `self-test machine`) destroys an instance whose
# `status_msg` contains "Error" or whose `actual_status` is "offline". Tabularium
# applies the first rule at once (seen on prod: "Error response from daemon:
# failed to create task for container: ... unresolvable CDI devices" with
# `actual_status` "created" for 20+ minutes) and gives "created" and "offline" a
# short grace period: image pulls happen in "loading", so a healthy host leaves
# "created" in seconds.
VAST_STUCK_STATUSES = frozenset({"created", "offline"})
VAST_STUCK_LIMIT_S = 10 * 60
# The image pull ("loading") gets longer, but not forever: a host still pulling after 20 min
# is billing for a download that a healthy host finishes in minutes (requested 2026-11-20,
# after an L40 spent 15 min in "loading" on the 8 GB layout image).
VAST_LOADING_LIMIT_S = 20 * 60


def vast_provisioning_failure(inst: dict[str, Any], stuck_for_s: float = 0.0) -> str | None:
    """Why a normalised instance that is not yet running will never start, or None.

    `stuck_for_s` is how long the instance has been in its current `actual_status`.
    """
    if not inst or inst.get("is_running"):
        return None
    from . import i18n  # noqa: PLC0415

    detail = str(inst.get("status_message") or "").strip()
    if "Error" in detail:
        return i18n.msg("vast_container_error", i18n.SOURCE, detail=" ".join(detail.split())[:400])
    status = str(inst.get("actual_status") or "").lower()
    if status in VAST_STUCK_STATUSES and stuck_for_s >= VAST_STUCK_LIMIT_S:
        return i18n.msg(
            "vast_status_stuck", i18n.SOURCE, status=status, minutes=int(stuck_for_s // 60)
        )
    if status == "loading" and stuck_for_s >= VAST_LOADING_LIMIT_S:
        return i18n.msg(
            "vast_status_stuck", i18n.SOURCE, status=status, minutes=int(stuck_for_s // 60)
        )
    return None


class VastDeprecatedEndpoint(RuntimeError):
    """Route removed by the provider: whoever calls it can fall back to the alternative."""


def search_vast_offers(
    api_key: str,
    *,
    gpu_name: str = "",
    num_gpus: int = 1,
    max_dph: float | None = None,
    min_reliability: float = 0.95,
    instance_type: str = "on-demand",
    limit: int = 12,
    disk_gb: int = 40,
    min_gpu_ram_gb: float | None = None,
    min_cpu_ram_gb: float | None = None,
    min_compute_capability: float | None = None,
    min_inet_down: float | None = None,
    min_cuda: float | None = None,
    verified_only: bool = False,
    blackwell_ready: bool = True,
    datacenter_only: bool = False,
) -> list[dict[str, Any]]:
    """Search rentable offers, without creating any instance.

    Only x86_64 hosts are returned (see `VAST_CPU_ARCH`); `blackwell_ready=False`
    also drops Blackwell GPUs, for an image built before `BLACKWELL_FIRST_TOOLKIT`.
    `datacenter_only=True` asks the provider for datacenter hosts only and drops,
    locally, any offer whose `hosting_type` is not datacenter (unknown included).
    """
    api_key = api_key.strip()
    if not api_key:
        raise ValueError("Vast.ai API key not given.")
    # Shape verified on the source of the official CLI (`search__offers`): the query goes under
    # `q`, with `order`, `type` and `limit` inside it; the outer envelope accepts only `q` and
    # `select_cols`. Sending the filters at the first level now fails with "Extra inputs are not
    # permitted".
    query: dict[str, Any] = {
        "num_gpus": {"eq": max(1, int(num_gpus))},
        "reliability": {"gte": max(0.0, min(1.0, float(min_reliability)))},
        "rentable": {"eq": True},
        # CLI default: "external" machines do not follow the same life cycle and are not suited
        # to automatic provisioning.
        "external": {"eq": False},
        "order": [["dph_total", "asc"]],
        "limit": max(1, min(50, int(limit))),
        # The price shown includes the cost of the requested disk.
        "allocated_storage": float(max(5, int(disk_gb))),
        "cpu_arch": {"eq": VAST_CPU_ARCH},
    }
    if gpu_name.strip():
        query["gpu_name"] = {"eq": gpu_name.strip()}
    if max_dph is not None and float(max_dph) > 0:
        query["dph_total"] = {"lte": float(max_dph)}
    if min_gpu_ram_gb:
        # `gpu_ram` is in MB in the provider's catalog.
        query["gpu_ram"] = {"gte": float(min_gpu_ram_gb) * VAST_MB_PER_GB}
    if min_cpu_ram_gb:
        query["cpu_ram"] = {"gte": float(min_cpu_ram_gb) * VAST_MB_PER_GB}
    if min_compute_capability:
        # Vast's API/CLI encode 7.5 as 750 (not 7.5).
        query["compute_cap"] = {"gte": round(float(min_compute_capability) * 100)}
    if not blackwell_ready:
        query.setdefault("compute_cap", {})["lt"] = BLACKWELL_COMPUTE_CAP
    if disk_gb:
        query["disk_space"] = {"gte": float(disk_gb)}
    if min_inet_down:
        query["inet_down"] = {"gte": float(min_inet_down)}
    if min_cuda:
        query["cuda_max_good"] = {"gte": float(min_cuda)}
    if verified_only:
        query["verified"] = {"eq": True}
    if datacenter_only:
        query["datacenter"] = {"eq": True}
    query["type"] = "bid" if instance_type == "interruptible" else "on-demand"

    # Two shapes, both in use in the official CLI: `/search/asks/` wants the query under `q`
    # (and refuses `select_cols: ["*"]`, which does not match the column name pattern), while
    # the old `/bundles/` takes it at the first level. We try the new one and fall back to the
    # legacy one: the provider is changing its schema under us and the search must not die for
    # that.
    try:
        data = _vast_call(api_key, "PUT", "/search/asks/", json_body={"q": query}, timeout=20.0)
    except VastDeprecatedEndpoint:
        raise
    except RuntimeError as exc:
        try:
            data = _vast_call(api_key, "POST", "/bundles/", json_body=query, timeout=20.0)
        except RuntimeError:
            raise exc

    if isinstance(data, list):
        offers = data
    else:
        offers = data.get("offers", data.get("asks", []))
    result = []
    for offer in offers:
        result.append(
            {
                "id": offer.get("id") or offer.get("ask_contract_id"),
                "gpu_name": offer.get("gpu_name") or offer.get("gpu_name_display"),
                "num_gpus": offer.get("num_gpus", 1),
                "gpu_ram": offer.get("gpu_ram") or offer.get("gpu_ram_mb"),
                "cpu_ram": offer.get("cpu_ram"),
                "compute_cap": offer.get("compute_cap"),
                "dph_total": offer.get("dph_total") or offer.get("dph"),
                "reliability": offer.get("reliability"),
                "location": offer.get("geolocation")
                or offer.get("location")
                or offer.get("country"),
                "disk_cost": offer.get("storage_cost") or offer.get("disk_space_cost"),
                # `verification` is the field of the answer; `verified` is only a filter.
                "verified": offer.get("verification") == "verified",
                "disk_space": offer.get("disk_space"),
                "inet_down": offer.get("inet_down"),
                # $ per GB received, billed on top of the hourly price.
                "inet_down_cost": offer.get("inet_down_cost"),
                "cuda_max_good": offer.get("cuda_max_good"),
                "cpu_arch": offer.get("cpu_arch"),
                "hosting_type": offer.get("hosting_type"),
                "datacenter": is_datacenter_offer(offer.get("hosting_type")),
                # The physical host (official vast-cli `search offers`: "machine_id
                # int machine id of instance"). Offer ids change; the machine does not.
                "machine_id": offer.get("machine_id"),
            }
        )
    # Vast's search API cannot express a conditional rule such as
    # "Blackwell needs CUDA 12.9, other supported cards need 12.8". Apply that
    # last compatibility check locally before offers reach the rent button.
    compatible = []
    for item in result:
        if item["id"] is None:
            continue
        if _hf_blocked_location(item.get("location")):
            continue
        if non_x86_cpu_arch(item.get("cpu_arch"), item.get("gpu_name")):
            continue
        if mining_gpu(item.get("gpu_name")):
            continue
        if datacenter_only and not item["datacenter"]:
            logging.getLogger(__name__).info(
                "Vast offer %s dropped: %s",
                item["id"],
                offer_unfit_reason(
                    "",
                    None,
                    None,
                    gpu_name=item.get("gpu_name"),
                    datacenter_only=True,
                    hosting_type=item.get("hosting_type"),
                ),
            )
            continue
        if min_gpu_ram_gb:
            # The rented GB10 (unified memory) reported `gpu_ram` 0: an unknown or
            # zero VRAM never satisfies a VRAM requirement.
            try:
                vram = float(item.get("gpu_ram") or 0)
            except (TypeError, ValueError):
                vram = 0.0
            if vram < float(min_gpu_ram_gb) * VAST_MB_PER_GB:
                continue
        cap = item.get("compute_cap")
        cuda = item.get("cuda_max_good")
        required_cuda = float(min_cuda or 0)
        try:
            if cap is not None and float(cap) >= 1200:
                required_cuda = max(required_cuda, 12.9)
            if cuda is not None and float(cuda) < required_cuda:
                continue
            if (
                min_compute_capability
                and cap is not None
                and float(cap) < float(min_compute_capability) * 100
            ):
                continue
            if not blackwell_ready and (cap is None or float(cap) >= BLACKWELL_COMPUTE_CAP):
                continue
        except (TypeError, ValueError):
            continue
        compatible.append(item)
    return _with_cost("vast", compatible)


# The session an offer's total is worked out on: `docs/guide/cloud-gpus.md` suggests blocks of
# one or two hours.
VAST_SESSION_HOURS = 2
# Packages the setup downloads next to the weights: installing Indra and PaddleOCR-VL on one
# instance was billed for about 5 GB (2026-12-29). A dedicated image already contains them.
VAST_RUNTIME_DOWNLOAD_GB = 5
# What a recommended offer needs on top of the model's requirements: bfloat16 (sm_8.0, the
# precision vLLM's recipes run in), and a host that rarely fails and downloads in minutes.
VAST_RECOMMENDED = {"compute_cap": 800, "reliability": 0.99, "inet_down": 500}
VAST_OFFERS_SHOWN = 12


def rank_vast_offers(offers: list[dict[str, Any]], adapter_id: str) -> dict[str, Any]:
    """The offers by what a session costs, traffic included, and the one to recommend.

    The recommended offer is the cheapest that meets `VAST_RECOMMENDED`: GPU speed does not
    enter, because it has not been measured per model and card.
    """
    from . import serve_recipes
    from .model_adapters import get_adapter

    recipe = serve_recipes.recipe_for(adapter_id)
    weights_gb = get_adapter(adapter_id).capabilities.approx_size_gb or 0
    download_gb = weights_gb + (0 if recipe.needs_own_image else VAST_RUNTIME_DOWNLOAD_GB)
    needed_vram_gb = serve_recipes.resource_budget(recipe)["min_free_vram_gb"]
    ranked = []
    for offer in offers:
        # The setup wants whole GB *free*, and part of the card is always in use: an 8 GB card
        # has 7 and is refused, after it was rented.
        if (float(offer.get("gpu_ram") or 0) - 1) // 1024 < needed_vram_gb:
            continue
        hourly, per_gb = offer.get("dph_total"), offer.get("inet_down_cost")
        known = hourly is not None and per_gb is not None
        cost = VAST_SESSION_HOURS * hourly + download_gb * per_gb if known else None
        ranked.append({**offer, "session_cost": cost, "recommended": False})
    ranked.sort(key=lambda o: (o["session_cost"] is None, o["session_cost"] or 0))
    best = next(
        (
            o
            for o in ranked
            if recipe.gpu_helps
            and o["session_cost"] is not None
            and all((o.get(field) or 0) >= floor for field, floor in VAST_RECOMMENDED.items())
        ),
        None,
    )
    if best:
        best["recommended"] = True
        ranked.remove(best)
        ranked.insert(0, best)
    return {
        "items": ranked[:VAST_OFFERS_SHOWN],
        "session_hours": VAST_SESSION_HOURS,
        "download_gb": round(download_gb),
    }


def _hf_blocked_location(location: Any) -> bool:
    """A host in mainland China (Vast's geolocation "Zhejiang, CN"): there
    huggingface.co resolves to unrelated addresses and every recipe downloads its
    weights (and Unlimited-OCR-2 its SGLang build) from it. An RTX 4090 in
    Zhejiang failed the setup's network preflight this way."""
    text = str(location or "").strip().upper()
    return text == "CN" or text.endswith(", CN")


def offer_unfit_reason(
    adapter_id: str,
    compute_cap: Any,
    cuda_max_good: Any,
    location: Any = None,
    *,
    cpu_arch: Any = None,
    gpu_name: Any = None,
    datacenter_only: bool = False,
    hosting_type: Any = None,
) -> str | None:
    """Why an offer cannot host the model's serving recipe, or `None`.

    The rent button sends the GPU's compute capability (Vast's encoding: 7.5 is
    750) and CUDA driver from the offer it shows. A list searched with another
    model's requirements, or before the requirements had loaded, once rented a
    Quadro RTX 6000 (sm_7.5) for Unlimited-OCR 2, which needs sm_8.0: refuse it.
    With `datacenter_only`, an offer not labelled datacenter (`hosting_type`) is
    refused too: the rent re-checks what the search promised.
    """
    if datacenter_only and not is_datacenter_offer(hosting_type):
        from . import i18n  # noqa: PLC0415

        return i18n.msg(
            "vast_offer_not_datacenter", i18n.SOURCE, gpu=str(gpu_name or "GPU").strip()
        )
    arch = non_x86_cpu_arch(cpu_arch, gpu_name)
    if arch:
        from . import i18n  # noqa: PLC0415

        # Italian, the source language of HTTP details: the reverse adapter
        # renders it in the reader's language.
        return i18n.msg("vast_offer_not_x86", i18n.SOURCE, gpu=str(gpu_name or "GPU"), arch=arch)
    if mining_gpu(gpu_name):
        from . import i18n  # noqa: PLC0415

        return i18n.msg("vast_offer_mining_gpu", i18n.SOURCE, gpu=str(gpu_name).strip())
    if _hf_blocked_location(location):
        return (
            f"this GPU is in China ({location}): Hugging Face cannot be reached from there and the "
            "model's weights cannot be downloaded. Choose another offer."
        )
    if not adapter_id:
        return None
    from . import serve_recipes  # noqa: PLC0415

    recipe = serve_recipes.RECIPES.get(str(adapter_id).strip())
    if recipe is None:
        return None
    try:
        cap = float(compute_cap) / 100 if compute_cap not in (None, "") else None
        cuda = float(cuda_max_good) if cuda_max_good not in (None, "") else None
    except (TypeError, ValueError):
        return None
    need_cap = getattr(recipe, "min_compute_capability", None)
    need_cuda = getattr(recipe, "min_cuda_driver", None)
    if need_cap and cap is not None and cap + 1e-9 < float(need_cap):
        return (
            f"this GPU has compute capability {cap:.1f}, the model {adapter_id} requires at least "
            f"{float(need_cap):.1f}: it would not start. Choose another offer."
        )
    if need_cuda and cuda is not None and cuda + 1e-9 < float(need_cuda):
        return (
            f"this GPU's driver goes up to CUDA {cuda:g}, the model {adapter_id} requires at least "
            f"CUDA {float(need_cuda):g}. Choose another offer."
        )
    return None


def rent_vast_instance(
    api_key: str,
    offer_id: int,
    *,
    # Empty: the image is chosen by the model or by `cuda_max_good`.
    image: str = "",
    cuda_max_good: float | None = None,
    compute_cap: float | None = None,
    location: str | None = None,
    cpu_arch: str | None = None,
    gpu_name: str | None = None,
    hosting_type: int | None = None,
    datacenter_only: bool = False,
    adapter_id: str = "",
    disk_gb: int = 40,
    model: str = reference.HF_REPO,
    port: int = 8888,
    api_key_for_server: str = "",
    monkeyocr_ref: str = "",
    tabularium_ref: str = "",
    prepare_server: bool = False,
    prepare_training: bool = False,
    onstart_script: str = "",
) -> dict[str, Any]:
    """Rent an explicit offer. The action is separate from the search."""
    token = api_key.strip()
    if not token:
        raise ValueError("Vast.ai API key not given.")
    unfit = offer_unfit_reason(
        adapter_id,
        compute_cap,
        cuda_max_good,
        location,
        cpu_arch=cpu_arch,
        gpu_name=gpu_name,
        datacenter_only=datacenter_only,
        hosting_type=hosting_type,
    )
    if unfit:
        raise ValueError(unfit)
    if int(disk_gb) < 10:
        raise ValueError("The disk must be at least 10 GB.")
    if prepare_server and prepare_training:
        raise ValueError("preparing serving and training on the same instance is not supported")
    pinned_ref = str(monkeyocr_ref).strip()
    if prepare_server and not pinned_ref:
        raise ValueError("monkeyocr_ref required to prepare the server with a reproducible recipe")
    pinned_tabularium_ref = str(tabularium_ref).strip()
    custom_onstart = str(onstart_script or "").strip()
    if (prepare_server or prepare_training) and not pinned_tabularium_ref and not custom_onstart:
        raise ValueError(
            "tabularium_ref required to prepare the resource with a reproducible recipe"
        )
    if pinned_ref and any(ch in pinned_ref for ch in " \t\r\n;|&`$\\'"):
        raise ValueError("invalid monkeyocr_ref")
    if pinned_tabularium_ref and any(ch in pinned_tabularium_ref for ch in " \t\r\n;|&`$\\'"):
        raise ValueError("invalid tabularium_ref")
    # A model that lives in an image of its own imposes it on the instance: on Vast.ai the image
    # is chosen here, and it is the only moment it can be.
    chosen_image = image.strip()
    if not chosen_image and adapter_id:
        from . import serve_recipes

        recipe = serve_recipes.recipe_for(adapter_id)
        chosen_image = recipe.docker_image
    body: dict[str, Any] = {
        "image": chosen_image or vast_image_for(cuda_max_good),
        "disk": int(disk_gb),
        "runtype": "ssh_direct",
        # Vast documents `env` as a string of container options; the REST API did not read the
        # old dict as port mappings. Training needs no HTTP port: SSH is enough.
        "env": "-p 22:22/tcp"
        if prepare_training
        else f"-p {int(port)}:{int(port)}/http -p 22:22/tcp",
    }
    if custom_onstart:
        # The onstart is generated by the backend (provisioning script of the recipe's profile):
        # no release published on GitHub is needed.
        body["onstart"] = custom_onstart
    elif prepare_server:
        secret = api_key_for_server.strip()
        if secret:
            body["env"] += f" -e TABULARIUM_SERVER_API_KEY={shlex.quote(secret)}"
        body["onstart"] = (
            "apt-get update -qq && apt-get install -y -qq git curl && "
            "curl -fsSL https://raw.githubusercontent.com/nbadino/tabularium/"
            f"{shlex.quote(pinned_tabularium_ref)}/"
            "scripts/cloud/setup_cloud_vllm.sh | bash -s --"
            f" --port {int(port)} --model {shlex.quote(str(model))} --ref {shlex.quote(pinned_ref)}"
        )
    elif prepare_training:
        # Prepares the ms-swift environment (venv + repo + `swift`) and writes the readiness
        # marker; the training executor then synchronises the dataset and launches the script on
        # this host.
        body["onstart"] = (
            "apt-get update -qq && apt-get install -y -qq git curl && "
            "curl -fsSL https://raw.githubusercontent.com/nbadino/tabularium/"
            f"{shlex.quote(pinned_tabularium_ref)}/"
            "scripts/cloud/setup_cloud_train.sh | bash"
        )
    data = _vast_call(token, "PUT", f"/asks/{int(offer_id)}/", json_body=body, timeout=30.0)
    if isinstance(data, dict) and data.get("success") is False:
        raise RuntimeError(data.get("msg") or data.get("error") or "Vast.ai refused the rental")
    return {
        "ok": True,
        "offer_id": int(offer_id),
        "contract_id": data.get("new_contract") if isinstance(data, dict) else None,
        "instance": data,
    }


def list_vast_instances(
    api_key: str,
    *,
    owner_id: int | None = None,
    adopt: bool = False,
) -> list[dict[str, Any]]:
    """List the instances rented by the Vast.ai account.

    Only the cloud panel (`adopt=True`) records an instance that has no row yet: it
    lists the account again on every refresh, so a row it opens is closed when the
    instance disappears. A background lookup (auto-training polling and destroy,
    startup reconcile) refreshes and closes the known rows but adopts nothing: an
    instance rented outside Tabularium would otherwise stay "running" forever after
    a one-off listing (prod row 43, 2026-11-16).
    """
    api_key = api_key.strip()
    if not api_key:
        raise ValueError("Vast.ai API key not given.")

    instances, complete = _fetch_vast_inventory(api_key)
    out = []
    for inst in instances:
        item = _normalize_vast_instance(inst)
        status = item["status"]
        resource_id = item["id"]
        out.append(item)
        if resource_id is not None:
            normalized = str(status).lower()
            state = (
                "running"
                if item["is_running"]
                else (
                    "deleted"
                    if normalized in {"deleted", "destroyed", "terminated"}
                    else "stopped"
                    if normalized in {"stopped", "exited", "paused"}
                    else "running"
                )
            )
            track_cloud_resource(
                "vast",
                resource_id,
                owner_id=owner_id,
                hourly_rate=item["dph_total"],
                state=state,
                metadata={"provider_status": status},
                adopt=adopt,
            )
    if complete:
        # The account's whole inventory: an open row for an instance Vast no longer
        # lists belongs to a resource destroyed outside this process (or before a
        # restart), and stays "running" forever unless it is closed here.
        jobstore.cloud_close_missing(
            "vast",
            {str(item["id"]) for item in out if item["id"] is not None},
            reason=VANISHED_REASON,
        )
    return _with_cost("vast", out)


# vast-cli `vastai/api/instances.py` (show_instances / show_instances_v1, checked
# 2026-11-16 at 6eb4ed8): the account's instances come only from the paginated
# `GET /api/v1/instances/`, which answers `{instances, next_token, total_instances,
# label_counts}`; the response's `next_token` goes back as `after_token`. The v0
# collection (`GET /api/v0/instances/`, with or without `?owner=me`) answers 410 Gone.
VAST_LIST_ORDER = [{"col": "id", "dir": "asc"}]


class VastListingError(RuntimeError):
    """Vast.ai answered the instance listing with something that is not a listing.

    Never read as "the account has no instances": closing a job or a cost row on
    that reading would hide a GPU that keeps billing.
    """


def _vast_instances_payload(data: Any) -> tuple[list[dict[str, Any]], str | None, int | None]:
    """`(page, next_token, total_instances)` of one v1 page, or `VastListingError`."""
    if not isinstance(data, dict) or data.get("success") is False:
        raise VastListingError(f"Vast.ai instance listing failed: {str(data)[:200]}")
    items = data.get("instances")
    if not isinstance(items, list):
        raise VastListingError(
            f"Vast.ai instance listing has no `instances` list: {str(data)[:200]}"
        )
    if not all(isinstance(item, dict) for item in items):
        raise VastListingError("Vast.ai instance listing has non-object rows")
    token = data.get("next_token")
    total = data.get("total_instances")
    return items, (str(token) if token else None), (int(total) if isinstance(total, int) else None)


def _fetch_vast_instances(api_key: str, *, max_pages: int = 10) -> list[dict[str, Any]]:
    """Every instance of the account (v1 listing); raises on any provider error."""
    return _fetch_vast_inventory(api_key, max_pages=max_pages)[0]


def _fetch_vast_inventory(
    api_key: str,
    *,
    max_pages: int = 10,
) -> tuple[list[dict[str, Any]], bool]:
    """`(instances, complete)`: `complete` is False when pages were left unread or
    fewer rows came back than `total_instances` announced, so an instance missing
    from the list is not proof that it no longer exists. Any HTTP error or a body
    that is not a listing raises: there is no v0 fallback, the v0 collection is gone."""
    collected: list[dict[str, Any]] = []
    token: str | None = None
    for _ in range(max_pages):
        # vast-cli `VastClient._build_url`: non-string query values are JSON-encoded.
        params: dict[str, Any] = {"order_by": json.dumps(VAST_LIST_ORDER), "limit": 25}
        if token:
            params["after_token"] = token
        data = _vast_call(api_key, "GET", "/instances/", params=params, timeout=15.0, version="v1")
        page, token, total = _vast_instances_payload(data)
        collected.extend(page)
        if not token or not page:
            return collected, total is None or len(collected) >= total
    return collected, False


def vast_instance_record(api_key: str, instance_id: int) -> dict[str, Any] | None:
    """One instance from `GET /api/v0/instances/{id}/?owner=me` (vast-cli
    `show_instance`): its row, or None when Vast answers `instances: null` (the
    account has no such instance). Any error or other shape raises."""
    data = _vast_call(
        api_key,
        "GET",
        f"/instances/{int(instance_id)}/",
        params={"owner": "me"},
        timeout=10.0,
    )
    if not isinstance(data, dict) or "instances" not in data or data.get("success") is False:
        raise VastListingError(
            f"Vast.ai instance {instance_id}: unexpected answer {str(data)[:200]}"
        )
    inst = data["instances"]
    if isinstance(inst, list):  # older v0 answers wrapped the row in a list
        inst = inst[0] if inst else None
    if inst is not None and not isinstance(inst, dict):
        raise VastListingError(f"Vast.ai instance {instance_id}: unexpected row {str(inst)[:200]}")
    return inst


def control_vast_instance(
    api_key: str,
    instance_id: int,
    action: str,
    *,
    owner_id: int | None = None,
) -> dict[str, Any]:
    """Start ('start'), pause ('stop') or destroy ('delete') a Vast.ai instance."""
    api_key = api_key.strip()
    if not api_key:
        raise ValueError("Vast.ai API key not given.")

    headers = {"Authorization": f"Bearer {api_key}"}
    with httpx.Client(timeout=15.0) as client:
        if action == "start":
            resp = client.put(
                f"{VAST_API_BASE}/instances/{instance_id}/",
                headers=headers,
                json={"state": "running"},
            )
        elif action == "stop":
            resp = client.put(
                f"{VAST_API_BASE}/instances/{instance_id}/",
                headers=headers,
                json={"state": "stopped"},
            )
        elif action == "delete":
            resp = client.delete(f"{VAST_API_BASE}/instances/{instance_id}/", headers=headers)
        else:
            raise ValueError(f"Unsupported Vast.ai action: {action}")

        if resp.status_code not in (200, 204):
            raise RuntimeError(f"Operation failed on Vast.ai ({resp.status_code}): {resp.text}")
    track_cloud_resource("vast", instance_id, owner_id=owner_id, state=CONTROL_STATES[action])
    return {"ok": True, "action": action, "instance_id": instance_id}


# --- VAST.AI: FIRST CONFIGURATION (account, SSH key, host key) -----------------
# Everything needed to take a newly created Vast.ai account to a working SSH tunnel without
# going through the provider's web console. Endpoints verified on docs.vast.ai (api-reference):
#   GET  /users/current/          → identity and remaining credit
#   GET  /ssh/                    → public keys registered on the account
#   POST /ssh/                    → registers a key (propagated to the instances)
#   POST /instances/{id}/ssh/     → attaches the key to a single instance
#   GET  /instances/{id}/         → the instance's state, ssh_host and ssh_port

_HOSTNAME = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,253}[A-Za-z0-9])?$")


def _vast_headers(api_key: str) -> dict[str, str]:
    token = api_key.strip()
    if not token:
        raise ValueError("Vast.ai API key not given.")
    return {"Authorization": f"Bearer {token}", "Accept": "application/json"}


def _vast_call(
    api_key: str,
    method: str,
    path: str,
    *,
    json_body: dict | None = None,
    params: dict | None = None,
    timeout: float = 15.0,
    version: str = "v0",
) -> Any:
    """REST call to Vast.ai, with application errors kept apart from network ones."""
    headers = _vast_headers(api_key)
    if json_body is not None:
        headers["Content-Type"] = "application/json"
    base = VAST_API_V1 if version == "v1" else VAST_API_BASE
    try:
        # follow_redirects: Vast.ai answers 301 on routes without a trailing slash and httpx
        # does not follow it by default (see list_vast_instances).
        with httpx.Client(timeout=timeout, follow_redirects=True) as client:
            resp = client.request(
                method, f"{base}{path}", headers=headers, json=json_body, params=params
            )
    except httpx.HTTPError as exc:
        raise RuntimeError(f"Cannot reach Vast.ai: {exc}") from exc
    if resp.status_code == 401:
        raise RuntimeError(
            "Vast.ai refused the API key (401): check that you copied the whole key."
        )
    if resp.status_code == 410 or "deprecated_endpoint" in resp.text:
        raise VastDeprecatedEndpoint(
            f"Vast.ai route no longer available ({path}): {resp.text[:200]}"
        )
    if resp.status_code not in (200, 201, 204):
        raise RuntimeError(f"Vast.ai error ({resp.status_code}) on {path}: {resp.text[:300]}")
    if not resp.content:
        return {}
    try:
        return resp.json()
    except ValueError as exc:
        raise RuntimeError(f"Non-JSON response from Vast.ai on {path}") from exc


def vast_account(api_key: str) -> dict[str, Any]:
    """Account preflight: validate the key and report the remaining credit."""
    data = _vast_call(api_key, "GET", "/users/current/", timeout=10.0)
    if not isinstance(data, dict):
        raise RuntimeError("Unexpected response from Vast.ai for the current account")
    # Vast.ai exposes the balance as `credit`; `balance` stays as a historical alias and on some
    # accounts is 0 even with credit available.
    balance = 0.0
    for field in ("credit", "balance"):
        try:
            value = float(data.get(field))
        except (TypeError, ValueError):
            continue
        if value:
            balance = value
            break
    return {
        "id": data.get("id"),
        "email": data.get("email"),
        "balance": balance,
        # We do not enforce the minimum credit: it is the UI that points out that below ~$1 the
        # provider will refuse the rental.
        "balance_ok": balance > 0.0,
    }


# --- Dedicated SSH key ---------------------------------------------------------


def ssh_key_dir() -> Path:
    return config.ROOT_DIR / "ssh"


def ssh_key_path() -> Path:
    """Key dedicated to the cloud: never the user's personal key."""
    return ssh_key_dir() / "tabularium_vast_ed25519"


def _normalized_pubkey(value: str) -> str:
    """Compare keys on type+material, ignoring the trailing comment."""
    parts = str(value or "").strip().split()
    if len(parts) < 2:
        return ""
    return f"{parts[0]} {parts[1]}"


def _run(cmd: list[str], *, timeout: float = 20.0) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except FileNotFoundError as exc:
        raise RuntimeError(f"Command not available on this system: {cmd[0]}") from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"Timeout eseguendo {cmd[0]}") from exc


def local_ssh_key(*, create: bool = False) -> dict[str, Any]:
    """State (and creation if needed) of the local key pair.

    The private key stays on the user's disk and never leaves the backend: we expose only the
    public key and the fingerprint.
    """
    key_path = ssh_key_path()
    pub_path = key_path.with_suffix(".pub")
    if not pub_path.exists() and create:
        key_dir = ssh_key_dir()
        key_dir.mkdir(parents=True, exist_ok=True)
        try:
            key_dir.chmod(0o700)
        except OSError:
            pass
        # An orphan key (private without public or vice versa) would block ssh-keygen: the pair
        # is regenerated from scratch.
        for stale in (key_path, pub_path):
            if stale.exists():
                stale.unlink()
        res = _run(
            [
                "ssh-keygen",
                "-t",
                "ed25519",
                "-N",
                "",
                "-q",
                "-C",
                "tabularium-vast",
                "-f",
                str(key_path),
            ],
            timeout=30.0,
        )
        if res.returncode != 0 or not pub_path.exists():
            raise RuntimeError(f"SSH key generation failed: {(res.stderr or res.stdout).strip()}")
        try:
            key_path.chmod(0o600)
        except OSError:
            pass
    if not pub_path.exists():
        return {
            "exists": False,
            "key_path": str(key_path),
            "public_key": "",
            "fingerprint": "",
            "key_type": "",
        }
    public_key = pub_path.read_text(encoding="utf-8").strip()
    fp = _run(["ssh-keygen", "-lf", str(pub_path)], timeout=10.0)
    # `ssh-keygen -l` prints "256 SHA256:… comment (ED25519)": clients need the fingerprint, not
    # the whole line.
    raw = fp.stdout.strip() if fp.returncode == 0 else ""
    parts = raw.split()
    fingerprint = next((token for token in parts if token.startswith("SHA256:")), "")
    key_type = parts[-1].strip("()") if parts else ""
    return {
        "exists": True,
        "key_path": str(key_path),
        "public_key": public_key,
        "fingerprint": fingerprint,
        "key_type": key_type,
    }


def list_vast_ssh_keys(api_key: str) -> list[dict[str, Any]]:
    """Public keys already registered on the account."""
    data = _vast_call(api_key, "GET", "/ssh/", timeout=10.0)
    if isinstance(data, dict):
        items = data.get("ssh_keys") or data.get("results") or []
    else:
        items = data or []
    out = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        raw = item.get("public_key") or item.get("ssh_key") or item.get("key") or ""
        out.append({"id": item.get("id"), "public_key": str(raw).strip()})
    return out


def ensure_vast_ssh_key(api_key: str) -> dict[str, Any]:
    """Generate the local key (when missing) and register it on the Vast.ai account.

    Idempotent: if the same public key is already on the account, a second one is not created.
    It is the step that removes the trip to the provider's web console.
    """
    key = local_ssh_key(create=True)
    public_key = key["public_key"]
    normalized = _normalized_pubkey(public_key)
    if not normalized:
        raise RuntimeError("Invalid local public key")
    existing = list_vast_ssh_keys(api_key)
    already = any(_normalized_pubkey(item["public_key"]) == normalized for item in existing)
    if not already:
        _vast_call(api_key, "POST", "/ssh/", json_body={"ssh_key": public_key}, timeout=20.0)
    return {
        "key_path": key["key_path"],
        "public_key": public_key,
        "fingerprint": key["fingerprint"],
        "already_registered": already,
        "registered": True,
        "account_keys": len(existing) + (0 if already else 1),
    }


def attach_vast_ssh_key(api_key: str, instance_id: int) -> dict[str, Any]:
    """Attach the local key to an instance already running.

    It serves for instances created before the key was registered: new ones receive it
    automatically from the account.
    """
    key = local_ssh_key(create=True)
    _vast_call(
        api_key,
        "POST",
        f"/instances/{int(instance_id)}/ssh/",
        json_body={"ssh_key": key["public_key"]},
        timeout=20.0,
    )
    return {"ok": True, "instance_id": int(instance_id), "fingerprint": key["fingerprint"]}


# --- Instance state and host key -------------------------------------------------


def _coerce_port(value: Any) -> int | None:
    """Valid port or `None`: Vast.ai publishes numbers as strings too."""
    try:
        port = int(value) if value else None
    except (TypeError, ValueError):
        return None
    return port if port is not None and 0 < port < 65536 else None


def _mapped_ssh_port(raw_ports: Any) -> int | None:
    """Host port mapped to the container's 22, in the CLI's `ports` shape."""
    if not isinstance(raw_ports, dict):
        return None
    mapping = raw_ports.get("22/tcp") or raw_ports.get("22")
    if isinstance(mapping, list):
        mapping = mapping[0] if mapping else None
    if isinstance(mapping, dict):
        return _coerce_port(mapping.get("HostPort") or mapping.get("host_port"))
    return _coerce_port(mapping)


def _clean_host(value: Any) -> str | None:
    """Non-empty host or `None`: Vast.ai fills missing fields with `null`."""
    host = str(value).strip() if value else ""
    return host or None


def vast_ssh_endpoints(inst: dict[str, Any]) -> dict[str, tuple[str | None, int | None]]:
    """The two ways to the instance, kept apart.

    * `direct`: `public_ipaddr` + `ports['22/tcp'][0]['HostPort']`, the console's "Direct SSH
      Connect" line — it talks to the host's machine.
    * `proxy`: `ssh_host` + `ssh_port`, the `ssh*.vast.ai` forwarders.

    They are two different destinations and cannot be combined: crossing one's host with the
    other's port produces an endpoint that does not exist.
    """
    return {
        "direct": (
            _clean_host(inst.get("public_ipaddr")),
            _mapped_ssh_port(inst.get("ports") or {}),
        ),
        "proxy": (_clean_host(inst.get("ssh_host")), _coerce_port(inst.get("ssh_port"))),
    }


def _vast_ssh_endpoint(inst: dict[str, Any]) -> tuple[str | None, int | None]:
    """Preferred SSH endpoint of the instance: direct first, then the proxy.

    The order is that of `vastai ssh-url --direct`, and it is not a cosmetic detail: the
    `ssh*.vast.ai` forwarders accept only the keys propagated from the account, and on an
    instance already running they can refuse ours (`Permission denied (publickey)`) while the
    direct port of the same instance answers. When Vast.ai does not publish `public_ipaddr` — it
    happens, and then not even the official CLI can build the direct URL — the proxy is left,
    and the host must be given by hand from the UI.
    """
    endpoints = vast_ssh_endpoints(inst)
    for kind in ("direct", "proxy"):
        host, port = endpoints[kind]
        if host and port:
            return host, port
    # No complete pair: we report what there is of the way that at least has a host, never a
    # hybrid. `ssh_ready` will stay false and the wizard will keep waiting, which is the correct
    # behaviour.
    direct, proxy = endpoints["direct"], endpoints["proxy"]
    return (direct[0] or proxy[0]), (direct[1] if direct[0] else proxy[1])


def vast_instance_at(api_key: str, host: str | None, port: int | None) -> int | None:
    """The account's instance reachable at SSH `host:port`, by either of its two
    endpoints (`vast_ssh_endpoints`), or None when none matches."""
    host = _clean_host(host)
    port = _coerce_port(port)
    if not host or not port:
        return None
    for inst in _fetch_vast_instances(api_key):
        if (host, port) in vast_ssh_endpoints(inst).values() and inst.get("id") is not None:
            return int(inst["id"])
    return None


def _normalize_vast_instance(inst: dict[str, Any]) -> dict[str, Any]:
    is_running = str(inst.get("actual_status") or "").lower() == "running"
    endpoints = vast_ssh_endpoints(inst)
    ssh_host, ssh_port = _vast_ssh_endpoint(inst)
    direct_host, direct_port = endpoints["direct"]
    proxy_host, proxy_port = endpoints["proxy"]
    item = {
        "id": inst.get("id"),
        "status": inst.get("actual_status") or inst.get("status_msg") or "unknown",
        "actual_status": str(inst.get("actual_status") or "").lower() or None,
        "status_message": str(inst.get("status_msg") or "")[-2000:],
        "machine_id": inst.get("machine_id"),
        "gpu_name": inst.get("gpu_name"),
        "num_gpus": inst.get("num_gpus", 1),
        "dph_total": inst.get("dph_total"),
        "ssh_host": ssh_host,
        "ssh_port": ssh_port,
        # Both ways stay visible to the UI: when `public_ipaddr` is missing the direct port is
        # there anyway, and it prefills the override in which the user pastes the IP read from
        # the provider's console.
        "ssh_direct_host": direct_host,
        "ssh_direct_port": direct_port,
        "ssh_proxy_host": proxy_host,
        "ssh_proxy_port": proxy_port,
        "ssh_via": "direct"
        if (ssh_host and ssh_host == direct_host and ssh_port == direct_port)
        else (
            "proxy"
            if (ssh_host and ssh_host == proxy_host and ssh_port == proxy_port)
            else "unknown"
        ),
        "is_running": is_running,
        "label": inst.get("label") or f"{inst.get('num_gpus', 1)}x {inst.get('gpu_name', 'GPU')}",
        "ports": inst.get("ports", {}),
    }
    # Only what Vast reports as an error: the time limits need the history of the status.
    item["start_failed"] = vast_provisioning_failure(item) is not None
    return item


def observe_vast_instance(
    api_key: str,
    instance_id: int,
    *,
    owner_id: int | None = None,
) -> dict[str, Any] | None:
    """One instance, normalised and recorded in its `cloud_resource` row (rate and
    heartbeat), or None when Vast says the account has no such instance. Provider
    errors raise: they never mean "gone"."""
    try:
        inst = vast_instance_record(api_key, int(instance_id))
    except VastDeprecatedEndpoint:
        # If the detail disappears from v0 too, the instance is found in the v1 list: the
        # wizard's polling must not stop for that.
        inventory, complete = _fetch_vast_inventory(api_key)
        inst = next((item for item in inventory if str(item.get("id")) == str(instance_id)), None)
        if inst is None and not complete:
            raise
    if inst is None:
        return None
    item = _normalize_vast_instance(inst)
    if item["id"] is None:
        item["id"] = int(instance_id)
    # `ssh_ready` tells "instance on" from "instance reachable": Vast publishes host and port
    # only when the container really has the forwarding.
    item["ssh_ready"] = bool(item["is_running"] and item["ssh_host"] and item["ssh_port"])
    normalized = str(item["status"]).lower()
    state = (
        "running"
        if item["is_running"]
        else (
            "deleted"
            if normalized in {"deleted", "destroyed", "terminated"}
            else "stopped"
            if normalized in {"stopped", "exited", "paused"}
            else "running"
        )
    )
    track_cloud_resource(
        "vast",
        item["id"],
        owner_id=owner_id,
        hourly_rate=item["dph_total"],
        state=state,
        metadata={"provider_status": item["status"]},
    )
    estimate = cloud_resource_cost("vast", item["id"])
    if estimate is not None:
        item["cost_estimate"] = estimate
    return item


def get_vast_instance(
    api_key: str, instance_id: int, *, owner_id: int | None = None
) -> dict[str, Any]:
    """Detail of a single instance: it is what the wizard polls."""
    item = observe_vast_instance(api_key, instance_id, owner_id=owner_id)
    if item is None:
        # Vast lists no such instance: report it, and record no "running" row for it.
        item = _normalize_vast_instance({"id": int(instance_id), "actual_status": "not_found"})
        item["ssh_ready"] = False
    return item


def _host_key_from_handshake(host: str, port: int) -> list[str]:
    """known_hosts lines for `host:port` recorded by an ssh handshake into a
    scratch file (`StrictHostKeyChecking=accept-new`); empty when it fails."""
    import tempfile  # noqa: PLC0415

    with tempfile.TemporaryDirectory(prefix="tabularium-hostkey-") as tmp:
        scratch = Path(tmp) / "known_hosts"
        scratch.touch()
        _run(
            [
                "ssh",
                "-F",
                "/dev/null",
                "-p",
                str(port),
                "-o",
                "BatchMode=yes",
                "-o",
                "StrictHostKeyChecking=accept-new",
                "-o",
                f"UserKnownHostsFile={scratch}",
                "-o",
                "PreferredAuthentications=none",
                "-o",
                "ConnectTimeout=15",
                "-o",
                "LogLevel=ERROR",
                f"root@{host}",
                "true",
            ],
            timeout=30.0,
        )
        return [
            line
            for line in scratch.read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.startswith("#")
        ]


def pin_ssh_host_key(host: str, port: int) -> dict[str, Any]:
    """Record the instance's host key in the dedicated known_hosts.

    Explicit trust-on-first-use: the alternative is not "more security" but
    `StrictHostKeyChecking=no`, which would accept *any* host at every reconnection. Here the
    key is pinned once and every later change makes the tunnel fail, which is the intended
    behaviour.
    """
    host = str(host or "").strip()
    port = int(port)
    if not _HOSTNAME.fullmatch(host):
        raise ValueError("Invalid SSH host.")
    if not (0 < port < 65536):
        raise ValueError("Invalid SSH port.")
    known_hosts = Path(config.SSH_KNOWN_HOSTS)
    known_hosts.parent.mkdir(parents=True, exist_ok=True)
    known_hosts.touch(exist_ok=True)
    try:
        known_hosts.chmod(0o600)
    except OSError:
        pass
    scan = _run(["ssh-keyscan", "-T", "10", "-p", str(port), host], timeout=25.0)
    lines = [line for line in scan.stdout.splitlines() if line.strip() and not line.startswith("#")]
    if not lines:
        # Some Vast hosts close the connection on `ssh-keyscan` ("Connection closed
        # by remote host") while a real ssh client gets through: take the key from
        # a real handshake instead. Same trust on first use; authentication is not
        # attempted (`PreferredAuthentications=none`), only the host key is kept.
        lines = _host_key_from_handshake(host, port)
    if not lines:
        raise RuntimeError(
            f"Host key not obtainable from {host}:{port} — the instance may not have started SSH "
            f"yet. {(scan.stderr or '').strip()[:200]}"
        )
    # Remove any earlier keys of the same host:port (instance recreated on the same endpoint)
    # before writing the current one.
    _run(["ssh-keygen", "-R", f"[{host}]:{port}", "-f", str(known_hosts)], timeout=15.0)
    stale_backup = known_hosts.with_name(known_hosts.name + ".old")
    if stale_backup.exists():
        stale_backup.unlink()
    with known_hosts.open("a", encoding="utf-8") as handle:
        for line in lines:
            handle.write(line.rstrip("\n") + "\n")
    key_types = sorted({parts[1] for parts in (line.split() for line in lines) if len(parts) >= 3})
    return {
        "ok": True,
        "host": host,
        "port": port,
        "known_hosts": str(known_hosts),
        "key_types": key_types,
        "entries": len(lines),
    }


# --- VAST.AI: provisioning the server over SSH ---------------------------------
# Alternative to the `onstart` hook: instead of having the instance download our script from
# GitHub (which would force a pushed commit before every rental), we deliver it on SSH's
# standard input from the local checkout. Advantages: no dependency on the public repo, and the
# script that runs is exactly the one the user has in front of them. The pin stays explicit for
# the official MonkeyOCRv2 runner, which is third-party code.

MONKEYOCR_REPO = "Yuliang-Liu/MonkeyOCRv2"
SETUP_SCRIPT = "scripts/cloud/setup_cloud_vllm.sh"
REMOTE_SETUP_PATH = "/root/tabularium_setup_cloud_vllm.sh"
REMOTE_LOG_PATH = "/var/log/tabularium_setup.log"
IDLE_STOP_SCRIPT = "scripts/cloud/idle_stop.py"
REMOTE_IDLE_STOP_PATH = "/root/tabularium_idle_stop.py"
IDLE_STOP_MAX_MINUTES = 24 * 60
# Line that `setup_cloud_vllm.sh` writes at the top: ">> Official recipe: <adapter> · vLLM …".
_RECIPE_MARKER = ">> Official recipe:"

_SSH_USER = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")
_REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$")
_MODEL = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$")


def resolve_monkeyocr_ref(*, repo: str = MONKEYOCR_REPO) -> dict[str, Any]:
    """Resolve a pinnable ref of the official runner (most recent tag or HEAD).

    It spares the user from typing a SHA: the value stays explicit and is recorded in the
    recipe, so reproducibility is not lost — only who looks it up changes.
    """
    base = f"https://api.github.com/repos/{repo}"
    headers = {"Accept": "application/vnd.github+json"}
    try:
        with httpx.Client(timeout=10.0, follow_redirects=True) as client:
            tags = client.get(f"{base}/tags", headers=headers, params={"per_page": 1})
            if tags.status_code == 200:
                items = tags.json()
                if isinstance(items, list) and items:
                    tag = items[0]
                    return {
                        "ref": str(tag.get("name") or "").strip(),
                        "sha": str((tag.get("commit") or {}).get("sha") or "")[:40],
                        "kind": "tag",
                        "repo": repo,
                    }
            head = client.get(f"{base}/commits/HEAD", headers=headers)
            if head.status_code != 200:
                raise RuntimeError(f"GitHub answered {head.status_code} for {repo}")
            sha = str((head.json() or {}).get("sha") or "").strip()
    except httpx.HTTPError as exc:
        raise RuntimeError(f"Cannot resolve the ref of {repo}: {exc}") from exc
    if not sha:
        raise RuntimeError(f"No commit found for {repo}")
    return {"ref": sha, "sha": sha, "kind": "commit", "repo": repo}


def _ssh_base_args(host: str, port: int, user: str) -> list[str]:
    """Common SSH arguments, with the same host key verification as the tunnel."""
    host = str(host or "").strip()
    user = str(user or "root").strip() or "root"
    port = int(port)
    if not _HOSTNAME.fullmatch(host):
        raise ValueError("Invalid SSH host.")
    if not _SSH_USER.fullmatch(user):
        raise ValueError("Invalid SSH user.")
    if not (0 < port < 65536):
        raise ValueError("Invalid SSH port.")
    args = [
        "ssh",
        "-F",
        "/dev/null",
        "-p",
        str(port),
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        _known_hosts_option(),
        "-o",
        "ConnectTimeout=15",
        "-o",
        "BatchMode=yes",
    ]
    key = ssh_key_path()
    if key.exists():
        args.extend(["-i", str(key), "-o", "IdentitiesOnly=yes"])
    args.append(f"{user}@{host}")
    return args


class VastSshError(RuntimeError):
    """SSH failure with a recognised cause, not a generic error.

    It tells "the key was refused" from "provisioning went wrong": without it, the only way to
    find out which of the two it was meant renting another instance and trying again.
    """

    def __init__(self, message: str, *, reason: str, detail: str = "") -> None:
        super().__init__(message)
        self.reason = reason
        self.detail = detail


# Markers looked for in `ssh`'s stderr. The exit code is not enough: 255 stands for "key
# refused", "host unreachable" and "host key changed", which ask three completely different
# actions of the user.
_SSH_FAILURE_MARKERS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "hostkey",
        (
            "host key verification failed",
            "remote host identification has changed",
            "no matching host key",
        ),
    ),
    (
        "auth",
        (
            "permission denied",
            "no supported authentication",
            "too many authentication failures",
            "authentication failed",
        ),
    ),
    ("refused", ("connection refused", "connection closed", "connection reset")),
    ("timeout", ("connection timed out", "operation timed out", "timed out")),
    ("dns", ("could not resolve hostname", "name or service not known", "nodename nor servname")),
)

# Causes worth retrying: Vast.ai propagates the key to a container already running with a few
# seconds' delay, and sshd may not be up yet.
_SSH_RETRYABLE = frozenset({"auth", "refused", "timeout"})


def _classify_ssh_failure(returncode: int, stderr: str) -> tuple[str, str]:
    """Translate `ssh`'s exit into a named cause + the relevant line."""
    text = (stderr or "").strip()
    lowered = text.lower()
    for reason, markers in _SSH_FAILURE_MARKERS:
        if any(marker in lowered for marker in markers):
            hit = next(
                (
                    line.strip()
                    for line in text.splitlines()
                    if any(m in line.lower() for m in markers)
                ),
                text,
            )
            return reason, hit
    last_line = text.splitlines()[-1].strip() if text else ""
    return ("unknown" if returncode else "ok"), last_line


# User-facing texts of the SSH causes. They are also keys of the backend's i18n catalog
# (`services/i18n.py`): the reverse adapter recognises the Italian and translates it into the
# language of the request, so the two copies must stay identical character by character.
_SSH_FAILURE_TEMPLATES: dict[str, str] = {
    "auth": (
        "L'istanza {host}:{port} ha rifiutato la chiave SSH di Tabularium. Se questo è un "
        "forwarder ssh*.vast.ai, prova l'indirizzo diretto: nella console Vast.ai è la riga "
        "«Direct SSH Connect». ({detail})"
    ),
    "hostkey": (
        "La host key di {host}:{port} non corrisponde a quella registrata: l'istanza è stata "
        "ricreata sullo stesso endpoint oppure l'host è cambiato. ({detail})"
    ),
    "dns": "Host SSH {host} non risolvibile: controlla l'indirizzo. ({detail})",
    "unreachable": (
        "Nessuna risposta SSH da {host}:{port}: l'istanza potrebbe non aver ancora avviato "
        "sshd, oppure la porta non è raggiungibile. ({detail})"
    ),
    "unknown": "SSH verso {host}:{port} è uscito con un errore non riconosciuto. ({detail})",
}


def _ssh_failure_message(reason: str, host: str, port: int, detail: str) -> str:
    """Message the user reads: it says what happened and what they can do."""
    template = _SSH_FAILURE_TEMPLATES.get(reason, _SSH_FAILURE_TEMPLATES["unknown"])
    return template.format(host=host, port=port, detail=(detail or "").strip()[:200])


def check_ssh_access(
    host: str,
    port: int,
    *,
    user: str = "root",
    attempts: int = 3,
    delay: float = 2.0,
) -> dict[str, Any]:
    """Open a bare SSH connection and classify it, without touching the instance.

    The remote command is `true`: no side effects, the only thing measured is whether
    authentication passes. It is the preflight that makes readable a failure that otherwise
    reaches the UI as a 502 indistinguishable from a provisioning error.
    """
    cmd = _ssh_base_args(host, port, user) + ["true"]
    # Cap on the attempts: the number also comes from the route, and an HTTP request must not be
    # able to hang on a series of waits.
    attempts = max(1, min(5, int(attempts)))
    reason, detail = "unknown", ""
    for attempt in range(attempts):
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30, check=False)
        except FileNotFoundError as exc:
            raise RuntimeError("ssh command not available on this system") from exc
        except subprocess.TimeoutExpired:
            reason, detail = "timeout", "ssh did not answer within 30 s"
        else:
            if proc.returncode == 0:
                return {
                    "ok": True,
                    "reason": "ok",
                    "detail": "",
                    "host": host,
                    "port": int(port),
                    "user": user,
                    "attempts": attempt + 1,
                }
            reason, detail = _classify_ssh_failure(proc.returncode, proc.stderr)
        if reason not in _SSH_RETRYABLE or attempt + 1 >= attempts:
            break
        time.sleep(delay)
    return {
        "ok": False,
        "reason": reason,
        "detail": detail[:400],
        "message": _ssh_failure_message(reason, host, int(port), detail),
        "host": host,
        "port": int(port),
        "user": user,
    }


def ensure_ssh_access(
    host: str, port: int, *, user: str = "root", attempts: int = 3
) -> dict[str, Any]:
    """`check_ssh_access` that raises: used before delivering the script."""
    access = check_ssh_access(host, port, user=user, attempts=attempts)
    if not access["ok"]:
        raise VastSshError(access["message"], reason=access["reason"], detail=access["detail"])
    return access


# `curl -f`: the server answered, with a status of 400 or more.
CURL_HTTP_ERROR = 22


def _validate_api_key_line(api_key: str) -> str:
    """Reject control characters that could inject lines into `curl -K -` or shell env."""
    if any(ch in api_key for ch in ("\r", "\n", "\x00")):
        raise ValueError("Invalid API key: control characters are not allowed.")
    return api_key


def probe_vast_server(
    host: str, port: int, *, user: str = "root", remote_port: int = 8888, api_key: str = ""
) -> dict[str, Any]:
    """Non-destructive remote check: does a server hold the port, and with which model.

    A server that answers with an HTTP error (another API key, weights still loading) is
    there too, with `model` empty: the setup has to replace it to take its port.
    """
    remote_port = int(remote_port)
    _validate_api_key_line(api_key)
    # The key travels on stdin (`curl -K -`): an argument would show in the host's `ps`.
    escaped = api_key.replace("\\", "\\\\").replace('"', '\\"')
    curl_config = f'header = "Authorization: Bearer {escaped}"\n' if api_key else ""
    cmd = _ssh_base_args(host, port, user) + [
        f"curl -K - -fsS --max-time 4 http://127.0.0.1:{remote_port}/v1/models"
    ]
    try:
        proc = subprocess.run(
            cmd, input=curl_config, capture_output=True, text=True, timeout=20, check=False
        )
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return {"ready": False, "model": ""}
    if proc.returncode == CURL_HTTP_ERROR:
        return {"ready": True, "model": ""}
    if proc.returncode != 0:
        return {"ready": False, "model": ""}
    try:
        data = json.loads(proc.stdout)
        entries = data.get("data") if isinstance(data, dict) else None
        model = str((entries or [{}])[0].get("id") or "") if isinstance(entries, list) else ""
    except (TypeError, ValueError, AttributeError):
        return {"ready": False, "model": ""}
    return {"ready": bool(model), "model": model}


def probe_vast_configuration_signature(
    host: str,
    port: int,
    *,
    user: str = "root",
    model_dir: str,
) -> str:
    """Read the active serving-recipe signature without exposing credentials."""
    manifest_path = str(Path(model_dir).parent / "cloud-manifest.json")
    cmd = _ssh_base_args(host, port, user) + [f"cat -- {shlex.quote(manifest_path)}"]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=20, check=False)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return ""
    if proc.returncode != 0:
        return ""
    try:
        payload = json.loads(proc.stdout)
    except (TypeError, ValueError):
        return ""
    return str(payload.get("configuration_signature") or "") if isinstance(payload, dict) else ""


def probe_vast_native_gateway(
    host: str,
    port: int,
    *,
    user: str = "root",
    remote_port: int,
) -> bool:
    """Check an optional model-owned gateway without exposing its port publicly."""
    cmd = _ssh_base_args(host, port, user) + [
        f"curl -fsS --max-time 4 http://127.0.0.1:{int(remote_port)}/health"
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=12, check=False)
        payload = json.loads(proc.stdout) if proc.returncode == 0 else {}
    except (FileNotFoundError, subprocess.TimeoutExpired, ValueError):
        return False
    return isinstance(payload, dict) and payload.get("status") == "ready"


REMOTE_MODEL_ROOT = "/root/models"


def _recipe_venv_dir(recipe) -> str:
    """Share an environment when the pinned framework and extras are identical.

    vLLM itself (plus torch/transformers) is the bulk of each environment.
    PaddleOCR-VL, dots.mocr, and Qwen3-VL all use the same vLLM 0.28 runtime
    without Python extras, so installing it three times wastes roughly 20 GB
    on a cloud container. Model-specific plugins or pins get an isolated env.
    """
    if recipe.runtime == "vllm":
        signature = json.dumps(
            [recipe.vllm_version, recipe.transformers_version, list(recipe.pip_extra)],
            separators=(",", ":"),
        )
        name = f"vllm-{recipe.vllm_version or 'default'}"
        if recipe.transformers_version or recipe.pip_extra:
            name += "-" + hashlib.sha256(signature.encode("utf-8")).hexdigest()[:8]
        return f"{REMOTE_ENV_ROOT}/{name}"
    return f"{REMOTE_ENV_ROOT}/{recipe.adapter_id}"


# One environment per model: the recipes pin different versions of vLLM (0.12 for DeepSeek, 0.19
# for GLM, 0.21 for MinerU…), incompatible in the same site-packages. Keeping them apart, the
# same instance hosts them all and changing model does not start over: weights and environment
# stay on disk.
REMOTE_ENV_ROOT = "/root/tabularium/envs"


def build_provision_recipe(
    adapter_id: str,
    *,
    model: str = "",
    remote_port: int = 8888,
    server_api_key: str = "",
    model_dir: str = "",
    lora_path: str = "",
    lora_name: str = "",
    served_model_name: str | None = None,
) -> dict[str, Any]:
    """Translate the model's official recipe into instructions for the instance.

    The knowledge stays in `serve_recipes.py` — vLLM version, extra dependencies and the flags
    that determine accuracy — and the remote script merely runs them. So a recipe is fixed here,
    with tests, not in bash.
    """
    from . import serve_recipes
    from .model_adapters import get_adapter

    recipe = serve_recipes.recipe_for(adapter_id)
    if recipe.local_only:
        raise ValueError(
            f"'{adapter_id}' is served only on this machine: its weights are installed from a "
            "local folder and a rented GPU cannot download them"
        )
    from . import model_settings

    settings_payload = model_settings.get_settings(adapter_id)
    user_settings = settings_payload["overrides"]
    hf_repo = str(model or "").strip() or recipe.hf_repo
    if not _MODEL.fullmatch(hf_repo):
        raise ValueError("Invalid model name.")
    effective_model_dir = model_dir.strip() or f"{REMOTE_MODEL_ROOT}/{hf_repo.rsplit('/', 1)[-1]}"
    workflow = user_settings.get("workflow") or {}
    draft_hf_repo = ""
    draft_model_dir = ""
    adapter = get_adapter(adapter_id)
    if adapter_id == "monkeyocrv2-parsing" and workflow.get("dflash_enabled", True):
        if hf_repo != recipe.hf_repo:
            raise ValueError(
                "DFlash is compatible only with MonkeyOCRv2-B-Parsing; turn it off in Settings for a different checkpoint."
            )
        if lora_path.strip():
            raise ValueError(
                "DFlash is not enabled for a LoRA checkpoint; turn it off in Settings for this run."
            )
        if model_dir.strip():
            raise ValueError(
                "DFlash requires the base checkpoint the recipe downloads; turn it off in Settings if you give a weights path."
            )
        draft_hf_repo = adapter.capabilities.draft_hf_repo
        draft_model_dir = effective_model_dir.rstrip("/") + "-DFlash"
    budget = serve_recipes.resource_budget(recipe)
    if draft_hf_repo:
        # The official draft is 168 MB; the extra GB covers metadata/cache and keeps the
        # preflight conservative while the download is extracted.
        budget["min_free_disk_gb"] += 1
    native_gateway = (
        config.REPO_DIR
        / "scripts"
        / "cloud"
        / {
            "teleocr": "teleocr_native_gateway.py",
            "glm-ocr": "glmocr_native_gateway.py",
            "mineru2.5": "mineru_native_gateway.py",
            # Indra's gateway is the server itself, on the recipe's port: no sidecar port.
            "indra-ocr": "indra_native_gateway.py",
        }.get(adapter_id, "__no_native_gateway__.py")
    )
    native_gateway_b64 = (
        base64.b64encode(native_gateway.read_bytes()).decode("ascii")
        if adapter_id in {"teleocr", "glm-ocr", "mineru2.5", "indra-ocr"}
        and native_gateway.is_file()
        else ""
    )
    argv = serve_recipes.serve_argv(
        recipe,
        model_path=effective_model_dir,
        port=int(remote_port),
        api_key=server_api_key,
        lora_path=lora_path,
        lora_name=lora_name,
        served_model_name=served_model_name,
        draft_model_path=draft_model_dir,
        settings=user_settings,
    )
    signature_argv = [
        "--api-key=<configured>" if value.startswith("--api-key=") else value for value in argv
    ]
    config_signature = hashlib.sha256(
        json.dumps(
            {
                "adapter_id": recipe.adapter_id,
                "runtime": recipe.runtime,
                "hf_repo": hf_repo,
                "model_dir": effective_model_dir,
                "vllm_version": recipe.vllm_version,
                "transformers_version": recipe.transformers_version,
                "pip_extra": list(recipe.pip_extra),
                "serve_env": dict(recipe.serve_env),
                "argv": signature_argv,
                "api_key_sha256": hashlib.sha256(
                    str(server_api_key or "").encode("utf-8")
                ).hexdigest(),
                "native_settings": settings_payload["effective"]
                if adapter_id in {"teleocr", "mineru2.5"}
                else {},
            },
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
    ).hexdigest()
    return {
        "adapter_id": recipe.adapter_id,
        "runtime": recipe.runtime,
        "hf_repo": hf_repo,
        # The checkpoint's pinned revision, when the model declares one and the user
        # did not pick another repo (Indra OCR: the tag its package is tested with).
        "hf_revision": (adapter.capabilities.hf_revision or "")
        if hf_repo == recipe.hf_repo
        else "",
        "model_dir": effective_model_dir,
        "vllm_version": recipe.vllm_version,
        "transformers_version": recipe.transformers_version,
        # With the dedicated image vLLM is already installed: replacing it with a pip wheel
        # would erase the very architecture it was chosen for.
        "install_vllm": recipe.installs_vllm,
        "venv_dir": _recipe_venv_dir(recipe),
        "docker_image": recipe.docker_image,
        "native_gateway_b64": native_gateway_b64,
        "native_remote_port": recipe.native_remote_port,
        # The TeleOCR gateway constructs the vendor's AsyncLLM directly, so it
        # consumes the same effective per-model settings as the UI instead of
        # trying to mirror them in an unrelated `vllm serve` process.
        "settings": settings_payload["effective"] if adapter_id in {"teleocr", "mineru2.5"} else {},
        "serving_overrides": settings_payload["overrides"].get("serving", {}),
        "pip_extra": list(recipe.pip_extra),
        "serve_env": dict(recipe.serve_env),
        "python_version": recipe.python_version,
        **budget,
        "needs_monkeyocr_repo": recipe.runtime == "monkeyocr",
        "draft_hf_repo": draft_hf_repo,
        "draft_model_dir": draft_model_dir,
        "configuration_signature": config_signature,
        "argv": argv,
        "served_model_name": served_model_name or recipe.served_model_name,
    }


def provision_vast_server(
    host: str,
    port: int,
    *,
    user: str = "root",
    model: str = "",
    adapter_id: str = "monkeyocrv2-parsing",
    remote_port: int = 8888,
    monkeyocr_ref: str,
    server_api_key: str = "",
    gpu_mem: str = "0.90",
    model_dir: str = "",
    lora_path: str = "",
    lora_name: str = "",
    served_model_name: str | None = None,
) -> dict[str, Any]:
    """Copy the setup script to the instance and start it in the background.

    The remote command returns at once: setup lasts minutes (the model's weights) and is
    followed through `provision_log`. The server's API key travels as an environment variable,
    not as an argument, so it does not end up in `ps`.
    """
    ref = str(monkeyocr_ref or "").strip()
    # Build the recipe first: a server already active is reused only if it exposes the very
    # model requested; changing model means restarting the remote process, without reinstalling
    # the environment needlessly.
    recipe = build_provision_recipe(
        adapter_id,
        model=model,
        remote_port=remote_port,
        server_api_key=server_api_key,
        model_dir=model_dir,
        lora_path=lora_path,
        lora_name=lora_name,
        served_model_name=served_model_name,
    )
    if recipe["runtime"] == "monkeyocr" and not _REF.fullmatch(ref):
        raise ValueError(
            "monkeyocr_ref required for the MonkeyOCRv2 recipe, without metacharacters (commit SHA or tag)."
        )
    if recipe["runtime"] != "monkeyocr" and ref and not _REF.fullmatch(ref):
        raise ValueError("invalid monkeyocr_ref.")
    # Preflight before anything else: `probe_vast_server` swallows every error to answer "not
    # ready", so a refused key would get this far disguised as an instance to prepare. The
    # repeated attempts are here because this is where authentication is measured: after `attach
    # ssh`, Vast.ai takes a few seconds to propagate the key to a container already running.
    secret = _validate_api_key_line(str(server_api_key or "").strip())
    ensure_ssh_access(host, port, user=user)
    if adapter_id in {"teleocr", "mineru2.5"}:
        native_ready = probe_vast_native_gateway(
            host, port, user=user, remote_port=int(recipe["native_remote_port"])
        )
        legacy_server = probe_vast_server(
            host, port, user=user, remote_port=remote_port, api_key=secret
        )
        existing = (
            {"ready": True, "model": recipe["served_model_name"]} if native_ready else legacy_server
        )
    else:
        existing = probe_vast_server(host, port, user=user, remote_port=remote_port, api_key=secret)
        if not existing.get("ready"):
            # Native-only gateways (e.g. TeleOCR on port 8889) do not listen on `remote_port`.
            from . import serve_recipes

            native_only_ports = sorted(
                {
                    int(other.native_remote_port)
                    for other in serve_recipes.RECIPES.values()
                    if other.native_remote_port
                    and not serve_recipes.serve_argv(other, model_path="", port=remote_port)
                }
            )
            for native_port in native_only_ports:
                if probe_vast_native_gateway(host, port, user=user, remote_port=native_port):
                    existing = {"ready": True, "model": ""}
                    break
    if existing["ready"] and existing["model"] == recipe["served_model_name"]:
        native_ready = (
            native_ready
            if adapter_id == "teleocr"
            else (
                not recipe.get("native_remote_port")
                or probe_vast_native_gateway(
                    host, port, user=user, remote_port=recipe["native_remote_port"]
                )
            )
        )
        active_signature = (
            probe_vast_configuration_signature(
                host,
                port,
                user=user,
                model_dir=recipe["model_dir"],
            )
            if native_ready
            else ""
        )
        if native_ready and active_signature == recipe["configuration_signature"]:
            return {
                "ok": True,
                "already_ready": True,
                "host": host,
                "port": int(port),
                "remote_port": int(remote_port),
                "native_remote_port": recipe.get("native_remote_port"),
                "served_model_name": existing["model"],
                "message": "server already configured with the current recipe and settings",
            }
    remote_port = int(remote_port)
    if not (0 < remote_port < 65536):
        raise ValueError("Invalid remote port.")
    script = config.REPO_DIR / SETUP_SCRIPT
    if not script.exists():
        raise RuntimeError(f"Setup script not found: {script}")

    env_prefix = f"TABULARIUM_SERVER_API_KEY={shlex.quote(secret)} " if secret else ""
    # The recipe travels in base64: it contains JSON with quotes and braces (e.g.
    # `--speculative-config`), which on a remote command line would be a quoting minefield.
    recipe_b64 = base64.b64encode(json.dumps(recipe).encode("utf-8")).decode("ascii")
    env_prefix += f"RECIPE_B64={shlex.quote(recipe_b64)} "
    replace_flag = " --replace-running-server" if existing.get("ready") else ""
    # `cat` must complete *before* the script is launched: putting the whole chain in the
    # background closes the SSH session while the file is still arriving and leaves a truncated
    # script. Only the start goes to the background, inside the braces; `test -s` refuses the
    # case in which the transfer failed anyway.
    remote = (
        f"cat > {REMOTE_SETUP_PATH}; chmod 700 {REMOTE_SETUP_PATH}; "
        f"if [ ! -s {REMOTE_SETUP_PATH} ]; then echo tabularium-provision-empty; exit 1; fi; "
        f'echo "[tabularium] setup started $(date -u +%FT%TZ)" > {REMOTE_LOG_PATH}; '
        f"{{ {env_prefix}nohup setsid bash {REMOTE_SETUP_PATH}"
        f" --port {remote_port} --model {shlex.quote(recipe['hf_repo'])} --ref {shlex.quote(ref)}"
        f" --gpu-mem {shlex.quote(str(gpu_mem))}"
        f"{replace_flag}"
        f" >> {REMOTE_LOG_PATH} 2>&1 < /dev/null & }}; "
        "echo tabularium-provision-started"
    )
    cmd = _ssh_base_args(host, port, user) + [remote]
    proc = None
    # The preflight has already absorbed the key's propagation; here the attempts cover the case
    # of the session dropping while the script is being transferred.
    for attempt in range(3):
        try:
            with script.open("rb") as payload:
                proc = subprocess.run(
                    cmd,
                    stdin=payload,
                    capture_output=True,
                    text=True,
                    timeout=90,
                    check=False,
                )
        except FileNotFoundError as exc:
            raise RuntimeError("ssh command not available on this system") from exc
        except subprocess.TimeoutExpired as exc:
            if attempt < 2:
                time.sleep(2)
                continue
            raise RuntimeError("Timeout while connecting to the instance over SSH") from exc
        if proc.returncode == 0:
            break
        # 255 is SSH's code for failed authentication/connection. Application errors of the
        # remote command must not be retried blindly.
        if proc.returncode != 255 or attempt == 2:
            break
        time.sleep(2)
    assert proc is not None
    if "tabularium-provision-empty" in proc.stdout:
        raise RuntimeError(
            "The setup script reached the instance empty: try the preparation again."
        )
    if proc.returncode != 0 or "tabularium-provision-started" not in proc.stdout:
        # The preflight passed, so a 255 here is a later drop: naming its cause is still useful,
        # instead of reporting only the exit code.
        reason, detail = _classify_ssh_failure(proc.returncode, proc.stderr)
        if proc.returncode == 255 and reason != "unknown":
            raise VastSshError(
                _ssh_failure_message(reason, host, int(port), detail),
                reason=reason,
                detail=detail,
            )
        raise RuntimeError(
            f"Provisioning not started (code {proc.returncode}): "
            f"{(proc.stderr or proc.stdout).strip()[:400]}"
        )
    return {
        "ok": True,
        "host": host,
        "port": int(port),
        "remote_port": remote_port,
        "model": recipe["hf_repo"],
        "adapter_id": recipe["adapter_id"],
        "served_model_name": recipe["served_model_name"],
        "monkeyocr_ref": ref,
        "log_path": REMOTE_LOG_PATH,
    }


def set_vast_idle_stop(host: str, port: int, minutes: int, *, user: str = "root") -> dict[str, Any]:
    """Make the instance pause itself after `minutes` without use; 0 turns it off.

    `idle_stop_minutes` is what holds afterwards: None also when the instance does not carry
    the id and the key it needs to stop itself.
    """
    minutes = int(minutes)
    if not 0 <= minutes <= IDLE_STOP_MAX_MINUTES:
        raise ValueError("Invalid number of minutes for the automatic pause.")
    ensure_ssh_access(host, port, user=user)
    script = config.REPO_DIR / IDLE_STOP_SCRIPT
    remote = f"cat > {REMOTE_IDLE_STOP_PATH} && python3 {REMOTE_IDLE_STOP_PATH} --minutes {minutes}"
    proc = subprocess.run(
        _ssh_base_args(host, port, user) + [remote],
        input=script.read_text(encoding="utf-8"),
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Automatic pause not set: {(proc.stderr or proc.stdout).strip()[:300]}")
    return {"idle_stop_minutes": minutes if "idle-stop-on" in proc.stdout else None}


def publish_vast_checkpoint(
    host: str,
    port: int,
    *,
    adapter_id: str,
    remote_port: int = 8888,
    user: str = "root",
    server_api_key: str = "",
    monkeyocr_ref: str,
    gpu_mem: str = "0.90",
) -> dict[str, Any]:
    """Transfer a registered fine-tuned model and serve it on Vast.ai.

    The checkpoints the app produces are local artifacts: they are not treated as Hugging Face
    repos. The transfer goes through SCP after the SSH check, then the remote setup reuses the
    base adapter's recipe. For LoRA the transferred directory is passed to vLLM as an adapter;
    for full-SFT it is the path of the main weights.
    """
    from . import custom_models, serve_recipes

    row = custom_models.get(str(adapter_id or "").strip())
    if row is None or not row.get("source_path"):
        raise ValueError("local fine-tuned model not found")
    base_id = str(row.get("base_adapter_id") or "").strip()
    if not base_id:
        raise ValueError("the fine-tuned model does not declare its base model")
    recipe = serve_recipes.recipe_for(base_id)
    source = Path(str(row["source_path"])).resolve()
    data_root = config.DATA_DIR.resolve()
    if not source.is_dir() or not source.is_relative_to(data_root):
        raise ValueError("invalid checkpoint path")
    train_type = str(row.get("source_train_type") or "full").lower()
    if train_type == "lora" and recipe.runtime == "monkeyocr":
        raise ValueError(
            "serving a MonkeyOCRv2 LoRA checkpoint in the cloud requires a vLLM recipe with explicit LoRA"
        )
    if train_type == "lora":
        complete = (source / "adapter_config.json").exists() and bool(
            list(source.glob("adapter_model*.safetensors"))
            or list(source.glob("adapter_model*.bin"))
        )
    else:
        complete = (source / "config.json").exists() and bool(
            list(source.glob("*.safetensors")) or list(source.glob("*.bin"))
        )
    if not complete:
        raise ValueError("the checkpoint is not complete")
    ensure_ssh_access(host, port, user=user)
    remote_dir = f"{REMOTE_MODEL_ROOT}/tabularium-checkpoints/{re.sub(r'[^A-Za-z0-9_.-]', '-', str(adapter_id))}"
    remote_target = f"{user}@{host}:{remote_dir}/"
    mkdir = _ssh_base_args(host, port, user) + [f"mkdir -p {shlex.quote(remote_dir)}"]
    made = subprocess.run(mkdir, capture_output=True, text=True, timeout=30, check=False)
    if made.returncode != 0:
        raise RuntimeError(
            f"remote folder not created: {(made.stderr or made.stdout).strip()[:400]}"
        )
    scp = [
        "scp",
        "-F",
        "/dev/null",
        "-P",
        str(int(port)),
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        _known_hosts_option(),
        "-o",
        "ConnectTimeout=15",
        "-o",
        "BatchMode=yes",
    ]
    key = ssh_key_path()
    if key.exists():
        scp.extend(["-i", str(key), "-o", "IdentitiesOnly=yes"])
    scp.extend(["-r", str(source / "."), remote_target])
    transferred = subprocess.run(scp, capture_output=True, text=True, timeout=3600, check=False)
    if transferred.returncode != 0:
        raise RuntimeError(
            f"checkpoint transfer failed: {(transferred.stderr or transferred.stdout).strip()[:500]}"
        )
    if train_type == "lora":
        provision = provision_vast_server(
            host,
            port,
            user=user,
            model=recipe.hf_repo,
            adapter_id=base_id,
            remote_port=remote_port,
            server_api_key=server_api_key,
            monkeyocr_ref=monkeyocr_ref,
            gpu_mem=gpu_mem,
            lora_path=remote_dir,
            lora_name=str(row["served_model_name"]),
            served_model_name=str(row["served_model_name"]),
        )
    else:
        provision = provision_vast_server(
            host,
            port,
            user=user,
            model=recipe.hf_repo,
            adapter_id=base_id,
            remote_port=remote_port,
            server_api_key=server_api_key,
            monkeyocr_ref=monkeyocr_ref,
            gpu_mem=gpu_mem,
            model_dir=remote_dir,
            served_model_name=str(row["served_model_name"]),
        )
    return {
        **provision,
        "uploaded": True,
        "adapter_id": adapter_id,
        "train_type": train_type,
        "remote_model_dir": remote_dir,
    }


# Phases recognised from the `setup_cloud_vllm.sh` log, from last to first: they let the UI say
# where it is, instead of only showing lines scrolling by. The order matters: the most advanced
# phase already reached is taken.
_PROVISION_PHASES = (
    ("Starting the native TeleOCR runner", "serving"),
    ("Starting vLLM on", "serving"),
    ("Downloading model weights", "weights"),
    ("Installing Python dependencies", "python"),
    ("Cloning the MonkeyOCRv2 repository", "clone"),
    ("Installing system dependencies", "system"),
    ("setup started", "starting"),
)
_REPLACEMENT_STOP = "Controlled stop of the Tabularium server"
_VRAM_PREFLIGHT = "VRAM preflight:"

# The script wrote its log in Italian up to 0.8.0: an instance prepared by that version still
# holds such a log, and it is read as if it were in today's words.
_ITALIAN_LOG_MARKERS = (
    ("Avvio runner nativo TeleOCR", "Starting the native TeleOCR runner"),
    ("Avvio vLLM su", "Starting vLLM on"),
    ("Download pesi modello", "Downloading model weights"),
    ("Installazione dipendenze Python", "Installing Python dependencies"),
    ("Clonazione repository", "Cloning the MonkeyOCRv2 repository"),
    ("Installazione dipendenze di sistema", "Installing system dependencies"),
    ("setup avviato", "setup started"),
    (">> Ricetta ufficiale:", _RECIPE_MARKER),
    ("Arresto controllato del server Tabularium", _REPLACEMENT_STOP),
    ("Preflight VRAM:", _VRAM_PREFLIGHT),
)


def _english_marker_line(line: str) -> str:
    for italian, english in _ITALIAN_LOG_MARKERS:
        line = line.replace(italian, english)
    return line


# Lines the server prints when it is really listening.
_PROVISION_READY = ("Application startup complete", "Uvicorn running", "Server vLLM")

_PHASE_SECTION = "---tabularium-phases---"
_TAIL_SECTION = "---tabularium-tail---"
_ALIVE_MARKER = "tabularium-alive"
_DEAD_MARKER = "tabularium-dead"
# The setup script, and what it replaces itself with: MonkeyOCRv2, vLLM, SGLang, Indra OCR.
_SERVER_PROCESSES = (
    "[t]abularium_setup_cloud_vllm.sh|[s]erve[.]py|[v]llm.entrypoints|[s]glang[.]launch_server"
    "|[i]ndra_native_gateway[.]py"
)

# Errors that appear when the server dies, not the script: `serve.py` exits with a Python
# traceback and no "!!" diagnostic, so without these markers a dead process would still look
# like it is preparing.
_PROVISION_ERRORS = (
    "Engine core initialization failed",
    "RuntimeError:",
    "Error:",
    "Traceback (most recent call last)",
)


def _host_key_known(host: str, port: int) -> bool:
    """Whether the dedicated known_hosts already holds a key for this endpoint."""
    known_hosts = Path(config.SSH_KNOWN_HOSTS)
    if not known_hosts.is_file():
        return False
    name = host if int(port) == 22 else f"[{host}]:{int(port)}"
    found = _run(["ssh-keygen", "-F", name, "-f", str(known_hosts)], timeout=15.0)
    return found.returncode == 0 and bool((found.stdout or "").strip())


def provision_log(host: str, port: int, *, user: str = "root", lines: int = 80) -> dict[str, Any]:
    """Last lines of the remote setup log, to follow the progress from the UI."""
    lines = max(1, min(500, int(lines)))
    # A new instance followed from a job the browser remembered (after a reload,
    # another tab) never went through the UI's pinning step: every read then
    # failed "Host key verification failed" and the setup looked stuck. Pin an
    # endpoint we have no key for, as the UI does before any SSH use; a key that
    # is known but different still fails, which is what strict checking is for.
    if not _host_key_known(host, port):
        pin_ssh_host_key(host, port)
    # Two sections in a single connection: the phase markers looked for in the whole file (vLLM
    # prints hundreds of lines and would push them out of the tail, making the phase shown *go
    # backwards*) and the real tail for the log panel. The sentinel tells "never prepared" from
    # "preparation just started".
    markers = (
        "|".join(marker for marker, _ in _PROVISION_PHASES)
        + "|"
        + "|".join(_PROVISION_READY)
        + "|"
        + _RECIPE_MARKER
        + f"|{_REPLACEMENT_STOP}|{_VRAM_PREFLIGHT}|!!|"
        + "|".join(italian for italian, _ in _ITALIAN_LOG_MARKERS)
        + "|"
        + "|".join(_PROVISION_ERRORS)
    )
    # The liveness probe is the decisive part: without it, a process that died halfway cannot be
    # told from a slow one, and the UI lies forever.
    cmd = _ssh_base_args(host, port, user) + [
        # The square brackets keep the pattern from finding the probe itself: `pgrep -f`
        # compares command lines, its own shell included.
        f"if pgrep -f '{_SERVER_PROCESSES}' > /dev/null 2>&1; "
        f"then echo {_ALIVE_MARKER}; else echo {_DEAD_MARKER}; fi; "
        "pgrep -af '[t]abularium_idle_stop.py --minutes'; "
        f"if [ -f {REMOTE_LOG_PATH} ]; then "
        f"echo {_PHASE_SECTION}; grep -E {shlex.quote(markers)} {REMOTE_LOG_PATH} | tail -n 40; "
        f"echo {_TAIL_SECTION}; tail -n {lines} {REMOTE_LOG_PATH}; "
        "else echo tabularium-log-missing; fi"
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30, check=False)
    except FileNotFoundError as exc:
        raise RuntimeError("ssh command not available on this system") from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("Timeout while reading the remote log") from exc
    if proc.returncode != 0:
        raise RuntimeError(f"Remote log not readable: {(proc.stderr or '').strip()[:300]}")
    output = proc.stdout.splitlines()
    alive = any(line.strip() == _ALIVE_MARKER for line in output)
    idle_stop = re.search(
        r"^\d+ .*tabularium_idle_stop\.py --minutes (\d+)$", proc.stdout, re.MULTILINE
    )
    idle_stop_minutes = int(idle_stop[1]) if idle_stop else None
    if any("tabularium-log-missing" in line for line in output):
        return {
            "idle_stop_minutes": idle_stop_minutes,
            "lines": [],
            "ready": False,
            "phase": "absent",
            "failed": False,
            "error": "",
            "present": False,
            "adapter_id": "",
        }
    try:
        phase_start = output.index(_PHASE_SECTION)
        tail_start = output.index(_TAIL_SECTION)
        markers_seen = [_english_marker_line(line) for line in output[phase_start + 1 : tail_start]]
        log = output[tail_start + 1 :]
    except ValueError:
        # Unexpected format (different shell, truncated command): the tail stays readable even
        # without the markers section.
        markers_seen, log = output, output
    started = any(marker in line for line in markers_seen for marker in _PROVISION_READY)
    # The log outlives the server: after a crash, or a pause of the instance, it still says that
    # the server started.
    ready = started and not any(line.strip() == _DEAD_MARKER for line in output)
    # There is one log per instance, whatever model was prepared: without knowing whose it is,
    # the UI attributed a Qwen3-VL's failure to MonkeyOCRv2.
    adapter_id = next(
        (
            line.split(_RECIPE_MARKER, 1)[1].strip().split(" ", 1)[0]
            for line in reversed(markers_seen)
            if _RECIPE_MARKER in line
        ),
        "",
    )
    phase = (
        ""
        if ready
        else next(
            (
                name
                for marker, name in _PROVISION_PHASES
                if any(marker in line for line in markers_seen)
            ),
            "",
        )
    )
    # During a replacement the previous server can log EngineDeadError while it is being
    # switched off. If the script then passed the VRAM preflight, those errors belong to the
    # intentional shutdown and must not make the new setup look failed.
    failure_log = markers_seen
    replacement_stop = max(
        (index for index, line in enumerate(markers_seen) if _REPLACEMENT_STOP in line),
        default=-1,
    )
    if replacement_stop >= 0:
        successful_vram = next(
            (
                index
                for index, line in enumerate(markers_seen)
                if index > replacement_stop and _VRAM_PREFLIGHT in line and "— OK." in line
            ),
            -1,
        )
        if successful_vram >= 0:
            # Both positions above are indexes into `markers_seen`. Slicing
            # `log` here mixes two differently filtered arrays and can retain
            # the old server's EngineDeadError, falsely marking a successful
            # model replacement as failed while the new engine is loading.
            failure_log = markers_seen[successful_vram + 1 :]
    # The script's diagnostics first ("!!"), then the server's last error.
    failure = next((line for line in reversed(failure_log) if line.startswith("!!")), "")
    if not failure:
        failure = next(
            (
                line
                for line in reversed(failure_log)
                if any(marker in line for marker in _PROVISION_ERRORS)
            ),
            "",
        )
    # No live process and no server listening: the preparation ended badly, even when the log
    # breaks off without saying so.
    failed = bool(failure) or (not ready and not alive)
    if failed and not failure:
        if started:
            failure = "the server had started but is no longer running: prepare the GPU again"
        else:
            failure = log[-1] if log else "the setup process is no longer running"
    # A dead process without an error line is the worst case: the script exited on a failed
    # command under `set -e` and the log ends halfway.
    return {
        "lines": log,
        "ready": ready,
        "phase": "failed"
        if failed and not ready
        else ("ready" if ready else (phase or "starting")),
        "failed": failed,
        "error": failure[:400],
        "present": True,
        "alive": alive,
        "adapter_id": adapter_id,
        "idle_stop_minutes": idle_stop_minutes,
    }


# --- RUNPOD API INTEGRATION -----------------------------------------------------
# Same scheme as Vast.ai: list/start/pause/destroy the Pods the user has already rented (it does
# not create new Pods). Verified against docs.runpod.io/api-reference: REST base, Bearer auth,
# `desiredStatus` RUNNING/EXITED/TERMINATED.

RUNPOD_API_BASE = "https://rest.runpod.io/v1"
_RUNPOD_POD_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def list_runpod_pods(api_key: str, *, owner_id: int | None = None) -> list[dict[str, Any]]:
    """Fetch the list of Pods rented by the RunPod account."""
    api_key = api_key.strip()
    if not api_key:
        raise ValueError("RunPod API key not given.")

    headers = {"Authorization": f"Bearer {api_key}"}
    try:
        with httpx.Client(timeout=10.0) as client:
            resp = client.get(f"{RUNPOD_API_BASE}/pods", headers=headers)
            if resp.status_code != 200:
                raise RuntimeError(f"RunPod API error ({resp.status_code}): {resp.text}")
            data = resp.json()
    except httpx.HTTPError as exc:
        raise RuntimeError(f"Cannot reach RunPod: {exc}") from exc

    # The list is the root of the response (not nested in "pods" as with Vast.ai).
    pods = data if isinstance(data, list) else data.get("pods", [])
    out = []
    for pod in pods:
        gpu = pod.get("gpu") or {}
        ports: dict[str, int] = pod.get("portMappings") or {}
        public_ip = pod.get("publicIp")
        ssh_port = ports.get("22")
        status = pod.get("desiredStatus") or "UNKNOWN"
        resource_id = pod.get("id")
        out.append(
            {
                "id": resource_id,
                "status": status,
                "gpu_name": gpu.get("displayName"),
                "num_gpus": gpu.get("count", 1),
                "dph_total": pod.get("costPerHr"),
                "ssh_host": public_ip if ssh_port else None,
                "ssh_port": ssh_port,
                "is_running": status == "RUNNING",
                "label": pod.get("name")
                or f"{gpu.get('count', 1)}x {gpu.get('displayName', 'GPU')}",
                "ports": ports,
            }
        )
        if resource_id is not None:
            normalized = str(status).lower()
            state = (
                "running"
                if normalized == "running"
                else (
                    "deleted"
                    if normalized in {"terminated", "deleted"}
                    else "stopped"
                    if normalized in {"exited", "stopped", "paused"}
                    else "running"
                )
            )
            track_cloud_resource(
                "runpod",
                resource_id,
                owner_id=owner_id,
                hourly_rate=pod.get("costPerHr"),
                state=state,
                metadata={"provider_status": status},
            )
    return _with_cost("runpod", out)


def create_runpod_pod(
    api_key: str,
    *,
    name: str = "tabularium-training",
    image: str = "runpod/pytorch:2.1.0-py3.10-cuda11.8.0-devel-ubuntu22.04",
    gpu_type_ids: list[str] | None = None,
    volume_gb: int = 40,
    ports: list[str] | None = None,
    env: dict[str, str] | None = None,
    interruptible: bool = False,
) -> dict[str, Any]:
    """Create a persistent Pod following RunPod's current REST contract."""
    token = api_key.strip()
    if not token:
        raise ValueError("RunPod API key not given.")
    if not image.strip() or int(volume_gb) < 10:
        raise ValueError("an image and at least 10 GB of volume are required")
    body = {
        "name": name.strip() or "tabularium-training",
        "imageName": image.strip(),
        "gpuTypeIds": [str(item).strip() for item in (gpu_type_ids or []) if str(item).strip()],
        "volumeInGb": int(volume_gb),
        "volumeMountPath": "/workspace",
        "ports": ports or ["8888/http", "22/tcp"],
        "env": {str(k): str(v) for k, v in (env or {}).items()},
        "interruptible": bool(interruptible),
    }
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        "Content-Type": "application/json",
    }
    try:
        with httpx.Client(timeout=30.0) as client:
            resp = client.post(f"{RUNPOD_API_BASE}/pods", headers=headers, json=body)
            if resp.status_code not in (200, 201):
                raise RuntimeError(f"RunPod Pod creation error ({resp.status_code}): {resp.text}")
            data = resp.json() if resp.content else {}
    except httpx.HTTPError as exc:
        raise RuntimeError(f"Cannot reach RunPod: {exc}") from exc
    return {"ok": True, "pod": data}


def control_runpod_pod(
    api_key: str,
    pod_id: str,
    action: str,
    *,
    owner_id: int | None = None,
) -> dict[str, Any]:
    """Start ('start'), pause ('stop') or destroy ('delete') a RunPod Pod."""
    api_key = api_key.strip()
    if not api_key:
        raise ValueError("RunPod API key not given.")
    pod_id = str(pod_id).strip()
    if not pod_id:
        raise ValueError("RunPod Pod ID not given.")
    if not _RUNPOD_POD_ID_RE.fullmatch(pod_id):
        raise ValueError("Invalid RunPod Pod ID.")

    headers = {"Authorization": f"Bearer {api_key}"}
    with httpx.Client(timeout=15.0) as client:
        if action == "start":
            resp = client.post(f"{RUNPOD_API_BASE}/pods/{pod_id}/start", headers=headers)
        elif action == "stop":
            resp = client.post(f"{RUNPOD_API_BASE}/pods/{pod_id}/stop", headers=headers)
        elif action == "delete":
            resp = client.delete(f"{RUNPOD_API_BASE}/pods/{pod_id}", headers=headers)
        else:
            raise ValueError(f"Unsupported RunPod action: {action}")

        if resp.status_code not in (200, 204):
            raise RuntimeError(f"Operation failed on RunPod ({resp.status_code}): {resp.text}")
    track_cloud_resource("runpod", pod_id, owner_id=owner_id, state=CONTROL_STATES[action])
    return {"ok": True, "action": action, "pod_id": pod_id}
