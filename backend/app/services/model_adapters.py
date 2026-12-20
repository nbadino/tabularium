"""Contratti per profili di dominio e adapter di modelli.

Il database conserva annotazioni ricche e indipendenti dal modello. Un adapter
traduce quello schema nei prompt, nei formati e nei vincoli del modello scelto.
MonkeyOCRv2 è il primo adapter, non il contratto globale dell'applicazione.

Ogni adapter dichiara la propria identità e il protocollo OCR. Le ricette di
download e serving vivono in `model_registry.py` e `serve_recipes.py`, così il
framework e i flag dipendono dal runtime selezionato. Il supporto
all'inferenza e al fine-tuning resta dichiarato separatamente nelle capacità.
"""
from __future__ import annotations

import json
import math
import re
import shlex
from dataclasses import asdict, dataclass, field, replace
from html import escape
from html.parser import HTMLParser
from pathlib import Path
from typing import Protocol

from .. import config
from ..models import indra_lloyds as indra_lloyds_spec
from ..models import indra_ocr as indra_spec
from ..models import ocria_nano as ocria_nano_spec
from ..models import monkeyocrv2 as reference
from ..models.indra_ocr import INDRA_LABELS
from ..models.types import FAMILY_FORMULA, FAMILY_TABLE, FAMILY_TEXT, GLM_TRAIN_PROMPTS
from ..models.xiaomi_ocr import XIAOMI_PAGE_MAX_EDGE, XIAOMI_TASK_PROMPTS

from .model_labels import (
    DEEPSEEK_LABELS,
    GLM_LABELS,
    LLAMAINDEX_LABELS,
    LIGHTON_LABELS,
    SURYA_LABELS,
    UNLIMITED2_LABELS,
    MINERU_LAYOUT_LABELS,
    MINERU_NATIVE_LABELS,
    QWEN3_LABELS,
    TELEOCR_LABELS,
)


@dataclass(frozen=True)
class ModelCapabilities:
    """Capacità dichiarate da un backend di training/inferenza."""

    adapter_id: str
    display_name: str
    tasks: tuple[str, ...]
    coordinate_system: str
    table_format: str | None
    training_types: tuple[str, ...]
    inference_modes: tuple[str, ...]
    hardware: tuple[str, ...]
    geometry: tuple[str, ...] = ("bbox",)
    reading_order: bool = True
    languages: tuple[str, ...] = ("en",)
    # --- ricetta di installazione/training (nuovo) --------------------------
    hf_repo: str = ""
    hf_revision: str | None = None
    # The files that make the model's folder a complete installation, for a model
    # that is not a Hugging Face checkpoint. Empty = the checkpoint rule
    # (`config.json` plus weights), owned by `model_registry.is_installed`.
    install_files: tuple[str, ...] = ()
    approx_size_gb: float | None = None
    license_note: str = ""
    # id logico di toolchain: "ms-swift" | "llama-factory" | "unsloth" |
    # "community" | "none" (nessun training ancora supportato).
    train_toolchain: str = "none"
    # "vllm-openai" (endpoint OpenAI-compatibile via `vllm serve` diretto) |
    # "teleocr-native" (runner ufficiale TeleOCR con `vllm-async-engine`) |
    # "docker-vllm-openai" (stesso endpoint, ma lanciato dentro un'immagine
    # Docker dedicata perché l'architettura non è nella wheel pip stabile) |
    # "custom" | "none".
    serve_backend: str = "none"
    # Nome che il client OpenAI-compatibile deve passare nel campo "model"
    # della richiesta (`--served-model-name` di vLLM). `None` = deciso altrove
    # (MonkeyOCRv2 lo configura oggi da UI, storicamente "MonkeyOCRv2").
    served_model_name: str | None = None
    # Repo Hugging Face del draft per lo speculative decoding, quando il
    # modello ne pubblica uno (MonkeyOCRv2: DFlash). Vuoto = nessun draft.
    draft_hf_repo: str = ""
    # Immagine Docker richiesta dal serving, quando l'architettura non è nella
    # wheel pip stabile (`serve_backend="docker-vllm-openai"`). Dichiararla qui
    # invece di dedurla dall'argv permette a `serve_manager` di scaricarla in
    # una fase esplicita, invece di lasciare `docker run` a farlo in silenzio.
    serve_image: str = ""
    # Contesto con cui l'adapter serve il modello: il `--max-model-len` del
    # `serve_command` se lo impone, altrimenti il default del checkpoint. Serve
    # al client per non chiedere più token in uscita di quanti ne esistano: una
    # richiesta con `max_tokens` oltre il contesto viene rifiutata dal server
    # con 400, non troncata.
    max_model_len: int = 16384
    # Maturità del percorso prodotto: un modello può essere scaricabile senza
    # che inferenza/export/training siano ancora verificati insieme.
    maturity: str = "catalog"
    # Dove il modello può essere servito *in locale*. `vllm` è il percorso
    # CUDA (Linux, o Windows via WSL2); `mlx-vlm` è il percorso Apple Silicon,
    # che copre solo le architetture realmente presenti in `mlx-vlm` — non
    # tutte. Un modello senza `mlx-vlm` non gira in locale su un Mac, e la UI
    # lo dice invece di offrire un pulsante che fallisce.
    local_runtimes: tuple[str, ...] = ("vllm",)
    # Repository caricato dal percorso MLX dichiarato. Può essere un checkpoint
    # Metal quantizzato o il repo ufficiale caricato dal backend nativo del
    # produttore; il manager sceglie il runner in base all'adapter.
    local_mlx_repo: str = ""
    # I controlli MLX avanzati Settings corrispondono alle opzioni CLI/API di
    # mlx-vlm. Un backend del produttore che usa MLX internamente non li espone
    # automaticamente (es. MinerUClient `mlx-engine`).
    local_mlx_settings: bool = False
    # Frazione prudenziale dei pesi sorgente residente su MLX. I checkpoint
    # MLX quantizzati usano il fattore globale; i loader nativi non quantizzati
    # possono dichiarare il proprio.
    local_mlx_weight_factor: float | None = None
    # Varianti MLX selezionabili, come coppie (etichetta, repo Hugging Face).
    # `local_mlx_repo` resta il default; queste sono le alternative pubblicate
    # della stessa conversione (es. 8-bit più leggero del bf16). Vuoto = una
    # sola scelta, quella di default.
    local_mlx_repo_choices: tuple[tuple[str, str], ...] = ()
    # Fattore dei pesi per variante, come coppie (repo, fattore): quanto pesa
    # quella variante rispetto ai pesi sorgente. Senza, ogni variante vale
    # `local_mlx_weight_factor` e l'8-bit sembrerebbe grande quanto il bf16:
    # un Mac da 8 GB si vedeva negare il modello per la variante che non usa.
    local_mlx_variant_weight_factors: tuple[tuple[str, float], ...] = ()
    # Penalità di ripetizione consigliata per il percorso MLX. Serve ai modelli
    # la cui ricetta ufficiale si regge su un logits processor n-gram che
    # `mlx-vlm` non fornisce (v. Unlimited-OCR): senza, la generazione lunga
    # entra in loop. None = nessun guard imposto, valgono i default di mlx-vlm.
    local_mlx_repetition_penalty: float | None = None
    # Finestra su cui la penalità guarda indietro. Il default di mlx-vlm è 20
    # token: troppo corto per una riga di registro ripetuta (~25 token), che
    # scivola fuori dalla finestra e non viene mai penalizzata. 128 la copre.
    local_mlx_repetition_context_size: int = 0
    # Finestra della *presence penalty*. Qwen3-VL la prescrive ufficialmente a
    # 1.5 come difesa principale contro le ripetizioni, ma mlx-vlm la applica su
    # 20 token (`DEFAULT_REPETITION_CONTEXT_SIZE`): più corta di una riga di
    # registro, quindi non vede la ripetizione. Alzarla (128–256) è l'unico modo
    # per rendere efficace la penalità ufficiale sul percorso MLX. 0 = default
    # di mlx-vlm.
    local_mlx_presence_context_size: int = 0
    # L'adapter accetta un hint testuale accodato al prompt tabella? Vero solo
    # per i modelli il cui prompt tabella è un'istruzione in linguaggio naturale
    # (MonkeyOCRv2/GLM-OCR/TeleOCR). Falso per chi usa un token di protocollo o
    # una pipeline nativa (Qwen `qwenvl html`, Paddle/MinerU `Table Recognition:`,
    # DeepSeek grounded markdown) o non ha il task tabella: lì un'aggiunta
    # sarebbe testo fuori distribuzione o romperebbe la modalità. È il gate che
    # impedisce al hint di progetto di finire dove non è capito.
    accepts_prompt_hint: bool = False


class ModelAdapter(Protocol):
    adapter_id: str
    capabilities: ModelCapabilities

    def prompt_for(self, task: str, label: str | None = None) -> str | None: ...

    def serialize_target(self, task: str, value: object) -> str: ...

    def serve_command(self, model_path: str, port: int) -> list[str] | None: ...

    def request_overrides(self, task: str) -> dict: ...


class MonkeyOCRv2ParsingAdapter:
    """Adapter per il formato ufficiale MonkeyOCRv2-Parsing/ms-swift."""

    adapter_id = "monkeyocrv2-parsing"
    # The official parsing CLI uses get_layout() followed by recognition per
    # block. END2END is an optional official prompt, not its default pipeline.
    native_prefill_mode = "two_stage"
    # Tetto ufficiale: `parsing/parse.py --max-pixels` (default 1003520) viene
    # propagato come `MOCR2_MAX_PIXELS` a ogni chiamata, end2end inclusa. Sul
    # documento archivistico è anche ciò che impedisce al decoder di andare in
    # loop sulle coordinate quando riceve gli 11 MP originali.
    end2end_max_pixels = reference.PARSE_MAX_PIXELS
    end2end_max_tokens = 12_288
    # `core_runner.batch_inference_with_repeat_retry(..., max_tokens=5000)`.
    text_max_tokens = 5000
    # `core_runner._chat_completion` sends `"temperature": 0` on every call (only the
    # repeat retry raises it). Without it vLLM would apply the checkpoint's
    # generation_config.json, which samples at 0.6.
    recommended_generation = {"temperature": 0.0}
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="MonkeyOCRv2-Parsing",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        table_format="otsl",
        training_types=("lora", "full"),
        inference_modes=("vllm", "cpu"),
        hardware=("cuda", "cpu-inference"),
        geometry=("bbox", "polygon"),
        reading_order=True,
        languages=("en", "multilingual-partial"),
        hf_repo=reference.HF_REPO,
        approx_size_gb=1.5,
        license_note="",
        train_toolchain="ms-swift",
        serve_backend="vllm-openai",
        # `scripts/serve_model.sh` delega al `serve.py` del repo ufficiale, che
        # registra il modello su /v1/models come "MonkeyOCRv2" (lo stesso
        # default di `config.VLLM_MODEL`). Senza questo campo l'avvio dal
        # registro modelli salvava `adapter_id` come nome richiesto e ogni
        # chiamata falliva con "modello 'monkeyocrv2-parsing' non esposto".
        served_model_name="MonkeyOCRv2",
        max_model_len=24576,  # v. scripts/serve_model.sh
        # README ufficiale (news 2026.07.24): DFlash abilita il serving vLLM
        # con speculative decoding, "up to 2x faster inference". Supportato
        # solo per la variante B-Parsing.
        draft_hf_repo="zenosai/MonkeyOCRv2-B-Parsing-DFlash",
        maturity="supported",
        local_runtimes=("vllm",),
        # Nessun percorso locale MLX: l'architettura non è in `mlx-vlm`
        # (verificato sui moduli installati), quindi su Apple Silicon questo
        # modello non gira in locale — e la UI lo dichiara.
    )

    _PROMPTS = {
        "layout": "Please output the categories and coordinates of the document elements in reading order.",
        "text": "Please output the text content from the image.",
        "table": "Please extract the table from the image and represent it in OTSL format.",
        "formula": "Please write out the expression of the formula in the image using LaTeX format.",
        "end2end": (
            "List the document elements in reading order, including their categories, "
            "coordinates, and the content of each element."
        ),
    }

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "text" and label in {"Column", "Picture"}:
            return None
        return self._PROMPTS.get(task)

    def serialize_target(self, task: str, value: object) -> str:
        if task == "layout":
            import json

            return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        if task == "formula":
            text = str(value).strip()
            return text if text.startswith("$") else f"${text}$"
        return str(value)

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        # Il repo ufficiale espone un wrapper `serve.py` proprio (non il
        # semplice `vllm serve`), da eseguire con l'env dedicato (gcc-13,
        # NVCC_PREPEND_FLAGS per il JIT di flash-attn) dalla cartella
        # `parsing/` del checkout vendored. Invece di reimplementare quelle
        # variabili qui, deleghiamo allo script già collaudato: un adapter
        # può sempre restituire l'invocazione di un wrapper invece del
        # comando nudo, `serve_manager.py` resta generico (`Popen(argv)`).
        script = config.RESOURCE_DIR / "scripts" / "serve_model.sh"
        return [str(script), model_path, str(port)]


class _StubAdapter:
    """Adapter di sola ricetta: capacità dichiarate + download, niente ancora
    di prompt/serving/training reali. `prompt_for`/`serialize_target` alzano
    un errore esplicito se qualcosa tenta di usarli prima che l'adapter sia
    completato — meglio di un prompt sbagliato passato in silenzio a un
    modello che non lo capisce."""

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': prompt non ancora implementati "
            "(solo download disponibile in questa fase)"
        )

    def serialize_target(self, task: str, value: object) -> str:
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': training non ancora implementato"
        )

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return None

    def request_overrides(self, task: str) -> dict:
        return {}


