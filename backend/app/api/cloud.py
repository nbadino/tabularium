"""Cloud endpoints (SSH tunnel, Vast.ai instances) — admin only.

Split from `system.py` during the self-hosted modularisation: they control infrastructure
(tunnel, cloud billing) and require authentication + the admin role, unlike health/info, which
stay public.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends

from ..errors import AppError, raise_mapped_error
from ..models import monkeyocrv2 as reference
from ..services import auth as authsvc
from .deps import AdminUser

router = APIRouter(tags=["cloud"], dependencies=[Depends(authsvc.get_current_user)])
logger = logging.getLogger(__name__)


def _credential(payload: dict, raw_key: str = "api_key", ref_key: str = "credential_ref") -> str:
    """Resolve a credential from the vault without ever copying it into the response."""
    ref = str(payload.get(ref_key) or "").strip()
    if ref:
        from ..services import vault

        value = vault.get(ref)
        if not value:
            raise AppError(400, "vault_invalid")
        return value
    return str(payload.get(raw_key) or "").strip()


# --- Gestione Tunnel SSH da UI ------------------------------------------------
@router.get("/api/system/cloud/tunnel")
def get_cloud_tunnel(_admin: AdminUser) -> dict:
    """Return the state of the SSH tunnel managed by the backend."""
    from ..services import cloud_manager

    st = cloud_manager.get_tunnel_status()
    return {
        "running": st.running,
        "host": st.host,
        "port": st.port,
        "user": st.user,
        "local_port": st.local_port,
        "remote_port": st.remote_port,
        "native_local_port": st.native_local_port,
        "native_remote_port": st.native_remote_port,
        "pid": st.pid,
        "error": st.error,
    }


@router.post("/api/system/cloud/tunnel/start")
def start_cloud_tunnel(payload: dict, _admin: AdminUser) -> dict:
    """Start an SSH tunnel in the background."""
    from ..services import cloud_manager

    host = payload.get("host", "").strip()
    port = payload.get("port")
    user = payload.get("user", "root").strip() or "root"
    key_path = payload.get("key_path")
    local_port = int(payload.get("local_port", 8888))
    remote_port = int(payload.get("remote_port", 8888))
    native_remote_port = payload.get("native_remote_port")
    if native_remote_port is None and payload.get("adapter_id"):
        try:
            from ..services import serve_recipes

            native_remote_port = serve_recipes.recipe_for(
                str(payload["adapter_id"])
            ).native_remote_port
        except ValueError:
            native_remote_port = None

    if not host or not port:
        raise AppError(400, "ssh_host_port_required")

    try:
        st = cloud_manager.start_ssh_tunnel(
            host=host,
            port=int(port),
            user=user,
            key_path=key_path,
            local_port=local_port,
            remote_port=remote_port,
            native_remote_port=(int(native_remote_port) if native_remote_port else None),
            owner_id=_admin.get("id"),
        )
        # The local port can be chosen dynamically (to avoid collisions with a local runtime).
        # We persist the real endpoint at once: the Recognize page must not stay anchored to the
        # old 8888 when the tunnel is active on another port.
        from ..services import inference

        inference.save_inference_config(
            {
                "url": f"http://127.0.0.1:{st.local_port}/v1",
                "provider": "vast",
            }
        )
        return {
            "ok": True,
            "running": st.running,
            "host": st.host,
            "port": st.port,
            "local_port": st.local_port,
            "native_local_port": st.native_local_port,
            "pid": st.pid,
        }
    except Exception as exc:
        raise_mapped_error(400, "cloud_tunnel_error", exc, logger=logger)


@router.post("/api/system/cloud/tunnel/stop")
def stop_cloud_tunnel(_admin: AdminUser) -> dict:
    """Stop the background SSH tunnel."""
    from ..services import cloud_manager

    st = cloud_manager.stop_ssh_tunnel()
    return {"ok": True, "running": st.running}


# --- Managing Vast.ai instances from the UI ------------------------------------
@router.post("/api/system/cloud/vast/instances")
def get_vast_instances(payload: dict, _admin: AdminUser) -> dict:
    """Fetch the Vast.ai account's instances."""
    from ..services import cloud_manager

    api_key = _credential(payload)
    if not api_key:
        raise AppError(400, "vast_key_required")

    try:
        items = cloud_manager.list_vast_instances(api_key, owner_id=_admin.get("id"), adopt=True)
        return {"items": items}
    except Exception as exc:
        raise_mapped_error(400, "cloud_vast_error", exc, logger=logger)


