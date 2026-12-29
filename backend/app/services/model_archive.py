"""Safe model archive extraction, checkpoint validation, and streaming export.

Handles `.zip` and `.tar.gz`/`.tgz` archives for local model import and streaming
`.tar.gz` bundles for exporting installed models and fine-tuned checkpoints.
Every archive member is inspected before writing anything to disk: absolute paths,
parent-directory traversals, symlinks, hard links, special files, and oversized
payloads are rejected before touching the live models directory.
"""

from __future__ import annotations

import gzip
import io
import json
import os
import queue
import re
import shutil
import stat
import tarfile
import threading
import zipfile
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any

from .. import config

MANIFEST_FILENAME = "tabularium-model.json"
MANIFEST_VERSION = 1

_STREAM_CHUNK_BYTES = 256 * 1024
_EXPORT_SKIP_NAMES = frozenset({".download_state.json", ".download.log", ".unusable"})
_IGNORED_WRAPPER_NAMES = frozenset({"__MACOSX", ".DS_Store"})


def safe_archive_filename(name: str, *, suffix: str = ".tar.gz") -> str:
    """Return a clean ASCII filename suitable for Content-Disposition headers."""
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "-", (name or "").strip()).strip("-.")
    stem = cleaned[:80] or "model"
    return f"{stem}{suffix}"


def _is_full_checkpoint(directory: Path) -> bool:
    return (directory / "config.json").is_file() and (
        any(directory.glob("*.safetensors")) or any(directory.glob("*.bin"))
    )


def _is_lora_checkpoint(directory: Path) -> bool:
    return (directory / "adapter_config.json").is_file() and (
        any(directory.glob("adapter_model*.safetensors"))
        or any(directory.glob("adapter_model*.bin"))
    )


def validate_checkpoint_dir(
    directory: Path,
    *,
    install_files: tuple[str, ...] = (),
    adapter_id: str | None = None,
) -> str:
    """Validate that `directory` contains a supported checkpoint or package.

    Returns `"package"`, `"full"`, or `"lora"`. Raises `ValueError` with a clear
    reason if required files are missing.
    """
    if not directory.is_dir():
        raise ValueError(f"not a directory: {directory}")
    if install_files:
        missing = [name for name in install_files if not (directory / name).is_file()]
        if missing:
            target = f" {adapter_id}" if adapter_id else ""
            raise ValueError(f"{directory} lacks {', '.join(missing)}: it is not a{target} package")
        return "package"
    if _is_full_checkpoint(directory):
        return "full"
    if _is_lora_checkpoint(directory):
        return "lora"
    has_config = (directory / "config.json").is_file()
    has_adapter_config = (directory / "adapter_config.json").is_file()
    if has_config:
        raise ValueError(f"{directory} has no weights (*.safetensors or *.bin)")
    if has_adapter_config:
        raise ValueError(
            f"{directory} has no LoRA weights (adapter_model*.safetensors or adapter_model*.bin)"
        )
    raise ValueError(
        f"{directory} has no config.json or adapter_config.json: it is not a model checkpoint"
    )


def read_manifest(directory: Path) -> dict[str, Any]:
    """Read optional `tabularium-model.json` metadata from a checkpoint directory."""
    manifest_path = directory / MANIFEST_FILENAME
    if not manifest_path.is_file():
        return {}
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"invalid {MANIFEST_FILENAME}: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"invalid {MANIFEST_FILENAME}: expected a JSON object")
    return data


