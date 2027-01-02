"""Multi-model benchmark on the gold pages (M17).

Measures **several models on the same pages**, reusing the metrics of `services/evaluate.py`
(IoU per label at 0.5 and 0.75, Levenshtein of the reading order, table structure+CER, text
CER/WER). The truth stays the human annotation: the reference is the approved/exported pages,
never another model's output.

Contract properties:
  - **no writes to the DB**: the benchmark creates no blocks, grids or annotations. It only
    writes a report on disk (`eval/bench_<ts>/`), so it can neither dirty the corpus nor become
    training data by mistake;
  - **cache per (adapter, model, page, annotation_revision)**: a refresh does not pay again for
    calls already made; changing a page's annotation invalidates it;
  - **measures the path in use** (the adapter's prompt/parser), not the vendor's native
    pipeline: it is the output the user would really get.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import signal
import socket
import subprocess
import threading
import time
from datetime import UTC, datetime
from pathlib import Path

from .. import config
from . import dataset_builder as builder
from . import evaluate as evmod
from . import inference as infmod
from . import model_adapters
from .i18n import msg
from .url_security import is_loopback_url, safe_request

# What a remote model costs, per 1M tokens (input, output). It only makes the expense readable
# before running again: local ones have no entry.
_PRICES: dict[str, tuple[float, float]] = {
    "gemini-argon": (4.0, 20.0),
}


def _slug(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", value or "")[:80] or "model"


# Version of the measuring logic: bump when the way an output is interpreted changes (e.g. the
# label bridge), to invalidate the cache.
_CACHE_VERSION = 3


def _cache_dir(project_id: int) -> Path:
    d = builder._project_dir(project_id) / "eval" / "bench_cache"  # noqa: SLF001
    d.mkdir(parents=True, exist_ok=True)
    return d


def _cache_path(project_id: int, target: dict, page_id: int, revision: int, options: dict) -> Path:
    # The version invalidates the cache when the measuring logic changes (e.g. the label
    # bridge): without it, an old result would stay forever. `options` are what was measured
    # (text on/off, table hint...): a result measured without text cannot answer for a run with
    # text.
    measured = hashlib.sha256(
        json.dumps(options, sort_keys=True, default=str).encode()
    ).hexdigest()[:12]
    key = f"v{_CACHE_VERSION}__{_slug(target['adapter_id'])}__{_slug(target['model'])}__{page_id}__{revision}__{measured}.json"
    return _cache_dir(project_id) / key


def resolve_profile_target(target: dict, *, user: dict | None = None) -> dict:
    """Resolve a saved model `profile_id` into endpoint, adapter, model, provider, and user key."""
    profile_id = target.get("profile_id")
    if profile_id is None:
        return target
    from ..adapters import compute_profiles as profilestore
    from ..errors import AppError
    from . import model_keys

    row = profilestore.get(int(profile_id))
    if row is None:
        raise AppError(404, "compute_profile_not_found")
    profile = dict(row)
    try:
        api_key = model_keys.key_for(profile, (user or {}).get("id"))
    except model_keys.MissingKey as exc:
        raise AppError(409, "saved_model_key_missing", params={"name": exc.name}) from exc
    resolved = {
        "adapter_id": str(profile["model_adapter_id"]),
        "url": str(profile.get("endpoint") or ""),
        "model": str(profile.get("served_model_name") or ""),
        "provider": str(profile.get("provider") or "custom"),
    }
    if api_key:
        resolved["api_key"] = api_key
    return resolved


def _target_client(target: dict):
    """Client for one candidate, independent of the active profile."""
    try:
        adapter = model_adapters.get_adapter(target["adapter_id"])
    except ValueError as exc:
        raise ValueError(f"unknown adapter: {target['adapter_id']}") from exc
    api_key = target.get("api_key")
    # A closed model through the OpenCode gateway has no key in the vault: the subscription
    # keeps it on the machine, as for the active profile.
    if not api_key and (
        target.get("provider") == "opencode"
        or getattr(adapter.capabilities, "serve_backend", "") == "opencode-gateway"
    ):
        from . import opencode_gateway

        if opencode_gateway.is_opencode_gateway_url(target.get("url")):
            api_key = opencode_gateway.read_api_key() or None
    url = target.get("url") or None
    extra_headers: dict[str, str] | None = None
    if url and not infmod._same_origin(url, infmod.get_inference_config().get("url")):
        # Empty values, not None: VllmClient reads None as "use the environment's key and headers".
        api_key = api_key or ""
        extra_headers = {}
    return infmod.VllmClient(
        url=url,
        model=target.get("model") or None,
        api_key=api_key,
        extra_headers=extra_headers,
        adapter=adapter,
        provider=target.get("provider"),
    )


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _local_runtime(adapter) -> str | None:
    from . import hardware

    plan = hardware.plan_local(
        getattr(adapter.capabilities, "local_runtimes", ()) or (),
        approx_size_gb=getattr(adapter.capabilities, "approx_size_gb", None),
        mlx_weight_factor=getattr(adapter.capabilities, "local_mlx_weight_factor", None),
    )
    return plan["runtime"] if plan["runnable"] else None


def _start_local(adapter_id: str, log_dir: Path) -> dict | None:
    """Start an adapter's local server on a dedicated port, or `None`.

    It does not go through `serve_manager`: that one changes the active inference profile (and
    would break a recognition run in progress, e.g. Argon). Here the server is isolated — free
    port, no config write — and the caller switches it off as soon as the measurement ends. One
    model at a time.
    """
    from . import hardware, mineru_mlx_runtime, mlx_runtime

    try:
        adapter = model_adapters.get_adapter(adapter_id)
    except ValueError:
        return None
    if _local_runtime(adapter) != hardware.RUNTIME_MLX:
        return None
    repo = getattr(adapter.capabilities, "local_mlx_repo", "") or ""
    if not repo:
        return None
    port = _free_port()
    if adapter_id == "mineru2.5":
        argv = mineru_mlx_runtime.serve_argv(repo, port=port)
    else:
        argv = mlx_runtime.serve_argv(repo, port=port)
    try:
        log_dir.mkdir(parents=True, exist_ok=True)
        handle = open(log_dir / f"serve_{adapter_id}.log", "wb")
    except OSError:
        return None
    proc = subprocess.Popen(argv, stdout=handle, stderr=subprocess.STDOUT)
    return {
        "proc": proc,
        "port": port,
        "repo": repo,
        "url": f"http://127.0.0.1:{port}/v1",
        # MinerU talks to the native gateway on `/parse`, not only OpenAI.
        "native_url": f"http://127.0.0.1:{port}" if adapter_id == "mineru2.5" else None,
    }


class _BenchmarkCancelled(Exception):
    """Internal signal raised when an active benchmark is cancelled cooperatively."""


def _wait_ready(
    port: int,
    timeout: float = 600.0,
    cancel_event: threading.Event | None = None,
) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if cancel_event is not None and cancel_event.is_set():
            return False
        try:
            r = safe_request(
                "GET", f"http://127.0.0.1:{port}/v1/models", timeout=3, allow_local=True
            )
            if r.status_code == 200:
                return True
        except Exception:  # noqa: BLE001 - server still starting
            pass
        if cancel_event is not None:
            if cancel_event.wait(2):
                return False
        else:
            time.sleep(2)
    return False


def _endpoint_alive(url: str, timeout: float = 2.0) -> bool:
    """True when an OpenAI-compatible server already answers on `url`."""
    try:
        r = safe_request(
            "GET",
            url.rstrip("/") + "/models",
            timeout=timeout,
            allow_local=is_loopback_url(url),
        )
        return r.status_code == 200
    except Exception:  # noqa: BLE001
        return False


def _stop_local(local: dict) -> None:
    """Switch off the benchmark's local server.

    `mlx_vlm.server` does not always exit on SIGTERM: we wait briefly and then move to SIGKILL,
    so no model stays in memory at the end of the measurement.
    """
    proc = local.get("proc")
    if proc is None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=5)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        proc.kill()
        proc.wait(timeout=10)
    except (subprocess.TimeoutExpired, OSError):
        pass


def selectable_pages(
    project_id: int,
    *,
    page_data: dict[int, dict] | None = None,
) -> list[dict]:
    """Pages usable as a reference in the benchmark.

    A page is bench-ready when its blocks are **all confirmed** (no unverified draft): it is the
    same condition as approval, and it prevents a model's output from counting as truth.
    Approved or exported pages are ready by construction.
    """
    if page_data is None:
        page_data = builder.collect_pages_with_blocks(project_id)
    items: list[dict] = []
    for pid, data in sorted(page_data.items()):
        blocks = data["blocks"]
        if not blocks:
            continue
        unconfirmed = sum(1 for b in blocks if not b["confirmed"])
        status = data["page"]["status"]
        ready = unconfirmed == 0 or status in {"approved", "exported"}
        items.append(
            {
                "page_id": pid,
                "rel_path": data["page"]["rel_path"],
                "status": status,
                "blocks": len(blocks),
                "unconfirmed": unconfirmed,
                "ready": ready,
            }
        )
    return items


def _selected_pages(
    project_id: int, page_ids: list[int] | None, limit: int, lang: str
) -> tuple[dict, dict[int, int]]:
    """Pages chosen for the benchmark, and the current revision for the cache."""
    page_data = builder.collect_pages_with_blocks(project_id)
    if not page_data:
        raise ValueError(msg("no_pages_annotated", lang))
    selectable = {
        p["page_id"]: p for p in selectable_pages(project_id, page_data=page_data) if p["ready"]
    }
    if not selectable:
        raise ValueError(msg("no_gold_pages", lang))
    if page_ids:
        wanted = [pid for pid in page_ids if pid in selectable]
        missing = [pid for pid in page_ids if pid not in selectable]
        if missing:
            raise ValueError(f"pages not ready for the benchmark: {', '.join(map(str, missing))}")
        chosen = wanted
    else:
        chosen = sorted(selectable)[:limit]
    page_data = {pid: page_data[pid] for pid in chosen}
    revisions = {pid: int(page_data[pid]["page"]["annotation_revision"] or 0) for pid in chosen}
    return page_data, revisions


def _evaluate_target(
    project_id: int,
    target: dict,
    page_data: dict,
    revisions: dict[int, int],
    *,
    with_text: bool,
    use_cache: bool,
    lang: str,
    table_hint: str,
    schema_labels: list | None = None,
    on_page=None,
    table_only: bool = False,
    cancel_event: threading.Event | None = None,
) -> dict:
    warnings: list[str] = []
    target = dict(target)
    local: dict | None = None
    # Local (or missing) endpoint of an adapter that can run here: the benchmark starts the
    # server itself, one at a time, and switches it off at the end. The active inference profile
    # (e.g. Argon) is never touched.
    url = str(target.get("url") or "")
    endpoint_is_local = (not url) or is_loopback_url(url)
    # If the given local endpoint already answers, that one is used: a second model is not
    # loaded in memory.
    if endpoint_is_local and url and _endpoint_alive(url):
        endpoint_is_local = False

    try:
        if cancel_event is not None and cancel_event.is_set():
            raise _BenchmarkCancelled
        if endpoint_is_local:
            local = _start_local(target["adapter_id"], _cache_dir(project_id))
            if local is not None:
                # The pid goes into the state: if the backend restarts in the middle of a run, the
                # local server is orphaned and `benchmark_status` switches it off.
                _write_state(project_id, serve_pid=local["proc"].pid)
                ready = _wait_ready(local["port"], cancel_event=cancel_event)
                if cancel_event is not None and cancel_event.is_set():
                    raise _BenchmarkCancelled
                if not ready:
                    warnings.append(f"local server '{target['adapter_id']}' not ready")
                target["url"] = local["url"]
                target["model"] = local["repo"]
                target["provider"] = "local"

        try:
            client = _target_client(target)
        except ValueError as exc:
            return {
                "target": target,
                "adapter_id": target.get("adapter_id", ""),
                "reachable": False,
                "failed": True,
                "error": str(exc),
                "pages_evaluated": 0,
                "seconds": 0.0,
                "pages": [],
            }
        if local and local.get("native_url"):
            client.native_url = local["native_url"]

        reachable = False
        try:
            reachable = bool(client.ping())
        except Exception:  # noqa: BLE001 - a failed ping must not stop the benchmark
            reachable = False
        if not reachable:
            warnings.append(msg("vllm_ping", lang, url=client.url))

        pages_result: list[dict] = []
        seconds = 0.0
        total_pages = len(page_data)
        for page_index, (pid, data) in enumerate(page_data.items(), start=1):
            if cancel_event is not None and cancel_event.is_set():
                raise _BenchmarkCancelled
            if on_page is not None:
                on_page(page_index, total_pages)
            revision = revisions[pid]
            cache_path = _cache_path(
                project_id,
                target,
                pid,
                revision,
                {
                    "with_text": with_text,
                    "table_only": table_only,
                    "table_hint": table_hint,
                    "schema_labels": schema_labels,
                },
            )
            cached = None
            if use_cache and cache_path.exists():
                try:
                    cached = json.loads(cache_path.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    cached = None
            if cached is not None:
                pages_result.append(cached)
                seconds += float(cached.get("_seconds") or 0.0)
                continue
            started = time.time()
            res = evmod._evaluate_page(  # noqa: SLF001 - metrics reused, not reimplemented
                client,
                data,
                with_text,
                warnings,
                lang=lang,
                table_hint=table_hint,
                schema_labels=schema_labels,
                table_only=table_only,
            )
            res["_seconds"] = round(time.time() - started, 2)
            seconds += res["_seconds"]
            pages_result.append(res)
            if use_cache and "error" not in res:
                try:
                    cache_path.write_text(json.dumps(res, ensure_ascii=False), encoding="utf-8")
                except OSError:
                    pass

        ok = [p for p in pages_result if "error" not in p]
        failed = len(ok) == 0 and (not reachable or bool(pages_result))
        error_msg = None
        if failed:
            page_err = next((str(p.get("error") or "") for p in pages_result if p.get("error")), "")
            error_msg = (
                warnings[0] if warnings else (page_err or msg("vllm_ping", lang, url=client.url))
            )
        texts = [t for p in ok for t in p["text"]]
        tables = [t for p in ok for t in p["tables"]]
        layout = evmod._agg_layout(ok)  # noqa: SLF001
        layout_strict = evmod._agg_layout(ok, key="layout_strict")  # noqa: SLF001
        order = evmod._agg_order(ok)  # noqa: SLF001
        structure_ok_mean = (
            evmod._mean([1.0 if t["structure_ok"] else 0.0 for t in tables])  # noqa: SLF001
            if tables
            else None
        )
        out = {
            "target": target,
            "adapter_id": target["adapter_id"],
            "model": client.model,
            "url": client.url,
            "reachable": reachable,
            "failed": failed,
            "pages_evaluated": len(ok),
            "seconds": round(seconds, 1),
            "aggregates": {
                "layout": layout,
                "layout_strict": layout_strict,
                "order": order,
                "text": {
                    "n": len(texts),
                    "mean_cer": evmod._mean([t["cer"] for t in texts]),  # noqa: SLF001
                    "mean_wer": evmod._mean([t["wer"] for t in texts]),  # noqa: SLF001
                },
                "tables": {
                    "n": len(tables),
                    "structure_ok_pct": (
                        structure_ok_mean * 100 if structure_ok_mean is not None else None
                    ),
                    "mean_cell_cer": evmod._mean([t["cell_cer"] for t in tables]),  # noqa: SLF001
                    "mean_teds": evmod._mean(
                        [t["teds"] for t in tables if t.get("teds") is not None]
                    ),  # noqa: SLF001
                },
            },
            "pages": pages_result,
            "warnings": warnings,
        }
        if error_msg is not None:
            out["error"] = error_msg
        return out
    finally:
        if local is not None:
            _stop_local(local)
            _write_state(project_id, serve_pid=None)


def _score(entry: dict) -> tuple:
    """Ranking key: layout F1 at 0.75, then order, then tables, text."""
    agg = entry.get("aggregates") or {}
    layout_strict = (agg.get("layout_strict") or {}).get("f1") or 0.0
    order = (agg.get("order") or {}).get("mean_levenshtein_norm")
    order = 1.0 - order if order is not None else 0.0
    structure = (agg.get("tables") or {}).get("mean_teds") or 0.0
    cer = (agg.get("text") or {}).get("mean_cer")
    text = 1.0 - cer if cer is not None else 0.0
    return (layout_strict, order, structure, text)


def _fmt(value, digits: int = 3, suffix: str = "") -> str:
    """Number for the HTML, or "—" when the aggregate is missing (no page)."""
    if value is None:
        return "—"
    return f"{value:.{digits}f}{suffix}"


def _render_html(report: dict) -> str:
    rows = []
    for rank, entry in enumerate(report["leaderboard"], start=1):
        agg = entry["aggregates"]
        rows.append(
            "<tr>"
            f"<td>{rank}</td><td>{entry['adapter_id']}</td><td>{entry['model']}</td>"
            f"<td>{_fmt((agg.get('layout_strict') or {}).get('f1'))}</td>"
            f"<td>{_fmt((agg.get('layout') or {}).get('f1'))}</td>"
            f"<td>{_fmt((agg.get('order') or {}).get('mean_levenshtein_norm'))}</td>"
            f"<td>{_fmt((agg.get('tables') or {}).get('structure_ok_pct'), 1, '%')}</td>"
            f"<td>{_fmt((agg.get('tables') or {}).get('mean_teds'))}</td>"
            f"<td>{_fmt((agg.get('text') or {}).get('mean_cer'))}</td>"
            f"<td>{entry['seconds']}</td>"
            "</tr>"
        )
    return (
        "<!doctype html><meta charset='utf-8'><title>Benchmark</title><style>body{font:13px "
        "system-ui;margin:24px}table{border-collapse:collapse}td,th{border:1px solid "
        "#ccc;padding:4px 8px;text-align:left}</style><h1>Model benchmark — project "
        f"{report['project_id']}</h1><p>Gold: {report['gold_pages']} approved pages · scope "
        f"{report['scope']} · text "
        f"{'included' if report['config']['with_text'] else 'excluded'}</p><table><tr><th>#</th><th>Adapter</th><th>Model</th><th>F1@0.75</th><th>F1@0.5</th><th>Order "
        "(↓)</th><th>Tables ok</th><th>TEDS</th><th>Text CER</th><th>Seconds</th></tr>"
        + "".join(rows)
        + "</table>"
    )


def run_benchmark(
    project_id: int,
    targets: list[dict],
    *,
    page_ids: list[int] | None = None,
    limit: int = 10,
    with_text: bool = True,
    use_cache: bool = True,
    lang: str = "it",
    on_progress=None,
    on_page=None,
    on_target=None,
    table_only: bool = False,
    cancel_event: threading.Event | None = None,
) -> dict:
    """Run the candidates on the same gold pages and return the report.

    Does not write to the DB: only `eval/bench_<ts>/{report.json,report.html}`.
    `on_progress(index, total, adapter_id)` is called before every model.
    """
    if not targets:
        raise ValueError("at least one model to compare is needed")
    page_data, revisions = _selected_pages(project_id, page_ids, limit, lang)

    table_hint = evmod._project_table_hint(project_id)  # noqa: SLF001
    schema_labels = evmod._schema_labels(project_id)  # noqa: SLF001
    entries = []
    for index, target in enumerate(targets):
        if cancel_event is not None and cancel_event.is_set():
            raise _BenchmarkCancelled
        if on_progress is not None:
            on_progress(index, len(targets), target.get("adapter_id", ""))
        entry = _evaluate_target(
            project_id,
            target,
            page_data,
            revisions,
            with_text=with_text,
            use_cache=use_cache,
            lang=lang,
            table_hint=table_hint,
            schema_labels=schema_labels,
            on_page=on_page,
            table_only=table_only,
            cancel_event=cancel_event,
        )
        # The key reached the client; report.json is readable by every project member.
        (entry.get("target") or {}).pop("api_key", None)
        entries.append(entry)
        # A finished model is a result: it is declared at once (the table fills up as it goes,
        # without waiting for all the candidates to end).
        if on_target is not None:
            on_target(entry)
    if cancel_event is not None and cancel_event.is_set():
        raise _BenchmarkCancelled
    leaderboard = sorted(
        [e for e in entries if not e.get("failed") and "error" not in e], key=_score, reverse=True
    )
    for entry in entries:
        if entry.get("adapter_id") in _PRICES:
            entry["cost_note"] = "price per 1M tokens: input {:.2f} / output {:.2f}".format(
                *_PRICES[entry["adapter_id"]]
            )

    report = {
        "project_id": project_id,
        "kind": "benchmark",
        "evaluated_at": datetime.now(UTC).isoformat(),
        "gold_pages": len(page_data),
        "scope": "gold",
        "config": {"with_text": with_text, "limit": limit, "use_cache": use_cache},
        "leaderboard": leaderboard,
        "targets": entries,
    }
    out_dir = builder._project_dir(project_id) / "eval" / f"bench_{int(time.time())}"  # noqa: SLF001
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (out_dir / "report.html").write_text(_render_html(report), encoding="utf-8")
    report["bench_dir"] = str(out_dir)
    return report


# --- background execution ----------------------------------------------------
# The benchmark lasts minutes: doing it inside the HTTP request meant losing the state at every
# page refresh. So it runs in a thread, with the state on disk (`eval/bench_state.json`): a
# refresh finds it again, and the report stays.

_ACTIVE: dict[int, dict] = {}
_LOCK = threading.Lock()


def _state_path(project_id: int) -> Path:
    d = builder._project_dir(project_id) / "eval"  # noqa: SLF001
    d.mkdir(parents=True, exist_ok=True)
    return d / "bench_state.json"


_STATE_LOCK = threading.Lock()


def _write_state(project_id: int, **fields) -> None:
    """Merge `fields` into the state file, replaced atomically: the page polls it
    while the worker writes, and a half-written file used to read as "idle"."""
    path = _state_path(project_id)
    with _STATE_LOCK:
        state: dict = {}
        if path.exists():
            try:
                state = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                state = {}
        state.update(fields, updated_at=datetime.now(UTC).isoformat())
        temporary = path.with_name(f".{path.name}.tmp")
        try:
            temporary.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
            os.replace(temporary, path)
        except OSError:
            temporary.unlink(missing_ok=True)


def _kill_orphan_server(pid) -> None:
    """Stop the local server a dead benchmark left behind, and nothing else:
    PIDs are recycled, so only a command line we recognise is killed."""
    from . import serve_manager  # noqa: PLC0415 - serve_manager imports the world

    if not isinstance(pid, int) or not serve_manager._is_our_serving_process(pid):  # noqa: SLF001
        return
    try:
        os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        pass


def benchmark_status(project_id: int) -> dict:
    """State of the project's benchmark, persisted on disk."""
    path = _state_path(project_id)
    if not path.exists():
        return {"state": "idle"}
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"state": "idle"}
    # A backend restart kills the thread: a "running" or "cancelling" state without a live thread
    # is an interruption, not work in progress. The local server the benchmark started is orphaned:
    # it is switched off here (pid recorded in the state).
    if state.get("state") in {"running", "cancelling"} and project_id not in _ACTIVE:
        _kill_orphan_server(state.get("serve_pid"))
        state["state"] = "error"
        state["error"] = "benchmark interrupted (backend restarted)"
        state["serve_pid"] = None
    return state