class MinerU2_5Adapter(_StubAdapter):
    """MinerU2.5 adapter using the released MinerUClient on Vast.

    The default native workflow delegates page resize, layout, crop
    preparation, concurrent recognition and post-processing to OpenDataLab's
    ``MinerUClient``. Prompt/parser methods remain available only for an
    explicitly selected direct OpenAI-compatible workflow and diagnostics.
    """

    adapter_id = "mineru2.5"
    # Which client method runs this model's official pipeline (
    # `VllmClient.<runner>_native_page`). Declared once, here.
    native_runner = "mineru"
    native_prefill_mode = "official"
    page_layout_fallback = "official-pipeline"
    # Il client ufficiale MinerUClient prepara il layout a 1036x1036
    # esattamente (non a un tetto di pixel con aspect ratio conservato). Il
    # checkpoint si aspetta questa rappresentazione; lasciarla cambiare in
    # base alla risoluzione della scansione altera il contesto visivo.
    official_layout_size = (1036, 1036)
    # Anche i crop di testo/tabella seguono un protocollo immagine proprio:
    # il client ufficiale li invia a risoluzione nativa (`resize_by_need`
    # non ridimensiona, guarda solo edge-ratio e bordo minimo). Nessun tetto
    # client-side: il cap vero è quello del preprocessore lato vLLM, letto
    # dal preprocessor_config del checkpoint (max_pixels=1605632). Il tetto
    # globale 1 MP del client (pensato per MonkeyOCRv2/MOCR2) qui non si
    # applica: su LSI_17186_015 restringeva il layout a ~1001x1001 e il
    # modello allucinava 175 micro-blocchi `page_number` al posto dei 5
    # blocchi reali (riprodotto live, 2026-09-02).
    native_image_resolution = True
    # Il client ufficiale riconosce il crop della tabella intero. Le bande
    # restano un fallback sperimentale di Tabularium per gli adapter per cui è
    # stato misurato; non si applicano a MinerU senza prova equivalente.
    table_recognition_strategy = "full_crop"
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="MinerU2.5",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "zh", "multilingual-partial"),
        hf_repo="opendatalab/MinerU2.5-Pro-2605-1.2B",
        approx_size_gb=2.5,
        license_note="",
        train_toolchain="ms-swift",
        serve_backend="vllm-openai-native-client",
        served_model_name="mineru2.5",
        # Il checkpoint corrente dichiara max_position_embeddings=8192 nella
        # text_config; vLLM 0.28 rifiuta correttamente 16384 senza il flag
        # pericoloso VLLM_ALLOW_LONG_MAX_MODEL_LEN.
        max_model_len=8192,
        # The upstream MinerUClient 2.x has a native `mlx-engine` backend.
        # Tabularium runs it in its own pinned environment; it must not be
        # routed through the generic mlx-vlm OpenAI server.
        local_runtimes=("vllm", "mlx-vlm"),
        local_mlx_repo="opendatalab/MinerU2.5-Pro-2605-1.2B",
        local_mlx_weight_factor=1.0,
    )

    _PROMPTS = {
        "layout": "\nLayout Detection:",
        "text": "\nText Recognition:",
        "table": "\nTable Recognition:",
        "formula": "\nFormula Recognition:",
    }

    # Mappa le categorie di mineru-vl-utils (BLOCK_TYPES, minuscole) sulla
    # tassonomia pubblica di Tabularium; ciò che non compare qui ricade su
    # "Text" più a valle in `model_prelabel_pages` (comportamento esistente
    # per qualunque label sconosciuta, non specifico di questo adapter).
    _LABEL_MAP = MINERU_LAYOUT_LABELS

    # Verificato su mineru_client.py (agosto 2026): stesso pattern del client
    # ufficiale. Coordinate in scala 0-1000 (v. docstring della classe).
    _LAYOUT_RE = re.compile(
        r"<\|box_start\|>(\d+)\s+(\d+)\s+(\d+)\s+(\d+)"
        r"<\|box_end\|><\|ref_start\|>(\w+?)<\|ref_end\|>"
        r"(?:<\|rotate_(?:up|right|down|left)\|>)?"
        r"(.*?)(?=<\|box_start\|>|$)",
        re.DOTALL,
    )

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task in self._PROMPTS:
            return self._PROMPTS[task]
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': task '{task}' non supportato dal protocollo verificato"
        )

    def parse_layout(self, raw: str) -> list[dict]:
        items = []
        for m in self._LAYOUT_RE.finditer(raw or ""):
            x1, y1, x2, y2, category, tail = m.groups()
            x1i, y1i, x2i, y2i = int(x1), int(y1), int(x2), int(y2)
            # As the official client's `_convert_bbox`: an inverted pair is swapped;
            # out-of-range or zero-area boxes are dropped, not clipped.
            x1i, x2i = min(x1i, x2i), max(x1i, x2i)
            y1i, y2i = min(y1i, y2i), max(y1i, y2i)
            if not (0 <= x1i < x2i <= 1000 and 0 <= y1i < y2i <= 1000):
                continue
            label = self._LABEL_MAP.get(category.lower(), category)
            items.append({
                "bbox": [x1i, y1i, x2i, y2i],
                "label": label,
                "content": (tail or "").strip(),
            })
        if items:
            return items
        # Verificato live (non documentato dalla guida ufficiale): su una
        # pagina dominata da un'unica tabella a piena pagina — il caso
        # normale per il corpus Historic Shipping Index — "Layout Detection:"
        # a volte non emette alcun wrapper `<|box_start|>`/`<|ref_start|>` e
        # restituisce direttamente il dump OTSL dell'intera pagina. Trattarlo
        # come rumore (0 blocchi) perderebbe una pagina intera di dati; lo si
        # tratta invece come un solo blocco Table a piena pagina, e il
        # riconoscimento vero arriva dal passaggio a bande già esistente
        # (`table_grid`), più accurato di un unico OTSL non bandizzato su
        # scansioni ad alta risoluzione (stesso motivo per cui MonkeyOCRv2 lo
        # fa già, v. `VllmClient.table_grid`).
        if "<fcel>" in raw or "<ecel>" in raw or "<nl>" in raw:
            return [{"bbox": [0, 0, 1000, 1000], "label": "Table", "content": ""}]
        return items

    def sampling_for(self, task: str) -> dict:
        # Verificato live contro l'endpoint reale (non solo sul sorgente): la
        # prima versione mandava solo temperature/top_p/top_k e produceva un
        # loop di ripetizioni — mancavano `vllm_xargs.no_repeat_ngram_size`
        # (il parametro che il `--logits-processors` custom legge davvero:
        # `presence_penalty`/`frequency_penalty` da soli non bastano) e
        # `skip_special_tokens: false` (senza, vLLM ripulisce
        # `<|box_start|>`/`<|ref_start|>` dall'output prima di restituirlo,
        # e `parse_layout` non trova più nulla da parsare — riprodotto:
        # output di solo testo, zero blocchi). Valori di default verificati
        # su `MinerUSamplingParams` in mineru_client.py (agosto 2026).
        base: dict = {
            "temperature": 0.0,
            "top_p": 0.01,
            "top_k": 1,
            "skip_special_tokens": False,
            "vllm_xargs": {"no_repeat_ngram_size": 100},
        }
        if task == "layout":
            return base
        if task == "table":
            # Verificato live: max_tokens=8192 (default di `table_grid`) da
            # solo, su un modello con contesto TOTALE (input+output) di 8192,
            # riempie l'intero budget lasciando 0 token per immagine+prompt —
            # 400 "0 characters, which is the upper bound for 0 input
            # tokens" riprodotto. MonkeyOCRv2 (contesto 24576) non ha questo
            # problema con lo stesso default; qui va abbassato per lasciare
            # spazio all'immagine della banda. frequency_penalty più basso
            # per le tabelle: celle ripetute (stessa colonna, valori uguali)
            # sono legittime, non un loop.
            return {**base, "presence_penalty": 1.0, "frequency_penalty": 0.005, "max_tokens": 2048}
        return {**base, "presence_penalty": 1.0, "frequency_penalty": 0.05}

    def parse_native_result(self, blocks: object) -> list[dict]:
        """Map MinerUClient's normalized ContentBlock list to app coordinates."""
        if not isinstance(blocks, list):
            return []
        labels = MINERU_NATIVE_LABELS
        items = []
        for block in blocks:
            if isinstance(block, dict):
                kind, bbox, content = block.get("type"), block.get("bbox"), block.get("content")
            else:
                kind = getattr(block, "type", None)
                bbox = getattr(block, "bbox", None)
                content = getattr(block, "content", None)
            if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
                continue
            try:
                coords = [round(float(value) * 1000) for value in bbox]
            except (TypeError, ValueError):
                continue
            if not (0 <= coords[0] < coords[2] <= 1000 and 0 <= coords[1] < coords[3] <= 1000):
                continue
            items.append({
                "bbox": coords,
                "label": labels.get(str(kind or "text").lower(), "Text"),
                "content": str(content or ""),
            })
        return items

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        # Match OpenDataLab's documented vLLM command. Hardware/context
        # limits are model/server settings and can be overridden explicitly.
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--logits-processors", "mineru_vl_utils:MinerULogitsProcessor",
            "--served-model-name", self.capabilities.served_model_name,
        ]


class UnlimitedOcrAdapter(_StubAdapter):
    """baidu/Unlimited-OCR — discendente di DeepSeek-OCR (SAM-ViT-B + CLIP-L
    DeepEncoder, modalità *gundam* per pagina singola), 3B parametri, MIT.
    Parsing one-shot documento → markdown con token di grounding
    ``<|ref|>tipo<|/ref|>`` / ``<|det|>tipo [bbox]<|/det|>`` per riga. Le
    **tabelle** arrivano però in HTML dentro il blocco ``<|det|>table …``, non
    in markdown: verificato sull'immagine ufficiale su pagina `A` del campione. È il
    formato che `prefill` già converte con ``otsl.html_to_otsl``.

    Fatti verificati sulla card Hugging Face e sulla ricetta vLLM ufficiale
    (recipes.vllm.ai/baidu/Unlimited-OCR, agosto 2026):
      - il serving richiede l'**immagine Docker dedicata**
        ``vllm/vllm-openai:unlimited-ocr``: l'architettura NON è ancora nella
        wheel stabile di vLLM, quindi ``pip install vllm`` non basta. Per il
        locale, `serve_command` lancia direttamente questa immagine con
        `docker run --gpus all` (richiede Docker + nvidia-container-toolkit
        sulla macchina) montando i pesi già scaricati dal registro modelli
        invece di farli riscaricare dentro il container; per il cloud resta
        la template Modal ``modal_unlimited_ocr.py`` (usa
        `modal.Image.from_registry` sulla stessa immagine). `stop()` di
        `serve_manager` invia SIGTERM al processo `docker run`: Docker lo
        inoltra al container per lo stop, ma non è istantaneo come un
        processo nativo — normale, non un bug.
        La card HF dichiara "una singola GPU >= 8GB è sufficiente per
        l'inferenza BF16": margine stretto ma dichiarato fattibile su una
        RTX 4060 Laptop;
      - sul server è **obbligatorio** il logits processor
        ``vllm.model_executor.models.unlimited_ocr:NGramPerReqLogitsProcessor``
        (senza, i documenti lunghi vanno in loop sui token ``<|det|>``), con
        ``--no-enable-prefix-caching`` e ``--mm-processor-cache-gb 0``;
      - per richiesta: il prompt deve iniziare con il prefisso letterale
        ``<image>``, ``skip_special_tokens=False`` e
        ``vllm_xargs {ngram_size: 35, window_size: 128}`` (1024 per
        multi-pagina). Tabularium invia questi parametri e converte i marker
        ``<|det|>`` in blocchi con bbox 0–1000 e contenuto editabile;
      - training: supporto ufficiale **ms-swift** annunciato il 2026/07/21 —
        la stessa toolchain di MonkeyOCRv2 — ma la ricetta di serializzazione
        non è ancora verificata sul repo e il template di training non è
        integrato: `training_types` dichiara l'intenzione, non un percorso
        pronto.

    Misurato su LSI_17186_015 (2864x3952) con l'immagine ufficiale su una
    RTX 4060 Laptop 8 GB, pesi in offload (`--cpu-offload-gb 4`, 2.23 GiB
    residenti in VRAM):
      - end2end pagina intera: 5 blocchi, ~264 s. Le coordinate coincidono con
        quelle di MonkeyOCRv2 a 1 MP, ma il masthead viene separato in due
        `title` e — soprattutto — il registro è etichettato **`table`**, cosa
        che MonkeyOCRv2 su questo corpus non fa mai (lo classifica `Text`, e la
        promozione a tabella la fa `prefill._looks_like_table` su base
        geometrica);
      - throughput 13.3 tok/s contro 152.6 di MonkeyOCRv2 residente e 16.7 di
        DeepSeek-OCR-2 pure in offload: il costo è la banda PCIe, non il
        modello.
    """

    adapter_id = "unlimited-ocr"
    native_prefill_mode = "end2end"
    # Unlimited-OCR termina con markdown e marker di grounding, non con una
    # lista JSON: il client deve attendere il finish del server.
    end2end_output_format = "grounded-markdown"
    # La recipe vLLM ufficiale costruisce il messaggio come testo poi immagine;
    # il prompt contiene il token letterale <image> prima del contenuto.
    multimodal_content_order = "text-image"
    end2end_max_tokens = 8192
    # Official greedy decoding (vLLM `unlimited_ocr.py` example and recipe):
    # the checkpoint's generation_config.json has no temperature, so without this
    # vLLM would sample at 1.0.
    recommended_generation = {"temperature": 0.0}
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Unlimited-OCR",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        # Il modello emette `<table>...</table>` per le tabelle, non markdown:
        # misurato, non dedotto dalla card.
        table_format="html",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("multilingual",),
        hf_repo="baidu/Unlimited-OCR",
        approx_size_gb=6.0,
        license_note="MIT.",
        train_toolchain="ms-swift",
        serve_backend="docker-vllm-openai",
        serve_image="vllm/vllm-openai:unlimited-ocr",
        # Serving e inferenza end2end verificati sul campo (v. sotto), training
        # e export no: `experimental`, non `supported`.
        maturity="experimental",
        # La ricetta ufficiale non impone `--max-model-len`, quindi varrebbe il
        # default del checkpoint (32768, da `config.json`). Su una GPU singola
        # da 8 GB non ci sta nemmeno spostando i pesi in RAM: misurato, per
        # 32768 token servono 1.88 GiB di cache KV e ne restano 0.93 dopo
        # l'offload. Il tetto è tarato su quella misura (~0.057 GiB ogni 1000
        # token) e resta ben sopra il budget dell'adapter stesso
        # (`end2end_max_tokens` 8192 + ~1300 token di immagine + prompt).
        # Stessa natura dei flag empirici già documentati per MonkeyOCRv2 in
        # docs/guide/local-inference.md: taratura di macchina, non requisito
        # del produttore — su una GPU capiente si può alzare.
        max_model_len=12288,
        served_model_name="Unlimited-OCR",
        # Percorso locale Apple Silicon. Fino a `mlx-vlm` 0.6.4 l'architettura
        # non c'era e il modello andava in loop (`alpha.alpha.alpha…`); da
        # 0.6.4 esiste il modello `unlimited_ocr` con `RingSlidingKVCache`,
        # cioè la R-SWA di upstream (prefisso intero + anello degli ultimi 128
        # token). Verificato il 2026-10-13 su M5 Pro / 24 GB con
        # `mlx_vlm 0.7.1`: pagina indice LSI (2816×3680) in modalità `gundam`,
        # 265,6 tok/s, TTFT 1,2 s, picco 5,8 GB, output grounded-markdown con
        # `<|det|>` e `<table>` HTML — lo stesso formato che `parse_layout` legge.
        #
        # Il ban n-gram a 35 di upstream **non** è in `mlx-vlm` (la doc lo
        # dichiara opt-in e non lo fornisce) e il server MLX non accetta
        # `logits_processors` via JSON: la difesa pratica è `repetition_penalty`
        # (misurato: senza, una riga si ripete 23 volte; con 1.3, zero). Va
        # impostata lato richiesta, non nei `vllm_xargs` che valgono solo per
        # vLLM. Vedi `recommended_generation` sotto.
        local_runtimes=("vllm", "mlx-vlm"),
        # Default bf16 (misura pulita, la scelta di chi vuole la massima
        # fedeltà); l'8-bit è l'alternativa per Mac con meno memoria unificata.
        local_mlx_repo="mlx-community/Unlimited-OCR-bf16",
        local_mlx_repo_choices=(
            ("bf16", "mlx-community/Unlimited-OCR-bf16"),
            ("8bit", "mlx-community/Unlimited-OCR-8bit"),
        ),
        local_mlx_settings=True,
        # bf16 è ~6,2 GB contro i 6,0 GB stimati dei pesi sorgente: fattore ~1.
        local_mlx_weight_factor=1.05,
        # 8-bit: 3,6 GB su 6,0 GB di pesi sorgente.
        local_mlx_variant_weight_factors=(
            ("mlx-community/Unlimited-OCR-bf16", 1.05),
            ("mlx-community/Unlimited-OCR-8bit", 0.6),
        ),
        # Guard anti-loop per il percorso MLX (v. commento sopra). Misurato sul
        # campione in modalità `gundam`, 3000 token: senza guard una riga si
        # ripete 23 volte; con context 20 la penalità non basta (80 ripetizioni,
        # la finestra non copre la riga); con context 128 la generazione si
        # chiude da sola (finish=stop) senza ripetizioni, a ~250 tok/s. Il
        # context è quindi parte della ricetta, non un dettaglio.
        local_mlx_repetition_penalty=1.1,
        local_mlx_repetition_context_size=128,
    )

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "end2end":
            return "<image>document parsing."
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': solo il percorso end2end è supportato"
        )

    def request_overrides(self, task: str) -> dict:
        if task != "end2end":
            return {}
        from . import model_settings

        workflow = model_settings.get_settings(self.adapter_id)["effective"]["workflow"]
        return {
            "skip_special_tokens": False,
            # SGLang and the vendor client read `images_config`; vLLM's processor
            # reads `crop_mode` from the multimodal kwargs (`unlimited_ocr.py`).
            "images_config": {"image_mode": workflow.get("image_mode", "gundam")},
            "mm_processor_kwargs": {"crop_mode": workflow.get("image_mode", "gundam") == "gundam"},
            "vllm_xargs": {
                "ngram_size": workflow.get("ngram_size", 35),
                "window_size": workflow.get("window_size", 128),
            },
        }

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "docker", "run", "--rm", "--gpus", "all",
            "--network", "host", "--ipc", "host",
            "-v", f"{model_path}:/model",
            "vllm/vllm-openai:unlimited-ocr",
            "/model",
            "--trust-remote-code",
            "--logits_processors", "vllm.model_executor.models.unlimited_ocr:NGramPerReqLogitsProcessor",
            "--no-enable-prefix-caching",
            "--mm-processor-cache-gb", "0",
            "--max-model-len", str(self.capabilities.max_model_len),
            "--port", str(port),
            "--gpu-memory-utilization", "0.85",
            "--served-model-name", self.capabilities.served_model_name,
        ]

    def parse_layout(self, raw: str) -> list[dict]:
        marker = re.compile(
            r"<\|det\|>\s*([^\[<\s]+)\s*\[([^\]]+)\]\s*<\|/det\|>(.*?)(?=<\|det\|>|\Z)",
            re.DOTALL,
        )
        items: list[dict] = []
        for match in marker.finditer(raw or ""):
            values = re.findall(r"-?\d+(?:\.\d+)?", match.group(2))
            if len(values) != 4:
                continue
            bbox = [float(value) for value in values]
            if bbox[0] >= bbox[2] or bbox[1] >= bbox[3]:
                continue
            content = re.sub(
                r"<\|ref\|>.*?<\|/ref\|>", "", match.group(3), flags=re.DOTALL
            ).strip()
            items.append({"bbox": bbox, "label": match.group(1), "content": content})
        return items