def build_manifest(
    *,
    adapter_id: str,
    display_name: str,
    base_adapter_id: str | None = None,
    hf_repo: str = "",
    hf_revision: str | None = None,
    served_model_name: str | None = None,
    trust_remote_code: bool = False,
    max_model_len: int | None = None,
    gpu_memory_utilization: float | None = None,
    extra_args: str = "",
    source_train_type: str | None = None,
    source_run_id: str | None = None,
) -> dict[str, Any]:
    """Build a portable `tabularium-model.json` manifest for archive export."""
    return {
        "format_version": MANIFEST_VERSION,
        "adapter_id": adapter_id,
        "display_name": display_name,
        "base_adapter_id": base_adapter_id or None,
        "hf_repo": hf_repo or "",
        "hf_revision": hf_revision or None,
        "served_model_name": served_model_name or None,
        "trust_remote_code": bool(trust_remote_code),
        "max_model_len": max_model_len,
        "gpu_memory_utilization": gpu_memory_utilization,
        "extra_args": extra_args or "",
        "source_train_type": source_train_type or None,
        "source_run_id": source_run_id or None,
        "exported_at": datetime.now(UTC).isoformat(),
    }


def _safe_rel_path(raw_name: str) -> PurePosixPath | None:
    """Validate and normalize an archive member path.

    Returns `None` for root `.` directory entries. Raises `ValueError` for absolute
    paths, Windows drive prefixes, null bytes, or `..` traversal segments.
    """
    if not raw_name or "\x00" in raw_name:
        raise ValueError("archive contains an invalid member path")
    normalized = raw_name.replace("\\", "/")
    if normalized.startswith("/"):
        raise ValueError(f"archive member uses an absolute path: {raw_name}")
    parts = [part for part in normalized.split("/") if part not in ("", ".")]
    if not parts:
        return None
    if ":" in parts[0]:
        raise ValueError(f"archive member uses a drive-qualified path: {raw_name}")
    for part in parts:
        if part == "..":
            raise ValueError(f"archive member escapes target directory: {raw_name}")
    return PurePosixPath(*parts)


def _check_dest_within(dest_root: Path, candidate: Path) -> None:
    resolved_root = dest_root.resolve()
    resolved_candidate = candidate.resolve()
    if resolved_candidate != resolved_root and resolved_root not in resolved_candidate.parents:
        raise ValueError("archive member escapes target directory")


def _extract_zip(
    archive_path: Path,
    dest_dir: Path,
    *,
    max_bytes: int,
    max_entries: int,
) -> None:
    try:
        zf = zipfile.ZipFile(archive_path, "r")
    except zipfile.BadZipFile as exc:
        raise ValueError("corrupted or unsupported .zip archive") from exc
    with zf:
        infos = zf.infolist()
        if len(infos) > max_entries:
            raise ValueError(f"archive contains too many entries (limit: {max_entries})")
        declared_total = 0
        validated: list[tuple[zipfile.ZipInfo, PurePosixPath | None]] = []
        for info in infos:
            rel = _safe_rel_path(info.filename)
            mode = (info.external_attr >> 16) & 0o170000
            if mode == stat.S_IFLNK:
                raise ValueError(f"archive contains a symlink: {info.filename}")
            if mode in (stat.S_IFCHR, stat.S_IFBLK, stat.S_IFIFO, stat.S_IFSOCK):
                raise ValueError(f"archive contains a special file: {info.filename}")
            if not info.is_dir():
                if info.file_size < 0:
                    raise ValueError(f"archive member has invalid size: {info.filename}")
                declared_total += info.file_size
                if declared_total > max_bytes:
                    raise ValueError(f"archive uncompressed size exceeds limit ({max_bytes} bytes)")
            validated.append((info, rel))

        written_total = 0
        for info, rel in validated:
            if rel is None:
                continue
            target = dest_dir.joinpath(*rel.parts)
            _check_dest_within(dest_dir, target)
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src, target.open("wb") as dst:
                while True:
                    chunk = src.read(_STREAM_CHUNK_BYTES)
                    if not chunk:
                        break
                    written_total += len(chunk)
                    if written_total > max_bytes:
                        raise ValueError(
                            f"archive uncompressed size exceeds limit ({max_bytes} bytes)"
                        )
                    dst.write(chunk)


