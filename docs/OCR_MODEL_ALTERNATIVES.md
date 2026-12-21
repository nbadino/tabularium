# Alternatives to MonkeyOCRv2 — survey of OCR/VLM models (August 2026)

Exploratory research: open-weight alternatives to `MonkeyOCRv2-B-Parsing` for
fine-tuning on the reference corpus (dense multi-column layout + tabular registers with merged
cells). It is not a decision; it is material for choosing one or two to test on the existing
gold sample before possibly changing the stack.

## Selection criteria (from AGENTS.md §1–2)

1. **Table recognition with merged cells** (rowspan/colspan) — a confirmed, non-negotiable
   requirement: the registers of the corpus are dense tables with one- or two-digit cells.
2. **Fine-tunable on our data** — open weights, a licence that allows redistributing
   a derived checkpoint, a documented training toolchain (LoRA and/or full SFT).
3. **Handles dense pages** — multi-column, small text, degraded/skewed period scans.
4. **Table format compatible with or convertible to OTSL** — the ms-swift dataset requires
   OTSL; HTML is acceptable if a converter exists (like the `html2otsl.py` already in use).
5. **Manageable size** on a single GPU (roughly ≤8B, ideally 1–4B, given that
   MonkeyOCRv2-B is 0.7B in total).

## Comparison table

| Model | Size | Licence | OmniDocBench v1.5 | Table format | Fine-tuning | Architecture notes |
|---|---|---|---|---|---|---|
| **MonkeyOCRv2-B-Parsing** (current) | 0.7B | — | 88.57 (pro-3B) | native OTSL | ms-swift, LoRA/full-SFT, ViT freeze | two stages layout+content, END2END alternative |
| **dots.ocr / dots.mocr** | 1.7B LLM (~3B total) | dots.ocr License (MIT-based, requires "Built with dots.ocr" attribution) | 90.77 / dots.mocr higher (average 1124 vs 781 for MonkeyOCR-pro-3B on 3 benchmarks) | HTML | Community script (`wjbmattingly/dots.ocr`, LLaMA-Factory), LoRA tested but with rough edges | single VLM for layout+content in one forward pass, multilingual, converts graphics to SVG |
| **DeepSeek-OCR-2** | 3B | MIT | 90.25 | not native OTSL (Markdown-first); tables via crop | Ready-made Unsloth notebook, CER reductions up to 86% on domain fine-tuning with a few dozen examples | optical context compression ("Gundam mode" for dense pages, +30% layout fidelity) |
| **GLM-OCR** (zai-org) | not specified (compact) | Apache-2.0 code, MIT weights | 95.22 | Markdown/structured text, robust to merged cells (rowspan/colspan details not documented) | Official LLaMA-Factory tutorial, full FT and LoRA both documented | complete pipeline with PP-DocLayoutV3 for layout |
| **PaddleOCR-VL-1.6 / -1.5** | 0.9B | not verified in this research | 96.34 / 94.93 (top benchmark) | evaluated on a "hard table" set (1258 tables, incl. merged-cell) | fine-tuning code "coming soon" — today only via ERNIEKit (Baidu toolchain, less widespread) | ultra-compact, best absolute score but FT tooling less mature for an external team |
| **MinerU2.5 (-Pro)** | 1.2B | not verified in this research | 95.75 (Pro) | **native OTSL → final HTML conversion** | dedicated data engine for pretraining/FT, limited public details | **two stages like MonkeyOCR**: layout on a downscaled image + content on native-resolution crops — the architecture closest to the pipeline already in use |
| **Qwen3-VL / Qwen2.5-VL (+RolmOCR)** | 2B–235B (dense 2/4/8/32B) | Apache-2.0 | 89.78 (235B, not practical locally) | no dedicated table format, must be taught by fine-tuning | the most mature FT ecosystem of all (LoRA on a single GPU <32GB, Unsloth, ms-swift compatible) | generalist VLM, not specialised in documents: needs more FT data to reach document-native models |
| **IBM Granite-Docling-258M** | 0.258B | Apache-2.0 | not in the direct comparison | **native OTSL** (via DocTags, the same IBM schema already cited in AGENTS.md §2.3) | Docling/Hugging Face toolchain, fewer fine-tuning precedents for complex cases | the lightest of all; risk of insufficient capacity on very degraded period scans — to be validated, not ruled out upfront |