def _sglang_class_reference(module: str, name: str) -> str:
    """`CustomLogitProcessor.to_str()` for an importable class, without SGLang.

    SGLang serialises a processor as `json.dumps({"callable": dill.dumps(cls).hex()})`;
    dill pickles an importable class by reference, i.e. a pickle GLOBAL opcode. The
    server resolves it with `dill.loads`, so the stdlib form of the same reference is
    the same request.
    """
    payload = b"\x80\x02c" + f"{module}\n{name}\n".encode("ascii") + b"."
    return json.dumps({"callable": payload.hex()})


class UnlimitedOcr2Adapter(_StubAdapter):
    """baidu/Unlimited-OCR-2 — 3.3B (DeepseekV2 MoE, 6 of 64 experts active) on a
    SAM-ViT-B + CLIP-L encoder with DASH block-sparse attention, MIT.

    Facts from the model card (revision c14071b) and `utils/process_unlimitedOCR2.py`:
      - served with the vendor's SGLang build, not vLLM; one prompt for any page count,
        `"<PAGE><image>" * pages + "Multi page parsing."`, images before the text;
      - per request: temperature 0, `skip_special_tokens: false`, `images_config.crop_mode`
        (True = gundam tiles, the single-page default), and the
        `DeepseekOCRNoRepeatNGramLogitProcessor` with ngram 35, window 128 (single page),
        `page_token_id` 128827, `eos_token_id` 1, `max_page_tokens` 20000; output budget
        8000 tokens per page;
      - output is not Markdown: `<PAGE><BLOCK>label[x1,y1,x2,y2]<FORK>content`, with
        `title<LEVELn>`, `cross_`/`append_` prefixes for blocks that continue across pages,
        and `<MERGE>`. Coordinates are clamped to 0-1000 as the vendor's post-processor
        does (`_scale`); tables are HTML.
    No MLX path: only an unreleased fork of mlx-vlm runs it.
    """

    adapter_id = "unlimited-ocr-2"
    native_prefill_mode = "end2end"
    # Whole-document parsing (model card, "Multi-page inference"): consecutive pages
    # go out in one request so the model uses cross-page context, and blocks that
    # continue on the next page come back as `cross_<t>` / `append_<t>`.
    document_parsing = True
    # A page's prompt cost, first estimate (refitted from the server's usage):
    # `sparse_attention_config.per_page_image_tokens` = 273 in base mode; in gundam
    # mode 12 pages of a 300 DPI book measured 16,969 prompt tokens on the live
    # server (1,414 per page).
    document_page_tokens = 273
    document_page_tokens_gundam = 1450

    def document_page_cost(self) -> int:
        from . import model_settings

        mode = model_settings.get_settings(self.adapter_id)["effective"]["workflow"]["image_mode"]
        return self.document_page_tokens_gundam if mode == "gundam" else self.document_page_tokens
    end2end_output_format = "grounded-markdown"
    end2end_max_tokens = 8000
    recommended_generation = {"temperature": 0.0}
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Unlimited-OCR-2",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=("lora", "full"),
        inference_modes=("sglang",),
        hardware=("cuda",),
        languages=("multilingual",),
        hf_repo="baidu/Unlimited-OCR-2",
        approx_size_gb=6.7,
        license_note="MIT.",
        train_toolchain="ms-swift",
        serve_backend="sglang-openai",
        served_model_name="Unlimited-OCR-2",
        maturity="experimental",
        max_model_len=131_072,
        # "vllm" is the CUDA path of the local plan; this model's CUDA server is SGLang.
        local_runtimes=("vllm",),
    )

    _LABEL_MAP = UNLIMITED2_LABELS
    _NGRAM_PROCESSOR = _sglang_class_reference(
        "sglang.srt.sampling.custom_logit_processor", "DeepseekOCRNoRepeatNGramLogitProcessor"
    )
    # `process_unlimitedOCR2.BLOCK_RE`: LEVEL-first or bbox-first, FORK optional.
    _BLOCK = re.compile(
        r"<\s*BLOCK\s*>\s*([a-zA-Z_]+)"
        r"(?:"
        r"\s*<\s*/?\s*LEVEL\s*(\d*)\s*[>}]?(?:\s*\[\s*(-?\d+)\s*[,，]\s*(-?\d+)\s*[,，]\s*(-?\d+)\s*[,，]\s*(-?\d+)"
        r"(?:\s*[,，]\s*-?\d+)*\s*\])?"
        r"|"
        r"\s*\[\s*(-?\d+)\s*[,，]\s*(-?\d+)\s*[,，]\s*(-?\d+)\s*[,，]\s*(-?\d+)"
        r"(?:\s*[,，]\s*-?\d+)*\s*\](?:\s*<\s*/?\s*LEVEL\s*(\d*)\s*[>}]?)?"
        r")?"
        r"\s*(?:<\s*FORK\s*>)?",
        re.I,
    )
    # `_fix_bare_blocks`: a known label with a bbox but no `<BLOCK>` in front.
    _BARE = re.compile(
        r"(?:(?<=<FORK>)|(?<=<PAGE>)|(?<=\n)|^)(?:<[|｜]\s*det\s*[|｜]>)?"
        r"((?:[a-zA-Z_][a-zA-Z_0-9]*)(?:\s*<\s*/?\s*LEVEL\s*\d*\s*[>}]?)?\s*"
        r"\[\s*-?\d+(?:\s*[,，]\s*-?\d+){3,}[^\]]*\])",
        re.I,
    )
    _STRAY = re.compile(
        r"<[|｜]/?[a-zA-Z_]+[|｜]>|<image>"
        r"|<\s*/?\s*PAGE\s*\d*\s*>|<\s*/?\s*BLOCK\s*>|<\s*/?\s*FORK\s*>"
        r"|<\s*/?\s*LEVEL\s*\d*\s*[>}]?|<\s*/?\s*MERGE\s*>",
        re.I,
    )
    _SPAN = re.compile(r'\b(colspan|rowspan)\s*=\s*"([^"]*)"', re.I)

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "end2end":
            return "<PAGE><image>Multi page parsing."
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': solo il percorso end2end è supportato"
        )

    def request_overrides(self, task: str) -> dict:
        if task != "end2end":
            return {}
        from . import model_settings

        workflow = model_settings.get_settings(self.adapter_id)["effective"]["workflow"]
        return {
            "skip_special_tokens": False,
            "images_config": {"crop_mode": workflow["image_mode"] == "gundam"},
            "custom_logit_processor": self._NGRAM_PROCESSOR,
            "custom_params": {
                "ngram_size": workflow["ngram_size"],
                "window_size": workflow["window_size"],
                "page_token_id": 128827,
                "eos_token_id": 1,
                "max_page_tokens": workflow["max_page_tokens"],
            },
        }

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        from . import serve_recipes, sglang_runtime

        recipe = serve_recipes.recipe_for(self.adapter_id)
        return [
            str(sglang_runtime.python_bin(self.adapter_id)),
            *serve_recipes.serve_argv(recipe, model_path=model_path, port=port, host="127.0.0.1"),
        ]

    def _bare_blocks(self, text: str) -> str:
        known = set(self._LABEL_MAP) | {f"{p}{l}" for p in ("cross_", "append_") for l in self._LABEL_MAP}

        def repl(match: re.Match) -> str:
            label = re.match(r"[a-zA-Z_][a-zA-Z_0-9]*", match.group(1)).group(0)
            return f"<BLOCK>{match.group(1)}" if label.lower() in known else match.group(0)

        text = self._BARE.sub(repl, text)
        return re.sub(r"\n\s*<FORK>\s*(?=<BLOCK>)", "\n", text, flags=re.I)

    def _span_attrs(self, html: str) -> str:
        def repl(match: re.Match) -> str:
            if match.group(2).isdigit():
                return match.group(0)
            number = re.search(r"\d+", match.group(2))
            return f'{match.group(1)}="{number.group() if number else 1}"'

        return self._SPAN.sub(repl, html)

    def parse_layout(self, raw: str) -> list[dict]:
        text = self._bare_blocks(raw or "")
        matches = list(self._BLOCK.finditer(text))
        items = []
        for index, match in enumerate(matches):
            kind = match.group(1).lower()
            continuation = None
            for prefix in ("append_", "cross_"):
                if kind.startswith(prefix):
                    kind = kind[len(prefix):]
                    # `cross_` opens a block that goes on next page, `append_`
                    # continues the open one (process_unlimitedOCR2._build_groups).
                    continuation = prefix[:-1]
            label = self._LABEL_MAP.get(kind)
            coords = match.group(3, 4, 5, 6) if match.group(3) is not None else match.group(7, 8, 9, 10)
            if label is None or coords[0] is None:
                continue
            bbox = [max(0, min(1000, int(value))) for value in coords]
            if bbox[0] >= bbox[2] or bbox[1] >= bbox[3]:
                continue
            end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
            content = self._STRAY.sub("", text[match.end():end]).strip()
            if label == "Picture":
                content = ""
            elif label == "Table":
                content = self._span_attrs(content)
            item = {"bbox": bbox, "label": label, "content": content}
            if continuation:
                item["continuation"] = continuation
            items.append(item)
        return items

    def document_request_overrides(self, pages: int) -> dict:
        """Per-request fields for `pages` pages at once: the single-page ones, with
        the n-gram window the vendor uses for multi-page documents (1024, model
        card `generate()` and `infer.py`)."""
        overrides = self.request_overrides("end2end")
        if pages > 1:
            params = dict(overrides.get("custom_params") or {})
            params["window_size"] = max(int(params.get("window_size") or 0), 1024)
            overrides["custom_params"] = params
        return overrides


class DotsOcrAdapter(_StubAdapter):
    """dots-studio/dots.mocr — VLM singolo per layout+contenuto in una sola
    generazione, tabelle in HTML (convertibili con `otsl.html_to_otsl()`).
    Il publisher ha trasferito il repository da ``rednote-hilab`` a
    ``dots-studio``: il registro punta al repo corrente, non al redirect
    storico, così il download e la visualizzazione del modello sono coerenti.

    `serve_command`, il prompt completo, le chiavi `category`/`text` e le
    coordinate in pixel sono verificati sul parser ufficiale e su vLLM reale.

    `approx_size_gb` corretto a 6.1 (verificato dai due shard safetensors
    reali su Hugging Face, agosto 2026): la stima precedente di 3.4 GB era
    quella dichiarata per il solo componente LLM (1.7B), non il checkpoint
    intero servito da vLLM (~3B totali). `--chat-template-content-format
    string` e `--gpu-memory-utilization 0.9` sono prescritti dal README
    ufficiale. Il parser ufficiale usa temperature 0.1, top_p 1.0, massimo
    32768 token e tetto immagine 11289600 pixel. Il client upstream invia una
    risposta OpenAI non-streaming e antepone
    `<|img|><|imgpad|><|endofimg|>` al testo del prompt perché vLLM v1 altrimenti
    inserisce una newline nel punto sbagliato. L'adapter dichiara questi
    dettagli wire invece di ereditare le convenzioni generiche di Tabularium."""

    adapter_id = "dots-ocr"
    native_prefill_mode = "end2end"
    image_prompt_prefix = "<|img|><|imgpad|><|endofimg|>"
    stream_response = False
    # The server resizes with smart_resize (factor 28, 3136 … 11289600 pixels) and the
    # model answers in that space (`post_process_cells`, dots_mocr/utils/layout_utils.py).
    end2end_resize_grid = (28, 3136, 11_289_600)
    recommended_generation = {
        "temperature": 0.1,
        "top_p": 1.0,
        "max_tokens": 32768,
    }
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="dots.mocr",
        tasks=("layout", "text", "table"),
        coordinate_system="image-pixels",
        table_format="html",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "multilingual-partial"),
        hf_repo="dots-studio/dots.mocr",
        approx_size_gb=6.1,
        license_note='Richiede la dicitura "Built with dots.ocr" su pesi/derivati ridistribuiti.',
        train_toolchain="ms-swift",
        serve_backend="vllm-openai",
        served_model_name="dots-mocr",
        local_runtimes=("vllm",),
        # MLX scartato dopo la misura, non per prudenza: servito davvero su
        # Apple Silicon, `dots.mocr` chiude la generazione END2END a 682
        # caratteri su una pagina intera («output END2END incompleto,
        # finish=stop») e la run fallisce. Il checkpoint si carica, il
        # percorso no: servono prompt/template adattati, non solo i pesi.
    )

    # Byte for byte `prompt_layout_all_en` from `dots_mocr/utils/prompts.py`.
    _PROMPTS = {
        "end2end": (
            "Please output the layout information from the PDF image, including each layout element's bbox, its category, and the corresponding text content within the bbox.\n"
            '\n'
            '1. Bbox format: [x1, y1, x2, y2]\n'
            '\n'
            "2. Layout Categories: The possible categories are ['Caption', 'Footnote', 'Formula', 'List-item', 'Page-footer', 'Page-header', 'Picture', 'Section-header', 'Table', 'Text', 'Title'].\n"
            '\n'
            '3. Text Extraction & Formatting Rules:\n'
            "    - Picture: For the 'Picture' category, the text field should be omitted.\n"
            '    - Formula: Format its text as LaTeX.\n'
            '    - Table: Format its text as HTML.\n'
            '    - All Others (Text, Title, etc.): Format their text as Markdown.\n'
            '\n'
            '4. Constraints:\n'
            '    - The output text must be the original text from the image, with no translation.\n'
            '    - All layout elements must be sorted according to human reading order.\n'
            '\n'
            '5. Final Output: The entire output must be a single JSON object.\n'
        ),
    }

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task in self._PROMPTS:
            return self._PROMPTS[task]
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': prompt per '{task}' non verificato — "
            "solo il percorso end2end è confermato sul README ufficiale"
        )

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--tensor-parallel-size", "1",
            "--gpu-memory-utilization", "0.90",
            "--chat-template-content-format", "string",
            "--served-model-name", self.capabilities.served_model_name,
            "--trust-remote-code",
        ]