def _extract_tar(
    archive_path: Path,
    dest_dir: Path,
    *,
    max_bytes: int,
    max_entries: int,
) -> None:
    try:
        tf = tarfile.open(archive_path, "r:*")
    except (tarfile.TarError, OSError) as exc:
        raise ValueError("corrupted or unsupported .tar.gz archive") from exc
    with tf:
        members = tf.getmembers()
        if len(members) > max_entries:
            raise ValueError(f"archive contains too many entries (limit: {max_entries})")
        declared_total = 0
        validated: list[tuple[tarfile.TarInfo, PurePosixPath | None]] = []
        for member in members:
            if member.issym():
                raise ValueError(f"archive contains a symlink: {member.name}")
            if member.islnk():
                raise ValueError(f"archive contains a hard link: {member.name}")
            if member.isdev() or member.ischr() or member.isblk() or member.isfifo():
                raise ValueError(f"archive contains a special file: {member.name}")
            if not (member.isfile() or member.isdir()):
                raise ValueError(f"archive contains an unsupported entry: {member.name}")
            rel = _safe_rel_path(member.name)
            if member.isfile():
                if member.size < 0:
                    raise ValueError(f"archive member has invalid size: {member.name}")
                declared_total += member.size
                if declared_total > max_bytes:
                    raise ValueError(f"archive uncompressed size exceeds limit ({max_bytes} bytes)")
            validated.append((member, rel))

        written_total = 0
        for member, rel in validated:
            if rel is None:
                continue
            target = dest_dir.joinpath(*rel.parts)
            _check_dest_within(dest_dir, target)
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            src = tf.extractfile(member)
            if src is None:
                continue
            with src, target.open("wb") as dst:
                while True:
                    chunk = src.read(_STREAM_CHUNK_BYTES)
                    if not chunk:
                        break
                    written_total += len(chunk)
                    if written_total > max_bytes:
                        raise ValueError(
                            f"archive uncompressed size exceeds limit ({max_bytes} bytes)"
                        )
                    dst.write(chunk)


def _unwrap_single_root(dest_dir: Path) -> None:
    """If an archive wrapped all files inside one top-level folder, hoist them to `dest_dir`."""
    if (
        (dest_dir / "config.json").is_file()
        or (dest_dir / "adapter_config.json").is_file()
        or (dest_dir / MANIFEST_FILENAME).is_file()
    ):
        return
    entries = [p for p in dest_dir.iterdir() if p.name not in _IGNORED_WRAPPER_NAMES]
    if len(entries) != 1 or not entries[0].is_dir():
        return
    inner = entries[0]
    for child in list(inner.iterdir()):
        target = dest_dir / child.name
        if target.exists():
            if target.is_dir():
                shutil.rmtree(target)
            else:
                target.unlink()
        child.rename(target)
    shutil.rmtree(inner, ignore_errors=True)
    for ignored in _IGNORED_WRAPPER_NAMES:
        junk = dest_dir / ignored
        if junk.is_dir():
            shutil.rmtree(junk, ignore_errors=True)
        elif junk.is_file():
            junk.unlink(missing_ok=True)


def extract_archive_safely(
    archive_path: Path,
    dest_dir: Path,
    *,
    filename: str | None = None,
    max_bytes: int | None = None,
    max_entries: int | None = None,
) -> Path:
    """Inspect and extract a `.zip` or `.tar.gz`/`.tgz` archive into `dest_dir`."""
    limit_bytes = config.MODEL_IMPORT_MAX_BYTES if max_bytes is None else max_bytes
    limit_entries = config.MODEL_IMPORT_MAX_ENTRIES if max_entries is None else max_entries
    dest_dir.mkdir(parents=True, exist_ok=True)
    name_lower = (filename or archive_path.name).lower()

    if name_lower.endswith(".zip"):
        _extract_zip(archive_path, dest_dir, max_bytes=limit_bytes, max_entries=limit_entries)
    elif name_lower.endswith((".tar.gz", ".tgz")):
        _extract_tar(archive_path, dest_dir, max_bytes=limit_bytes, max_entries=limit_entries)
    elif zipfile.is_zipfile(archive_path):
        _extract_zip(archive_path, dest_dir, max_bytes=limit_bytes, max_entries=limit_entries)
    elif tarfile.is_tarfile(archive_path):
        _extract_tar(archive_path, dest_dir, max_bytes=limit_bytes, max_entries=limit_entries)
    else:
        raise ValueError("unsupported archive format: expected .tar.gz, .tgz, or .zip")

    _unwrap_single_root(dest_dir)
    return dest_dir