@router.post("/api/system/cloud/vast/offers")
def search_vast_offers(payload: dict, _admin: AdminUser) -> dict:
    """Search Vast.ai offers without renting anything."""
    from ..services import cloud_manager

    try:
        items = cloud_manager.search_vast_offers(
            _credential(payload),
            gpu_name=payload.get("gpu_name", ""),
            num_gpus=payload.get("num_gpus", 1),
            max_dph=payload.get("max_dph"),
            min_reliability=payload.get("min_reliability", 0.95),
            instance_type=payload.get("instance_type", "on-demand"),
            disk_gb=int(payload.get("disk_gb") or 40),
            min_gpu_ram_gb=payload.get("min_gpu_ram_gb"),
            min_cpu_ram_gb=payload.get("min_cpu_ram_gb"),
            min_compute_capability=payload.get("min_compute_capability"),
            min_inet_down=payload.get("min_inet_down"),
            min_cuda=payload.get("min_cuda"),
            verified_only=bool(payload.get("verified_only", False)),
            datacenter_only=payload.get("datacenter_only") is True,
            # Vast sorts by hourly price: rank more than are shown, the traffic changes the order.
            limit=50,
        )
        adapter_id = str(payload.get("adapter_id") or "")
        return cloud_manager.rank_vast_offers(items, adapter_id) if adapter_id else {"items": items}
    except Exception as exc:
        raise_mapped_error(400, "cloud_vast_error", exc, logger=logger)


@router.post("/api/system/cloud/vast/rent")
def rent_vast(payload: dict, _admin: AdminUser) -> dict:
    """Rent the selected offer, after an explicit confirmation in the UI."""
    from ..services import cloud_manager

    try:
        offer_id = int(payload.get("offer_id"))
        result = cloud_manager.rent_vast_instance(
            _credential(payload),
            offer_id,
            image=payload.get("image", ""),
            cuda_max_good=payload.get("cuda_max_good"),
            compute_cap=payload.get("compute_cap"),
            location=payload.get("location"),
            cpu_arch=payload.get("cpu_arch"),
            gpu_name=payload.get("gpu_name"),
            hosting_type=payload.get("hosting_type"),
            datacenter_only=payload.get("datacenter_only") is True,
            adapter_id=payload.get("adapter_id") or "",
            disk_gb=payload.get("disk_gb", 40),
            model=payload.get("model", reference.HF_REPO),
            port=payload.get("port", 8888),
            api_key_for_server=_credential(payload, "server_api_key", "server_credential_ref"),
            monkeyocr_ref=payload.get("monkeyocr_ref", ""),
            tabularium_ref=payload.get("tabularium_ref", ""),
            prepare_server=bool(payload.get("prepare_server", False)),
            prepare_training=bool(payload.get("prepare_training", False)),
        )
        if result.get("contract_id") is not None:
            cloud_manager.track_cloud_resource(
                "vast",
                result["contract_id"],
                owner_id=_admin.get("id"),
                hourly_rate=payload.get("dph_total"),
                metadata={"offer_id": offer_id},
            )
        return result
    except Exception as exc:
        raise_mapped_error(400, "cloud_vast_error", exc, logger=logger)


