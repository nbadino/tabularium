"""GPU telemetry and parsing of training metrics (loss, lr, step)."""

from __future__ import annotations

import re
import subprocess
import threading
import time
from pathlib import Path

_NUM = r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?"
_GPU_CACHE_TTL = 10.0
_gpu_cache: tuple[float, list[dict]] | None = None
_gpu_cache_lock = threading.Lock()


def gpu_snapshot() -> list[dict]:
    """GPU snapshot through nvidia-smi (empty list when absent)."""
    global _gpu_cache
    now = time.monotonic()
    with _gpu_cache_lock:
        if _gpu_cache is not None and now - _gpu_cache[0] < _GPU_CACHE_TTL:
            return [dict(gpu) for gpu in _gpu_cache[1]]
    try:
        out = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
    except Exception:  # noqa: BLE001
        with _gpu_cache_lock:
            _gpu_cache = (now, [])
        return []
    if out.returncode != 0:
        with _gpu_cache_lock:
            _gpu_cache = (now, [])
        return []
    gpus = []
    for line in out.stdout.strip().splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 6:
            # MIG and some virtual GPUs print `[N/A]`: skip them, as training_executor does.
            try:
                gpus.append(
                    {
                        "index": parts[0],
                        "name": parts[1],
                        "memory_total": int(float(parts[2])),
                        "memory_used": int(float(parts[3])),
                        "utilization": int(float(parts[4])),
                        "temp": int(float(parts[5])),
                    }
                )
            except ValueError:
                continue
    with _gpu_cache_lock:
        _gpu_cache = (time.monotonic(), gpus)
    return [dict(gpu) for gpu in gpus]


# Output key -> log key pattern. ms-swift >= 4.3 prints every value as a quoted string
# ('loss': '0.0542'); ms-swift 3.x, LLaMA-Factory and PaddleFormers print bare numbers.
# Both shapes go through the same optional-quote value pattern below.
_METRIC_KEYS: dict[str, str] = {
    "loss": r"loss",
    "eval_loss": r"eval_loss",
    "lr": r"(?:lr|learning_rate)",
    "grad_norm": r"grad_norm",
    "token_acc": r"token_acc",
    "eval_token_acc": r"eval_token_acc",
    "epoch": r"epoch",
    "memory_gib": r"memory\(GiB\)",
}
_METRIC_RES = {
    name: re.compile(
        rf"""(?<![\w])["']?{key}["']?\s*[:=]\s*["']?({_NUM})(?![\w.])""", re.IGNORECASE
    )
    for name, key in _METRIC_KEYS.items()
}
_STEP_RE = re.compile(
    r"""(?<![\w/])["']?(?:global_)?step["']?\s*[:=]\s*["']?(\d+)\b""", re.IGNORECASE
)
_PROGRESS_RE = re.compile(r"""global_step\s*/\s*max_steps["']?\s*[:=]\s*["']?(\d+)\s*/\s*(\d+)""")
_REMAINING_RE = re.compile(r"""remaining_time["']?\s*[:=]\s*["']([^"']+)""")


def parse_metrics_line(line: str) -> dict | None:
    """Extract loss/lr/step/epoch/eval values from one trainer log line.

    Tolerant of every toolchain we generate: values may be bare numbers or quoted
    strings, keys may be quoted or not. A line is a point when it carries a loss,
    an eval loss, a learning rate or a step counter."""
    values: dict[str, float] = {}
    for name, pattern in _METRIC_RES.items():
        match = pattern.search(line)
        if match:
            try:
                values[name] = float(match.group(1))
            except ValueError:
                continue
    progress = _PROGRESS_RE.search(line)
    if not ({"loss", "eval_loss", "lr"} & values.keys() or progress):
        return None
    out: dict = {"t": time.time(), **values}
    step = _STEP_RE.search(line)
    if step:
        out["step"] = int(step.group(1))
    if progress:
        out["step"], out["total_steps"] = map(int, progress.groups())
    remaining = _REMAINING_RE.search(line)
    if remaining:
        out["remaining_time"] = remaining.group(1)
    return out


def _log_tail(log_file: Path, n: int = 30) -> str:
    if not log_file.exists():
        return ""
    try:
        with log_file.open("rb") as fh:
            fh.seek(0, 2)
            size = fh.tell()
            fh.seek(max(0, size - 20000))
            return fh.read().decode("utf-8", errors="replace")[-20000:]
    except OSError:
        return ""


_LOG_CACHE: dict[Path, tuple[int, int, list[str]]] = {}
_LOG_CACHE_LOCK = threading.Lock()


