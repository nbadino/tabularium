"""Persistent bulk recognition runs.

The HTTP connection creates and observes the work; it does not own it. Every page is processed
in a backend worker and the normalised result is saved in SQLite at once, so changing page or
closing the browser does not interrupt the queue. The drafts stay editable from the Studio even
with inference off.
"""

from __future__ import annotations

import copy
import csv
import io
import json
import logging
import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..adapters import runs as runstore
from ..errors import AppError
from . import hardware, inference, prefill, run_documents
from . import ocr as ocrmod
from .i18n import msg
from .model_adapters import get_adapter

log = logging.getLogger(__name__)

_ACTIVE: dict[int, threading.Event] = {}
# Runs the user paused: the worker finishes the page in hand, then waits here
# without calling the model. Kept in memory only: a restart ends every run anyway
# (see `reconcile_runs`), and the pages not done yet can be retried.
_PAUSED: set[int] = set()
_LOCK = threading.Lock()
# How often a paused worker re-checks, and refreshes the heartbeat.
PAUSE_POLL_S = 1.0


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _provider(cfg: dict[str, Any]) -> str:
    active = runstore.active_provider()
    if active:
        return active
    if cfg.get("provider"):
        return str(cfg["provider"])
    url = str(cfg.get("url") or "").lower()
    if "api.cloud.llamaindex.ai" in url or "llamaindex" in url:
        return "llamaindex"
    if ".modal.run" in url:
        return "modal"
    if "runpod" in url:
        return "runpod"
    return "local" if "127.0.0.1" in url or "localhost" in url else "custom"


def _release_inference(
    provider: str,
    resource_id: str | None = None,
    credential_ref: str | None = None,
) -> None:
    """Prevent new calls and release the resource the run used.

    With `stop_policy='disable_inference'` the pact with the user is "at the end of the session
    the GPU is free again". For local serving it means stopping the vLLM process; for a remote
    provider it means stopping **the exact instance** the run recorded (`resource_id`): looking
    for "the first one that comes up" in the account's list would risk shutting down a resource
    other than the one that did the work. When the precise identity is missing (custom endpoint)
    only the client is disabled: less safe, but never destructive towards the wrong resource.

    The Vast panel's tunnel saves only the local URL, not the instance: in that case the
    instance is the one reachable at the active tunnel's SSH endpoint, an identity as precise as
    the id. If it cannot be found even so, it is an error: the run must say the GPU is still on,
    not keep quiet about it.
    """
    inference.save_inference_config({"enabled": False})
    if provider == "local":
        from . import serve_manager

        serve_manager.stop()
        return
    if provider not in ("vast", "runpod"):
        return
    from . import cloud_manager, vault

    if provider == "vast" and not credential_ref:
        credential_ref = "vault:vast_api_key"
    api_key = vault.get(credential_ref) if credential_ref else ""
    if not resource_id and provider == "vast" and api_key:
        tunnel = cloud_manager.get_tunnel_status()
        if tunnel.running:
            found = cloud_manager.vast_instance_at(api_key, tunnel.host, tunnel.port)
            resource_id = str(found) if found is not None else None
    if not resource_id:
        raise RuntimeError(
            f"instance {provider} not identified: the GPU was not stopped, stop it from the Cloud "
            "panel"
        )
    if not api_key:
        raise RuntimeError(
            f"provider credential not available: cannot stop the resource {resource_id} safely"
        )
    if provider == "vast":
        cloud_manager.control_vast_instance(api_key, int(resource_id), "stop")
    else:
        cloud_manager.control_runpod_pod(api_key, str(resource_id), "stop")


def _run_out(row, *, include_items: bool = True, results: str | int = "all") -> dict[str, Any]:
    """A session with its pages.

    `results` decides how much raw model output travels with the pages: `"all"` (export),
    `"none"` (lists) or a page's id (the Studio, which shows only one). The whole output of 200
    pages weighed 4.7 MB, read again every two seconds by a list that does not show it.
    """
    out = dict(row)
    with _LOCK:
        out["paused"] = int(row["id"]) in _PAUSED and out.get("state") in {"queued", "running"}
    if not include_items:
        return out
    items = runstore.items_for_run(int(row["id"]), results=results)

    def _result(item) -> dict[str, Any] | None:
        if results == "all" or (results != "none" and int(item["page_id"]) == int(results)):
            return json.loads(item.get("result_json") or "{}")
        return None

    out["items"] = [dict(item) | {"result": _result(item)} for item in items]
    for item in out["items"]:
        item.pop("result_json", None)
    return out


def get_run(run_id: int, *, results: str | int = "all") -> dict[str, Any]:
    row = runstore.get(run_id)
    if row is None:
        raise AppError(404, "recognition_session_not_found")
    return _run_out(row, results=results)


def list_runs(project_id: int | None = None, limit: int = 50) -> list[dict[str, Any]]:
    return [_run_out(row, include_items=False) for row in runstore.list_runs(project_id, limit)]