class GlmOcrAdapter(_StubAdapter):
    """zai-org/GLM-OCR — percorso di fine-tuning più documentato del gruppo
    (tutorial ufficiale LLaMA-Factory, full-FT e LoRA).

    `serve_command` verificato sul README ufficiale GitHub zai-org/GLM-OCR e
    sulla recipe vLLM (docs.vllm.ai/projects/recipes, agosto 2026): comando
    `vllm serve` con `--speculative-config` per l'MTP draft ufficiale
    (accelera la decodifica, non cambia l'output). Richiede vLLM >= 0.19.0.
    Architettura nativa (`model_type: glm_ocr`, Transformers >= 5.0.0):
    `--trust-remote-code` non è nel comando ufficiale — se `vllm serve`
    rifiuta l'architettura su una wheel meno recente, aggiungerlo è il primo
    tentativo. `approx_size_gb` misurato dal singolo file
    `model.safetensors` reale su Hugging Face (non dichiarato dalla card).
    `--max-num-batched-tokens 32768` evita l'errore noto "exceeds
    pre-allocated encoder cache size" su immagini ad alta risoluzione
    (segnalazione community, non nel README). `--gpu-memory-utilization`/
    `--max-model-len` non sono raccomandati ufficialmente per hardware
    specifico ("secondo la propria macchina"): valori scelti qui per un
    checkpoint molto piccolo (~2.7 GB) su una GPU da 8 GB."""

    adapter_id = "glm-ocr"
    # The export is built from the training recipe's official prompts
    # (`GLM_TRAIN_PROMPTS`, recognition families only), not from `prompt_for`,
    # which has no layout prompt because the vendor has none.
    supports_dataset_export = True
    # Which client method runs this model's official pipeline (
    # `VllmClient.<runner>_native_page`). Declared once, here.
    native_runner = "glmocr"
    native_prefill_mode = "official"
    # Self-hosted SDK runs PP-DocLayout, parallel region OCR and its native
    # result formatter against the local vLLM server.
    page_layout_fallback = "official-pipeline"
    recommended_generation = {
        "max_tokens": 8192,
        "temperature": 0.0,
        "top_p": 0.00001,
        "top_k": 1,
        "repetition_penalty": 1.1,
    }
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="GLM-OCR",
        tasks=("layout", "text", "table"),
        coordinate_system="unverified",
        table_format="html",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "zh", "multilingual-partial"),
        hf_repo="zai-org/GLM-OCR",
        approx_size_gb=2.7,
        license_note="Codice Apache-2.0, pesi MIT.",
        # La doc ufficiale del modello (`examples/finetune/README.md`) usa
        # LLaMA-Factory, non ms-swift: il training center segue il vendor.
        train_toolchain="llama-factory",
        serve_backend="vllm-openai",
        served_model_name="glm-ocr",
        local_runtimes=("vllm",),
        # MLX scartato dopo la misura: `GLM-OCR` via MLX completa la run e
        # inserisce **zero** blocchi — un successo vuoto, che è peggio di un
        # errore perché non dice niente. Il suo output è Markdown/testo
        # strutturato: senza bbox il percorso a blocchi non ha dove agganciare
        # nulla, e su MLX il prompt che gliele chiede non è quello verificato.
    )

    # The model card supports exactly these three prompts; layout comes from the
    # SDK's PP-DocLayout stage, not from a prompt. Same strings as training.
    _PROMPTS = {
        "text": GLM_TRAIN_PROMPTS[FAMILY_TEXT],
        "table": GLM_TRAIN_PROMPTS[FAMILY_TABLE],
        "formula": GLM_TRAIN_PROMPTS[FAMILY_FORMULA],
    }

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        prompt = self._PROMPTS.get(task)
        if prompt is None:
            raise NotImplementedError(
                f"adapter '{self.adapter_id}': task '{task}' has no official prompt "
                "(layout runs in the SDK pipeline)"
            )
        return prompt

    def sampling_for(self, task: str) -> dict:
        return dict(self.recommended_generation)

    def parse_native_result(self, pages: object) -> list[dict]:
        """Convert GLM-OCR SDK's normalized page regions into app blocks."""
        if not isinstance(pages, list) or not pages:
            return []
        regions = pages[0]
        if not isinstance(regions, list):
            return []
        labels = GLM_LABELS
        result = []
        for region in regions:
            if not isinstance(region, dict):
                continue
            bbox = region.get("bbox_2d")
            if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
                continue
            try:
                coords = [round(float(value)) for value in bbox]
            except (TypeError, ValueError):
                continue
            if not (0 <= coords[0] < coords[2] <= 1000 and 0 <= coords[1] < coords[3] <= 1000):
                continue
            # The SDK formatter collapses `label` to text/table/formula/image and
            # keeps the PP-DocLayoutV3 class in `native_label`.
            native = str(region.get("native_label") or "").strip().lower()
            kind = native or str(region.get("label") or "text").strip().lower()
            content = str(region.get("content") or "")
            # ... and prefixes titles with Markdown heading marks.
            if native == "doc_title" and content.startswith("# "):
                content = content[2:]
            elif native == "paragraph_title" and content.startswith("## "):
                content = content[3:]
            result.append({
                "bbox": coords,
                "label": labels.get(kind, labels.get(str(region.get("label") or "").lower(), "Text")),
                "content": content,
            })
        return result

    def serialize_target(self, task: str, value: object) -> str:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":")) if task == "layout" else str(value)

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--speculative-config", '{"method": "mtp", "num_speculative_tokens": 3}',
            "--max-model-len", "16384",
            "--gpu-memory-utilization", "0.85",
            "--served-model-name", self.capabilities.served_model_name,
        ]


class DeepSeekOcrAdapter(_StubAdapter):
    """deepseek-ai/DeepSeek-OCR-2 — OCR grounded con prompt nativo end-to-end.

    Le richieste di inferenza usano il protocollo Markdown grounded ufficiale;
    layout/testo/tabella restano prompt di serializzazione dataset e non sono
    esposti come workflow d'inferenza a due stadi.

    `serve_command` verificato su recipes.vllm.ai/deepseek-ai/DeepSeek-OCR-2
    (agosto 2026): richiede **vLLM >= 0.16.0**, la prima release con
    `deepseek_ocr2.py` (l'architettura ha una storia
    di breaking change fra versioni vLLM — verificare con `vllm serve --help`
    prima del deploy) e `--trust-remote-code`. Il logits processor
    dedicato evita loop di generazione su documenti lunghi, sullo stesso
    principio di MinerU2.5/Unlimited-OCR. La "Gundam mode" (crop tiling) è
    hardcoded nell'integrazione vLLM, nessun flag la controlla. Licenza
    corretta ad Apache-2.0 (la card HF non è MIT come indicato in precedenza).
    `--max-model-len`/`--gpu-memory-utilization` non ufficiali per hardware
    specifico: la card dichiara "una singola GPU >= 8GB è tipicamente
    sufficiente per l'inferenza BF16", quindi margine stretto su una 8GB."""

    adapter_id = "deepseek-ocr"
    native_prefill_mode = "end2end"
    end2end_output_format = "grounded-markdown"
    # Official: max_tokens=8192 (vendor scripts, vLLM recipe). The client clamps it
    # to the served context minus the image and prompt (`_output_budget`).
    end2end_max_tokens = 8192
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="DeepSeek-OCR-2",
        tasks=("layout", "text", "table"),
        coordinate_system="unverified",
        table_format="markdown",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "zh", "multilingual-partial"),
        hf_repo="deepseek-ai/DeepSeek-OCR-2",
        approx_size_gb=6.0,
        license_note="Apache-2.0.",
        train_toolchain="ms-swift",
        serve_backend="vllm-openai",
        served_model_name="deepseek-ocr-2",
        max_model_len=8192,
        local_runtimes=("vllm",),
        # Come Unlimited-OCR: la ricetta verificata richiede il logits
        # processor n-gram di vLLM (`deepseek_ocr:NGramPerReqLogitsProcessor`,
        # «contro i loop»), che `mlx-vlm` non espone. Su Apple Silicon questo
        # modello resta remoto: serve un percorso che possa vincolare la
        # decodifica, non solo campionarla.
    )

    _PROMPTS = {
        # VLLM's OpenAI-compatible multimodal message carries the image as an
        # image_url part; the model-specific prompt is the vendor's grounding
        # task, without a second literal <image> token.
        "end2end": "<|grounding|>Convert the document to markdown.",
        # Prompt di target per gli export training per-task; il prefill
        # operativo usa solo il protocollo nativo end2end sopra.
        "layout": "Return a JSON array of layout regions with normalized 0-1000 bounding boxes and labels.",
        "text": "Free OCR.",
        "table": "<|grounding|>Convert the document to markdown.",
    }
    supports_two_stage = False
    _LABEL_MAP = DEEPSEEK_LABELS

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        prompt = self._PROMPTS.get(task)
        if prompt is None:
            raise NotImplementedError(
                f"adapter '{self.adapter_id}': usare il protocollo ufficiale grounded end-to-end"
            )
        return prompt

    def parse_layout(self, raw: str) -> list[dict]:
        """Parse the model's native ref/det grounded-markdown protocol.

        As the vendor's `run_dpsk_ocr2_image.py`: the det part is a *list* of boxes
        (`eval(det)` → `for points in points_list`) on a 0-999 grid (`x / 999 * W`). A
        ref with several boxes gives one block per box; the text goes to the first, so
        it is not transcribed twice.
        """
        marker = re.compile(
            r"<\|ref\|>(.*?)<\|/ref\|>\s*<\|det\|>(.*?)<\|/det\|>(.*?)(?=<\|ref\|>|\Z)",
            re.DOTALL,
        )
        number = r"-?\d+(?:\.\d+)?"
        box = re.compile(rf"\[\s*({number})[, ]+({number})[, ]+({number})[, ]+({number})\s*\]")
        items = []
        for match in marker.finditer(raw or ""):
            label_key = re.sub(r"[^a-z0-9]+", "_", match.group(1).strip().lower()).strip("_")
            content = match.group(3).strip()
            for found in box.finditer(match.group(2)):
                bbox = [float(found.group(i)) * 1000 / 999 for i in range(1, 5)]
                if not (0 <= bbox[0] < bbox[2] <= 1000.5 and 0 <= bbox[1] < bbox[3] <= 1000.5):
                    continue
                items.append({
                    "bbox": [min(value, 1000.0) for value in bbox],
                    "label": self._LABEL_MAP.get(label_key, "Text"),
                    "content": content,
                })
                content = ""
        return items

    def sampling_for(self, task: str) -> dict:
        # Official vLLM recipe: deterministic OCR and preserve model markers;
        # the logits processor reads these exact request-scoped parameters.
        if task == "end2end":
            return {
                "temperature": 0.0,
                "skip_special_tokens": False,
                "vllm_xargs": {
                    "ngram_size": 30,
                    "window_size": 90,
                    "whitelist_token_ids": [128821, 128822],
                },
            }
        return {}

    def request_overrides(self, task: str) -> dict:
        if task != "end2end":
            return {}
        from . import model_settings

        workflow = model_settings.get_settings(self.adapter_id)["effective"]["workflow"]
        return {
            "skip_special_tokens": False,
            "vllm_xargs": {
                "ngram_size": workflow.get("ngram_size", 30),
                "window_size": workflow.get("window_size", 90),
                "whitelist_token_ids": [128821, 128822],
            },
        }

    def serialize_target(self, task: str, value: object) -> str:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":")) if task == "layout" else str(value)

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--trust-remote-code",
            "--logits-processors", "vllm.model_executor.models.deepseek_ocr:NGramPerReqLogitsProcessor",
            "--no-enable-prefix-caching",
            "--mm-processor-cache-gb", "0",
            "--max-model-len", "8192",
            "--gpu-memory-utilization", "0.85",
            "--served-model-name", self.capabilities.served_model_name,
        ]


class PaddleOcrVlAdapter(_StubAdapter):
    """PaddlePaddle/PaddleOCR-VL-1.8 — punteggio più alto su OmniDocBench fra
    i candidati studiati, 0.9B, ma il fine-tuning ufficiale passa da ERNIEKit
    (toolchain diversa da ms-swift/LLaMA-Factory). Tabularium genera il dataset
    ERNIEKit e la recipe PaddleX; l'avvio resta esplicito dopo il preflight.

    `serve_command` e i prompt di riconoscimento sono verificati sulla guida
    ufficiale vLLM (docs.vllm.ai/projects/recipes/en/stable/PaddlePaddle/
    PaddleOCR-VL.html, agosto 2026). Nel VLM standalone non esiste un task di
    layout/detection via prompt: riconosce il contenuto di un crop. La pipeline
    PaddleOCR-VL completa aggiunge PP-DocLayoutV4 e produce
    layout, Markdown e tabelle HTML con celle unite. Nel prefill Tabularium
    usiamo il pipeline ufficiale PaddleOCRVL con layout detection attivo e il
    VLM per il riconoscimento dei blocchi; non inventiamo un prompt layout.
    `table_format="html"` è coerente con l'output strutturato documentato.

    `--max-model-len`/`--gpu-memory-utilization` aggiunti dopo verifica: il
    `config.json` dichiara `max_position_embeddings=131072`, e senza un tetto
    esplicito vLLM lo usa come default, precallocando una KV cache enorme
    (issue vLLM #31372, "Using max model len 131072") — sproporzionato per un
    uso OCR su crop. Nessuna delle due soglie è raccomandata ufficialmente per
    una GPU consumer (i maintainer confermano solo una RTX 3060 12GB come
    configurazione minima testata): i valori qui sono una stima prudente per
    una 8GB, da validare empiricamente."""

    adapter_id = "paddleocr-vl"
    # PADDLEOCR_VL_MAX_NEW_TOKENS in the PaddleX vllm-server client; clamped to the
    # served context by `_output_budget`.
    text_max_tokens = 8192
    # Which client method runs this model's official pipeline (
    # `VllmClient.<runner>_native_page`). Declared once, here.
    native_runner = "paddle"
    # The official pipeline runs inside the Paddle runtime (`paddle_runtime`).
    official_runtime = "paddle"
    native_prefill_mode = "official"
    # Il pipeline ufficiale contiene già il layout detector PaddleX; il
    # fallback OCR locale appartiene solo alla modalità ocr separata.
    page_layout_fallback = "official-pipeline"
    # I registri lunghi (es. LSI_17186_015) vanno riconosciuti come un unico
    # crop tabellare. Il passaggio generico "OCR:" ha un budget più piccolo e
    # tronca il contenuto prima del fondo pagina.
    table_recognition_strategy = "full_crop"
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="PaddleOCR-VL-1.8",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="unverified",
        table_format="html",
        # Dataset e recipe sono integrati; l'esecuzione richiede checkout e
        # config ufficiali forniti dall'utente. PaddleFormers (2026) documenta
        # sia full-SFT sia LoRA per PaddleOCR-VL.
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "zh") + tuple(f"lang-{i}" for i in range(1)),  # 100+ lingue dichiarate, non enumerate qui
        hf_repo="PaddlePaddle/PaddleOCR-VL-1.8",
        approx_size_gb=1.8,
        license_note="",
        train_toolchain="paddleformers",
        serve_backend="vllm-openai",
        served_model_name="PaddleOCR-VL-1.8",
        max_model_len=12288,
        local_runtimes=("vllm", "mlx-vlm"),
        local_mlx_repo="mlx-community/PaddleOCR-VL-1.8-8bit",
        local_mlx_settings=True,
    )

    _PROMPTS = {
        "text": "OCR:",
        "table": "Table Recognition:",
        "formula": "Formula Recognition:",
    }

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task in self._PROMPTS:
            return self._PROMPTS[task]
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': task '{task}' non supportato — "
            "il modello fa solo recognition (OCR/Table/Formula), non layout/detection"
        )

    def sampling_for(self, task: str) -> dict:
        # Greedy, as the PaddleX vllm-server client and the vLLM recipe send it; the
        # checkpoint has no generation_config temperature, so vLLM would use 1.0.
        if task == "table":
            # PADDLEOCR_VL_MAX_NEW_TOKENS (PaddleX client): 8192. With the served
            # 12288 context that leaves ~4k tokens for the crop and the prompt.
            return {"temperature": 0.0, "max_tokens": 8192}
        return {"temperature": 0.0}

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--trust-remote-code",
            "--max-num-batched-tokens", "16384",
            "--no-enable-prefix-caching",
            "--mm-processor-cache-gb", "0",
            "--max-model-len", "12288",
            "--gpu-memory-utilization", "0.85",
            "--served-model-name", self.capabilities.served_model_name,
        ]