@router.post("/api/system/cloud/vast/rent-training")
def rent_training(payload: dict, _admin: AdminUser) -> dict:
    """Rent and prepare a Vast host for training on its own (M18).

    Finds the cheapest offer that meets the minimums, rents it with `prepare_training` (onstart
    = `setup_cloud_train.sh`) and returns the instance plus the paths to use in the training
    executor. The host takes a few minutes to install ms-swift: the UI waits for `.train_ready`.
    """
    from ..services import cloud_manager, vault

    # The manual button does not send the key in plaintext: the default is the vault credential,
    # as the automatic start already does. Before, manual rental failed with "API key required"
    # even with a configured vault.
    credential_ref = str(payload.get("credential_ref") or "vault:vast_api_key").strip()
    api_key = _credential({**payload, "credential_ref": credential_ref})
    if not api_key:
        api_key = vault.get(credential_ref)
    if not api_key:
        raise AppError(400, "vast_key_missing")
    ref = str(payload.get("tabularium_ref") or "main").strip() or "main"
    disk_gb = int(payload.get("disk_gb") or 80)
    datacenter_only = payload.get("datacenter_only") is True
    max_dph = payload.get("max_dph", 1.0)
    adapter_id = str(payload.get("adapter_id") or "").strip()
    if adapter_id:
        from ..services import train_recipes

        recipe = train_recipes.get_recipe(adapter_id)
        if recipe is not None and recipe.adapter_id != "monkeyocrv2-parsing":
            raise AppError(
                400,
                "cloud_auto_rental_toolchain",
                params={"model": recipe.display_name, "toolchain": recipe.toolchain},
            )
    try:
        offers = cloud_manager.search_vast_offers(
            api_key,
            gpu_name=payload.get("gpu_name", ""),
            num_gpus=1,
            max_dph=max_dph,
            min_reliability=payload.get("min_reliability", 0.95),
            instance_type="on-demand",
            disk_gb=disk_gb,
            datacenter_only=datacenter_only,
            min_gpu_ram_gb=payload.get("min_gpu_ram_gb", 16),
            # Training uses bf16: it needs Ampere+ (compute capability 8.0). Pascal/Volta cost
            # less but have no accelerated bf16.
            min_compute_capability=payload.get("min_compute_capability", 8.0),
        )
    except Exception as exc:  # noqa: BLE001
        raise_mapped_error(400, "cloud_vast_error", exc, logger=logger)
    if not offers and datacenter_only:
        raise AppError(
            400,
            "vast_no_datacenter_offer",
            params={"dph": f"{float(max_dph or 0):.2f}", "vram": payload.get("min_gpu_ram_gb", 16)},
        )
    if not offers:
        raise AppError(400, "vast_no_offer")
    best = min(offers, key=lambda o: o.get("dph_total") or 1e9)
    try:
        result = cloud_manager.rent_vast_instance(
            api_key,
            int(best["id"]),
            cuda_max_good=best.get("cuda_max_good"),
            location=best.get("location"),
            cpu_arch=best.get("cpu_arch"),
            gpu_name=best.get("gpu_name"),
            hosting_type=best.get("hosting_type"),
            datacenter_only=datacenter_only,
            disk_gb=disk_gb,
            tabularium_ref=ref,
            prepare_training=True,
        )
    except Exception as exc:  # noqa: BLE001
        raise_mapped_error(400, "cloud_vast_error", exc, logger=logger)
    contract = result.get("contract_id")
    if contract is not None:
        cloud_manager.track_cloud_resource(
            "vast",
            contract,
            owner_id=_admin.get("id"),
            hourly_rate=best.get("dph_total"),
            metadata={"offer_id": best.get("id"), "purpose": "training"},
        )
    return {
        "ok": True,
        "tabularium_ref": ref,
        "offer": best,
        "instance_id": contract,
        "adapter_id": adapter_id or "monkeyocrv2-parsing",
        "ssh": {
            "user": "root",
            # Paths that `setup_cloud_train.sh` creates on the host.
            "python": "$HOME/tabularium-train/venv/bin/python",
            "train_repo": "$HOME/tabularium-train/MonkeyOCRv2/parsing/train",
        },
    }