def create_run(
    project_id: int,
    page_ids: list[int],
    *,
    engine: str = "model",
    mode: str = "replace_drafts",
    model_mode: str = "native",
    stop_policy: str = "disable_inference",
    owner_id: int | None = None,
    lang: str | None = None,
    profile_id: int | None = None,
) -> dict[str, Any]:
    unique_ids = list(dict.fromkeys(int(value) for value in page_ids))
    if not unique_ids:
        raise AppError(422, "select_a_page")
    if len(unique_ids) > 10000:
        raise AppError(422, "session_page_cap")
    if engine not in {"model", "ocr"}:
        raise AppError(422, "recognition_engine_invalid")
    if mode not in {"merge", "replace_drafts", "replace_all"}:
        raise AppError(422, "update_mode_invalid")
    if stop_policy not in {"none", "disable_inference"}:
        raise AppError(422, "stop_policy_invalid")

    if engine == "model" and profile_id is not None:
        return _create_profile_run(
            project_id,
            unique_ids,
            profile_id,
            mode=mode,
            model_mode=model_mode,
            owner_id=owner_id,
            lang=lang,
        )

    cfg = inference.get_inference_config()
    if engine == "model" and not cfg.get("enabled", True):
        raise AppError(409, "activate_model_first")
    if engine == "model":
        _refuse_host_blocked(str(cfg.get("adapter_id") or ""), lang)
        _refuse_unsupported_document(model_mode, str(cfg.get("adapter_id") or ""), lang)
    try:
        runstore.check(project_id, unique_ids, engine=engine)
        if engine == "model":
            # The declared endpoint must answer BEFORE thousands of pages destined to fail one
            # by one are queued. The probe is short and starts nothing: for a cold serverless it
            # is the right signal to go and wake it up from the Models page, not a false block.
            client_probe = inference.get_vllm_client(timeout=5)
            probe = client_probe.test_connection(timeout=5.0)
            if not probe.get("ok") and str(client_probe.url).startswith(
                ("http://127.0.0.1:", "http://localhost:")
            ):
                try:
                    from . import cloud_manager

                    cloud_manager.reconcile_tunnel()
                    cfg = inference.get_inference_config()
                    probe = inference.get_vllm_client(timeout=5).test_connection(timeout=5.0)
                except Exception:
                    pass
            if not probe.get("ok"):
                raise AppError(
                    409, "model_endpoint_unreachable", params={"url": cfg.get("url") or ""}
                )

        # OCR is an alternative local path: it must not inherit the provider of the previously
        # configured model endpoint (for example Vast.ai), otherwise history and lifecycle
        # describe a cloud resource it does not use.
        provider = _provider(cfg) if engine == "model" else "local"
        run_id = runstore.create(
            project_id,
            unique_ids,
            engine=engine,
            mode=mode,
            model_mode=model_mode,
            stop_policy=stop_policy,
            owner_id=owner_id,
            model_name=(
                str(cfg.get("model") or "")
                if engine == "model"
                else str(getattr(ocrmod.OcrEngine(), "name", "ocr"))
            ),
            adapter_id=str(cfg.get("adapter_id") or "") if engine == "model" else "local-ocr",
            provider=provider,
            endpoint=cfg.get("url") if engine == "model" else None,
            release={
                "resource_id": cfg.get("resource_id"),
                "credential_ref": cfg.get("provider_credential_ref"),
            }
            if engine == "model"
            else None,
        )
    except runstore.ModelBusy as exc:
        raise AppError(409, "recognition_model_busy", params={"run": exc.run_id}) from exc
    except runstore.PagesBusy as exc:
        raise AppError(409, "pages_in_active_run", params={"run": exc.run_id}) from exc
    except runstore.MissingPages as exc:
        raise AppError(404, "consensus_pages_missing") from exc
    _start_worker(run_id)
    return get_run(run_id, results="none")


def _refuse_host_blocked(adapter_id: str, lang: str | None) -> None:
    """Refuse a run this host cannot do at all, before queuing pages that would
    each fail the same way (a PaddleOCR-VL run on a CPU without AVX2 failed all
    527 pages of a document)."""
    from . import model_registry  # noqa: PLC0415

    blocker = model_registry.host_blocker(adapter_id) if adapter_id else None
    if blocker:
        raise AppError(409, f"model_host_{blocker}")


def _refuse_unsupported_document(model_mode: str, adapter_id: str, lang: str | None) -> None:
    """A document run needs a model that parses whole documents: say so instead of
    silently going page by page."""
    if model_mode != "document":
        return
    from .model_adapters import get_adapter  # noqa: PLC0415

    try:
        supported = bool(getattr(get_adapter(adapter_id), "document_parsing", False))
    except ValueError:
        supported = False
    if not supported:
        raise AppError(422, "model_no_document_mode")


def _create_profile_run(
    project_id: int,
    page_ids: list[int],
    profile_id: int,
    *,
    mode: str,
    model_mode: str,
    owner_id: int | None,
    lang: str | None,
) -> dict[str, Any]:
    """A run on a saved model (a compute profile): an API service, reached with the
    API key of the user who starts the run (`model_keys`).

    Nothing is activated, served or stopped: the active model stays as it is, the
    run reaches the saved model as a consensus run does (`client_for_profile`).
    """
    from ..adapters import compute_profiles as profilestore
    from . import model_keys

    profile = profilestore.get(profile_id)
    if profile is None or profile["name"] == "legacy-active":
        raise AppError(404, "saved_model_not_found")
    model_keys.require_usable(profile, owner_id, lang)
    _refuse_host_blocked(str(profile.get("model_adapter_id") or ""), lang)
    _refuse_unsupported_document(model_mode, str(profile.get("model_adapter_id") or ""), lang)
    try:
        run_id = runstore.create(
            project_id,
            page_ids,
            engine="model",
            mode=mode,
            model_mode=model_mode,
            stop_policy="none",
            owner_id=owner_id,
            model_name=str(profile.get("name") or profile.get("served_model_name") or ""),
            adapter_id=str(profile.get("model_adapter_id") or ""),
            provider=str(profile.get("provider") or "custom"),
            endpoint=str(profile.get("endpoint") or "") or None,
            profile_id=profile_id,
        )
    except runstore.PagesBusy as exc:
        raise AppError(409, "pages_in_active_run", params={"run": exc.run_id}) from exc
    except runstore.MissingPages as exc:
        raise AppError(404, "consensus_pages_missing") from exc
    _start_worker(run_id)
    return get_run(run_id, results="none")


def _start_worker(run_id: int) -> None:
    cancel = threading.Event()
    with _LOCK:
        _ACTIVE[run_id] = cancel
    threading.Thread(
        target=_worker,
        args=(run_id, cancel),
        name=f"recognition-{run_id}",
        daemon=True,
    ).start()


_DB_STATUS_LOCK = threading.Lock()


def _mark_item(item_id: int, state: str, **values: Any) -> None:
    with _DB_STATUS_LOCK:
        runstore.mark_item(item_id, state, **values)


def _refresh_counts(run_id: int) -> None:
    with _DB_STATUS_LOCK:
        runstore.refresh_counts(run_id)


def _effective_page_workers(run, client) -> int:
    """Concurrent pages in flight for adapters backed by continuous batching."""
    if client is None:
        return 1
    declared = int(getattr(getattr(client, "adapter", None), "bulk_page_concurrency", 1) or 1)
    if declared <= 1:
        return 1
    if str(run.get("provider") or "") == "local":
        try:
            mem_gb = float(hardware.summary().get("memory_gb") or 0)
        except Exception:  # noqa: BLE001
            mem_gb = 0.0
        if 0 < mem_gb <= 16:
            return min(declared, 2)
    return declared