class _QwenHtmlNode:
    def __init__(self, tag: str, attrs: dict[str, str | None]):
        self.tag = tag
        self.attrs = attrs
        self.children: list["_QwenHtmlNode | str"] = []


class _QwenHtmlTree(HTMLParser):
    """Small tolerant HTML tree for QwenVL's documented ``data-bbox`` output."""

    _VOID = {
        "area", "base", "br", "col", "embed", "hr", "img", "input", "link",
        "meta", "param", "source", "track", "wbr",
    }

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = _QwenHtmlNode("document", {})
        self.stack = [self.root]

    def handle_starttag(self, tag, attrs):
        node = _QwenHtmlNode(tag.lower(), dict(attrs))
        self.stack[-1].children.append(node)
        if tag.lower() not in self._VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.stack[-1].children.append(_QwenHtmlNode(tag.lower(), dict(attrs)))

    def handle_endtag(self, tag):
        tag = tag.lower()
        for index in range(len(self.stack) - 1, 0, -1):
            if self.stack[index].tag == tag:
                del self.stack[index:]
                break

    def handle_data(self, data):
        self.stack[-1].children.append(data)


class Qwen3VlAdapter(_StubAdapter):
    """Qwen/Qwen3-VL-8B-Instruct — VLM generalista, non specializzato
    documenti, ma con l'ecosistema di fine-tuning più maturo in assoluto
    (LoRA su singola GPU, compatibile con i template stock di ms-swift: stessa
    toolchain già in uso per MonkeyOCRv2, senza bisogno di un nuovo env).
    Il repo corrente è ``Qwen/Qwen3-VL-8B-Instruct``; la model card lo
    dichiara come checkpoint BF16 da circa 9B parametri e documenta serving
    vLLM. Il parser Tabularium dedicato resta però da implementare: non va
    promosso automaticamente a prefill strutturato.

    `serve_command` verificato: architettura nativa in vLLM >= 0.11.0
    (nessun `--trust-remote-code` richiesto). `approx_size_gb` corretto a
    16.3 (peso reale bf16 misurato dai file su Hugging Face, non i 9 GB dei
    "parametri" — la confusione tipica fra conteggio parametri e dimensione
    su disco in bf16, 2 byte/parametro). Su questo checkpoint il peso da solo
    supera una GPU consumer da 8 GB: esiste una variante ufficiale FP8
    (``Qwen/Qwen3-VL-8B-Instruct-FP8``, ~9.9 GB) e alcune AWQ 4-bit
    community (~7 GB, es. ``cyankiwi/Qwen3-VL-8B-Instruct-AWQ-4bit``), ma
    nessuna lascia margine reale per KV cache + vision encoder su 8 GB —
    resta comunque provabile (nessun blocco), il warning di dimensione lo
    segnala. `--max-model-len 32768` è un default pratico per documenti, non
    il tetto nativo (256K, estendibile a 1M con YaRN)."""

    adapter_id = "qwen3-vl-8b"
    # Which client method runs this model's official pipeline (
    # `VllmClient.<runner>_native_page`). Declared once, here.
    native_runner = "qwen"
    native_prefill_mode = "official"
    page_layout_fallback = "official-pipeline"
    # The official Qwen3-VL card's VL sampling preset, surfaced in Settings
    # and used by default so this adapter does not inherit Tabularium's generic
    # greedy OCR sampling.
    recommended_generation = {
        "temperature": 0.7,
        "top_p": 0.8,
        "top_k": 20,
        "repetition_penalty": 1.0,
        "presence_penalty": 1.5,
    }
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Qwen3-VL-8B",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        # Qwen's documented document parser emits QwenVL HTML; Tabularium
        # converts its tables to the canonical OTSL grid after parsing.
        table_format="html",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "zh", "multilingual-partial"),
        hf_repo="Qwen/Qwen3-VL-8B-Instruct",
        approx_size_gb=16.3,
        license_note="Apache-2.0.",
        train_toolchain="ms-swift",
        serve_backend="vllm-openai",
        served_model_name="qwen3-vl-8b",
        max_model_len=32768,
        local_runtimes=("vllm", "mlx-vlm"),
        local_mlx_repo="mlx-community/Qwen3-VL-8B-Instruct-4bit",
        local_mlx_settings=True,
        # Guard anti-loop per il percorso MLX. `recommended_generation` include
        # già i parametri ufficiali Qwen3-VL-Instruct (top_p 0.8, top_k 20,
        # temperature 0.7, repetition_penalty 1.0, presence_penalty 1.5), ma su
        # mlx-vlm le due penalità guardano solo gli ultimi 20 token — meno di
        # una riga di registro (~25–40 token) — quindi la riga ripetuta resta
        # invisibile e la generazione scorre fino al tetto (misurato: una pagina
        # `index` a 16384 token / 508 s, `finish_reason=length`). Si alzano le
        # finestre: la presence penalty resta quella ufficiale, la finestra la
        # copre. Valori regolabili da Impostazioni (sezione MLX).
        local_mlx_repetition_penalty=1.1,
        local_mlx_repetition_context_size=128,
        local_mlx_presence_context_size=256,
        # Qwen3-VL è un instruct generalista: il suo parser nativo `qwenvl html`
        # è un preset, ma può ricevere anche un'istruzione sul contenuto. Unico
        # modello eseguibile in locale su Apple Silicon con questa proprietà,
        # quindi l'unico su cui l'hint di schema tabella è sperimentabile senza
        # una GPU CUDA o un endpoint remoto.
        accepts_prompt_hint=True,
    )

    _PROMPTS = {
        "layout": "qwenvl html",
        "text": "Transcribe the text in the image exactly. Return plain text only.",
        "table": "qwenvl html",
        "formula": "Transcribe the formula as LaTeX.",
    }

    @staticmethod
    def _node_text(node: _QwenHtmlNode) -> str:
        return "".join(
            child if isinstance(child, str) else Qwen3VlAdapter._node_text(child)
            for child in node.children
        ).strip()

    @staticmethod
    def _serialize_node(node: _QwenHtmlNode) -> str:
        attrs = "".join(
            f' {key}="{escape(str(value or ""), quote=True)}"'
            for key, value in node.attrs.items()
        )
        if node.tag in _QwenHtmlTree._VOID:
            return f"<{node.tag}{attrs}/>"
        body = "".join(
            escape(child, quote=False) if isinstance(child, str)
            else Qwen3VlAdapter._serialize_node(child)
            for child in node.children
        )
        return f"<{node.tag}{attrs}>{body}</{node.tag}>"

    def parse_native_result(self, raw: object) -> list[dict]:
        """Convert official QwenVL HTML blocks and 0–1000 ``data-bbox`` boxes."""
        if not isinstance(raw, str) or not raw.strip():
            return []
        parser = _QwenHtmlTree()
        try:
            parser.feed(raw)
            parser.close()
        except Exception:  # noqa: BLE001 - tolerate model-generated malformed HTML
            return []

        label_map = QWEN3_LABELS
        items: list[dict] = []

        def walk(node: _QwenHtmlNode) -> None:
            raw_bbox = node.attrs.get("data-bbox")
            if raw_bbox:
                values = re.findall(r"-?\d+(?:\.\d+)?", raw_bbox)
                if len(values) >= 4:
                    try:
                        bbox = [round(float(value)) for value in values[:4]]
                    except ValueError:
                        bbox = []
                    if (
                        len(bbox) == 4
                        and 0 <= bbox[0] < bbox[2] <= 1000
                        and 0 <= bbox[1] < bbox[3] <= 1000
                    ):
                        classes = str(node.attrs.get("class") or "").lower().replace("_", "-").split()
                        semantic = next((label_map[value] for value in classes if value in label_map), None)
                        if node.tag == "table" or "table" in classes:
                            label = "Table"
                            content = self._serialize_node(node)
                        elif node.tag in {"h1", "h2", "h3", "h4", "h5", "h6"}:
                            label, content = "Title", self._node_text(node)
                        elif node.tag in {"li"}:
                            label, content = "List-item", self._node_text(node)
                        else:
                            label = semantic or "Text"
                            content = self._node_text(node)
                        items.append({"bbox": bbox, "label": label, "content": content})
                        return
            for child in node.children:
                if isinstance(child, _QwenHtmlNode):
                    walk(child)

        walk(parser.root)
        return items

    def parse_layout(self, raw: str) -> list[dict]:
        return self.parse_native_result(raw)

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        prompt = self._PROMPTS.get(task)
        if prompt is None:
            raise NotImplementedError(f"adapter '{self.adapter_id}': task '{task}' non supportato")
        return prompt

    def sampling_for(self, task: str) -> dict:
        return dict(self.recommended_generation)

    def serialize_target(self, task: str, value: object) -> str:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":")) if task == "layout" else str(value)

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--dtype", "bfloat16",
            "--max-model-len", "32768",
            "--gpu-memory-utilization", "0.90",
            "--limit-mm-per-prompt", '{"image":4,"video":0}',
            "--served-model-name", self.capabilities.served_model_name,
        ]


class TeleOcrAdapter(_StubAdapter):
    """Adapter cloud StarDoc-AI/TeleOCR con runner nativo upstream."""

    adapter_id = "teleocr"
    # Which client method runs this model's official pipeline (
    # `VllmClient.<runner>_native_page`). Declared once, here.
    native_runner = "teleocr"
    # The cloud sidecar invokes TeleOCRClient.aio_batch_two_step_extract, which
    # owns layout, crop preparation, concurrent OCR and post-processing.
    native_prefill_mode = "official"
    page_layout_fallback = "official-pipeline"
    supports_dataset_export = False
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="TeleOCR",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        table_format="otsl",
        training_types=(),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "zh", "multilingual-partial"),
        hf_repo="StarDoc-AI/TeleOCR",
        approx_size_gb=2.85,
        license_note="Apache-2.0.",
        train_toolchain="none",
        serve_backend="vllm-openai",
        served_model_name="StarDoc-AI/TeleOCR",
        max_model_len=16384,
        local_runtimes=("vllm",),
    )

    # TeleOCR_client.py `DEFAULT_PROMPTS` / `LAYOUT_PROMPTS`: every prompt starts with "\n".
    _PROMPTS = {
        "layout": "\nAnalyze the image layout.",
        "text": "\nPlease output the text content from the image.",
        "table": "\nThis is the image of a table. Please output the table in OTSL format.",
        "formula": "\nPlease write out the expression of the formula in the image using LaTeX format.",
    }
    official_layout_size = (1036, 1036)
    system_prompt = "You are a helpful assistant."

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "layout":
            # TeleOCR officially exposes Detection and Segmentation. The
            # latter is recommended upstream for genuinely degraded scans;
            # load the persisted selection for each new prefill request.
            try:
                from . import model_settings

                mode = model_settings.get_settings(self.adapter_id)["effective"]["workflow"]["layout_mode"]
            except (ImportError, KeyError, ValueError):
                mode = "Detection"
            return (
                "\nMulti-point Layout Segmentation Analysis."
                if mode == "Segmentation"
                else "\nAnalyze the image layout."
            )
        prompt = self._PROMPTS.get(task)
        if prompt is None:
            raise NotImplementedError(
                f"adapter '{self.adapter_id}': task '{task}' non supportato; "
                "usa uno dei prompt documentati da TeleOCR"
            )
        return prompt

    def parse_layout(self, raw: str) -> list[dict]:
        """Parse TeleOCR's documented <box:...><label:...><tag> line format."""
        import re

        items: list[dict] = []
        labels = TELEOCR_LABELS
        pattern = re.compile(r"^<box:([\d\s]+)><label:(\w+)><([^>]+)>$")
        for line in (raw or "").splitlines():
            match = pattern.match(line.strip())
            if not match:
                continue
            coords, raw_label, _tag = match.groups()
            try:
                values = [int(v) for v in coords.split()]
            except ValueError:
                continue
            if len(values) < 4 or len(values) % 2 or any(v < 0 or v > 1000 for v in values):
                continue
            xs, ys = values[0::2], values[1::2]
            items.append({
                "bbox": [min(xs), min(ys), max(xs), max(ys)],
                "label": labels.get(raw_label.lower(), "Text"),
                "content": "",
            })
        return items

    def parse_native_result(self, blocks: object) -> list[dict]:
        """Map official TeleOCR ContentBlock JSON into Tabularium's bbox scale.

        Upstream ContentBlock coordinates are normalized to 0–1 and may be a
        four-corner polygon. We retain its enclosing rectangle while keeping
        the vendor's label and post-processed content.
        """
        if not isinstance(blocks, list):
            return []
        labels = TELEOCR_LABELS
        items: list[dict] = []
        for block in blocks:
            if not isinstance(block, dict):
                continue
            raw_bbox = block.get("bbox")
            if not isinstance(raw_bbox, (list, tuple)) or len(raw_bbox) < 4:
                continue
            try:
                coords = [float(v) for v in raw_bbox]
            except (TypeError, ValueError):
                continue
            xs, ys = coords[0::2], coords[1::2]
            if not xs or not ys or any(v < 0 or v > 1 for v in coords):
                continue
            x1, y1 = round(min(xs) * 1000), round(min(ys) * 1000)
            x2, y2 = round(max(xs) * 1000), round(max(ys) * 1000)
            if x2 <= x1 or y2 <= y1:
                continue
            kind = str(block.get("type") or "unknown").lower()
            items.append({
                "bbox": [x1, y1, x2, y2],
                "label": labels.get(kind, "Text"),
                "content": str(block.get("content") or ""),
            })
        return items

    def serialize_target(self, task: str, value: object) -> str:
        return str(value)

    def sampling_for(self, task: str) -> dict:
        # TeleOCR/vlm_utils/TeleOCR_client.py DEFAULT_SAMPLING_PARAMS. The
        # native pipeline sets per-task frequency penalties and the V1 n-gram
        # processor; preserve those in Tabularium's cloud inference too.
        normalized = {"formula": "equation"}.get(task, task)
        if normalized not in {"text", "table", "equation", "layout"}:
            return {}
        sampling = {
            "temperature": 0.0,
            "top_p": 0.01,
            "top_k": 1,
            "repetition_penalty": 1.0,
            "no_repeat_ngram_size": 100,
        }
        if normalized == "layout":
            sampling.update({"presence_penalty": 0.0, "frequency_penalty": 0.0})
        else:
            sampling.update({
                "presence_penalty": 1.0,
                "frequency_penalty": 0.005 if normalized == "table" else 0.05,
            })
        # Keep the crop request budget conservative relative to the upstream
        # 16k context; full-page parsing is provided by TeleOCR's native runner.
        sampling["max_tokens"] = 4096 if normalized == "table" else 2048
        return sampling

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--trust-remote-code",
            "--dtype", "bfloat16",
            "--gpu-memory-utilization", "0.95",
            "--max-model-len", "16384",
            # Local-GPU cap (8 GB cards), not in the vendor command.
            "--max-num-seqs", "4",
            # The vendor's no-repeat n-gram guard, as in the cloud recipe.
            "--logits-processors",
            "TeleOCR.vlm_utils.vlm_client.vllm_v1_no_repeat_ngram:VllmV1NoRepeatNGramLogitsProcessor",
            "--served-model-name", self.capabilities.served_model_name,
        ]