def _log_tail_logfile(run_dir: Path) -> list[str]:
    """Last lines of `train.log`, re-read only when the file changed: the status is
    polled every few seconds and the log grows to tens of MB."""
    log = run_dir / "train.log"
    try:
        stat = log.stat()
    except OSError:
        return []
    key = (stat.st_mtime_ns, stat.st_size)
    with _LOG_CACHE_LOCK:
        cached = _LOG_CACHE.get(log)
    if cached is not None and cached[:2] == key:
        return cached[2]
    try:
        lines = log.read_text(encoding="utf-8", errors="replace").splitlines()[-20000:]
    except OSError:
        return []
    with _LOG_CACHE_LOCK:
        if len(_LOG_CACHE) > 16:  # one entry per watched run is plenty
            _LOG_CACHE.clear()
        _LOG_CACHE[log] = (*key, lines)
    return lines


def _extract_metrics(lines: list[str]) -> list[dict]:
    out = []
    for line in lines:
        m = parse_metrics_line(line)
        if m:
            out.append(m)
    return out[-500:]


def _metrics(run_dir: Path) -> list[dict]:
    f = run_dir / "metrics.jsonl"
    if not f.exists():
        lines = _log_tail_logfile(run_dir)
        return _extract_metrics(lines)
    import json

    try:
        metrics = []
        # A run killed mid-write leaves a truncated last line: skip it, keep the rest.
        for raw in f.read_text(encoding="utf-8").splitlines():
            try:
                item = json.loads(raw)
            except ValueError:
                continue
            if isinstance(item, dict):
                metrics.append(item)
        if metrics and not any(item.get("step") is not None for item in metrics):
            parsed = _extract_metrics(_log_tail_logfile(run_dir))
            if any(item.get("step") is not None for item in parsed):
                return parsed
        return metrics or _extract_metrics(_log_tail_logfile(run_dir))
    except (OSError, TypeError, ValueError):
        return []


def summarize_log(
    lines: list[str],
    *,
    started_at: str | None = None,
    ended_at: str | None = None,
) -> dict:
    """Final summary of a run, from the logs of the three toolchains.

    It is not a quality metric: they are the numbers the trainer prints at the end (train/eval
    loss, steps, duration, peak memory). The UI shows them next to the checkpoint, so a run does
    not end up as a log to read by hand.
    """
    import datetime as _dt

    text = "\n".join(lines)
    patterns = {
        "train_loss": rf"\btrain_loss\b[\"']?\s*[:=]\s*[\"']?({_NUM})",
        "eval_loss": rf"\beval_loss\b[\"']?\s*[:=]\s*[\"']?({_NUM})",
        "eval_token_acc": rf"\beval_token_acc\b[\"']?\s*[:=]\s*[\"']?({_NUM})",
        "train_runtime_s": rf"\btrain_runtime\b[\"']?\s*[:=]\s*[\"']?({_NUM})",
        "peak_gib": rf"\bmemory\s*\(\s*GiB\s*\)[\"']?\s*[:=]\s*[\"']?({_NUM})",
        "max_memory_gib": rf"\bmax_memory_allocated\b[\"']?\s*[:=]\s*[\"']?({_NUM})",
    }
    out: dict = {}
    for key, pattern in patterns.items():
        found = re.findall(pattern, text, re.IGNORECASE)
        if found:
            try:
                out[key] = float(found[-1])
            except (TypeError, ValueError):
                continue
    steps = re.findall(
        r"global_step\s*/\s*max_steps[\"']?\s*[:=]\s*[\"']?(\d+)\s*/\s*(\d+)",
        text,
        re.IGNORECASE,
    )
    if steps:
        out["steps"] = int(steps[-1][0])
        out["total_steps"] = int(steps[-1][1])
    else:
        last_step = re.findall(r"[\"']?\bstep\b[\"']?\s*[:=]\s*(\d+)", text, re.IGNORECASE)
        if last_step:
            out["steps"] = int(last_step[-1])
        else:
            # PaddleFormers prints "global_step: N" without the total.
            paddle_steps = re.findall(r"global_step\s*[:=]\s*(\d+)", text, re.IGNORECASE)
            if paddle_steps:
                out["steps"] = int(paddle_steps[-1])
    losses = re.findall(rf"[\"']?\bloss\b[\"']?\s*[:=]\s*[\"']?({_NUM})", text, re.IGNORECASE)
    if losses:
        out["last_loss"] = float(losses[-1])
    if "peak_gib" not in out and "max_memory_gib" in out:
        out["peak_gib"] = out["max_memory_gib"]
    if "train_runtime_s" not in out and started_at and ended_at:
        try:
            start = _dt.datetime.fromisoformat(started_at)
            end = _dt.datetime.fromisoformat(ended_at)
            out["duration_s"] = max(0.0, (end - start).total_seconds())
        except (TypeError, ValueError):
            pass
    return out