def _recognize_page(run, item, opts, client, engine, cancel: threading.Event):
    """Recognise a page: blocks emitted, summary, error if any."""
    blocks: list[dict[str, Any]] = []
    summary: dict[str, Any] | None = None
    failure: str | None = None
    events = (
        prefill.model_prelabel_events(
            run["project_id"],
            [item["page_id"]],
            opts,
            client,
            "it",
            cancel_event=cancel,
        )
        if client is not None
        else prefill.ocr_prelabel_events(run["project_id"], [item["page_id"]], opts, engine, "it")
    )
    try:
        for event in events:
            if event["type"] == "block":
                blocks.append(event["block"])
                # Persist each emitted block immediately.  The run API
                # is also the live transport for the Studio: polling
                # it must not wait for the whole page to finish.
                _mark_item(
                    item["id"],
                    "running",
                    detected=len(blocks),
                    result_json=json.dumps(
                        {"summary": summary, "blocks": blocks},
                        ensure_ascii=False,
                    ),
                )
            elif event["type"] == "page_done":
                summary = event["summary"]
            elif event["type"] == "error":
                failure = str(event.get("message") or "recognition failed")
    except Exception as exc:  # noqa: BLE001
        failure = str(exc)
    return blocks, summary, failure


# How long to wait for the restarted local server to answer: with the weights already cached MLX
# takes 20–60 s; the margin covers a slow Mac or one under pressure.
RECOVERY_READY_TIMEOUT_S = 240


def _recover_local_server(run, cancel: threading.Event) -> bool:
    """Restart the model's local server when it died; true when it now answers.

    It holds only for the models served on this machine: a remote endpoint cannot be restarted
    from here. If the server is still alive the error was another one, and retrying would not
    help.
    """
    if run["engine"] != "model" or str(run["provider"] or "") != "local" or not run["adapter_id"]:
        return False
    from urllib.parse import urlparse

    from . import serve_manager

    # The server exits shortly after the fault: leave time to notice.
    deadline = time.monotonic() + 5
    while serve_manager.get_status().running and time.monotonic() < deadline:
        time.sleep(0.5)
    if serve_manager.get_status().running:
        return False
    port = urlparse(str(run["endpoint"] or "")).port or 8888
    try:
        serve_manager.start_async(str(run["adapter_id"]), port=port, owner_id=run["owner_id"])
    except (ValueError, RuntimeError):
        return False
    deadline = time.monotonic() + RECOVERY_READY_TIMEOUT_S
    while time.monotonic() < deadline and not cancel.is_set():
        status = serve_manager.get_status()
        progress = serve_manager.progress(status)
        if progress["phase"] == "ready":
            return True
        if progress["error"] or not (status.running or status.starting):
            return False
        time.sleep(2)
    return False


def _worker(run_id: int, cancel: threading.Event) -> None:
    run = None
    try:
        # Inside the try: a start that fails (e.g. "database is locked") must still
        # end the run and free `_ACTIVE`, or "model busy" holds until a restart.
        run = runstore.start(run_id, _now())
        if run is None:
            return
        # A run resumed after a restart keeps the pages it had already read.
        items = [
            item
            for item in runstore.items_for_run(run_id, results="none")
            if item["state"] == "queued"
        ]
        opts = prefill.PrelabelOptions(
            mode=run["mode"],
            # A document run stores each page through the model's native path.
            model_mode="native" if run["model_mode"] == "document" else run["model_mode"],
            recognition_run_id=run_id,
        )
        client = None
        if run["engine"] == "model":
            profile_id = runstore.run_profile_id(run["job_id"])
            if profile_id is None:
                client = inference.get_vllm_client()
            else:
                from ..adapters import compute_profiles as profilestore
                from . import model_keys

                profile = profilestore.get(profile_id)
                if profile is None:
                    raise RuntimeError("the saved model of this session was deleted")
                try:
                    key = model_keys.key_for(profile, run["owner_id"])
                except model_keys.MissingKey as exc:
                    # Stored in English, the default language `localize_detail` reads back.
                    raise RuntimeError(msg("saved_model_key_missing", name=exc.name)) from exc
                client = inference.client_for_profile(profile, api_key=key)
        engine = ocrmod.OcrEngine() if run["engine"] == "ocr" else None
        if engine is not None and not engine.available:
            raise RuntimeError("no local OCR engine available")

        # A model that parses whole documents gets the pages together, so it can
        # use cross-page context; every other model goes page by page.
        as_document = (
            client is not None
            and getattr(getattr(client, "adapter", None), "document_parsing", False)
            and run["model_mode"] == "document"
        )
        if as_document:
            _recognize_as_document(run_id, run, items, opts, client, cancel)
        same_error = _SameErrorStop()
        page_workers = (
            1 if as_document else min(_effective_page_workers(run, client), max(1, len(items)))
        )
        if page_workers > 1 and not as_document:
            sem = threading.BoundedSemaphore(page_workers)
            recovery_lock = threading.Lock()
            spawned: list[threading.Thread] = []

            def _run_concurrent_item(it, page_client) -> None:
                try:
                    blocks, summary, failure = _recognize_page(
                        run, it, opts, page_client, engine, cancel
                    )
                    if failure and not blocks and not cancel.is_set():
                        with recovery_lock:
                            recovered = _recover_local_server(run, cancel)
                        if recovered and not cancel.is_set():
                            _mark_item(it["id"], "running", error=None)
                            blocks, summary, failure = _recognize_page(
                                run, it, opts, page_client, engine, cancel
                            )
                    same_error.note(failure)
                    _finish_item(run_id, it, blocks, summary, failure, cancel)
                finally:
                    sem.release()

            for item in items:
                _wait_while_paused(run_id, cancel)
                acquired = False
                while not cancel.is_set():
                    if sem.acquire(timeout=0.2):
                        acquired = True
                        break
                if acquired:
                    _wait_while_paused(run_id, cancel)
                if cancel.is_set():
                    if acquired:
                        sem.release()
                    _mark_item(item["id"], "cancelled", ended_at=_now())
                    _refresh_counts(run_id)
                    continue
                if same_error.message:
                    sem.release()
                    _finish_item(run_id, item, [], None, same_error.message, cancel)
                    continue
                _mark_item(item["id"], "running", started_at=_now(), error=None)
                item_client = copy.copy(client) if client is not None else None
                if item_client is not None and hasattr(item_client, "_next_page_prefetch"):
                    item_client._next_page_prefetch = None
                t = threading.Thread(
                    target=_run_concurrent_item,
                    args=(item, item_client),
                    name=f"recognition-{run_id}-p{item['page_id']}",
                    daemon=True,
                )
                t.start()
                spawned.append(t)

            for t in spawned:
                t.join()
        else:
            for item in () if as_document else items:
                _wait_while_paused(run_id, cancel)
                if cancel.is_set():
                    _mark_item(item["id"], "cancelled", ended_at=_now())
                    _refresh_counts(run_id)
                    continue
                if same_error.message:
                    _finish_item(run_id, item, [], None, same_error.message, cancel)
                    continue
                _mark_item(item["id"], "running", started_at=_now(), error=None)
                blocks, summary, failure = _recognize_page(run, item, opts, client, engine, cancel)
                # A local server that died halfway (on a small Mac the GPU can time out and the
                # server exits) must not make the page fail: it is restarted and the page is retried
                # once. Only if the failed attempt wrote nothing, so no blocks are duplicated.
                if (
                    failure
                    and not blocks
                    and not cancel.is_set()
                    and _recover_local_server(run, cancel)
                ):
                    _mark_item(item["id"], "running", error=None)
                    blocks, summary, failure = _recognize_page(
                        run, item, opts, client, engine, cancel
                    )
                same_error.note(failure)
                _finish_item(run_id, item, blocks, summary, failure, cancel)

        counts = runstore.count_items(run_id)
        if cancel.is_set():
            state = "cancelled"
        elif counts.get("failed", 0):
            state = "finished_with_errors"
        else:
            state = "finished"
        runstore.finish(
            run_id,
            run["job_id"],
            state=state,
            job_state="finished" if state.startswith("finished") else "stopped",
            ended=_now(),
        )
        if run["stop_policy"] == "disable_inference" and run["engine"] == "model":
            try:
                target = runstore.release_target(run["job_id"])
                _release_inference(
                    str(run["provider"]),
                    resource_id=target.get("resource_id"),
                    credential_ref=target.get("credential_ref"),
                )
            except Exception as exc:  # noqa: BLE001
                # Recognition and its results are already concluded: a problem in releasing the
                # GPU must not turn them into a failed run. It does remain a visible state to
                # resolve.
                runstore.set_error(
                    run_id,
                    f"results saved, but the model was not stopped: {exc}",
                )
    except Exception as exc:  # noqa: BLE001
        runstore.fail(run_id, run["job_id"] if run else None, error=str(exc), ended=_now())
    finally:
        with _LOCK:
            _ACTIVE.pop(run_id, None)
            _PAUSED.discard(run_id)