class LightOnOcr3Adapter(_StubAdapter):
    """lightonai/LightOnOCR-3-1B — OCR end-to-end con layout ancorato
    («grounding»), Apache-2.0.

    Fatti verificati sulla model card e sui file del checkpoint (ottobre 2026):
      - due soli prompt: immagine senza testo = trascrizione Markdown;
        testo ``grounding`` dopo l'immagine = blocchi ``![label](x1,y1,x2,y2)``
        seguiti dal contenuto. «Other instructions are out of distribution»:
        niente prompt per crop di layout/tabella, quindi solo end2end;
      - bbox normalizzati 0–1000 come §2.4; tabelle e grafici in HTML
        ``<table>``, che `prefill` converte con ``otsl.html_to_otsl``; il
        suffisso ``+`` marca un blocco che continua il precedente, non una
        classe;
      - il processore (Pixtral) riporta ogni pagina a 1540 px sul lato lungo:
        nessun tetto client-side, la risoluzione la decide il checkpoint;
      - contesto 16384 (``max_position_embeddings``), sampling del
        ``generation_config``: temperature 0.2, top_p 0.9;
      - la variante 1B tiene l'architettura LightOnOCR-2
        (``LightOnOCRForConditionalGeneration``); 0.8B e 4B sono Qwen3.5 e
        restano fuori finché non sono provate.
    Nessun percorso MLX e nessun training: entrambi non verificati.
    """

    adapter_id = "lightonocr-3"
    native_prefill_mode = "end2end"
    end2end_output_format = "grounded-markdown"
    # 16384 di contesto meno ~2,2k token d'immagine (1540 px, patch 14,
    # merge 2) e margine. Un registro denso può superarlo: l'ultimo blocco
    # arriva troncato, gli altri restano validi.
    end2end_max_tokens = 12_288
    recommended_generation = {"temperature": 0.2, "top_p": 0.9}
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="LightOnOCR-3-1B",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=(),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "fr", "multilingual-partial"),
        hf_repo="lightonai/LightOnOCR-3-1B",
        approx_size_gb=2.0,
        license_note="Apache-2.0.",
        train_toolchain="none",
        serve_backend="vllm-openai",
        served_model_name="lightonocr-3",
        max_model_len=16384,
        local_runtimes=("vllm",),
    )

    _LABEL_MAP = LIGHTON_LABELS
    # The vendor's `MARKER` (lightonocr/grounding.py): any label, anywhere in the text;
    # each marker owns the text up to the next one (`parse_blocks`).
    _MARKER = re.compile(
        r"!\[([A-Za-z_][\w-]*?)(\+?)\]\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)[ \t]*"
    )

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "end2end":
            return "grounding"
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': solo il prompt ufficiale 'grounding' (end2end) è supportato"
        )

    def parse_layout(self, raw: str) -> list[dict]:
        items = []
        raw = raw or ""
        marks = list(self._MARKER.finditer(raw))
        for index, match in enumerate(marks):
            kind = match.group(1).lower()
            bbox = [int(match.group(i)) for i in range(3, 7)]
            if not (0 <= bbox[0] < bbox[2] <= 1000 and 0 <= bbox[1] < bbox[3] <= 1000):
                continue
            label = self._LABEL_MAP.get(kind, "Text")
            end = marks[index + 1].start() if index + 1 < len(marks) else len(raw)
            content = raw[match.end():end].strip()
            if label == "Picture":
                # Descrizione dell'immagine o dati del grafico: non sono una
                # trascrizione e non devono diventare il contenuto del blocco.
                content = ""
            elif label != "Table":
                content = re.sub(r"^#{1,6}[ \t]+", "", content, flags=re.MULTILINE)
            items.append({"bbox": bbox, "label": label, "content": content})
        return items

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--limit-mm-per-prompt", '{"image": 1}',
            "--mm-processor-cache-gb", "0",
            "--no-enable-prefix-caching",
            "--served-model-name", self.capabilities.served_model_name,
        ]


class XiaomiOcrAdapter(_StubAdapter):
    """xiaomi-research/Xiaomi-OCR-0 — 0.8B on Qwen3.5-0.8B-Base, Apache-2.0.

    Facts from the repository and the model card (2026-10-31):
      - the model emits no boxes. Its region mode (`mcp_ocr_server.ocr_image(mode="region")`,
        and the two-stage pipeline every published benchmark uses) detects layout with
        PaddleX PP-DocLayoutV3 (threshold 0.25 in the README), crops each region from its
        0-1000 box and sends one task prompt per crop; chart/image regions are not read;
      - the README recommends whole-page parsing, not regions, for "historical books, and
        irregular layouts". Whole-page output is Markdown without boxes, so it cannot
        become blocks: Tabularium uses the region mode and says so here;
      - prompts, sampling (temperature 0, top_p 0.8, presence/repetition penalty neutral,
        `enable_thinking: false`) and the 2048 px page edge are the vendor's; the region
        budget is the evaluation pipeline's 16384 tokens, not the MCP demo's per-task caps,
        which truncate long register tables;
      - served with stock vLLM (`--trust-remote-code --max-model-len 16384`). No vendor
        training code: the recipe is ms-swift's `qwen3_5` (see `models/xiaomi_ocr.py`);
      - no vendor MLX build, but `mlx-vlm` ships `qwen3_5` and loads the original weights.
        Verified 2026-10-31 on Apple Silicon with mlx_vlm 0.7.1: `mlx_vlm.server` accepts
        the vendor request (`enable_thinking: false`) and, with PP-DocLayoutV3 on CPU, a
        full Historic Shipping Index register page comes back as one OTSL table in 43 s.
    """

    adapter_id = "xiaomi-ocr-0"
    native_runner = "xiaomi"
    native_prefill_mode = "official"
    page_layout_fallback = "official-pipeline"
    official_runtime = "paddle"
    region_max_tokens = 16_384
    page_max_edge = XIAOMI_PAGE_MAX_EDGE
    recommended_generation = {
        "temperature": 0.0, "top_p": 0.8, "presence_penalty": 0.0, "repetition_penalty": 1.0,
    }
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Xiaomi-OCR-0",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        table_format="otsl",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("multilingual",),
        hf_repo="xiaomi-research/Xiaomi-OCR-0",
        approx_size_gb=1.8,
        license_note="Apache-2.0.",
        train_toolchain="ms-swift",
        serve_backend="vllm-openai",
        served_model_name="xiaomi-ocr-0",
        max_model_len=16_384,
        local_runtimes=("vllm", "mlx-vlm"),
        local_mlx_repo="xiaomi-research/Xiaomi-OCR-0",
        local_mlx_settings=True,
        # The original bf16 weights, loaded as they are.
        local_mlx_weight_factor=1.0,
    )

    _PROMPTS = XIAOMI_TASK_PROMPTS

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task in self._PROMPTS:
            return self._PROMPTS[task]
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': il layout viene da PP-DocLayoutV3, il modello riconosce solo ritagli"
        )

    def request_overrides(self, task: str) -> dict:
        return {"chat_template_kwargs": {"enable_thinking": False}}

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--trust-remote-code",
            "--max-model-len", str(self.capabilities.max_model_len),
            "--served-model-name", self.capabilities.served_model_name,
        ]


