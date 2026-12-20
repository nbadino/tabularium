"""Registro modelli: stato di installazione e download in background da Hugging Face.

Ogni adapter dichiara una ricetta di download (`capabilities.hf_repo` in
`model_adapters.py`). Il download gira in un sottoprocesso — stesso pattern già
collaudato in `trainer.start_run()` (Popen + thread che segue il log, stato
persistito su disco) — non un thread che chiama `huggingface_hub` in-process:
un processo separato si può interrompere in modo pulito e non blocca l'event
loop del backend durante un download da diversi GB.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path

from .. import config
from .. import models as model_specs
from ..models.benchmarks import public_benchmark
from .model_adapters import get_adapter, list_adapters, supported_prefill_modes, supports_export
from . import hardware
from . import paddle_runtime

_ACTIVE: dict[str, dict] = {}  # adapter_id -> {"proc": Popen, "log_file": Path}
_RUNTIME_ACTIVE: set[str] = set()

# Template Modal gestite dall'interfaccia CloudControlModal. È distinto da
# `local_serve_ready`: Unlimited-OCR, per esempio, è cloud-ready ma non si
# avvia con il server locale standard.
# Modal template per model, declared in the model's own spec. A model without a
# template says so (`cloud=NotApplicable`), instead of being silently absent.
_CLOUD_TEMPLATES: dict[str, str] = model_specs.declared_values("cloud")


def _vast_serve_ready(adapter_id: str) -> bool:
    """Whether a rented Vast.ai GPU can serve the model from its serve recipe.

    Distinct from the Modal template: the Vast setup script runs the recipe itself
    (vLLM, the vendor's image, SGLang...), so a model without a Modal template can
    still be hosted there. Same list as `serve_recipes.remote_models()`, which the
    Vast picker offers.
    """
    from . import serve_recipes

    recipe = serve_recipes.RECIPES.get(adapter_id)
    return recipe is not None and not recipe.local_only


_DOWNLOAD_SCRIPT = (
    "import sys\n"
    "from huggingface_hub import snapshot_download\n"
    "snapshot_download(\n"
    "    repo_id=sys.argv[1],\n"
    "    revision=(sys.argv[2] or None),\n"
    "    local_dir=sys.argv[3],\n"
    "    local_dir_use_symlinks=False,\n"
    ")\n"
    "print('__DOWNLOAD_DONE__')\n"
)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def models_dir(adapter_id: str) -> Path:
    """Cartella dei pesi di un adapter. Valida `adapter_id` contro il registro
    (`get_adapter` alza `ValueError` per id sconosciuti) prima di costruire il
    path: evita che un id malformato in una URL esca da `MODELS_DIR`."""
    get_adapter(adapter_id)
    return config.MODELS_DIR / adapter_id


def model_path(adapter_id: str) -> Path:
    """Percorso effettivo dei pesi, inclusi checkpoint locali registrati."""
    d = models_dir(adapter_id)
    if adapter_id.startswith('custom-'):
        from . import custom_models
        row = custom_models.get(adapter_id)
        source = str(row.get('source_path') or '').strip() if row else ''
        if source:
            candidate = Path(source).resolve()
            if candidate.is_dir():
                return candidate
    return d


def draft_dir(adapter_id: str) -> Path:
    """Cartella del draft per speculative decoding (DFlash su MonkeyOCRv2).

    Sta accanto ai pesi principali ma in una directory separata: `serve.py`
    ufficiale vuole due `-m`/`-d` distinti, e `is_installed()` non deve
    scambiare i file del draft per quelli del checkpoint.
    """
    get_adapter(adapter_id)
    return config.MODELS_DIR / f"{adapter_id}-draft"


def draft_installed(adapter_id: str) -> bool:
    d = draft_dir(adapter_id)
    return (d / "config.json").exists() and bool(
        list(d.glob("*.safetensors")) or list(d.glob("*.bin"))
    )


def _draft_unusable_marker(adapter_id: str) -> Path:
    return draft_dir(adapter_id) / ".unusable"


def mark_draft_unusable(adapter_id: str, reason: str) -> None:
    """Ricorda che su questa macchina il draft non è utilizzabile.

    Senza memoria, ogni avvio ripaga il tentativo fallito (~90 s su una GPU
    dove il draft non entra nel budget VRAM) prima di ripiegare. Il marcatore
    sta nella cartella del draft: cancellare o riscaricare il modello lo
    azzera, ed è il gesto giusto dopo un cambio di GPU.
    """
    marker = _draft_unusable_marker(adapter_id)
    try:
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text(f"{_now()}\n{reason}\n", encoding="utf-8")
    except OSError:
        pass


def draft_unusable_reason(adapter_id: str) -> str | None:
    marker = _draft_unusable_marker(adapter_id)
    if not marker.exists():
        return None
    try:
        lines = marker.read_text(encoding="utf-8").splitlines()
    except OSError:
        return "draft marcato come non utilizzabile"
    return lines[1] if len(lines) > 1 else "draft marcato come non utilizzabile"


def ensure_draft(adapter_id: str) -> Path | None:
    """Scarica il draft se manca e ritorna la sua cartella, o `None`.

    Sincrona di proposito: è ~170 MB e viene chiamata dalla fase di
    preparazione di `serve_manager.start()`, che gira già in background con
    stato osservabile. `None` quando l'adapter non ha un draft o il download
    fallisce: in quel caso il server parte semplicemente senza DFlash.
    """
    repo = get_adapter(adapter_id).capabilities.draft_hf_repo
    if not repo:
        return None
    if draft_unusable_reason(adapter_id) is not None:
        return None
    target = draft_dir(adapter_id)
    if draft_installed(adapter_id):
        return target
    target.mkdir(parents=True, exist_ok=True)
    log_file = target / ".download.log"
    proc = subprocess.run(
        [sys.executable, "-u", "-c", _DOWNLOAD_SCRIPT, repo, "", str(target)],
        stdout=log_file.open("wb"),
        stderr=subprocess.STDOUT,
    )
    if proc.returncode != 0 or not draft_installed(adapter_id):
        return None
    return target


def _state_file(adapter_id: str) -> Path:
    return models_dir(adapter_id) / ".download_state.json"


def _log_file(adapter_id: str) -> Path:
    return models_dir(adapter_id) / ".download.log"


def _write_state(adapter_id: str, **fields) -> None:
    path = _state_file(adapter_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    state: dict = {}
    if path.exists():
        try:
            state = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            state = {}
    state.update(fields)
    path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")


def _read_state(adapter_id: str) -> dict:
    path = _state_file(adapter_id)
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _dir_size(path: Path) -> int:
    if not path.exists():
        return 0
    return sum(f.stat().st_size for f in path.rglob("*") if f.is_file())


def is_installed(adapter_id: str) -> bool:
    """Vero solo se il checkpoint ha sia `config.json` sia i pesi: un download
    interrotto a metà non deve sembrare 'installato' (config.json arriva
    presto, i file `.safetensors`/`.bin` grandi arrivano per ultimi)."""
    d = model_path(adapter_id)
    if not d.is_dir():
        return False
    from . import custom_models
    row = custom_models.get(adapter_id) if adapter_id.startswith('custom-') else None
    if row and str(row.get('source_train_type') or '').lower() == 'lora':
        # Un adapter LoRA è valido solo insieme ai pesi del modello base.
        if not (d / "adapter_config.json").exists():
            return False
        if not (list(d.glob("adapter_model*.safetensors")) or list(d.glob("adapter_model*.bin"))):
            return False
        base_id = str(row.get('base_adapter_id') or '').strip()
        return bool(base_id) and is_installed(base_id)
    install_files = get_adapter(adapter_id).capabilities.install_files
    if install_files:
        # A package that is not a Hugging Face checkpoint names its own files.
        return all((d / name).is_file() for name in install_files)
    if not (d / "config.json").exists():
        return False
    downloaded = _read_state(adapter_id).get("hf_repo")
    if row is None and downloaded and downloaded != get_adapter(adapter_id).capabilities.hf_repo:
        # Weights of the version this adapter pointed to before an update (PaddleOCR-VL
        # 1.6 under 1.8): serving them under the new name would be a silent lie.
        return False
    return bool(list(d.glob("*.safetensors")) or list(d.glob("*.bin")))


def install_state(adapter_id: str) -> dict:
    storage = models_dir(adapter_id)
    d = model_path(adapter_id)
    stored = _read_state(adapter_id)
    active = _ACTIVE.get(adapter_id)
    downloading = active is not None and active["proc"].poll() is None
    installed = is_installed(adapter_id)
    if installed:
        state_label = "installed"
    elif downloading:
        state_label = "downloading"
    else:
        state_label = stored.get("state", "absent")
    state = {
        "adapter_id": adapter_id,
        "installed": installed,
        "downloading": downloading,
        "path": str(d) if d.is_dir() else None,
        "size_bytes": _dir_size(d),
        # Quanto ci si aspetta in totale: è la stima dichiarata dall'adapter,
        # non una misura del repo remoto. Serve alla barra di avanzamento del
        # download, che va quindi mostrata come approssimata.
        "expected_bytes": _expected_bytes(adapter_id),
        "state": state_label,
        "error": None if installed or downloading else stored.get("error"),
        "updated_at": stored.get("updated_at"),
    }
    if _needs_paddle_runtime(adapter_id):
        runtime = paddle_runtime.status(probe=False)
        state["runtime_ready"] = runtime["ready"]
        state["runtime_state"] = runtime["state"]
        state["runtime_error"] = runtime["error"]
        state["runtime_log_tail"] = runtime["log_tail"]
        if state["state"] == "installed" and not runtime["ready"]:
            state["state"] = "runtime_" + runtime["state"]
    return state



def host_blocker(adapter_id: str) -> str | None:
    """Why this model cannot run with *this* Tabularium host, wherever its VLM is
    served, as a code the UI localises; `None` when nothing on the host stops it.

    Detected, not configured: a model whose official path runs the Paddle pipeline
    on this machine needs a CPU PaddlePaddle 3 can run on (AVX2 on x86-64).
    """
    if _needs_paddle_runtime(adapter_id) and paddle_runtime.cpu_unsupported_reason():
        return "cpu_no_avx2"
    return None


def _needs_paddle_runtime(adapter_id: str) -> bool:
    """The adapter's official pipeline runs inside the Paddle runtime (declared, not named)."""
    try:
        return getattr(get_adapter(adapter_id), "official_runtime", None) == "paddle"
    except ValueError:
        return False


def _will_serve_locally(adapter_id: str) -> bool:
    """Vero quando questo modello è (o può essere) servito su questa macchina.

    Serve a decidere se preparare il runtime ufficiale di un adapter: su un
    Mac PaddleOCR-VL gira via MLX senza passare dal registro dei pesi, ma il
    suo percorso ufficiale ha comunque bisogno del runtime Paddle.
    """
    try:
        adapter = get_adapter(adapter_id)
    except ValueError:
        return False
    plan = hardware.plan_local(
        getattr(adapter.capabilities, "local_runtimes", ()) or (),
        approx_size_gb=getattr(adapter.capabilities, "approx_size_gb", None),
        mlx_weight_factor=_mlx_factor(adapter.capabilities),
    )
    if not plan["runnable"]:
        return False
    runtime = hardware.pick_serve_runtime(adapter.capabilities)
    if runtime == hardware.RUNTIME_MLX:
        return True
    return is_installed(adapter_id)


def ensure_runtime_async(adapter_id: str) -> None:
    """Configura in background il runtime ufficiale richiesto dall'adapter.

    Il gate non è «i pesi sono nel registro»: su Apple Silicon il percorso
    locale è MLX e i pesi non passano di lì, quindi legare l'installazione al
    download lasciava il percorso ufficiale di PaddleOCR-VL senza runtime —
    e ogni pagina falliva con «completa prima l'installazione», cioè con
    l'istruzione di fare una cosa che nessuno aveva iniziato.
    """
    if host_blocker(adapter_id):
        return  # an install that cannot work would only cost minutes and disk
    if not _needs_paddle_runtime(adapter_id):
        return
    if not is_installed(adapter_id) and not _will_serve_locally(adapter_id):
        return
    runtime = paddle_runtime.status(probe=False)
    if runtime["ready"] or adapter_id in _RUNTIME_ACTIVE:
        return
    _RUNTIME_ACTIVE.add(adapter_id)

    def worker() -> None:
        try:
            _write_state(adapter_id, state="runtime_installing", error=None)
            paddle_runtime.ensure_ready()
            _write_state(adapter_id, state="installed", error=None)
        except Exception as exc:  # noqa: BLE001
            _write_state(adapter_id, state="runtime_failed", error=str(exc))
        finally:
            _RUNTIME_ACTIVE.discard(adapter_id)

    threading.Thread(target=worker, name=f"runtime-{adapter_id}", daemon=True).start()


def _saved_mlx_repo(adapter_id: str) -> str | None:
    try:
        from . import model_settings
        return (model_settings.get_settings(adapter_id)["effective"].get("mlx") or {}).get("repo")
    except Exception:  # noqa: BLE001 - registro consultabile senza DB
        return None


def _effective_mlx_repo(capabilities, machine: dict | None = None) -> str | None:
    """Variante MLX effettiva: la salvata, altrimenti la più grande che ci sta."""
    return hardware.pick_mlx_repo(capabilities, machine, saved=_saved_mlx_repo(capabilities.adapter_id))


def _mlx_factor(capabilities, machine: dict | None = None) -> float | None:
    """Fattore dei pesi della variante che si servirebbe davvero qui."""
    return hardware.mlx_variant_factor(capabilities, _effective_mlx_repo(capabilities, machine))


def _expected_bytes(adapter_id: str) -> int | None:
    try:
        approx = get_adapter(adapter_id).capabilities.approx_size_gb
    except (ValueError, AttributeError):
        return None
    return int(approx * 1024 ** 3) if approx else None


def vram_warning(
    adapter,
    size_bytes: int | None = None,
    gpus: list[dict] | None = None,
) -> str | None:
    """Avviso soft sulla dimensione del checkpoint vs. VRAM libera rilevata.

    Non è un preflight bloccante come `services/vram.py` per il training: qui
    l'utente può servire in locale qualunque modello scelga (compreso un
    modello custom di dimensione ignota a priori), esattamente come un
    'potrebbe non entrare' di LM Studio — un avviso informativo, mai un
    blocco. Usa la dimensione reale su disco se già scaricato (più accurata),
    altrimenti la stima dichiarata dall'adapter.
    """
    size_gb = (size_bytes / (1024 ** 3)) if size_bytes else adapter.capabilities.approx_size_gb
    if not size_gb:
        return None
    if gpus is None:
        try:
            from . import trainer_metrics
            gpus = trainer_metrics.gpu_snapshot()
        except Exception:  # noqa: BLE001
            gpus = []
    if not gpus:
        return None
    # Capacità della scheda, non memoria libera adesso: avviare un modello ferma
    # sempre quello in servizio, quindi il libero del momento direbbe "non ci
    # sta" per un modello che invece ci starebbe benissimo da solo.
    total_mib = max(g["memory_total"] for g in gpus)
    # Margine di stima: pesi + KV cache/attivazioni, non un limite esatto (v.
    # `services/vram.py` per la stima puntuale usata nel training).
    needed_mib = size_gb * 1024 * 1.35
    if needed_mib <= total_mib:
        return None
    # Un'unica fonte di verità su "ci sta o no": la stessa funzione che decide
    # quanti GiB spostare in RAM al momento del serving. Duplicare qui una
    # soglia separata garantirebbe solo che prima o poi le due divergano.
    from . import serve_manager

    if serve_manager.cpu_offload_gib(size_bytes or int(size_gb * 1024 ** 3)) > 0:
        # I soli pesi si mangiano il budget. Non è più un blocco: dalla versione
        # con `--cpu-offload-gb` automatico (v. `serve_manager.cpu_offload_gib`)
        # il modello parte comunque, tenendo in RAM la parte eccedente. Il costo
        # è di banda PCIe, misurato ~10x più lento di un modello residente
        # (DeepSeek-OCR-2 16.7 tok/s e Unlimited-OCR 13.3 contro i 152.6 di
        # MonkeyOCRv2). Va detto, non nascosto — ma va detto come un costo, non
        # come un impedimento.
        return (
            f"il checkpoint pesa circa {size_gb:.1f} GB e la GPU ne ha "
            f"{total_mib / 1024:.1f}: i pesi non ci stanno tutti. Verrà servito "
            "spostando la parte eccedente in RAM, quindi parte ma è circa 10 "
            "volte più lento di un modello che entra interamente in VRAM. Per "
            "lavorare a piena velocità usalo su GPU remota (Cloud)."
        )
    return (
        f"il checkpoint pesa circa {size_gb:.1f} GB, la GPU ne ha "
        f"{total_mib / 1024:.1f}: margine stretto per il contesto. Puoi provarlo "
        "comunque; se va in out-of-memory, riduci max-model-len (la cache KV per "
        "richiesta) — non gpu-memory-utilization, che ridurrebbe ancora il "
        "budget disponibile."
    )


def _docker_gpu_blocker() -> str | None:
    from . import serve_manager

    return serve_manager.docker_gpu_blocker()


def list_models() -> list[dict]:
    # La telemetria GPU può attendere nvidia-smi fino a 8 secondi. Il registro
    # contiene più adapter, ma la macchina è una sola: una misura per risposta
    # basta per tutti e impedisce un ritardo moltiplicato per ogni riga.
    try:
        from . import trainer_metrics
        gpus = trainer_metrics.gpu_snapshot()
    except Exception:  # noqa: BLE001
        gpus = []
    # Una sola fotografia della macchina per tutti i modelli: il piano locale
    # di ogni riga la riusa invece di rileggere nvidia-smi e i runtime.
    local_machine = hardware.summary()
    items = []
    for cap in list_adapters():
        adapter = get_adapter(cap["adapter_id"])
        custom_checkpoint = False
        if cap["adapter_id"].startswith('custom-'):
            from . import custom_models
            custom_checkpoint = bool((custom_models.get(cap["adapter_id"]) or {}).get('source_run_id'))
        ensure_runtime_async(cap["adapter_id"])
        modes = supported_prefill_modes(adapter)
        try:
            local_serve_ready = adapter.serve_command("", 8888) is not None
        except (NotImplementedError, TypeError):
            local_serve_ready = False
        state = install_state(cap["adapter_id"])
        items.append({
            **cap,
            **state,
            **modes,
            "export_ready": supports_export(adapter),
            "local_serve_ready": local_serve_ready,
            "cloud_serve_ready": cap["adapter_id"] in _CLOUD_TEMPLATES,
            "cloud_template": _CLOUD_TEMPLATES.get(cap["adapter_id"]),
            "vast_serve_ready": _vast_serve_ready(cap["adapter_id"]),
            "downloadable": bool(cap.get("hf_repo")) and not custom_checkpoint,
            "checkpoint_detached": custom_checkpoint and not state.get("installed"),
            "download_only": (
                bool(cap.get("hf_repo"))
                and not local_serve_ready
                and cap["adapter_id"] not in _CLOUD_TEMPLATES
                and not modes["supports_native"]
            ),
            # Nothing on this host can run it, whatever the destination: the UI
            # greys it out with the reason instead of letting every page fail.
            "host_blocker": host_blocker(cap["adapter_id"]),
            # Parses consecutive pages in one request, with cross-page context: the
            # recognition form offers "read as one document" only for these.
            "document_parsing": bool(getattr(adapter, "document_parsing", False)),
            "vram_warning": vram_warning(adapter, state.get("size_bytes") or None, gpus),
            "draft_repo": cap.get("draft_hf_repo") or None,
            "draft_installed": bool(cap.get("draft_hf_repo")) and draft_installed(cap["adapter_id"]),
            "draft_unusable": draft_unusable_reason(cap["adapter_id"]) if cap.get("draft_hf_repo") else None,
            # Un adapter servito via Docker dipende da prerequisiti di sistema
            # che non possiamo installare noi: dichiararli prima del click è
            # meglio che un `exit code 125` dopo.
            # Solo se qui si servirebbe davvero via Docker: su Apple Silicon un
            # modello con percorso MLX (Unlimited-OCR) non tocca Docker, e
            # «docker_missing» spaventava senza motivo.
            "local_serve_blocker": (
                _docker_gpu_blocker()
                if cap.get("serve_backend") == "docker-vllm-openai"
                and hardware.pick_serve_runtime(adapter.capabilities, local_machine) != hardware.RUNTIME_MLX
                else None
            ),
            # Dove questo modello gira *davvero* su questa macchina, con la
            # causa scritta quando non gira. È la risposta a «posso usarlo in
            # locale?»: la UI non deve dedurla dall'OS né dal solo fatto che
            # esista un comando di serving.
            # Public score that orders the catalog, with where it comes from.
            "benchmark": public_benchmark(cap["adapter_id"]),
            "local": {
                **hardware.plan_local(
                    cap.get("local_runtimes") or (),
                    machine=local_machine,
                    approx_size_gb=cap.get("approx_size_gb"),
                    mlx_weight_factor=_mlx_factor(adapter.capabilities, local_machine),
                ),
                # Variante MLX effettiva: la salvata in Impostazioni, altrimenti
                # la più grande che entra in questa macchina (es. bf16 vs 8-bit).
                "mlx_repo": _effective_mlx_repo(adapter.capabilities, local_machine),
                "mlx_repo_choices": [
                    {
                        "variant": variant,
                        "repo": repo,
                        "fits": hardware.mlx_variant_fits(adapter.capabilities, repo, local_machine),
                    }
                    for variant, repo in (cap.get("local_mlx_repo_choices") or ())
                ],
                "mlx_repetition_penalty": cap.get("local_mlx_repetition_penalty"),
            },
        })
    return items


def import_local(adapter_id: str, source: str | Path, *, force: bool = False) -> dict:
    """Install a checkpoint from a directory, for machines that cannot download one.

    An air-gapped host never reaches Hugging Face: the checkpoint arrives on a disk (or
    through an internal mirror) and has to become exactly what a finished download
    leaves behind — the files under `<data>/models/<adapter>` and a state that the
    registry reads as installed. Nothing else in the application knows the difference.

    The copy is staged next to the destination and renamed at the end, so an
    interrupted import can never look like a complete checkpoint (`is_installed`
    checks for `config.json` plus real weights).
    """
    adapter = get_adapter(adapter_id)  # unknown id raises ValueError before touching the disk
    if adapter_id.startswith("custom-"):
        raise ValueError(
            "a fine-tuned checkpoint is registered from its training run, not imported as a base model"
        )
    src = Path(source).expanduser().resolve()
    if not src.is_dir():
        raise ValueError(f"not a directory: {src}")
    install_files = adapter.capabilities.install_files
    if install_files:
        missing = [name for name in install_files if not (src / name).is_file()]
        if missing:
            raise ValueError(f"{src} lacks {', '.join(missing)}: it is not a {adapter_id} package")
    elif not (src / "config.json").is_file():
        raise ValueError(f"{src} has no config.json: it is not a model checkpoint")
    elif not (any(src.glob("*.safetensors")) or any(src.glob("*.bin"))):
        raise ValueError(f"{src} has no weights (*.safetensors or *.bin)")
    dest = models_dir(adapter_id)
    if dest.exists() and any(dest.iterdir()) and not force:
        raise ValueError(f"{dest} already contains files: pass --force to replace them")

    staging = dest.with_name(f"{dest.name}.importing")
    if staging.exists():
        shutil.rmtree(staging)
    staging.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(src, staging)
    if dest.exists():
        shutil.rmtree(dest)
    staging.rename(dest)
    _write_state(
        adapter_id,
        installed=True,
        downloading=False,
        imported_from=str(src),
        imported_at=_now(),
        size_bytes=_dir_size(dest),
    )
    return install_state(adapter_id)


def start_download(adapter_id: str) -> dict:
    adapter = get_adapter(adapter_id)
    if adapter_id.startswith('custom-'):
        from . import custom_models
        row = custom_models.get(adapter_id)
        if row and row.get('source_run_id'):
            raise ValueError("un checkpoint fine tuned va registrato di nuovo dalla run, non scaricato come modello base")
    repo = adapter.capabilities.hf_repo
    if not repo:
        raise ValueError(f"adapter '{adapter_id}' non ha un repo Hugging Face configurato")

    existing = _ACTIVE.get(adapter_id)
    if existing is not None and existing["proc"].poll() is None:
        return install_state(adapter_id)  # download già in corso, idempotente

    target = models_dir(adapter_id)
    expected = _expected_bytes(adapter_id)
    if expected:
        existing_bytes = _dir_size(target)
        free_bytes = shutil.disk_usage(target.parent).free
        # snapshot_download può avere temporaneamente sia il file parziale sia
        # il file finale; riserviamo 512 MiB per questo doppio uso e per non
        # portare la partizione al 100% durante un download.
        reserve = 512 * 1024 ** 2
        required = max(0, expected - existing_bytes) + reserve
        if free_bytes < required:
            raise ValueError(
                f"spazio disco insufficiente per '{adapter_id}': "
                f"servono circa {required / 1024**3:.1f} GB liberi, "
                f"disponibili {free_bytes / 1024**3:.1f} GB"
            )
    target.mkdir(parents=True, exist_ok=True)
    log_file = _log_file(adapter_id)
    revision = adapter.capabilities.hf_revision or ""

    _write_state(adapter_id, state="downloading", error=None, updated_at=_now())
    proc = subprocess.Popen(
        [sys.executable, "-u", "-c", _DOWNLOAD_SCRIPT, repo, revision, str(target)],
        stdout=log_file.open("wb"),
        stderr=subprocess.STDOUT,
    )
    _ACTIVE[adapter_id] = {"proc": proc, "log_file": log_file}
    threading.Thread(target=_monitor, args=(adapter_id,), daemon=True).start()
    return install_state(adapter_id)


def _monitor(adapter_id: str) -> None:
    handle = _ACTIVE.get(adapter_id)
    if not handle:
        return
    code = handle["proc"].wait()
    if code == 0:
        # Recorded only now: until the download ends, the folder may hold the files of
        # the repository this adapter used before.
        _write_state(adapter_id, hf_repo=get_adapter(adapter_id).capabilities.hf_repo)
    ok = code == 0 and is_installed(adapter_id)
    _write_state(
        adapter_id,
        state="installed" if ok else "failed",
        error=None if ok else f"download terminato con codice di uscita {code}",
        updated_at=_now(),
    )
    if ok and _needs_paddle_runtime(adapter_id):
        try:
            _write_state(adapter_id, state="runtime_installing", error=None)
            paddle_runtime.ensure_ready()
            _write_state(adapter_id, state="installed", error=None)
        except Exception as exc:  # noqa: BLE001
            _write_state(adapter_id, state="runtime_failed", error=str(exc))
    _ACTIVE.pop(adapter_id, None)


def download_log_tail(adapter_id: str, n: int = 4000) -> str:
    log_file = _log_file(adapter_id)
    if not log_file.exists():
        return ""
    try:
        with log_file.open("rb") as fh:
            fh.seek(0, 2)
            size = fh.tell()
            fh.seek(max(0, size - n))
            return fh.read().decode("utf-8", errors="replace")
    except OSError:
        return ""


def cancel_download(adapter_id: str) -> dict:
    get_adapter(adapter_id)
    handle = _ACTIVE.get(adapter_id)
    if handle and handle["proc"].poll() is None:
        handle["proc"].terminate()
        try:
            handle["proc"].wait(timeout=10)
        except subprocess.TimeoutExpired:
            handle["proc"].kill()
    _ACTIVE.pop(adapter_id, None)
    _write_state(adapter_id, state="cancelled", updated_at=_now())
    return install_state(adapter_id)


def delete_model(adapter_id: str) -> dict:
    get_adapter(adapter_id)
    if _ACTIVE.get(adapter_id) and _ACTIVE[adapter_id]["proc"].poll() is None:
        raise ValueError("download in corso: fermalo prima di cancellare")
    d = models_dir(adapter_id)
    if d.exists():
        shutil.rmtree(d)
    if adapter_id.startswith('custom-'):
        # Un checkpoint prodotto dal training vive nella run e non va perso
        # quando si rimuove il modello dal Registro: si elimina solo il
        # riferimento usato dal serving, così può essere registrato di nuovo.
        from . import custom_models
        row = custom_models.get(adapter_id)
        if row and row.get('source_path'):
            from ..adapters import models as modelstore

            modelstore.clear_source_path(adapter_id)
    # Il draft segue il checkpoint: lasciarlo indietro terrebbe in vita anche il
    # marcatore `.unusable`, che deve poter essere azzerato riscaricando.
    draft = draft_dir(adapter_id)
    if draft.exists():
        shutil.rmtree(draft)
    return install_state(adapter_id)