# Pages failing in a row with the same error before the run gives up on the rest: a dead endpoint
# or a missing runtime used to cost the whole document, and the GPU's time. Higher than the
# comparison's limit, because here a few unreadable scans in a row are the pages' fault.
STOP_AFTER_SAME_ERRORS = 10


class _SameErrorStop:
    """Counts the pages failing in a row with the same error, whichever thread read them."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._last: str | None = None
        self._streak = 0
        self.message: str | None = None

    def note(self, failure: str | None) -> None:
        from .consensus import error_signature, is_transient  # noqa: PLC0415

        with self._lock:
            # A busy gateway is not a broken one: it neither counts nor clears the streak.
            if failure and is_transient(failure):
                return
            signature = error_signature(failure) if failure else None
            self._streak = self._streak + 1 if signature and signature == self._last else 1
            self._last = signature
            if signature and self._streak >= STOP_AFTER_SAME_ERRORS and self.message is None:
                self.message = msg("recognition_stopped", None, n=self._streak, error=failure)


def _finish_item(run_id: int, item, blocks, summary, failure, cancel: threading.Event) -> None:
    """Store the outcome of one page and refresh the run's counts."""
    if cancel.is_set() and summary is None:
        _mark_item(item["id"], "cancelled", ended_at=_now())
    elif failure or summary is None:
        _mark_item(item["id"], "failed", error=failure or "no result", ended_at=_now())
    else:
        raw = {"summary": summary, "blocks": blocks}
        _mark_item(
            item["id"],
            "finished",
            detected=int(summary.get("detected", 0)),
            inserted=int(summary.get("inserted", 0)),
            result_json=json.dumps(raw, ensure_ascii=False),
            ended_at=_now(),
        )
    _refresh_counts(run_id)


class _PrecomputedPage:
    """The run's client, whose `end2end` returns this page's share of a
    whole-document response instead of calling the model again."""

    def __init__(self, client, raw: str) -> None:
        self._client = client
        self._raw = raw

    def __getattr__(self, name: str):
        return getattr(self._client, name)

    def end2end(self, image, *args, **kwargs):
        return self._client.end2end(image, *args, precomputed=self._raw, **kwargs)


def _recognize_as_document(run_id: int, run, items, opts, client, cancel: threading.Event) -> None:
    """Recognize the run's pages as one document (`document_recognition`), in book
    order; every page is then stored by the same pipeline as a single page."""
    from ..adapters import pages as pagestore  # noqa: PLC0415
    from . import document_recognition  # noqa: PLC0415
    from . import pages as pagesvc  # noqa: PLC0415

    ordered = sorted(
        items,
        key=lambda it: (str(it.get("rel_path") or ""), int(it.get("pdf_page") or 0), int(it["id"])),
    )
    handled: set[int] = set()
    unread: list[dict] = []

    def load_image(item):
        row = pagestore.get(int(item["page_id"]))
        image = pagesvc.load_source_image(row) if row is not None else None
        if image is None:
            raise RuntimeError(f"page {item['page_id']}: image not available")
        return image

    def recognize_alone(item, page_client) -> None:
        handled.add(int(item["id"]))
        _mark_item(item["id"], "running", started_at=_now(), error=None)
        blocks, summary, failure = _recognize_page(run, item, opts, page_client, None, cancel)
        _finish_item(run_id, item, blocks, summary, failure, cancel)

    def save_page(item, segment: str) -> None:
        # After a page loops up to `max_page_tokens` the model can close the next one
        # without reading it (seen on an A40 run): an empty page is read alone, once
        # the document's stream is over.
        if client.adapter.parse_layout(segment):
            recognize_alone(item, _PrecomputedPage(client, "<PAGE>" + segment))
        else:
            unread.append(item)

    document_recognition.recognize(
        ordered,
        client=client,
        load_image=load_image,
        save_page=save_page,
        fallback_page=lambda item: recognize_alone(item, client),
        cancel=cancel,
        before_request=lambda: _wait_while_paused(run_id, cancel),
        log=log.info,
    )
    for item in unread:
        _wait_while_paused(run_id, cancel)
        if cancel.is_set():
            break
        recognize_alone(item, client)
    for item in ordered:
        if int(item["id"]) not in handled:
            _mark_item(item["id"], "cancelled", ended_at=_now())
    _refresh_counts(run_id)