class _SuryaCells(HTMLParser):
    """The cells of a Surya table, in the order the model wrote them."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.rows: list[list[dict]] = []
        self._cell: dict | None = None

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.rows.append([])
            self._cell = None
        elif tag in ("td", "th") and self.rows:
            values = dict(attrs)
            self._cell = {"tag": tag, "kind": values.get("data-kind"), "text": []}
            self.rows[-1].append(self._cell)
        elif tag == "br" and self._cell is not None:
            self._cell["text"].append(" ")

    def handle_endtag(self, tag):
        if tag in ("td", "th", "tr"):
            self._cell = None

    def handle_data(self, data):
        if self._cell is not None:
            self._cell["text"].append(data)


class _SuryaText(HTMLParser):
    """Block HTML to the plain text an annotator edits: tags dropped, line breaks kept."""

    _BREAKS = {"br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag in self._BREAKS:
            self.parts.append("\n")

    handle_startendtag = handle_starttag

    def handle_data(self, data):
        self.parts.append(data)

    def text(self) -> str:
        lines = "".join(self.parts).split("\n")
        return "\n".join(line.strip() for line in lines if line.strip())


class SuryaOcrAdapter(_StubAdapter):
    """datalab-to/surya-ocr-2.5 — a 0.7B Qwen3.5 VLM (layout, OCR and tables in one
    model). Weights under a modified OpenRAIL-M licence, code Apache-2.0.

    Facts from the model card and the `surya` package (2026-10-31):
      - the full-page path (`RecognitionPredictor(full_page=True)`, the CLI default and
        "the more accurate path") is one request with `HIGH_ACCURACY_BBOX_PROMPT`,
        temperature 0.0, top_p 0.1, up to 12288 tokens (`SURYA_MAX_TOKENS_FULL_PAGE`);
      - the server must return special tokens: each block is `<|Label|>` plus four
        coordinate tokens (0-1000), `</td></th></tr>` and the block `</div>` are left
        out, and merged cells are a `data-kind="parent"` cell followed by `ghost` cells
        (`surya/inference/compact.py`, `merged_cells.py`). The parser below decodes that
        format into the blocks and `<table>` HTML the rest of the pipeline reads;
      - images are capped by the server (`--mm-processor-kwargs` max_pixels 6291456,
        the same 3072x2048 budget as the client's `scale_to_fit`).
    No MLX path: the vendor publishes no MLX checkpoint, only a conversion script
    (`build_mlx.py`) that repairs the tokenizer after `mlx_vlm convert`.
    """

    adapter_id = "surya-ocr-2.5"
    native_prefill_mode = "end2end"
    end2end_output_format = "grounded-markdown"
    end2end_max_tokens = 12_288
    recommended_generation = {"temperature": 0.0, "top_p": 0.1}
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Surya OCR 2.5",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=(),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("multilingual",),
        hf_repo="datalab-to/surya-ocr-2.5",
        approx_size_gb=1.4,
        license_note=(
            "Code Apache-2.0; weights under a modified OpenRAIL-M licence: free for research, "
            "personal use and organisations under $5M revenue and funding, not for products "
            "competing with Datalab."
        ),
        train_toolchain="none",
        serve_backend="docker-vllm-openai",
        serve_image="vllm/vllm-openai:v0.25.1",
        served_model_name="surya-ocr-2.5",
        max_model_len=24_576,
        local_runtimes=("vllm",),
    )

    _LABEL_MAP = SURYA_LABELS
    _BLOCK = re.compile(
        r"<\|([A-Za-z-]+)\|><\|(\d{1,4})\|><\|(\d{1,4})\|><\|(\d{1,4})\|><\|(\d{1,4})\|>"
        r'|<div data-bbox="(\d{1,4}) (\d{1,4}) (\d{1,4}) (\d{1,4})" data-label="([A-Za-z-]+)">'
    )
    # A data-bbox on a nested tag (`<|box|>` + four coordinates) and the end-of-turn
    # token are protocol, not content.
    _NOISE = re.compile(r"<\|box\|>(?:<\|\d{1,4}\|>){4}|<\|im_end\|>|<\|endoftext\|>")

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "end2end":
            return (
                "OCR this image to HTML. Each block is a div with data-label and data-bbox "
                "(x0 y0 x1 y1, normalized 0-1000)."
            )
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': solo il percorso full-page ufficiale (end2end) è supportato"
        )

    def request_overrides(self, task: str) -> dict:
        return {"skip_special_tokens": False} if task == "end2end" else {}

    @staticmethod
    def _table_html(html: str) -> str:
        """Parent/ghost cells to colspan/rowspan, as `merged_cells.convert_merged_cells`."""
        parser = _SuryaCells()
        parser.feed(html)
        parser.close()
        grid = parser.rows
        width = max((len(row) for row in grid), default=0)
        kind = lambda r, c: grid[r][c]["kind"] if c < len(grid[r]) else None  # noqa: E731
        rows_html = []
        for r, row in enumerate(grid):
            cells = []
            for c, cell in enumerate(row):
                if cell["kind"] == "ghost":
                    continue
                colspan = rowspan = 1
                if cell["kind"] == "parent":
                    while c + colspan < width and kind(r, c + colspan) == "ghost":
                        colspan += 1
                    while r + rowspan < len(grid) and all(
                        kind(r + rowspan, c + dc) == "ghost" for dc in range(colspan)
                    ):
                        rowspan += 1
                spans = (f' colspan="{colspan}"' if colspan > 1 else "") + (
                    f' rowspan="{rowspan}"' if rowspan > 1 else ""
                )
                text = escape(" ".join("".join(cell["text"]).split()))
                cells.append(f"<{cell['tag']}{spans}>{text}</{cell['tag']}>")
            rows_html.append("<tr>" + "".join(cells) + "</tr>")
        return "<table>" + "".join(rows_html) + "</table>"

    def parse_layout(self, raw: str) -> list[dict]:
        text = self._NOISE.sub("", raw or "")
        matches = list(self._BLOCK.finditer(text))
        items = []
        for index, match in enumerate(matches):
            if match.group(1):
                kind, coords = match.group(1), match.group(2, 3, 4, 5)
            else:
                kind, coords = match.group(10), match.group(6, 7, 8, 9)
            end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
            body = re.sub(r"</div>\s*$", "", text[match.end():end].strip())
            label = self._LABEL_MAP.get(kind)
            bbox = [int(value) for value in coords]
            if label is None or not (0 <= bbox[0] < bbox[2] <= 1000 and 0 <= bbox[1] < bbox[3] <= 1000):
                continue
            if label == "Table" and "<table" in body.lower():
                content = self._table_html(body)
            elif label == "Picture":
                content = ""
            else:
                parser = _SuryaText()
                parser.feed(body)
                parser.close()
                content = parser.text()
            items.append({"bbox": bbox, "label": label, "content": content})
        return items


class GeminiArgonAdapter(_StubAdapter):
    """Gemini 4 Argon (Google) raggiunto via gateway, non in locale.

    Argon non ha pesi pubblici: esiste solo come API. Tabularium lo interroga
    attraverso un endpoint che parla il protocollo Google `generateContent`
    (`chat_protocol = "google-generatecontent"`), tipicamente il gateway
    OpenCode (Zen o Go) — che espone i modelli Gemini su
    `.../inference/<scope>/google/v1beta` e autentica con una chiave OpenCode.

    Verificato live sul corpus (pagina del campione, ottobre 2026):
      - con il prompt **END2END** qui sotto restituisce l'intera pagina in una
        sola generazione — `Page-header` (numero), `Title`, `Issue-date` e la
        tabella — con bbox normalizzati 0–1000 e la tassonomia del progetto:
        è il percorso usato dal prefill/Riconosci e dal Playground;
      - il prompt Tabella vincola i soli token canonici: senza, il modello
        inventa `<ched>/<splt>/<uched>`, che `otsl.otsl_to_grid` (e l'oracolo
        ufficiale `otsl_to_html`) non riconoscono.

    Limiti dichiarati, non aggirabili col prompt:
      - il layout è quello che il modello *dichiara*, non una segmentazione
        geometrica: affidabile sulla testata e sulla tabella, da correggere ai
        bordi come qualsiasi proposta;
      - nessun fine-tuning: `training_types` vuoto, non è addestrabile.
    """

    adapter_id = "gemini-argon"
    # END2END: bbox + label + contenuto in una generazione. È il percorso
    # nativo di questo modello, non il due-stadi (che richiederebbe un prompt
    # di layout separato).
    native_prefill_mode = "end2end"
    chat_protocol = "google-generatecontent"
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Gemini 4 Argon",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        table_format="otsl",
        training_types=(),
        inference_modes=("opencode",),
        hardware=(),
        geometry=("bbox",),
        reading_order=True,
        languages=("en", "multilingual"),
        hf_repo="",
        approx_size_gb=None,
        license_note="Modello chiuso Google: uso solo via API, con la chiave del gateway OpenCode o dell'AI Studio.",
        train_toolchain="none",
        # Endpoint esterno con protocollo Google `generateContent`: né un server
        # vLLM locale né una template Modal/Vast.
        serve_backend="opencode-gateway",
        served_model_name="gemini-4-argon",
        max_model_len=1_048_576,
        maturity="experimental",
        # Nessun percorso locale: non ci sono pesi da servire.
        local_runtimes=(),
    )

    # Tassonomia del progetto Historic Shipping Index, elencata per nome: il
    # modello non la conosce, quindi la si dichiara. Le classi custom di un
    # progetto restano fuori e il bridge nativa→canonica le conta fra le
    # `unmapped` (v. prefill), senza inventare etichette.
    # The classes the prompt offers: also what the label UI says this model knows.
    prompt_labels = (
        "Title", "Page-header", "Issue-number", "Issue-date", "Section-header", "Headline",
        "Text", "List-item", "Table", "Picture", "Advertisement", "Column", "Note", "Formula",
    )
    _END2END_PROMPT = (
        "You are given one scanned page of an old newspaper register. Return ONLY a JSON array "
        "(no prose, no markdown fences) of the document elements in reading order. Each element "
        'is an object: {"bbox": [x1, y1, x2, y2], "label": "<class>", "content": "<text>"} '
        "where bbox is normalized 0-1000 relative to the full image (x and y independently), "
        f"x1<x2 and y1<y2. Allowed labels (use exactly these): {', '.join(prompt_labels)}. "
        "For Table, content must be OTSL using ONLY these tokens with no "
        "closing tags: <fcel>text, <ecel>, <lcel>, <ucel>, <xcel>, <nl>. Include EVERY visible "
        "element, including the masthead/title, the issue number and the date at the top; do not "
        "merge them into the table."
    )

    _PROMPTS = {
        "text": "Please output the text content from the image.",
        # Il vincolo sui token non è cosmetico: misurato, senza di esso il
        # modello emette `<ched>/<splt>/<uched>`, che `otsl.otsl_to_grid`
        # (e l'oracolo ufficiale `otsl_to_html`) non riconoscono.
        "table": (
            "Please extract the table from the image and represent it in OTSL format. "
            "Use ONLY these tokens and no closing tags: <fcel>text, <ecel>, <lcel>, "
            "<ucel>, <xcel>, <nl>. Do not emit <ched>, <splt>, <uched> or any other tag. "
            "End each row with <nl>."
        ),
        "end2end": _END2END_PROMPT,
    }

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "text" and label in {"Column", "Picture"}:
            return None
        if task in self._PROMPTS:
            return self._PROMPTS[task]
        # Un prompt di layout separato non è verificato: il percorso nativo è
        # end2end. Meglio un errore esplicito del default «solo download».
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': il percorso verificato è end2end "
            "(bbox + label + contenuto in una generazione); il layout separato "
            "non è supportato"
        )


# The least height (share of the page) the band of an item without a box may have;
# a following item starting higher overlaps the region and does not bound it.
MIN_GAP_BAND = 0.1


class LlamaIndexOcriaAdapter(_StubAdapter):
    """OCRia-1 through LlamaCloud's native asynchronous parsing API.

    OCRia is a hosted parser, not an OpenAI-compatible chat model. The client
    uploads one page, starts a parse job and maps the native page items back to
    Tabularium's normalized block contract. LlamaParse coordinates are pixels
    in the uploaded page; they are converted per page before this parser
    returns them.
    """

    adapter_id = "llamaindex-ocria-1"
    # Which client method runs this model's official pipeline (
    # `VllmClient.<runner>_native_page`). Declared once, here.
    native_runner = "llamaindex"
    native_prefill_mode = "official"
    page_layout_fallback = "official-pipeline"
    supports_dataset_export = False
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="OCRia-1 (LlamaIndex)",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=(),
        inference_modes=("api",),
        hardware=("remote-api",),
        languages=("multilingual",),
        hf_repo="",
        approx_size_gb=None,
        license_note="Servizio LlamaCloud: è richiesta una API key dell'utente.",
        train_toolchain="none",
        serve_backend="llamaindex-api",
        served_model_name="ocria-1",
        local_runtimes=(),
        maturity="experimental",
    )

    @staticmethod
    def _content(item: dict) -> str:
        value = item.get("value")
        if isinstance(value, str) and value.strip():
            return value.strip()
        if isinstance(value, dict):
            for key in ("text", "content", "markdown", "md"):
                text = value.get(key)
                if isinstance(text, str) and text.strip():
                    return text.strip()
        for key in ("content", "text", "md"):
            text = item.get(key)
            if isinstance(text, str) and text.strip():
                return text.strip()
        return ""

    @classmethod
    def _nested_content(cls, items: object) -> str:
        if not isinstance(items, list):
            return ""
        parts: list[str] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            own = cls._content(item)
            if own:
                parts.append(own)
            nested = cls._nested_content(item.get("items"))
            if nested:
                parts.append(nested)
        return "\n".join(dict.fromkeys(parts))

    @staticmethod
    def _rotated_box(box: dict) -> tuple[float, float, float, float] | None:
        try:
            x = float(box.get("x"))
            y = float(box.get("y"))
            width = float(box.get("w", box.get("width")))
            height = float(box.get("h", box.get("height")))
        except (TypeError, ValueError):
            return None
        if width <= 0 or height <= 0:
            return None
        try:
            angle = math.radians(float(box.get("r", box.get("rotation", 0)) or 0))
        except (TypeError, ValueError):
            angle = 0.0
        cx, cy = x + width / 2, y + height / 2
        cos_a, sin_a = math.cos(angle), math.sin(angle)
        points = []
        for dx, dy in ((-width / 2, -height / 2), (width / 2, -height / 2),
                       (width / 2, height / 2), (-width / 2, height / 2)):
            points.append((cx + dx * cos_a - dy * sin_a, cy + dx * sin_a + dy * cos_a))
        xs = [point[0] for point in points]
        ys = [point[1] for point in points]
        return min(xs), min(ys), max(xs), max(ys)

    @classmethod
    def _bbox_union(cls, raw: object) -> tuple[float, float, float, float] | None:
        if isinstance(raw, dict):
            raw = [raw]
        if not isinstance(raw, (list, tuple)):
            return None
        if len(raw) == 4 and all(isinstance(value, (int, float)) for value in raw):
            values = [float(value) for value in raw]
            if values[2] > values[0] and values[3] > values[1]:
                return values[0], values[1], values[2], values[3]
            return None
        boxes = [cls._rotated_box(box) for box in raw if isinstance(box, dict)]
        boxes = [box for box in boxes if box is not None]
        if not boxes:
            return None
        return (
            min(box[0] for box in boxes),
            min(box[1] for box in boxes),
            max(box[2] for box in boxes),
            max(box[3] for box in boxes),
        )

    def parse_native_result(
        self,
        pages: object,
        image_width: int | None = None,
        image_height: int | None = None,
    ) -> list[dict]:
        """Map LlamaParse pages/items to blocks normalized to 0–1000."""
        if isinstance(pages, dict):
            pages = pages.get("pages")
        if not isinstance(pages, list):
            return []

        result: list[dict] = []
        for page in pages:
            if not isinstance(page, dict):
                continue
            try:
                page_width = float(page.get("page_width") or image_width or 0)
                page_height = float(page.get("page_height") or image_height or 0)
            except (TypeError, ValueError):
                page_width = page_height = 0.0
            if page_width <= 0 or page_height <= 0:
                continue

            page_items = page.get("items")
            # Horizontal extent of everything LlamaParse did place on the page:
            # the width given to an item that came back without a box.
            placed = [
                box for box in (
                    self._bbox_union(item.get("bbox"))
                    for item in (page_items if isinstance(page_items, list) else [])
                    if isinstance(item, dict)
                )
                if box is not None
            ]
            span_x = (
                (min(b[0] for b in placed), max(b[2] for b in placed)) if placed else (0.0, page_width)
            )
            # Placed items that cover little of the width say nothing about it: on
            # Lloyd's p. 13 only the centred running head was placed, and the
            # register got the head's third of the page. Then the page's width.
            if span_x[1] - span_x[0] < 0.6 * page_width:
                span_x = (0.0, page_width)

            def gap_box(items: list, index: int) -> tuple[float, float, float, float]:
                """The band between the nearest placed siblings around `items[index]`.

                LlamaParse's layout model can miss a region its vision model still
                reads: a dense register comes back as a full `table` item (html,
                md, rows) with `bbox: null` and a `layout_lvm_disagreement`
                concern. Dropping it lost the whole table; the band it sits in,
                between the item before and the item after, is where it is.
                """
                top, bottom = 0.0, page_height
                for prev in reversed(items[:index]):
                    box = self._bbox_union(prev.get("bbox")) if isinstance(prev, dict) else None
                    if box is not None:
                        top = box[3]
                        break
                for nxt in items[index + 1:]:
                    box = self._bbox_union(nxt.get("bbox")) if isinstance(nxt, dict) else None
                    # An item that starts right under (or above) the top overlaps the
                    # region instead of following it: on Lloyd's p. 106 a strip of the
                    # facing page, placed from the header to the foot, left the
                    # register a 2/1000 band and it was dropped. Look further down.
                    if box is not None and box[1] >= top + MIN_GAP_BAND * page_height:
                        bottom = box[1]
                        break
                if bottom <= top:
                    top, bottom = 0.0, page_height
                return span_x[0], top, span_x[1], bottom

            def has_placed_child(item: dict) -> bool:
                children = item.get("items")
                return isinstance(children, list) and any(
                    isinstance(child, dict)
                    and (self._bbox_union(child.get("bbox")) is not None or has_placed_child(child))
                    for child in children
                )

            def walk(items: object, *, suppress_children: bool = False) -> None:
                if not isinstance(items, list):
                    return
                for index, item in enumerate(items):
                    if not isinstance(item, dict):
                        continue
                    kind = str(item.get("type") or "").strip().lower().replace(" ", "_")
                    box = self._bbox_union(item.get("bbox"))
                    if suppress_children:
                        continue
                    if box is None:
                        if has_placed_child(item):
                            # A container without its own box can still contain
                            # placeable children; never discard the whole subtree.
                            walk(item.get("items"))
                            continue
                        has_content = kind == "table" and (item.get("html") or item.get("md")) or self._content(item)
                        if not has_content:
                            continue
                        box = gap_box(items, index)

                    if kind == "table":
                        label = "Table"
                        content = str(item.get("html") or item.get("md") or self._content(item)).strip()
                    elif kind == "image":
                        label = "Picture"
                        content = ""
                    elif kind == "heading":
                        raw_level = item.get("level", item.get("depth", 1))
                        try:
                            level = int(raw_level)
                        except (TypeError, ValueError):
                            level = 1
                        label = "Title" if level <= 2 else "Section-header"
                        content = self._content(item)
                    elif kind in {"header", "page_header"}:
                        label = "Page-header"
                        content = self._content(item) or self._nested_content(item.get("items"))
                    elif kind in {"footer", "page_footer"}:
                        label = "Page-footer"
                        content = self._content(item) or self._nested_content(item.get("items"))
                    elif kind in {"list", "list_item"}:
                        label = "List-item"
                        content = self._content(item) or self._nested_content(item.get("items"))
                    else:
                        label = LLAMAINDEX_LABELS.get(kind, kind or "Text")
                        content = self._content(item)

                    x1, y1, x2, y2 = box
                    values = [
                        max(0, min(1000, round(x1 / page_width * 1000))),
                        max(0, min(1000, round(y1 / page_height * 1000))),
                        max(0, min(1000, round(x2 / page_width * 1000))),
                        max(0, min(1000, round(y2 / page_height * 1000))),
                    ]
                    if values[0] >= values[2] or values[1] >= values[3]:
                        continue
                    result.append({"bbox": values, "label": label, "content": content})

                    # Header/footer/list containers and their children describe
                    # the same region. Keeping both would create duplicate
                    # drafts that cannot be distinguished in the Studio.
                    walk(item.get("items"), suppress_children=kind in {
                        "header", "page_header", "footer", "page_footer", "list", "list_item",
                    })

            walk(page_items)
        return result


class IndraOcrAdapter(_StubAdapter):
    """datalab-to/indra-ocr — Datalab's CPU-first OCR pipeline on ONNX Runtime.

    Not a chat model: the page goes whole to Tabularium's gateway
    (`scripts/cloud/indra_native_gateway.py`), which runs the vendor's
    `indra_ocr.load(...).ocr(gray)` and returns the `Page` as JSON: layout blocks in
    reading order (`{"label", "bbox" (pixels), "text"}`, `layout_post.page_blocks`)
    and the page markdown, where a table block of two or more lines is written as
    HTML (`layout_post._block_part`). The same gateway serves the local machine (CPU,
    or CUDA through onnxruntime-gpu), a rented Vast.ai GPU and any server the user
    starts by hand; it also answers `/v1/models`, so readiness is probed as for vLLM.
    """

    adapter_id = "indra-ocr"
    native_runner = "indra"
    native_prefill_mode = "official"
    page_layout_fallback = "official-pipeline"
    # The pipeline has no prompts and no published training format.
    supports_dataset_export = False
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Indra OCR",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=(),
        inference_modes=("onnxruntime",),
        hardware=("cpu", "cuda", "apple-silicon"),
        languages=("multilingual",),
        hf_repo=indra_spec.HF_REPO,
        hf_revision=indra_spec.HF_REVISION,
        # The `v1.1.0` snapshot: 76 MB of default models, 20 MB of math models,
        # 5 MB of `model.safetensors` (for the Hub's count, never loaded), assets.
        approx_size_gb=0.1,
        license_note=(
            "Code Apache-2.0; weights under a modified OpenRAIL-M licence: free for research, "
            "personal use and startups under $20M funding/revenue, not for products competing "
            "with Datalab's API."
        ),
        train_toolchain="none",
        serve_backend="indra-native",
        served_model_name=indra_spec.SERVED_MODEL_NAME,
        maturity="experimental",
        local_runtimes=("onnxruntime",),
    )

    _LABEL_MAP = INDRA_LABELS
    _TABLE_HTML = re.compile(r"<table>.*?</table>", re.S)

    def gateway_runtime(self):
        """The module that owns the environment this model's gateway runs in."""
        from . import indra_runtime

        return indra_runtime

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        """The gateway on this machine, inside Tabularium's ONNX Runtime environment."""
        from . import serve_recipes

        argv = serve_recipes.serve_argv(
            serve_recipes.recipe_for(self.adapter_id),
            model_path=model_path, port=port, host="127.0.0.1",
        )
        script = config.RESOURCE_DIR / "scripts" / "cloud" / indra_spec.GATEWAY_SCRIPT
        return [str(self.gateway_runtime().python_bin()), str(script), *argv[1:]]

    def parse_native_result(
        self,
        payload: object,
        image_width: int | None = None,
        image_height: int | None = None,
    ) -> list[dict]:
        """The gateway's page to Tabularium blocks, boxes normalized to 0-1000."""
        if not isinstance(payload, dict):
            return []
        try:
            width = float(payload.get("width") or image_width or 0)
            height = float(payload.get("height") or image_height or 0)
        except (TypeError, ValueError):
            return []
        blocks = payload.get("blocks")
        if width <= 0 or height <= 0 or not isinstance(blocks, list):
            return []
        blocks = [block for block in blocks if isinstance(block, dict)]
        # A table block of several lines is a `<table>` in the markdown, in the same
        # order; a one-line table is plain text there. When the counts disagree the
        # pairing cannot be trusted and every table keeps its lines.
        tables = self._TABLE_HTML.findall(str(payload.get("markdown") or ""))
        multiline = [
            block for block in blocks
            if block.get("label") == "Table" and "\n" in str(block.get("text") or "")
        ]
        html_for = (
            {id(block): html for block, html in zip(multiline, tables)}
            if len(multiline) == len(tables) else {}
        )
        items = []
        for block in blocks:
            raw = block.get("bbox")
            if not isinstance(raw, (list, tuple)) or len(raw) != 4:
                continue
            try:
                x1, y1, x2, y2 = (float(value) for value in raw)
            except (TypeError, ValueError):
                continue
            bbox = [
                max(0, min(1000, round(x1 / width * 1000))),
                max(0, min(1000, round(y1 / height * 1000))),
                max(0, min(1000, round(x2 / width * 1000))),
                max(0, min(1000, round(y2 / height * 1000))),
            ]
            if bbox[0] >= bbox[2] or bbox[1] >= bbox[3]:
                continue
            label = self._LABEL_MAP.get(str(block.get("label") or ""), "Text")
            if label == "Picture":
                content = ""
            elif label == "Table":
                content = html_for.get(id(block)) or str(block.get("text") or "").strip()
            else:
                content = str(block.get("text") or "").strip()
            items.append({"bbox": bbox, "label": label, "content": content})
        return items


class IndraLloydsAdapter(IndraOcrAdapter):
    """Indra line reader for Lloyd's registers: a fine-tuned Indra recognizer with its
    own pipeline, installed as a package folder (`models/indra_lloyds.py`).

    It runs in the Indra gateway and answers in the same shape, so the client and the
    block parsing are Indra's. What differs is declared here: the table is written as
    OTSL, the blocks carry Tabularium's own labels, and the weights are imported,
    never downloaded.
    """

    adapter_id = indra_lloyds_spec.ADAPTER_ID
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Indra · Lloyd's registers",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        table_format="otsl",
        training_types=(),
        inference_modes=("onnxruntime",),
        hardware=("cpu", "cuda", "apple-silicon"),
        languages=("en",),
        hf_repo="",
        install_files=indra_lloyds_spec.INSTALL_FILES,
        # A 16 MB recognizer and its metadata.
        approx_size_gb=0.02,
        license_note=(
            "A fine-tune of the Indra recognizer: the weights stay under Datalab's modified "
            "OpenRAIL-M licence. Measured only on the Lloyd's Shipping Index; installed with "
            "`tabularium models import`."
        ),
        train_toolchain="none",
        serve_backend="indra-native",
        served_model_name=indra_lloyds_spec.SERVED_MODEL_NAME,
        maturity="experimental",
        local_runtimes=("onnxruntime",),
    )

    _LABEL_MAP = indra_lloyds_spec.LABELS

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        """Indra's gateway command, plus where the stock Indra models are: a whole-page
        package reads the text outside the table with them."""
        from .model_registry import models_dir

        argv = super().serve_command(model_path, port)
        return [*argv, "--stock-model-dir", str(models_dir(indra_spec.ADAPTER_ID))]