@router.post("/api/system/cloud/vast/control")
def control_vast(payload: dict, _admin: AdminUser) -> dict:
    """Start or pause a Vast.ai instance from the UI."""
    from ..services import cloud_manager

    api_key = _credential(payload)
    instance_id = payload.get("instance_id")
    action = payload.get("action", "stop").strip()

    if not api_key or not instance_id:
        raise AppError(400, "key_and_instance_required")

    try:
        return cloud_manager.control_vast_instance(
            api_key,
            int(instance_id),
            action,
            owner_id=_admin.get("id"),
        )
    except Exception as exc:
        raise_mapped_error(400, "cloud_vast_error", exc, logger=logger)


# --- Vast.ai: guided first configuration ---------------------------------------
@router.post("/api/system/cloud/vast/account")
def vast_account(payload: dict, _admin: AdminUser) -> dict:
    """Preflight: validate the API key and report the account's remaining credit."""
    from ..services import cloud_manager

    try:
        return cloud_manager.vast_account(_credential(payload))
    except Exception as exc:
        raise_mapped_error(400, "cloud_vast_error", exc, logger=logger)


@router.get("/api/system/cloud/vast/ssh-key")
def get_vast_ssh_key(_admin: AdminUser) -> dict:
    """State of the SSH key dedicated to the cloud (never the private key in the response)."""
    from ..services import cloud_manager

    try:
        key = cloud_manager.local_ssh_key()
    except Exception as exc:
        raise_mapped_error(400, "cloud_ssh_error", exc, logger=logger)
    return {
        "exists": key["exists"],
        "fingerprint": key["fingerprint"],
        "key_type": key["key_type"],
        "public_key": key["public_key"],
        "key_path": key["key_path"],
    }


@router.post("/api/system/cloud/vast/ssh-key")
def ensure_vast_ssh_key(payload: dict, _admin: AdminUser) -> dict:
    """Generate the dedicated key and register it on the Vast.ai account.

    Idempotent: running it again on an account already configured creates no duplicates. With
    `instance_id` it is also attached to an instance created before the key.
    """
    from ..services import cloud_manager

    api_key = _credential(payload)
    if not api_key:
        raise AppError(400, "vast_key_required")
    try:
        result = cloud_manager.ensure_vast_ssh_key(api_key)
        instance_id = payload.get("instance_id")
        if instance_id:
            result["attached"] = cloud_manager.attach_vast_ssh_key(api_key, int(instance_id))
    except Exception as exc:
        raise_mapped_error(400, "cloud_ssh_error", exc, logger=logger)
    return result


@router.post("/api/system/cloud/vast/instance")
def get_vast_instance(payload: dict, _admin: AdminUser) -> dict:
    """State of a single instance: the wizard polls it."""
    from ..services import cloud_manager

    api_key = _credential(payload)
    instance_id = payload.get("instance_id")
    if not api_key or not instance_id:
        raise AppError(400, "key_and_instance_required")
    try:
        return cloud_manager.get_vast_instance(api_key, int(instance_id), owner_id=_admin.get("id"))
    except Exception as exc:
        raise_mapped_error(400, "cloud_vast_error", exc, logger=logger)


@router.post("/api/system/cloud/vast/hostkey")
def pin_vast_host_key(payload: dict, _admin: AdminUser) -> dict:
    """Pin the instance's host key in the known_hosts the tunnel uses."""
    from ..services import cloud_manager

    host = str(payload.get("host") or "").strip()
    port = payload.get("port")
    if not host or not port:
        raise AppError(400, "ssh_host_port_required")
    try:
        return cloud_manager.pin_ssh_host_key(host, int(port))
    except ValueError as exc:
        raise_mapped_error(400, "cloud_ssh_error", exc, logger=logger)
    except Exception as exc:
        # 424, not 502: Cloudflare replaces an origin 502 with its own HTML page.
        raise_mapped_error(424, "cloud_ssh_error", exc, logger=logger)