def _wait_while_paused(run_id: int, cancel: threading.Event) -> None:
    """Hold the queue between two pages while the run is paused (a stop ends it)."""
    while not cancel.is_set():
        with _LOCK:
            if run_id not in _PAUSED:
                return
        _refresh_counts(run_id)
        cancel.wait(PAUSE_POLL_S)


# --- results read elsewhere -----------------------------------------------------
# How far a box may reach past the page before the result is taken for another scan's.
IMPORT_BOX_TOLERANCE = 0.02
IMPORT_CHUNK = 5000


class _ImportedPage:
    """A client whose native page is a result the model produced before, read from a file.

    It stands where `VllmClient` does in the prefill, so an imported page goes through
    the same label resolution, table parsing and draft rules as a page read now. It has
    no model behind it: anything but the native page (a table crop fallback, say) fails
    and is reported on the block.
    """

    def __init__(self, adapter, model: str, payload: dict) -> None:
        self.adapter = adapter
        self.model = model
        self.last_trace: dict[str, Any] = {}
        self._payload = payload

    def __getattr__(self, name: str):
        if name.endswith("_native_page"):
            return self._native_page
        raise AttributeError(f"an imported result has no model to call: {name}")

    def _native_page(self, image, **_kwargs) -> list[dict]:
        return self.adapter.parse_native_result(self._payload)