class OcriaNanoAdapter(IndraOcrAdapter):
    """llamaindex/OCRia-nano: LlamaIndex's CPU pipeline, run by LiteParse.

    Served by the same gateway as Indra, with a reader of its own
    (`scripts/cloud/ocria_nano_reader.py`) and in its own environment, so the client and
    the block parsing are Indra's. Tables arrive as HTML in the block text.
    """

    adapter_id = ocria_nano_spec.ADAPTER_ID
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="OCRia-nano-1.5",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=(),
        inference_modes=("onnxruntime",),
        hardware=("cpu", "apple-silicon"),
        languages=("multilingual",),
        hf_repo=ocria_nano_spec.HF_REPO,
        hf_revision=ocria_nano_spec.HF_REVISION,
        install_files=ocria_nano_spec.INSTALL_FILES,
        approx_size_gb=0.08,
        license_note=ocria_nano_spec.LICENSE_NOTE,
        train_toolchain="none",
        serve_backend="indra-native",
        served_model_name=ocria_nano_spec.SERVED_MODEL_NAME,
        maturity="experimental",
        local_runtimes=("onnxruntime",),
    )

    _LABEL_MAP = ocria_nano_spec.LABELS

    def gateway_runtime(self):
        from . import ocria_runtime

        return ocria_runtime


class CustomVllmAdapter(_StubAdapter):
    """Un modello aggiunto liberamente dall'utente (repo Hugging Face
    qualsiasi), riga della tabella `custom_models` — stesso principio di LM
    Studio: nessun protocollo OCR verificato (prompt/parsing restano
    `NotImplementedError`, ereditati da `_StubAdapter`), solo download e
    serve generico via `vllm serve`. Non è un singleton in `_ADAPTERS`: viene
    costruito al volo da `get_adapter`/`list_adapters` leggendo la riga DB,
    così il resto del registro modelli (download, serve_manager, profili
    compute) lo tratta come un adapter qualunque senza saperlo."""

    def __init__(self, row: dict) -> None:
        self.adapter_id = row["id"]
        self._row = row
        self._base = None
        base_id = str(row.get("base_adapter_id") or "").strip()
        if base_id:
            try:
                self._base = get_adapter(base_id)
            except ValueError:
                self._base = None
        if self._base is not None:
            self.native_prefill_mode = getattr(self._base, "native_prefill_mode", None)
            self.page_layout_fallback = getattr(self._base, "page_layout_fallback", None)
            self.capabilities = replace(
                self._base.capabilities,
                adapter_id=row["id"],
                display_name=row["display_name"],
                served_model_name=row["served_model_name"],
                hf_revision=row.get("hf_revision") or self._base.capabilities.hf_revision,
                **self._mlx_from_row(self._base.capabilities, row),
            )
        else:
            self.capabilities = ModelCapabilities(
                adapter_id=row["id"],
                display_name=row["display_name"],
                tasks=(),
                coordinate_system="unverified",
                table_format=None,
                training_types=(),
                inference_modes=("vllm",),
                hardware=("cuda",),
                hf_repo=row["hf_repo"],
                hf_revision=row.get("hf_revision"),
                approx_size_gb=None,
                license_note="Verificare la licenza sulla scheda Hugging Face del repo.",
                train_toolchain="none",
                serve_backend="vllm-openai",
                served_model_name=row["served_model_name"],
            )

    @staticmethod
    def _mlx_from_row(base: ModelCapabilities, row: dict) -> dict:
        """The MLX checkpoint of this model, never the base's.

        Inherited as is, `local_mlx_repo` would serve the vendor's weights under the
        fine-tune's name. mlx-vlm loads this model's own weights only when the base's
        MLX checkpoint is its original one (not a separate port such as a 4-bit
        conversion) and the weights are complete (a LoRA adapter is not).
        """
        source = str(row.get("source_path") or "").strip()
        if source:
            own = "" if str(row.get("source_train_type") or "").lower() == "lora" else source
        else:
            own = str(row.get("hf_repo") or "").strip()
        if own and base.local_mlx_repo and base.local_mlx_repo == base.hf_repo:
            return {"local_mlx_repo": own, "local_mlx_repo_choices": (), "local_mlx_variant_weight_factors": ()}
        return {
            "local_runtimes": tuple(r for r in base.local_runtimes if r != "mlx-vlm"),
            "local_mlx_repo": "", "local_mlx_repo_choices": (), "local_mlx_variant_weight_factors": (),
        }

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if self._base is None:
            return super().prompt_for(task, label)
        return self._base.prompt_for(task, label)

    def serialize_target(self, task: str, value: object) -> str:
        if self._base is None:
            return super().serialize_target(task, value)
        return self._base.serialize_target(task, value)

    def request_overrides(self, task: str) -> dict:
        if self._base is None:
            return super().request_overrides(task)
        return self._base.request_overrides(task)

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        if str(self._row.get('source_train_type') or '').lower() == 'lora':
            if self._base is None:
                raise ValueError("adapter LoRA senza modello base riconosciuto")
            from .model_registry import model_path as registered_model_path
            base_path = registered_model_path(self._base.adapter_id)
            return [
                "vllm", "serve", str(base_path),
                "--port", str(port),
                "--served-model-name", self.capabilities.served_model_name,
                "--enable-lora",
                "--lora-modules", f"{self.capabilities.served_model_name}={model_path}",
                "--gpu-memory-utilization", str(self._row.get("gpu_memory_utilization") or 0.9),
            ]
        argv = [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--served-model-name", self.capabilities.served_model_name,
            "--gpu-memory-utilization", str(self._row.get("gpu_memory_utilization") or 0.9),
        ]
        if self._row.get("max_model_len"):
            argv += ["--max-model-len", str(self._row["max_model_len"])]
        if self._row.get("trust_remote_code"):
            argv.append("--trust-remote-code")
        extra = (self._row.get("extra_args") or "").strip()
        if extra:
            argv += shlex.split(extra)
        return argv


_ADAPTERS: dict[str, ModelAdapter] = {
    adapter.adapter_id: adapter
    for adapter in (
        MonkeyOCRv2ParsingAdapter(),
        MinerU2_5Adapter(),
        UnlimitedOcrAdapter(),
        UnlimitedOcr2Adapter(),
        DotsOcrAdapter(),
        GlmOcrAdapter(),
        DeepSeekOcrAdapter(),
        PaddleOcrVlAdapter(),
        Qwen3VlAdapter(),
        TeleOcrAdapter(),
        LlamaIndexOcriaAdapter(),
        LightOnOcr3Adapter(),
        SuryaOcrAdapter(),
        IndraOcrAdapter(),
        IndraLloydsAdapter(),
        OcriaNanoAdapter(),
        XiaomiOcrAdapter(),
        GeminiArgonAdapter(),
    )
}


def list_adapters() -> list[dict]:
    from . import custom_models  # import locale: evita un ciclo a livello modulo

    items = [asdict(adapter.capabilities) for adapter in _ADAPTERS.values()]
    items += [asdict(CustomVllmAdapter(row).capabilities) for row in custom_models.list_all()]
    return items


def get_adapter(adapter_id: str) -> ModelAdapter:
    if adapter_id in _ADAPTERS:
        return _ADAPTERS[adapter_id]
    from . import custom_models  # import locale: evita un ciclo a livello modulo

    row = custom_models.get(adapter_id)
    if row is not None:
        return CustomVllmAdapter(row)
    raise ValueError(f"adapter modello sconosciuto: {adapter_id}")


def supported_prefill_modes(adapter: ModelAdapter) -> dict[str, bool]:
    """Quali modalità di prefill "a due stadi"/"end2end" l'adapter sa fare
    DAVVERO, sondando `prompt_for` invece di fidarsi di
    `capabilities.tasks` — quel campo descrive il modello in astratto e non
    è affidabile per questo: MonkeyOCRv2 sa fare end2end ma "end2end" non è
    nella sua tupla `tasks`; dots.ocr ha "layout" in `tasks` ma il suo
    `prompt_for` lo rifiuta (solo end2end è verificato). Un'interfaccia che
    mostrasse "due stadi"/"end2end" da `tasks` per questi due casi
    mostrerebbe un pulsante che fallisce sempre — riprodotto: MinerU2.5
    lasciava visibile "end2end" pur non implementandolo."""
    modes = {}
    for mode, task in (
        ("supports_two_stage", "layout"),
        ("supports_end2end", "end2end"),
    ):
        if getattr(adapter, mode, None) is False:
            modes[mode] = False
            continue
        try:
            adapter.prompt_for(task)
            modes[mode] = True
        except NotImplementedError:
            modes[mode] = False
    # Il percorso nativo è ciò che il prefill offre oggi: basta che l'adapter
    # abbia un prompt verificato per una sola via (il resolver `_native_mode`
    # sceglie end2end quando c'è, altrimenti il protocollo a due passi).
    native_mode = getattr(adapter, "native_prefill_mode", None)
    modes["supports_native"] = (
        native_mode == "two_stage" and modes["supports_two_stage"]
        or native_mode == "end2end" and modes["supports_end2end"]
        or native_mode == "official"
        and getattr(adapter, "page_layout_fallback", None) == "official-pipeline"
    )
    return modes


def supports_export(adapter: ModelAdapter) -> bool:
    """L'adapter può ricevere l'export dataset (prompt per layout/testo/tabella
    tutti verificati)? Lo stesso principio di `supported_prefill_modes`: il
    builder chiama `prompt_for` per ciascuna famiglia (v. `dataset_builder`),
    quindi un adapter di sola ricetta (`_StubAdapter`) — e chi non ha un
    prompt per anche una sola famiglia, es. dots.ocr e PaddleOCR-VL —
    produrrebbe un export che finisce sempre in `NotImplementedError`. La UI
    deve filtrare il selettore dell'export, non offrire opzioni morte."""
    declared = getattr(adapter, "supports_dataset_export", None)
    if declared is not None:
        return bool(declared)
    for task in ("layout", "text", "table"):
        try:
            adapter.prompt_for(task)
        except NotImplementedError:
            return False
    return True