class _QueueStream:
    """Writable stream backed by a bounded queue for true constant-memory streaming."""

    def __init__(self, chunk_queue: queue.Queue[bytes | None], cancel: threading.Event) -> None:
        self._queue = chunk_queue
        self._cancel = cancel

    def write(self, data: bytes | bytearray | memoryview) -> int:
        if self._cancel.is_set():
            raise BrokenPipeError("stream consumer closed")
        raw = bytes(data)
        if not raw:
            return 0
        while not self._cancel.is_set():
            try:
                self._queue.put(raw, timeout=0.2)
                return len(raw)
            except queue.Full:
                continue
        raise BrokenPipeError("stream consumer closed")

    def flush(self) -> None:
        return None


def _iter_export_files(source_dir: Path) -> list[tuple[Path, str]]:
    """Collect regular files under `source_dir` in deterministic order, skipping internal state."""
    root = source_dir.resolve()
    files: list[tuple[Path, str]] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        filenames.sort()
        here = Path(dirpath)
        for name in filenames:
            if here == root and name in _EXPORT_SKIP_NAMES:
                continue
            path = here / name
            if path.is_symlink() or not path.is_file():
                continue
            rel = path.relative_to(root).as_posix()
            if rel == MANIFEST_FILENAME:
                continue
            files.append((path, rel))
    return files


def stream_checkpoint_archive(source_dir: Path, manifest: dict[str, Any]) -> Iterator[bytes]:
    """Stream a `.tar.gz` bundle containing `tabularium-model.json` and all checkpoint files.

    Uses a producer thread writing to a bounded queue so multi-gigabyte checkpoints are
    streamed in chunks without buffering the archive in RAM or writing a temporary copy
    to disk.
    """
    files = _iter_export_files(source_dir)
    manifest_bytes = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")

    chunk_queue: queue.Queue[bytes | None] = queue.Queue(maxsize=8)
    cancel = threading.Event()
    errors: list[BaseException] = []

    def producer() -> None:
        stream = _QueueStream(chunk_queue, cancel)
        try:
            # Wrap the queue stream in GzipFile directly: in Python 3.11,
            # tarfile.open(..., mode="w|gz", compresslevel=1) raises TypeError.
            with (
                gzip.GzipFile(
                    filename="",
                    mode="wb",
                    fileobj=stream,
                    compresslevel=1,
                ) as gz,
                tarfile.open(fileobj=gz, mode="w|") as tar,
            ):
                info = tarfile.TarInfo(name=MANIFEST_FILENAME)
                info.size = len(manifest_bytes)
                info.mode = 0o644
                tar.addfile(info, io.BytesIO(manifest_bytes))

                for file_path, rel_name in files:
                    if cancel.is_set():
                        break
                    st = file_path.stat()
                    file_info = tarfile.TarInfo(name=rel_name)
                    file_info.size = st.st_size
                    file_info.mtime = int(st.st_mtime)
                    file_info.mode = 0o644
                    with file_path.open("rb") as fh:
                        tar.addfile(file_info, fh)
        except BrokenPipeError:
            pass
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)
        finally:
            while True:
                try:
                    chunk_queue.put(None, timeout=0.2)
                    break
                except queue.Full:
                    if cancel.is_set():
                        break

    thread = threading.Thread(target=producer, name="model-archive-export", daemon=True)
    thread.start()
    try:
        while True:
            chunk = chunk_queue.get()
            if chunk is None:
                break
            yield chunk
        if errors:
            raise errors[0]
    finally:
        cancel.set()
        # Drain one slot in case producer is blocked on put() before exiting.
        try:
            chunk_queue.get_nowait()
        except queue.Empty:
            pass
        thread.join(timeout=5.0)