def reconcile_benchmarks() -> None:
    """At startup: a `running` or `cancelling` benchmark has no live thread (new process) and the
    local server it had started is orphaned. Switch it off and mark it interrupted."""
    root = config.ROOT_DIR / "projects"
    if not root.is_dir():
        return
    for state_path in root.glob("*/eval/bench_state.json"):
        try:
            state = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if state.get("state") not in {"running", "cancelling"}:
            continue
        _kill_orphan_server(state.get("serve_pid"))
        state.update(
            state="error", error="benchmark interrupted (backend restarted)", serve_pid=None
        )
        try:
            state_path.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
        except OSError:
            pass


def cancel_benchmark(project_id: int) -> dict:
    """Cooperatively cancel an active benchmark, or return current status if idle/done."""
    with _LOCK:
        active = _ACTIVE.get(project_id)
        if active is not None:
            event = active.get("cancel_event")
            if isinstance(event, threading.Event):
                event.set()
            _write_state(project_id, state="cancelling")
    return benchmark_status(project_id)


def start_benchmark(
    project_id: int,
    targets: list[dict],
    *,
    page_ids: list[int] | None = None,
    limit: int = 10,
    with_text: bool = True,
    use_cache: bool = True,
    lang: str = "it",
    table_only: bool = False,
) -> dict:
    """Start the benchmark in the background. Idempotent: if it is already running, it says so."""
    if not targets:
        raise ValueError("at least one model to compare is needed")
    with _LOCK:
        if project_id in _ACTIVE:
            return {"started": False, "already_running": True, **benchmark_status(project_id)}
        cancel_event = threading.Event()
        _write_state(
            project_id,
            state="running",
            started_at=datetime.now(UTC).isoformat(),
            total=len(targets),
            index=0,
            current_adapter=targets[0].get("adapter_id", ""),
            error=None,
            report_dir=None,
            gold_pages=None,
            results=[],
            page_total=None,
            page_index=0,
        )

        def worker() -> None:
            results: list[dict] = []

            def record(entry: dict) -> None:
                results.append(
                    {
                        key: entry.get(key)
                        for key in (
                            "adapter_id",
                            "model",
                            "url",
                            "reachable",
                            "pages_evaluated",
                            "seconds",
                            "aggregates",
                            "failed",
                            "error",
                        )
                    }
                )
                _write_state(project_id, results=results)

            report: dict | None = None
            err: str | None = None
            cancelled = False
            try:
                report = run_benchmark(
                    project_id,
                    targets,
                    page_ids=page_ids,
                    limit=limit,
                    with_text=with_text,
                    use_cache=use_cache,
                    lang=lang,
                    on_progress=lambda i, _t, adapter: _write_state(
                        project_id, index=i, current_adapter=adapter, page_index=0, page_total=None
                    ),
                    on_page=lambda i, n: _write_state(project_id, page_index=i, page_total=n),
                    on_target=record,
                    table_only=table_only,
                    cancel_event=cancel_event,
                )
            except _BenchmarkCancelled:
                cancelled = True
            except Exception as exc:  # noqa: BLE001 - the error goes into the state, it is not lost
                if cancel_event.is_set():
                    cancelled = True
                else:
                    err = str(exc)
            finally:
                with _LOCK:
                    if cancelled or cancel_event.is_set():
                        _write_state(
                            project_id,
                            state="cancelled",
                            error=None,
                            serve_pid=None,
                            results=results,
                        )
                    elif err is not None:
                        _write_state(project_id, state="error", error=err)
                    elif report is not None:
                        _write_state(
                            project_id,
                            state="done",
                            index=len(targets),
                            report_dir=report.get("bench_dir"),
                            gold_pages=report.get("gold_pages"),
                            error=None,
                        )
                    _ACTIVE.pop(project_id, None)

        thread = threading.Thread(target=worker, name=f"benchmark-{project_id}", daemon=True)
        _ACTIVE[project_id] = {"thread": thread, "cancel_event": cancel_event}
        thread.start()
    return {"started": True, **benchmark_status(project_id)}