def _imported_payload(path: Path, page: dict[str, Any]) -> dict:
    """The file as the gateway's reply for this page, or a ValueError saying why not."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"{path.name}: not a readable JSON file ({exc})") from exc
    blocks = data.get("blocks") if isinstance(data, dict) else None
    if not isinstance(blocks, list):
        raise ValueError(f"{path.name}: no `blocks` list")
    width, height = int(page["width"] or 0), int(page["height"] or 0)
    if width <= 0 or height <= 0:
        raise ValueError(f"page {page['id']} has no known size")
    for block in blocks:
        box = block.get("bbox") if isinstance(block, dict) else None
        if not isinstance(box, (list, tuple)) or len(box) != 4:
            raise ValueError(f"{path.name}: a block without a four-number box")
        x0, y0, x1, y1 = (float(value) for value in box)
        if (
            min(x0, y0) < -IMPORT_BOX_TOLERANCE * max(width, height)
            or x1 > width * (1 + IMPORT_BOX_TOLERANCE)
            or y1 > height * (1 + IMPORT_BOX_TOLERANCE)
        ):
            raise ValueError(
                f"{path.name}: a box ({x0:.0f},{y0:.0f},{x1:.0f},{y1:.0f}) does not fit the "
                f"page ({width}x{height}): the result was read on another image"
            )
    # The reader's boxes are in the pixels of the scan; the page knows its size.
    return {**data, "width": width, "height": height}


def import_results(
    project_id: int,
    source: str | Path,
    *,
    adapter_id: str,
    statuses: tuple[str, ...] = ("new",),
    mode: str = "replace_drafts",
    owner_id: int | None = None,
    limit: int | None = None,
    chunk: int = IMPORT_CHUNK,
    dry_run: bool = False,
    again: bool = False,
    progress=None,
) -> dict[str, Any]:
    """Store results a model produced elsewhere as recognition runs of this project.

    `source` holds one `<page id>.json` per page: what the Indra gateway's reader
    returns for it (`blocks` with a label, a box in the scan's pixels and the text).
    Every selected page is written by the prefill itself, in `mode` (by default the
    unverified drafts are replaced and what a person drew or verified stays), and the
    work is recorded as recognition runs with provider `import`, `chunk` pages each.

    Left out, and counted in the report: files of no page of the project, pages whose
    status is not in `statuses`, and pages whose canvas is a straightened master (the
    boxes were read on the original pixels), and pages an earlier import of this model
    already wrote, so an interrupted import is resumed by running it again (`again`
    writes them once more). `dry_run` returns the plan and writes nothing. Raises
    ValueError for a request that cannot be honoured at all.
    """
    from ..adapters import pages as pagestore
    from . import pages as pagesvc

    folder = Path(source).expanduser()
    if not folder.is_dir():
        raise ValueError(f"not a directory: {folder}")
    if mode not in {"merge", "replace_drafts"}:
        raise ValueError("an import may merge or replace drafts, never replace verified work")
    if chunk < 1:
        raise ValueError("chunk must be at least 1")
    adapter = get_adapter(adapter_id)
    if getattr(adapter, "native_runner", None) != "indra":
        raise ValueError(
            f"'{adapter_id}': results can be imported for the models of the Indra gateway only"
        )
    files = {
        int(path.stem): path
        for path in folder.iterdir()
        if path.suffix == ".json" and path.stem.isdigit()
    }
    pages = {
        int(page["id"]): page
        for page in pagestore.all_for_project(project_id)
        if int(page["id"]) in files
    }
    done = set() if again else runstore.pages_imported(project_id, adapter_id)
    skipped_status: dict[str, int] = {}
    transformed = 0
    already = 0
    selected: list[int] = []
    for page_id in sorted(pages):
        page = pages[page_id]
        if page["status"] not in statuses:
            skipped_status[page["status"]] = skipped_status.get(page["status"], 0) + 1
        elif page_id in done:
            already += 1
        elif pagesvc.has_active_transform(page):
            transformed += 1
        else:
            selected.append(page_id)
    if limit is not None:
        selected = selected[: max(0, int(limit))]
    report: dict[str, Any] = {
        "dry_run": dry_run,
        "files": len(files),
        "selected": len(selected),
        "skipped": {
            "not_in_project": len(files) - len(pages),
            "status": skipped_status,
            "transformed": transformed,
            "already_imported": already,
        },
        "runs": [],
        "imported": 0,
        "failed": 0,
    }
    if dry_run or not selected:
        return report

    model = str(adapter.capabilities.served_model_name or adapter_id)
    for start in range(0, len(selected), chunk):
        page_ids = selected[start : start + chunk]
        try:
            run_id = runstore.create(
                project_id,
                page_ids,
                engine="model",
                mode=mode,
                model_mode="native",
                stop_policy="none",
                owner_id=owner_id,
                model_name=model,
                adapter_id=adapter_id,
                provider="import",
                endpoint=None,
            )
        except runstore.ModelBusy as exc:
            raise ValueError(
                f"recognition #{exc.run_id} is running: import when it has ended"
            ) from exc
        except runstore.PagesBusy as exc:
            raise ValueError(f"some pages are in the running recognition #{exc.run_id}") from exc
        report["runs"].append(run_id)
        counts = _run_import(run_id, adapter, model, files, pages, progress)
        report["imported"] += counts.get("finished", 0)
        report["failed"] += counts.get("failed", 0)
    return report


def _run_import(
    run_id: int, adapter, model: str, files: dict, pages: dict, progress
) -> dict[str, int]:
    """One import run, in the caller's thread: a page per file, as `_worker` does."""
    cancel = threading.Event()
    run = None
    try:
        run = runstore.start(run_id, _now())
        opts = prefill.PrelabelOptions(
            mode=run["mode"],
            model_mode="native",
            recognition_run_id=run_id,
            keep_source_pixels=True,
            # The labels are the model's: a block is not re-guessed from the pixels.
            # (The geometric check also costs about a second per block.)
            table_promote=False,
        )
        for item in runstore.items_for_run(run_id, results="none"):
            page_id = int(item["page_id"])
            _mark_item(item["id"], "running", started_at=_now(), error=None)
            try:
                client = _ImportedPage(
                    adapter, model, _imported_payload(files[page_id], pages[page_id])
                )
            except ValueError as exc:
                blocks, summary, failure = [], None, str(exc)
            else:
                blocks, summary, failure = _recognize_page(run, item, opts, client, None, cancel)
            _finish_item(run_id, item, blocks, summary, failure, cancel)
            if progress is not None:
                progress(page_id, failure)
        counts = runstore.count_items(run_id)
        runstore.finish(
            run_id,
            run["job_id"],
            state="finished_with_errors" if counts.get("failed", 0) else "finished",
            job_state="finished",
            ended=_now(),
        )
        return counts
    except BaseException as exc:
        # An interrupted import (Ctrl-C included) must not leave a run that looks alive.
        runstore.fail(
            run_id,
            run["job_id"] if run else None,
            error=str(exc) or type(exc).__name__,
            ended=_now(),
        )
        raise


def cancel_run(run_id: int) -> dict[str, Any]:
    run = get_run(run_id, results="none")
    if run["state"] not in {"queued", "running"}:
        return run
    with _LOCK:
        event = _ACTIVE.get(run_id)
    if event is not None:
        event.set()
    return get_run(run_id, results="none")


def _set_paused(run_id: int, paused: bool, lang: str | None = None) -> dict[str, Any]:
    run = get_run(run_id, results="none")
    with _LOCK:
        live = run_id in _ACTIVE
        if live and run["state"] in {"queued", "running"}:
            if paused:
                _PAUSED.add(run_id)
            else:
                _PAUSED.discard(run_id)
    if not live or run["state"] not in {"queued", "running"}:
        raise AppError(409, "run_not_active")
    runstore.set_paused(run["job_id"], paused)
    return get_run(run_id, results="none")


def pause_run(run_id: int, lang: str | None = None) -> dict[str, Any]:
    """Stop calling the model after the page in hand; `resume_run` picks up from there."""
    return _set_paused(run_id, True, lang)


def resume_run(run_id: int, lang: str | None = None) -> dict[str, Any]:
    return _set_paused(run_id, False, lang)


def retry_failed_run(
    run_id: int,
    *,
    owner_id: int | None = None,
    allow_stop: bool = False,
    lang: str | None = None,
) -> dict[str, Any]:
    run = get_run(run_id, results="none")
    if run["state"] in {"queued", "running"}:
        raise AppError(409, "wait_session_end")
    page_ids = [
        int(item["page_id"]) for item in run["items"] if item["state"] in {"failed", "cancelled"}
    ]
    if not page_ids:
        raise AppError(409, "session_no_retry_pages")
    # A run on a saved model is retried on the same model (with the retrier's key),
    # never on whatever model is active now.
    profile_id = (
        runstore.run_profile_id(run["job_id"])
        if run["engine"] == "model" and run.get("job_id")
        else None
    )
    return create_run(
        int(run["project_id"]),
        page_ids,
        engine=str(run["engine"]),
        mode=str(run["mode"]),
        model_mode=str(run["model_mode"]),
        stop_policy=str(run["stop_policy"]) if allow_stop else "none",
        owner_id=owner_id,
        lang=lang,
        profile_id=profile_id,
    )


def reconcile_runs() -> None:
    """A restart loses neither the finished results nor the queue: it goes on from there."""
    # The lifespan can be reopened by the same process (test client, controlled reloads). In
    # that case the threads still alive are not interrupted runs and must not be reconciled as
    # failed.
    with _LOCK:
        active_ids = set(_ACTIVE)
    resumed = runstore.reconcile(
        active_ids,
        message="backend restarted during the recognition; retry only the pages not completed",
        ended=_now(),
    )
    for run_id, paused in resumed:
        if paused:
            _PAUSED.add(run_id)
        _start_worker(run_id)


def export_run(run_id: int, scope: str, collection: int | str | None = None) -> dict[str, Any]:
    """The run's pages and blocks; `collection` limits them to one collection
    (an id, or `"none"` for the pages without one)."""
    run = get_run(run_id)
    if scope not in {"raw", "reviewed"}:
        raise AppError(422, "export_invalid")
    items = run["items"]
    collection_out = None
    if collection is not None:
        from ..adapters import collections as collectionstore  # noqa: PLC0415

        project_id = int(run["project_id"])
        of_page = collectionstore.page_collections(project_id)
        if collection == "none":
            wanted = None
            collection_out = {"id": None, "name": None}
        else:
            wanted = int(collection)
            collection_out = {"id": wanted, "name": collectionstore.names(project_id).get(wanted)}
        items = [item for item in items if of_page.get(item["page_id"]) == wanted]
    pages: list[dict[str, Any]] = []
    for item in items:
        if scope == "raw":
            blocks = item.get("result", {}).get("blocks", [])
        else:
            # A block that goes on across a page keeps that mark from the run's
            # output (a document run), so the exports can join the pieces.
            continuation = {
                raw.get("id"): raw["continuation"]
                for raw in ((item.get("result") or {}).get("blocks") or [])
                if raw.get("continuation")
            }
            blocks = []
            for block in runstore.reviewed_blocks(item["page_id"]):
                value = dict(block)
                value["points"] = json.loads(value["points"] or "[]")
                if value.get("id") in continuation:
                    value["continuation"] = continuation[value["id"]]
                blocks.append(value)
        if scope == "reviewed":
            grids = runstore.table_grids(
                [int(b["id"]) for b in blocks if b.get("label") == run_documents.TABLE]
            )
            for block in blocks:
                if block.get("id") in grids:
                    block["grid"] = grids[block["id"]]
        pages.append(
            {
                "page_id": item["page_id"],
                "rel_path": item["rel_path"],
                "pdf_page": item.get("pdf_page"),
                "state": item["state"],
                "blocks": blocks,
            }
        )

    return {
        "schema": "tabularium-recognition-export/v1",
        "scope": scope,
        "run": {
            key: run[key]
            for key in (
                "id",
                "project_id",
                "model_name",
                "adapter_id",
                "provider",
                "endpoint",
                "created_at",
                "ended_at",
            )
        },
        "collection": collection_out,
        "pages": pages,
    }


EXPORT_FORMATS = (
    "json",
    "text",
    "csv",
    "markdown",
    "pdf",
    "page_zip",
    "alto_zip",
    "tei_xml",
    "docx",
)
_EXTENSIONS = {
    "json": "json",
    "text": "txt",
    "csv": "csv",
    "markdown": "md",
    "pdf": "pdf",
    "page_zip": "zip",
    "alto_zip": "zip",
    "tei_xml": "xml",
    "docx": "docx",
}


def _block_tags_for_exported(exported: dict[str, Any]) -> dict[int, list[dict[str, Any]]]:
    """Load standoff tags for reviewed blocks; raw model output has none."""
    if exported.get("scope") != "reviewed":
        return {}
    ids = [
        int(block["id"])
        for page in exported["pages"]
        for block in page["blocks"]
        if block.get("id") is not None
    ]
    return runstore.block_tags(ids)


def _run_export_items(
    exported: dict[str, Any],
    *,
    allowed_tag_types: set[str] | None = None,
) -> list[dict[str, Any]]:
    from ..adapters import pages as pagestore  # noqa: PLC0415
    from . import export_formats  # noqa: PLC0415

    grids = _table_grids(exported)
    all_tags = _block_tags_for_exported(exported)
    items: list[dict[str, Any]] = []
    for page in exported["pages"]:
        row = pagestore.get(int(page["page_id"]))
        page_dict: dict[str, Any] = (
            dict(row)
            if row is not None
            else {
                "id": int(page["page_id"]),
                "rel_path": page.get("rel_path") or "",
                "pdf_page": page.get("pdf_page"),
                "abs_path": "",
                "width": 0,
                "height": 0,
            }
        )
        page_tables: dict[int, dict[str, Any]] = {}
        page_tags: dict[int, list[dict[str, Any]]] = {}
        for block in page["blocks"]:
            bid = block.get("id")
            if bid is not None:
                int_bid = int(bid)
                if int_bid in grids:
                    page_tables[int_bid] = grids[int_bid]
                if int_bid in all_tags:
                    page_tags[int_bid] = export_formats.filter_block_tags(
                        all_tags[int_bid], allowed_tag_types
                    )
        items.append(
            {
                "page": page_dict,
                "blocks": page["blocks"],
                "tables": page_tables,
                "tags": page_tags,
            }
        )
    return items


def export_document(
    run_id: int,
    scope: str,
    fmt: str,
    collection: int | str | None = None,
    *,
    include_mets: bool = True,
    include_images: bool = False,
    page_ids: str | None = None,
    labels: str | None = None,
    tag_mode: str = "all",
    tag_types: str | None = None,
    page_breaks: bool = True,
    line_breaks: bool = False,
    include_page_headers: bool = True,
    lang: str | None = None,
) -> tuple[Any, str]:
    """The run export in `fmt`, and the file name to give it.

    `json` is the export dict, `text`/`csv`/`markdown` a string, `tei_xml` XML
    bytes, and `pdf`/`docx`/`page_zip`/`alto_zip` iterators of bytes produced
    page by page: a long document starts downloading at once instead of waiting,
    behind a proxy timeout, for the whole file.
    """
    from . import docx_export, export_formats  # noqa: PLC0415

    if fmt not in EXPORT_FORMATS:
        raise AppError(422, "export_invalid")
    try:
        wanted_page_ids = export_formats.parse_export_page_ids(page_ids)
        wanted_labels = export_formats.parse_export_labels(labels)
        allowed_tag_types = export_formats.parse_export_tag_filter(tag_mode, tag_types)
    except ValueError as exc:
        raise AppError(422, "export_invalid") from exc

    exported = export_run(run_id, scope, collection)
    if wanted_page_ids is not None:
        exported["pages"] = [p for p in exported["pages"] if int(p["page_id"]) in wanted_page_ids]
        if not exported["pages"]:
            raise AppError(400, "export_no_pages")
    if wanted_labels is not None:
        for page in exported["pages"]:
            page["blocks"] = [
                b for b in page["blocks"] if str(b.get("label") or "") in wanted_labels
            ]

    stem = run_documents.download_stem(exported)
    filename = f"{stem}.{_EXTENSIONS[fmt]}"
    if fmt in {"page_zip", "alto_zip"}:
        suffix = "page" if fmt == "page_zip" else "alto"
        return (
            _run_archival_zip(
                exported,
                xml_format=suffix,
                include_mets=include_mets,
                include_images=include_images,
                title=stem,
                allowed_tag_types=allowed_tag_types,
                lang=lang,
            ),
            f"{stem}-{suffix}.zip",
        )
    if fmt == "tei_xml":
        items = _run_export_items(exported, allowed_tag_types=allowed_tag_types)
        if not items:
            raise AppError(400, "export_no_pages")
        xml_bytes = export_formats.build_tei_xml(
            items,
            title=stem,
            source_description=f"Recognition run #{run_id}",
            allowed_tag_types=allowed_tag_types,
        )
        return xml_bytes, f"{stem}-tei.xml"
    if fmt == "docx":
        items = _run_export_items(exported, allowed_tag_types=allowed_tag_types)
        if not items:
            raise AppError(400, "export_no_pages")
        return (
            docx_export.stream_docx(
                items,
                title=stem,
                page_breaks=page_breaks,
                line_breaks=line_breaks,
                include_page_headers=include_page_headers,
                allowed_tag_types=allowed_tag_types,
            ),
            filename,
        )
    if fmt == "text":
        return _run_text(exported, _table_grids(exported)), filename
    if fmt == "csv":
        return _run_csv(exported, _table_grids(exported)), filename
    if fmt == "markdown":
        return run_documents.run_markdown(exported, _table_grids(exported)), filename
    if fmt == "pdf":
        return _run_pdf(exported), filename
    return exported, filename


def _run_archival_zip(
    exported: dict[str, Any],
    *,
    xml_format: str,
    include_mets: bool,
    include_images: bool,
    title: str,
    allowed_tag_types: set[str] | None = None,
    lang: str | None = None,
):
    from . import export_formats  # noqa: PLC0415

    items = _run_export_items(exported, allowed_tag_types=allowed_tag_types)
    if not items:
        raise AppError(400, "export_no_pages")
    return export_formats.stream_archival_zip(
        items,
        xml_format=xml_format,
        include_mets=include_mets,
        include_images=include_images,
        title=title,
        allowed_tag_types=allowed_tag_types,
    )


def _block_table_text(block: dict[str, Any], grids: dict[int, dict] | None) -> str:
    """Plain tab-separated table text from a saved grid or HTML table, or ''."""
    if block.get("label") != run_documents.TABLE:
        return ""
    bid = block.get("id")
    grid = grids.get(int(bid)) if (grids and bid is not None) else None
    table = run_documents.block_table(block, grid)
    if table is None:
        return ""
    return "\n".join("\t".join(str(cell) for cell in row) for row in table.rows).strip()


def _block_text(block: dict[str, Any], grids: dict[int, dict] | None) -> str:
    """Text for a single block, falling back to saved table grid cells."""
    raw = str(block.get("content") or "").strip()
    if block.get("label") == run_documents.TABLE:
        bid = block.get("id")
        grid = grids.get(int(bid)) if (grids and bid is not None) else None
        if grid is not None or not raw:
            table_txt = _block_table_text(block, grids)
            if table_txt:
                return table_txt
    return raw


def _run_text(exported: dict[str, Any], grids: dict[int, dict] | None = None) -> str:
    """The readable export, by page and block."""
    sections: list[str] = []
    for page in exported["pages"]:
        content = [txt for block in page["blocks"] if (txt := _block_text(block, grids))]
        sections.append(f"=== {page['rel_path']} ===\n" + "\n\n".join(content))
    return "\n\n".join(sections).rstrip() + "\n"


def _table_grids(exported: dict[str, Any]) -> dict[int, dict]:
    """The saved grids of the reviewed tables; the raw output has none."""
    if exported["scope"] != "reviewed":
        return {}
    ids = [
        int(block["id"])
        for page in exported["pages"]
        for block in page["blocks"]
        if block.get("label") == "Table" and block.get("id") is not None
    ]
    return runstore.table_grids(ids)


def _run_pdf(exported: dict[str, Any]):
    from ..adapters import pages as pagestore  # noqa: PLC0415
    from . import pages as pagesvc  # noqa: PLC0415
    from . import searchable_pdf  # noqa: PLC0415

    grids = _table_grids(exported)

    def page_inputs():
        for page in exported["pages"]:
            row = pagestore.get(int(page["page_id"]))
            image = None
            if row is not None:
                try:
                    image = pagesvc.load_source_image(row)
                except Exception:  # noqa: BLE001 - one unreadable scan must not truncate the file
                    log.warning(
                        "searchable PDF: page %s has no readable image",
                        page["page_id"],
                        exc_info=True,
                    )
            yield searchable_pdf.PdfPageInput(
                image=image,
                dpi=searchable_pdf.page_dpi(row, image),
                blocks=page["blocks"],
                grids=grids,
                size_px=(int(row["width"] or 0), int(row["height"] or 0)) if row else None,
            )

    return searchable_pdf.write_pdf(page_inputs(), title=run_documents.download_stem(exported))


def _run_csv(exported: dict[str, Any], grids: dict[int, dict] | None = None) -> str:
    """UTF-8 CSV, one row per block, ready for a spreadsheet."""
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(
        (
            "run_id",
            "page_id",
            "rel_path",
            "page_state",
            "block_id",
            "label",
            "kind",
            "content",
            "order",
            "confirmed",
            "source",
            "points",
        )
    )
    for page in exported["pages"]:
        blocks = page["blocks"] or [{}]
        for block in blocks:
            writer.writerow(
                (
                    exported["run"]["id"],
                    page["page_id"],
                    page["rel_path"],
                    page["state"],
                    block.get("id", ""),
                    block.get("label", ""),
                    block.get("kind", ""),
                    _block_text(block, grids) if block else "",
                    block.get("order_idx", ""),
                    block.get("confirmed", ""),
                    block.get("prefill_source", ""),
                    json.dumps(block.get("points", []), ensure_ascii=False),
                )
            )
    return output.getvalue()