@router.get("/api/system/cloud/vast/monkeyocr-ref")
def resolve_monkeyocr_ref(_admin: AdminUser) -> dict:
    """A pinnable ref of the official runner, so the user does not type SHAs by hand."""
    from ..services import cloud_manager

    try:
        return cloud_manager.resolve_monkeyocr_ref()
    except Exception as exc:
        raise_mapped_error(502, "cloud_vast_error", exc, logger=logger)


@router.get("/api/system/cloud/vast/models")
def list_vast_models(_admin: AdminUser) -> dict:
    """Models that can be served on rented GPUs, with the recipe that governs them."""
    from ..services import serve_recipes

    return {"items": serve_recipes.remote_models()}


@router.post("/api/system/cloud/vast/provision")
def provision_vast_server(payload: dict, _admin: AdminUser) -> dict:
    """Deliver the setup script to the instance over SSH and start it in the background.

    No published commit is needed: the script sent is the one of the local checkout, so the
    remote server runs exactly the code in use here.
    """
    from ..services import cloud_manager

    host = str(payload.get("host") or "").strip()
    port = payload.get("port")
    if not host or not port:
        raise AppError(400, "ssh_host_port_required")
    try:
        return cloud_manager.provision_vast_server(
            host,
            int(port),
            user=str(payload.get("user") or "root"),
            model=payload.get("model") or "",
            adapter_id=payload.get("adapter_id") or "monkeyocrv2-parsing",
            remote_port=int(payload.get("remote_port") or 8888),
            monkeyocr_ref=str(payload.get("monkeyocr_ref") or ""),
            server_api_key=_credential(payload, "server_api_key", "server_credential_ref"),
        )
    except ValueError as exc:
        raise_mapped_error(400, "cloud_provision_error", exc, logger=logger)
    # 409: the instance exists and answers, but does not let us in. An undifferentiated 502 cost
    # a whole rental to understand that the problem was the key.
    except cloud_manager.VastSshError as exc:
        raise_mapped_error(409, "cloud_ssh_error", exc, logger=logger)
    except Exception as exc:
        raise_mapped_error(502, "cloud_provision_error", exc, logger=logger)


@router.post("/api/system/cloud/vast/idle-stop")
def set_vast_idle_stop(payload: dict, _admin: AdminUser) -> dict:
    """Pause the instance by itself after some minutes without use (0: never)."""
    from ..services import cloud_manager

    host = str(payload.get("host") or "").strip()
    port = payload.get("port")
    if not host or not port:
        raise AppError(400, "ssh_host_port_required")
    try:
        return cloud_manager.set_vast_idle_stop(
            host,
            int(port),
            int(payload.get("minutes") or 0),
            user=str(payload.get("user") or "root"),
        )
    except ValueError as exc:
        raise_mapped_error(400, "cloud_provision_error", exc, logger=logger)
    except cloud_manager.VastSshError as exc:
        raise_mapped_error(409, "cloud_ssh_error", exc, logger=logger)
    except Exception as exc:
        # 424 as for the log: Cloudflare replaces a 502 with a page of its own.
        raise_mapped_error(424, "cloud_provision_error", exc, logger=logger)


@router.post("/api/system/cloud/vast/publish-checkpoint")
def publish_vast_checkpoint(payload: dict, _admin: AdminUser) -> dict:
    """Transfer a local fine-tuned checkpoint and serve it on Vast.ai."""
    from ..services import cloud_manager

    host = str(payload.get("host") or "").strip()
    port = payload.get("port")
    adapter_id = str(payload.get("adapter_id") or "").strip()
    if not host or not port or not adapter_id:
        raise AppError(400, "ssh_host_port_model_required")
    try:
        return cloud_manager.publish_vast_checkpoint(
            host,
            int(port),
            user=str(payload.get("user") or "root"),
            adapter_id=adapter_id,
            remote_port=int(payload.get("remote_port") or 8888),
            server_api_key=_credential(payload, "server_api_key", "server_credential_ref"),
            monkeyocr_ref=str(payload.get("monkeyocr_ref") or ""),
            gpu_mem=str(payload.get("gpu_mem") or "0.90"),
        )
    except ValueError as exc:
        raise_mapped_error(400, "cloud_provision_error", exc, logger=logger)
    except cloud_manager.VastSshError as exc:
        raise_mapped_error(409, "cloud_ssh_error", exc, logger=logger)
    except Exception as exc:
        raise_mapped_error(502, "cloud_provision_error", exc, logger=logger)