Main sources: [OmniDocBench (opendatalab)](https://github.com/opendatalab/OmniDocBench),
[dots.mocr (dots-studio)](https://huggingface.co/dots-studio/dots.mocr),
[DeepSeek-OCR fine-tuning (Unsloth docs)](https://unsloth.ai/docs/models/tutorials/deepseek-ocr-how-to-run-and-fine-tune),
[GLM-OCR fine-tuning (LLaMA-Factory)](https://github.com/zai-org/GLM-OCR/blob/main/examples/finetune/README.md),
[PaddleOCR-VL-1.6 paper](https://arxiv.org/pdf/2606.03264),
[MinerU2.5 paper](https://arxiv.org/html/2509.22186v1),
[Qwen3-VL fine-tuning guide (Datature)](https://datature.io/blog/how-to-fine-tune-qwen3-vl-on-your-own-dataset),
[Granite-Docling-258M (Hugging Face)](https://huggingface.co/ibm-granite/granite-docling-258M).

## Reading the results

- Only **MonkeyOCR**, **MinerU2.5** and **Granite-Docling** have **native OTSL** (project
  requirement §2.5). All the others (dots.ocr, GLM-OCR, DeepSeek-OCR-2, PaddleOCR-VL,
  Qwen-VL) produce HTML or Markdown for tables: reusable, but they need a
  converter to OTSL to stay in the ms-swift dataset format, with the same approach
  already used for the HTML of the official README (§2.3, note on `html2otsl.py`).
- **MinerU2.5 is the architecture closest to the one already in use**: two stages, layout on
  a reduced image + content on native-resolution crops, exactly the scheme that
  `services/inference.py` implements today with the 2 MP cap on the layout call
  only. It is the candidate with the lowest risk of re-engineering the current pipeline.
- **dots.ocr/dots.mocr** has the widest margin over MonkeyOCR in the aggregate benchmarks
  cited and is a single VLM (no two separate calls like MonkeyOCR/MinerU), but
  fine-tuning is still "being run in" by the community (known bugs, not an official
  Zenos/rednote script).
- **GLM-OCR** probably has the most mature and best documented fine-tuning path
  (LLaMA-Factory, full FT and LoRA with an official step-by-step tutorial), which weighs as much
  as the benchmark score for a team that has to maintain the training pipeline.
- **PaddleOCR-VL** wins on absolute numbers, but its fine-tuning toolchain (ERNIEKit)
  is not the one the team already knows (ms-swift); dedicated FT code had not
  been released at the time of this research.
- **Qwen3-VL/Qwen2.5-VL** remain the "safe fallback": they are not specialised in documents,
  but share the training ecosystem (ms-swift compatible, well-tried LoRA) and can
  absorb an annotation style very close to the one already built for MonkeyOCR.

## Recommendation

No immediate replacement: MonkeyOCRv2 stays the production baseline. To test an
alternative, the suggested order of priority for a trial on the existing gold sample
(a few pages, same TEDS/CER/IoU evaluation protocol already in use) is:

1. **MinerU2.5** — the architecture most compatible with the existing pipeline, native OTSL,
   lowest integration risk.
2. **dots.ocr / dots.mocr** — wider benchmark margin, to be validated specifically on the
   quality of fine-tuning (poorly documented) and on HTML→OTSL conversion.
3. **GLM-OCR** — if the deciding criterion is the maturity of the fine-tuning path rather than
   the absolute score.

Before committing training time, it is worth running **zero-shot inference** with
these three on 2-3 gold pages of the corpus (one with a dense tabular register, one with a
mixed text/table multi-column layout) to see which one best withstands the degradation of
period scans *before* writing dedicated dataset adapters.

## Limits of this research

Research based on web search (August 2026), not on direct tests on the corpus.
Aggregate benchmark scores (OmniDocBench, olmOCR-Bench, XDocParse) measure modern
multilingual documents, not scans of historical newspapers from the 1900s; the numbers should be
read as a relative ranking, not as a direct estimate of performance on the corpus domain. The
PaddleOCR-VL licence and the merged-cell details of GLM-OCR were not verified at the primary source.