@router.post("/api/system/cloud/vast/ssh-check")
def check_vast_ssh(payload: dict, _admin: AdminUser) -> dict:
    """SSH preflight: check the endpoint before spending a preparation on it.

    It holds both for the endpoint published by Vast.ai and for the one typed by hand in the
    override, which without this route could only be tried by launching the provisioning.
    """
    from ..services import cloud_manager

    host = str(payload.get("host") or "").strip()
    port = payload.get("port")
    if not host or not port:
        raise AppError(400, "ssh_host_port_required")
    try:
        return cloud_manager.check_ssh_access(
            host,
            int(port),
            user=str(payload.get("user") or "root"),
            attempts=int(payload.get("attempts") or 1),
        )
    except ValueError as exc:
        raise_mapped_error(400, "cloud_ssh_error", exc, logger=logger)
    except Exception as exc:
        raise_mapped_error(502, "cloud_ssh_error", exc, logger=logger)


@router.post("/api/system/cloud/vast/provision/log")
def read_provision_log(payload: dict, _admin: AdminUser) -> dict:
    """Tail of the remote setup log: it is the progress shown in the wizard."""
    from ..services import cloud_manager

    host = str(payload.get("host") or "").strip()
    port = payload.get("port")
    if not host or not port:
        raise AppError(400, "ssh_host_port_required")
    try:
        return cloud_manager.provision_log(
            host,
            int(port),
            user=str(payload.get("user") or "root"),
            lines=int(payload.get("lines") or 80),
        )
    except ValueError as exc:
        raise_mapped_error(400, "cloud_provision_error", exc, logger=logger)
    except Exception as exc:
        # 424, not 502: Cloudflare replaces an origin 502 with its own HTML
        # page, and the wizard showed that page instead of the reason.
        raise_mapped_error(424, "cloud_provision_error", exc, logger=logger)


# --- Gestione Pod RunPod da UI -------------------------------------------------
@router.post("/api/system/cloud/runpod/pods")
def get_runpod_pods(payload: dict, _admin: AdminUser) -> dict:
    """Fetch the RunPod account's Pods."""
    from ..services import cloud_manager

    api_key = _credential(payload, "api_key", "credential_ref")
    if not api_key:
        raise AppError(400, "runpod_key_required")

    try:
        items = cloud_manager.list_runpod_pods(api_key, owner_id=_admin.get("id"))
        return {"items": items}
    except Exception as exc:
        raise_mapped_error(400, "cloud_runpod_error", exc, logger=logger)


@router.post("/api/system/cloud/runpod/create")
def create_runpod(payload: dict, _admin: AdminUser) -> dict:
    """Create a persistent Pod after the administrator's explicit confirmation."""
    from ..services import cloud_manager

    try:
        result = cloud_manager.create_runpod_pod(
            _credential(payload),
            name=payload.get("name", "tabularium-training"),
            image=payload.get("image", "runpod/pytorch:2.1.0-py3.10-cuda11.8.0-devel-ubuntu22.04"),
            gpu_type_ids=payload.get("gpu_type_ids") or [],
            volume_gb=payload.get("volume_gb", 40),
            ports=payload.get("ports") or ["8888/http", "22/tcp"],
            env=payload.get("env") or {},
            interruptible=bool(payload.get("interruptible", False)),
        )
        pod = result.get("pod") or {}
        if pod.get("id") is not None:
            cloud_manager.track_cloud_resource(
                "runpod", pod["id"], owner_id=_admin.get("id"), state="running"
            )
        return result
    except Exception as exc:
        raise_mapped_error(400, "cloud_runpod_error", exc, logger=logger)


@router.post("/api/system/cloud/runpod/control")
def control_runpod(payload: dict, _admin: AdminUser) -> dict:
    """Start or pause a RunPod Pod from the UI."""
    from ..services import cloud_manager

    api_key = _credential(payload)
    pod_id = payload.get("pod_id")
    action = payload.get("action", "stop").strip()

    if not api_key or not pod_id:
        raise AppError(400, "key_and_pod_required")

    try:
        return cloud_manager.control_runpod_pod(
            api_key,
            str(pod_id),
            action,
            owner_id=_admin.get("id"),
        )
    except Exception as exc:
        raise_mapped_error(400, "cloud_runpod_error", exc, logger=logger)


# --- Gestione Modal Serverless da UI -------------------------------------------
@router.get("/api/system/cloud/modal")
def get_modal_status(_admin: AdminUser, template: str | None = None) -> dict:
    """Modal state for a template: CLI, token, task in progress, endpoint of the last deploy."""
    from ..services import modal_manager

    try:
        return modal_manager.status(template)
    except ValueError as exc:
        raise_mapped_error(400, "cloud_modal_error", exc, logger=logger)


@router.post("/api/system/cloud/modal/setup")
def start_modal_setup(_admin: AdminUser) -> dict:
    """Modal authentication: opens the browser to approve the token."""
    from ..services import modal_manager

    try:
        modal_manager.start_setup(owner_id=_admin.get("id"))
    except RuntimeError as exc:
        raise_mapped_error(409, "cloud_conflict", exc, logger=logger)
    return {"ok": True, "status": modal_manager.status()}


@router.post("/api/system/cloud/modal/deploy")
def start_modal_deploy(payload: dict, _admin: AdminUser) -> dict:
    """Deploy the chosen serverless vLLM template (image + weights + endpoint)."""
    from ..services import modal_manager

    template_id = payload.get("template") or None
    try:
        modal_manager.start_deploy(
            template_id=template_id,
            api_key=_credential(payload) or None,
            keep_warm=bool(payload.get("keep_warm", False)),
            owner_id=_admin.get("id"),
        )
    except (RuntimeError, ValueError) as exc:
        code = 409 if isinstance(exc, RuntimeError) else 400
        raise_mapped_error(
            code, "cloud_conflict" if code == 409 else "cloud_modal_error", exc, logger=logger
        )
    return {"ok": True, "status": modal_manager.status(template_id)}


@router.post("/api/system/cloud/modal/publish-checkpoint")
def publish_modal_checkpoint(payload: dict, _admin: AdminUser) -> dict:
    """Upload a complete fine-tuned checkpoint to the Modal volume and deploy it."""
    from ..services import modal_manager

    adapter_id = str(payload.get("adapter_id") or "").strip()
    if not adapter_id:
        raise AppError(400, "finetuned_model_required")
    try:
        modal_manager.start_checkpoint_deploy(
            adapter_id,
            api_key=_credential(payload) or None,
            keep_warm=bool(payload.get("keep_warm", False)),
            owner_id=_admin.get("id"),
        )
    except (RuntimeError, ValueError) as exc:
        code = 409 if isinstance(exc, RuntimeError) else 400
        raise_mapped_error(
            code, "cloud_conflict" if code == 409 else "cloud_modal_error", exc, logger=logger
        )
    return {"ok": True, "status": modal_manager.status("monkeyocrv2")}


@router.post("/api/system/cloud/modal/stop")
def stop_modal_app(payload: dict, _admin: AdminUser) -> dict:
    """Stop the selected Modal app and end its containers."""
    from ..services import modal_manager

    template_id = payload.get("template") or None
    try:
        modal_manager.stop_app(template_id=template_id, owner_id=_admin.get("id"))
    except (RuntimeError, ValueError) as exc:
        code = 409 if isinstance(exc, RuntimeError) else 400
        raise_mapped_error(
            code, "cloud_conflict" if code == 409 else "cloud_modal_error", exc, logger=logger
        )
    return {"ok": True, "status": modal_manager.status(template_id)}
