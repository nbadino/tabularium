"""i18n of the messages the backend shows in the interface.

The frontend sends `Accept-Language: it|en|fr` (the language chosen in the menu); this
module localises the messages that reach the screen (HTTP error details, dataset
warnings, readiness errors, annotation queue reasons, evaluation actions and training
checks). A reader who chose nothing reads English (`DEFAULT`).

The catalogs map a key to a template with `{name}` placeholders. The key is the logical
code of the message. The HTTP details that have a catalog entry are written as Italian
text in the code, and some messages are stored in the database and read later:
`localize_detail` recognises a text written from the Italian (`SOURCE`) or the English
catalog and emits it in the requested language. A message without an entry is written
in English and shown as is.
"""
from __future__ import annotations

import re
from typing import Any

SUPPORTED = ("it", "en", "fr")
# What a reader who chose no language gets: the interface without a stored choice, a
# client without Accept-Language (curl, a script), a background job without a request.
DEFAULT = "en"
# The language the catalogued details are written in: the reverse adapter's source.
SOURCE = "it"

_IT: dict[str, str] = {
    "work_conflict": "L’assegnazione è cambiata. Ricarica prima di procedere.",
    "work_manager_only": "Solo proprietario e amministratori possono assegnare il lavoro.",
    "work_distinct": "Annotatore e revisore devono essere persone diverse.",
    "work_member_required": "Scegli persone attive con permesso di modifica sul progetto.",
    "work_annotator_only": "Solo l’annotatore assegnato può inviare questa pagina al revisore.",
    "work_reviewer_only": "Solo il revisore assegnato può decidere su una pagina inviata da un’altra persona.",
    "work_revision_changed": "La pagina è cambiata. Ricarica e controlla la versione aggiornata.",
    "work_note_required": "Indica cosa deve correggere l’annotatore.",
    "work_not_approved": "Solo una pagina approvata può essere riaperta per correzioni.",
    "work_reopen_forbidden": "Solo il revisore della pagina o chi gestisce il progetto può riaprirla.",
    "work_use_review": "Questa pagina segue una revisione assegnata. Usa Invia al revisore o Revisiona nello Studio.",

    # --- API details --------------------------------------------------------
    "page_not_found": "pagina non trovata",
    "project_not_found": "progetto non trovato",
    "block_not_found": "blocco non trovato",
    "tag_not_found": "tag non trovato",
    "comment_not_found": "commento non trovato",
    "comment_empty": "il commento non può essere vuoto",
    "source_not_found": "file sorgente non presente",
    "page_not_in_project": "pagina {id} non nel progetto",
    "page_not_found_in_project": "pagina non trovata nel progetto",
    "image_unavailable": "immagine sorgente non disponibile",
    "no_fields": "nessun campo da aggiornare",
    "invalid_status": "status non valido: {status}",
    "archive_dir_missing": "la cartella archivio non esiste",
    "archive_dir_invalid": "archive_dir non valida",
    "destructive": "operazione distruttiva: passa ?confirm=true per eliminare il progetto",
    "no_file_selected": "nessun file selezionato",
    "file_unreadable": "{name}: il file non si può leggere come immagine",
    "tiff_first_page_only": "{name}: è un TIFF di più pagine, importata solo la prima. Caricalo dal browser per averle tutte",
    "file_unsupported_fmt": "{name}: formato non supportato",
    "format_unsupported": "formato non supportato: internal|coco|html|page|alto",
    "block_no_points": "blocco senza punti",
    "block_no_points_valid": "blocco senza punti validi",
    "crop_empty": "crop vuoto",
    "tile_invalid": "tile non valido",
    "tile_out_image": "tile fuori immagine",
    "vllm_unreachable": "vLLM non raggiungibile ({url}): {exc}",
    # --- SSH to rented GPUs (cloud_manager) -------------------------------------
    # Texts aligned with `_SSH_FAILURE_TEMPLATES`: the reverse adapter, which recognises the
    # Italian and translates it, needs them here.
    "ssh_key_refused": (
        "L'istanza {host}:{port} ha rifiutato la chiave SSH di Tabularium. Se questo è un "
        "forwarder ssh*.vast.ai, prova l'indirizzo diretto: nella console Vast.ai è la riga "
        "«Direct SSH Connect». ({detail})"
    ),
    "ssh_hostkey_mismatch": (
        "La host key di {host}:{port} non corrisponde a quella registrata: l'istanza è stata "
        "ricreata sullo stesso endpoint oppure l'host è cambiato. ({detail})"
    ),
    "ssh_host_unresolved": "Host SSH {host} non risolvibile: controlla l'indirizzo. ({detail})",
    "ssh_unreachable": (
        "Nessuna risposta SSH da {host}:{port}: l'istanza potrebbe non aver ancora avviato "
        "sshd, oppure la porta non è raggiungibile. ({detail})"
    ),
    "ssh_failed": "SSH verso {host}:{port} è uscito con un errore non riconosciuto. ({detail})",
    "ocr_unavailable": (
        "Nessun motore OCR disponibile: installare rapidocr-onnxruntime o paddleocr "
        "(o impostare TABULARIUM_OCR_ENGINE)."
    ),
    "model_unavailable": (
        "Modello base non raggiungibile su {url}: avvialo dalla pagina Modelli "
        "(«Avvia come server locale») oppure usa il motore OCR."
    ),
    "playground_needs_layout": (
        "il modello {model} non produce un layout di pagina: il playground disegna "
        "riquadri, quindi serve un modello che li sappia restituire (MonkeyOCRv2, "
        "MinerU2.5, Qwen3-VL). Per una pagina intera usa Riconosci."
    ),
    "run_not_active": "la sessione non è in corso: non si può mettere in pausa né riprendere.",
    "pages_in_active_run": (
        "il riconoscimento #{run} sta già elaborando queste pagine: attendi che "
        "finisca, o annullalo, prima di avviarne un altro."
    ),
    "model_host_cpu_no_avx2": (
        "questo modello non può girare su questo server: la sua pipeline ufficiale usa "
        "PaddlePaddle 3, che richiede una CPU con AVX2, e questa non ce l'ha. Scegli un altro "
        "modello nella pagina Modelli."
    ),
    "model_no_document_mode": "questo modello non legge documenti interi: avvia il riconoscimento pagina per pagina.",
    "model_endpoint_unreachable": (
        "l'endpoint di inferenza {url} non risponde: controlla modello e "
        "provider nella pagina Modelli prima di avviare un riconoscimento."
    ),
    "ocr_engine_failed": (
        "Il motore OCR «{engine}» è installato ma non riesce a partire: {exc}. "
        "Installa rapidocr-onnxruntime nell'ambiente che esegue il backend, "
        "oppure forza il motore con TABULARIUM_OCR_ENGINE."
    ),
    "deskew_has_blocks": (
        "la pagina ha {n} blocchi: il deskew cambia le coordinate. "
        "Passa ?confirm=true per eliminarli e ripartire."
    ),
    "page_not_ready": "pagina non pronta",
    # --- readiness -----------------------------------------------------------
    "no_blocks": "nessun blocco annotato",
    "geometry_missing": "blocco {id}: geometria mancante",
    "not_confirmed": "blocco {id}: non confermato",
    "empty_transcription": "blocco {id}: trascrizione vuota",
    "table_grid_missing": "blocco {id}: griglia tabella assente",
    "table_grid_invalid": "blocco {id}: griglia non valida ({exc})",
    "gold_review": "gold set: seconda revisione indipendente obbligatoria",
    # --- annotation queue -----------------------------------------------------
    "review_low_conf": "rivedi {n} bozze OCR a bassa confidenza",
    "confirm_ocr": "conferma o correggi le bozze OCR",
    "annotate_structure": "annota struttura e ordine di lettura",
    "quality_check": "esegui il controllo qualità",
    "already_worked": "campione già lavorato",
    # --- scansione -------------------------------------------------------------
    "no_pages_rendered": "nessuna pagina renderizzata",
    # --- dataset builder -------------------------------------------------------
    "gold_excluded": "{n} pagine gold escluse da train/validation",
    "page_image_unavailable_w": "pagina {id}: immagine sorgente non disponibile",
    "crop_failed": "blocco {id}: crop fallito ({exc})",
    "points_missing": "blocco {id}: punti mancanti, escluso dal layout",
    "bbox_invalid": "blocco {id}: bbox non valida ({exc}), escluso dal layout",
    "empty_transcription_skip": "blocco {id} ({label}): trascrizione vuota, saltato",
    "text_rec_unclear_gap_excluded": "{n} blocchi di testo con tag «unclear» o «gap» esclusi da text_rec",
    "table_grid_missing_skip": "blocco {id} (Table): griglia assente, saltato",
    "table_error": "blocco {id} (Table): {exc}",
    "table_band_failed": "blocco {id} (Table): generazione banda fallita ({exc})",
    "table_band_no_boundaries": "blocco {id} (Table): bande non generate perché mancano confini di riga verificati",
    "table_unverified_cells": "blocco {id} (Table): {n}/{total} celle di testo con prefill non ancora verificate",
    "train_tables_excluded": "Il dataset ha escluso {n} tabelle da pagine approvate. Conferma il contenuto delle celle e ricostruisci il dataset prima di avviare l’addestramento.",
    "table_unverified_skip": "blocco {id} (Table): {n}/{total} celle con prefill non verificato — tabella esclusa dalla build «solo approvate»",
    "formula_empty": "blocco {id} (Formula): contenuto vuoto",
    "dataset_would_be_empty": "la selezione non contiene campioni: il dataset esistente è stato lasciato com’era",
    "dataset_empty": "nessuna pagina con annotazioni esportabili: il dataset è vuoto",
    "dataset_no_samples": "nessun campione scritto: le famiglie esportate sono tutte vuote",
    # --- valutazione ------------------------------------------------------------
    "inference_failed": "pagina {id}: inferenza fallita ({exc})",
    "eval_source_missing": "pagina {id}: immagine sorgente non trovata ({path}), esclusa dalla misura",
    "table_error_w": "tabella blocco {id}: {exc}",
    "text_error_w": "testo blocco {id}: {exc}",
    "vllm_ping": (
        "server vLLM non raggiungibile a {url}/models — i risultati saranno "
        "invisibili finché il modello non è servito"
    ),
    "no_pages_annotated": "nessuna pagina annotata",
    "no_val_pages": "nessuna pagina nel val split (aumenta la dimensione del dataset)",
    "otsl_unparsable": "OTSL non parsabile",
    "action_add_similar": "aggiungi esempi simili: layout non rilevato",
    "action_review_order": "rivedi ordine di lettura",
    "action_fix_cer": "correggi trascrizioni con CER alta",
    "action_review_tables": "rivedi queste tabelle complesse",
    # --- training preflight -------------------------------------------------------
    "missing_train": "manca {name}: eseguire prima la build del dataset",
    "unreadable_train": "impossibile leggere {name}: {exc}",
    "min_train": "servono almeno 2 campioni di addestramento",
    "empty_val": "validation vuota: serve almeno un campione indipendente prima dell'addestramento",
    "empty_val_w": "validation vuota: le metriche di generalizzazione non saranno affidabili",
    "no_table_train_w": "nessun campione tabella nel dataset di addestramento: questo addestramento non migliorerà l'estrazione OTSL",
    "dataset_stale_w": "lo snapshot del dataset ({built}, {snapshot} pagine) è più vecchio delle pagine: oggi le pagine idonee sono {eligible} e {changed} sono state approvate o modificate dopo. Ricostruisci il dataset per addestrare sui dati attuali.",
    "dataset_stale": "lo snapshot del dataset ({built}, {snapshot} pagine) è più vecchio delle pagine: oggi le pagine idonee sono {eligible} e {changed} sono state approvate o modificate dopo. Ricostruisci il dataset, oppure conferma di voler addestrare sullo snapshot vecchio.",
    "repo_not_configured": "TABULARIUM_TRAIN_REPO non configurato",
    "repo_invalid": "repo MonkeyOCRv2 non valido: {path}",
    "python_not_found": "python di addestramento non trovato: {path}",
    "conda_not_found": "conda non trovato e TABULARIUM_TRAIN_PYTHON non configurato",
    "ssh_host_missing": "manca l'host SSH della GPU remota",
    "ssh_repo_missing": "manca il percorso del repo di training sulla GPU remota (parsing/train)",
    "ssh_python_missing_w": "nessun Python indicato per la GPU remota: lo script attiverà l'ambiente conda monkeyocrv2-train",
    "train_env_not_ready": "l'ambiente di addestramento sulla GPU non è ancora pronto (installazione in corso: manca il marcatore .train_ready)",
    "train_gpu_not_visible": "la GPU non è visibile sull'host di addestramento (torch.cuda non disponibile): il container non ha il device NVIDIA",
    "train_recipe_unavailable": "il modello {id} non è addestrabile: {reason}",
    "train_recipe_not_ready": "la ricetta {toolchain} di {id} non è ancora eseguibile da Tabularium: {doc}",
    "train_type_unsupported": "questo modello non supporta l'addestramento «{type}» (ammessi: {allowed}): {doc}",
    "toolchain_dir_missing": "{toolchain}: imposta {env} sul checkout ufficiale",
    "toolchain_cli_missing": "{toolchain}: comando {command} non trovato nell'ambiente di addestramento",
    "swift_not_found": "ms-swift non trovato: installa l'ambiente di addestramento o imposta TABULARIUM_TRAIN_PYTHON",
    "monkey_swift_submodule_missing": "il fork ms-swift ufficiale manca in {path}/ms-swift: inizializza il submodule (git submodule update --init --recursive)",
    "vram_unknown_w": "stima VRAM non disponibile per {model}: il controllo si limita alla memoria libera",
    "vram_prealloc_too_small": "PaddleFormers riserva {need} GB (pre_alloc_memory) ma la GPU {index} ne ha {free} liberi: usa la variante low-VRAM ufficiale o una scheda più grande",
    "playground_ocr_unavailable": "nessun motore OCR locale installato (RapidOCR o PaddleOCR)",
    "eval_interrupted": "valutazione interrotta: il backend è stato riavviato, avviala di nuovo",
    "no_gold_pages": "nessuna pagina approvata da usare come verità: approva nello Studio le pagine corrette",
    "no_gpu_w": "nessuna GPU NVIDIA rilevata: l'addestramento richiede CUDA",
    "train_cpu_w": "nessuna GPU NVIDIA rilevata: PP-DocLayoutV3 si addestra sulla CPU, molto più lentamente",
    "train_cpu_apple_e": "PP-DocLayoutV3 non si addestra sulla CPU di un Mac Apple Silicon (i gradienti divergono al primo passo): usa una GPU via SSH o l'addestramento a un clic",
    "gpu_missing": "GPU richieste non disponibili: {list}",
    "gpu_busy": "GPU {index} occupata: liberi {free} GB su {total} GB; arresta vLLM o gli altri processi CUDA",
    "gpu_low_vram_w": "GPU {index}: solo {free} GB liberi; riduci batch/pixel o libera la GPU",
    "vram_too_small": "la configurazione chiede ~{need} GB di VRAM ma la GPU {index} ne ha {free} GB liberi: il termine dominante sono i logit ({logits} GB, vocabolario da {vocab} token). Metti batch_size 1 e max_length {suggest}, e alza grad_accum per non cambiare il batch effettivo",
    "vram_no_length_fits_w": "nemmeno max_length minima entra negli {free} GB liberi della GPU {index}: libera la GPU (vLLM acceso?) o addestra su ritagli invece che su pagine intere",
    "vram_tight_w": "la configurazione chiede ~{need} GB dei {free} GB liberi sulla GPU {index}: ci sta ma senza margine, e la stima non conta la frammentazione",
    "disk_blocking": "spazio disco insufficiente per un addestramento riproducibile: {gb} GB liberi",
    "low_disk": "spazio disco residuo basso: {gb} GB",
    "disk_unknown_w": "impossibile verificare lo spazio disco",
    # --- OCR / prelabel ------------------------------------------------------------
    "image_not_available": "immagine non disponibile",
    "result_needs_source_pixels": "la pagina è stata raddrizzata: un risultato letto sulla scansione originale non le corrisponde",
    # --- authentication & users -----------------------------------------------------
    "auth_required": "autenticazione richiesta",
    "admin_required": "servono privilegi di amministratore",
    "permission_denied": "permessi insufficienti",
    "project_permission_denied": "permessi insufficienti sul progetto",
    "invalid_credentials": "credenziali non valide",
    "registration_closed": "la registrazione è chiusa dall'amministratore",
    "setup_done": "il primo avvio è già stato completato",
    "setup_token_invalid": "token di configurazione mancante o errato: è nel log del server e in <data>/setup-token",
    "username_invalid": "nome utente non valido (3-40 caratteri, lettere, cifre, . _ -)",
    "password_short": "password troppo corta (minimo 8 caratteri)",
    "role_invalid": "ruolo non valido: {role}",
    "username_taken": "nome utente già esistente",
    "email_taken": "email già usata da un altro utente",
    "email_set_by_admin_sso": "con l'accesso SSO l'email la imposta un amministratore",
    "user_not_found": "utente non trovato",
    "last_admin": "non si può eliminare o declassare l'ultimo amministratore",
    "self_password_reset": "usa il cambio password per il tuo account",
    "prefill_confirm": "prefill distruttivo: conferma richiesta",
    "align_has_blocks": "la pagina ha {n} blocchi: l'allineamento cambia le coordinate. Passa ?confirm=true.",
    "transform_has_blocks": "la pagina ha {n} blocchi: accettare la trasformazione cambia le coordinate. Passa ?confirm=true.",
    "block_not_on_page": "blocco {id} non appartiene alla pagina {page}",
    "system_window_unavailable": "finestra di sistema non disponibile: {exc}",
    "workflow_not_object": "'workflow' deve essere un oggetto",
    "runpod_key_required": "API Key di RunPod obbligatoria.",
    "vast_key_missing": "API Key di Vast.ai non configurata: aggiungila in Modelli → Cloud.",
    "vast_key_required": "API Key di Vast.ai obbligatoria.",
    "key_and_pod_required": "API Key e ID Pod obbligatori.",
    "key_and_instance_required": "API Key e ID istanza obbligatori.",
    "ssh_host_port_required": "Host e porta SSH obbligatori.",
    "ssh_host_port_model_required": "Host, porta SSH e modello fine tuned obbligatori.",
    "inference_off_prefill": "L'inferenza del modello (GPU/Cloud) è disattivata. Attivala nelle impostazioni o usa il riempimento OCR/nessuno.",
    "inference_off_ocr": "L'inferenza del modello (GPU/Cloud) è disattivata. Attivala nelle impostazioni o usa l'OCR locale.",
    "finetuned_model_required": "Modello fine tuned obbligatorio.",
    "account_disabled": "account disattivato",
    "wait_session_end": "attendi la fine della sessione prima di riprovare",
    "activate_model_first": "attiva un modello prima di avviare il riconoscimento",
    "auth_disabled": "autenticazione disattivata",
    "backup_not_found": "backup non trovato",
    "folder_unreadable": "cartella non leggibile",
    "folder_not_found": "cartella non trovata",
    "cell_outside_grid": "cella fuori dalla griglia",
    "cell_too_small": "cella troppo piccola",
    "training_config_missing": "configurazione di training mancante",
    "vault_invalid": "credential vault non configurato o non valido",
    "must_change_password": "devi cambiare la password prima di continuare",
    "endpoint_unresolvable": "endpoint non risolvibile",
    "endpoint_invalid_url": "endpoint non valido: usa un URL http(s) senza credenziali",
    "endpoint_private": "endpoint verso rete privata o metadata non consentito",
    "export_invalid": "export non valido",
    "ngram_needs_processor": "generation.no_repeat_ngram_size richiede un logits processor previsto dalla ricetta del modello",
    "remote_needs_https": "gli endpoint remoti devono usare HTTPS",
    "owner_not_member": "il proprietario non può essere membro",
    "max_lt_min_pixels": "image.max_pixels deve essere maggiore o uguale a image.min_pixels",
    "min_pixels_not_exposed": "image.min_pixels non è esposto per questo modello",
    "mlx_unavailable": "impostazioni MLX non disponibili per questo modello",
    "model_settings_invalid": "impostazioni modello non valide",
    "header_not_found": "intestazione non trovata",
    "invite_invalid": "invito non valido o scaduto",
    "local_no_password": "la modalità locale non ha password",
    "local_no_profile": "la modalità locale non ha un profilo",
    "reset_has_blocks": "la pagina ha blocchi annotati: il reset cambia le coordinate. Passa ?confirm=true per eliminarli e ripartire.",
    "member_not_found": "membro non trovato",
    "mlx_repo_invalid": "mlx.repo non è una variante disponibile",
    "update_mode_invalid": "modalità di aggiornamento non valida",
    "recognition_engine_invalid": "motore di riconoscimento non valido",
    "vast_no_offer": "nessuna offerta Vast.ai con questi minimi",
    "vast_offer_not_x86": "questa GPU ({gpu}) è su un host {arch}, non x86_64: le immagini di Tabularium sono solo amd64 e non partirebbero. Scegli un'altra offerta.",
    "vast_offer_mining_gpu": "questa GPU ({gpu}) è una scheda NVIDIA CMP da mining: senza uscite video, con PCIe ridotto e throughput FP16 limitato, non è adatta a training o serving. Scegli un'altra offerta.",
    "vast_offer_not_datacenter": "questa offerta ({gpu}) non è su un host datacenter (Secure Cloud) di Vast.ai, ed è stato chiesto solo datacenter. Scegli un'altra offerta.",
    "vast_no_datacenter_offer": "nessuna offerta Vast.ai datacenter entro ${dph}/h con almeno {vram} GB: alza il budget o disattiva «solo datacenter». Gli host community non vengono usati al loro posto.",
    "vast_container_error": "Vast.ai segnala un errore del container: {detail}",
    "vast_cuda_unavailable": "la GPU noleggiata non risponde a CUDA: {detail}",
    "vast_status_stuck": "l'istanza è ferma nello stato «{status}» da {minutes} min",
    "vast_host_replaced": "l'host Vast.ai (macchina {machine}) non è utilizzabile: {reason}. GPU eliminata; noleggio un'altra offerta (host {attempt} di {total})…",
    "vast_hosts_exhausted": "{total} host Vast.ai di fila non erano utilizzabili (ultimo: {reason}). GPU eliminate; quelle macchine sono escluse per 24 ore. Riprova più tardi o cambia budget/GPU.",
    "vast_no_other_host": "nessun'altra offerta Vast.ai entro ${dph}/h dopo {failed} host falliti: le macchine fallite sono escluse per 24 ore.",
    "header_name_empty": "nome intestazione vuoto",
    "self_demote": "non si può declassare l'ultimo amministratore",
    "self_deactivate": "non si può disattivare il proprio account",
    "self_delete": "non si può eliminare il proprio account",
    "not_found_generic": "not found",
    "mlx_param_unknown": "parametro mlx non riconosciuto",
    "serving_param_unknown": "parametro serving non riconosciuto",
    "current_password_invalid": "password corrente non valida",
    "stop_policy_invalid": "politica di arresto non valida",
    "compute_profile_not_found": "profilo compute non trovato",
    "session_no_retry_pages": "questa sessione non contiene pagine da riprovare",
    "model_own_image_prep": "questo modello usa la propria preparazione immagini: regola le opzioni del workflow ufficiale",
    "restore_confirm": "restore distruttivo: conferma richiesta",
    "row_columns_cardinality": "row_columns: cardinalità dei confini interni non valida",
    "row_columns_rows": "row_columns: deve contenere una riga per ogni riga della griglia",
    "row_columns_order": "row_columns: i confini devono essere crescenti e compresi tra 0 e 1",
    "row_columns_proven_rows": "row_columns_proven: deve contenere una riga per ogni riga della griglia",
    "scan_job_not_found": "scan job non trovato",
    "select_a_page": "seleziona almeno una pagina",
    "dtype_invalid": "serving.dtype non valido",
    "dtype_not_exposed": "serving.dtype non è esposto dal wrapper ufficiale MonkeyOCRv2",
    "recognition_session_not_found": "sessione di riconoscimento non trovata",
    "only_owner_deletes": "solo il proprietario del progetto può eliminarlo",
    "only_owner_shares": "solo il proprietario può gestire l'accesso",
    "only_admin_inference_off": "solo un amministratore può disattivare l'inferenza globale",
    "protected_transition": "transizione di stato protetta: usa la revisione QA o l'endpoint /approve",
    "transfer_ownership_first": "trasferisci prima la proprietà dei progetti dell'utente",
    "too_many_attempts": "troppi tentativi, riprova più tardi",
    "pages_not_in_project": "una o più pagine non appartengono al progetto",
    "session_page_cap": "una sessione può contenere al massimo 10000 pagine",
    "use_approved_profile": "usa il profilo di inferenza approvato dall'amministratore",
    "user_id_mismatch": "user_id incoerente",
    "active_user_not_found": "utente attivo non trovato",
    "workflow_must_validate": "workflow deve essere validato per il modello selezionato",
    "workflow_custom_unavailable": "workflow personalizzato non disponibile per questo modello",
    # --- tassonomia classi ---------------------------------------------------------
    "label_name_invalid": "nome classe non valido: «{name}» (lettera iniziale, poi lettere, cifre, spazio, . _ -, max 40)",
    "label_name_conflict": "«{name}» è una classe di default: non si può ridefinire",
    "label_name_duplicate": "classe «{name}» ripetuta",
    "label_color_invalid": "colore non valido per «{name}»: usa #RGB o #RRGGBB",
    "label_short_invalid": "abbreviazione non valida per «{name}»: 1–6 caratteri",
    "label_kind_invalid": "tipo classe non valido per «{name}»: {kind}",
    "label_prompt_missing": "la classe «{name}» di tipo {kind} richiede un prompt",
    "label_alias_invalid": "sinonimo non valido per «{name}»: «{alias}»",
    "unmapped_native_label": "classi native non mappate: {labels} — ricadute su Text",
    "collection_name_taken": "esiste già una collezione «{name}» in questo progetto",
    "collection_not_found": "collezione non trovata",
    "zip_upload_not_found": "caricamento ZIP non trovato",
    "zip_not_zip": "il file non è un archivio .zip",
    "zip_empty": "l'archivio è vuoto",
    "zip_too_large": "l'archivio supera il limite di {mb} MB",
    "zip_already_imported": "questo archivio è già stato importato",
    "zip_chunk_order": "parte dell'archivio fuori ordine: atteso il byte {expected}",
    "zip_chunk_too_large": "parte dell'archivio troppo grande",
    "zip_incomplete": "l'archivio non è ancora stato caricato del tutto",
    "zip_invalid": "il file non è un archivio ZIP leggibile",
    "zip_too_many_entries": "l'archivio contiene più di {n} elementi: dividilo in archivi più piccoli",
    "zip_too_large_unpacked": "decompresso, l'archivio supera {mb} MB: dividilo in archivi più piccoli",
    "zip_target_ambiguous": "scegli una collezione esistente oppure il nome di una nuova, non entrambi",
    "zip_chunk_interrupted": "connessione interrotta durante il caricamento: la parte va inviata di nuovo",
    "zip_job_not_found": "importazione non trovata",
    "scope_empty": "scegli almeno una collezione, o «Senza collezione»",
    "collection_cover_not_member": "la copertina dev’essere una pagina della collezione",
    "collection_filter_invalid": "filtro collezione non valido: un id oppure «none»",
    "api_token_read_only": "questo token API è di sola lettura",
    "api_token_no_account": "un token API non può gestire l’account: accedi dal browser",
    "api_token_not_found": "token API non trovato",
    "api_token_local": "in modalità locale non servono token API: le richieste passano senza",
    "iiif_collection": "questo indirizzo è una raccolta IIIF, cioè un elenco di volumi: apri un volume e incolla il suo manifesto",
    "iiif_not_manifest": "questo indirizzo non è un manifesto IIIF",
    "iiif_empty": "il manifesto non contiene immagini",
    "iiif_range": "l’intervallo di pagine non è valido: il manifesto ne ha {total}",
    "iiif_too_large": "la risposta di {host} supera il limite di {mb} MB",
    "iiif_http": "{host} ha risposto {status}",
    "iiif_unreachable": "{host} non risponde",
    "iiif_page_failed": "pagina {n}: {reason}",
    "iiif_gave_up": "importazione interrotta: {n} pagine di fila rifiutate. {reason}",
    "iiif_job_not_found": "importazione IIIF non trovata",
    "deposit_incomplete": "il deposito ha bisogno di un titolo e di almeno un autore",
    "deposit_empty": "nessuna tabella da depositare con questa scelta",
    "table_series_gone": "questo gruppo di tabelle non esiste più: le tabelle sono cambiate, ricarica l’elenco",
    "table_series_too_long": "{rows} righe non stanno in un foglio Excel (massimo {max}): esporta in Parquet",
    "collection_pages_not_found": "alcune pagine non appartengono a questo progetto",
    "collection_delete_confirm": "eliminare anche le pagine è irreversibile: passa ?confirm=true",
    "collection_delete_owner": "solo il proprietario del progetto può eliminare le pagine",
    "collection_pages_busy": "un riconoscimento sta ancora lavorando su queste pagine: attendi che finisca",
    "consensus_profile_name": "il nome del profilo deve avere da 1 a 80 caratteri",
    "consensus_model_not_found": "modello non presente in questo confronto",
    "consensus_block_not_found": "blocco non presente nella lettura del modello",
    "saved_model_not_found": "modello salvato non trovato",
    "saved_model_key_missing": "non hai ancora aggiunto la tua chiave API per «{name}»: aggiungila in Riconoscimento › Confronto tra modelli › Modelli salvati",
    "saved_model_key_empty": "la chiave API è vuota o troppo lunga",
    "consensus_profile_exists": "esiste già un profilo con questo nome",
    "profile_adapter_unavailable": "il modello «{name}» non è più disponibile: scegli un altro modello",
    "consensus_profile_not_found": "profilo non trovato",
    "consensus_profile_active": "il profilo attivo non si può eliminare",
    "consensus_decision_invalid": "decisione incompleta: manca l'area, la cella, il modello o il commento",
    "consensus_decision_not_found": "decisione non trovata",
    "consensus_decision_reverted": "questa decisione è già stata annullata",
    "consensus_decision_not_revertible": "questa decisione ha sostituito dei blocchi e non si può annullare dalla cronologia",
    "consensus_decision_changed": "il valore è cambiato dopo questa decisione: annullarla cancellerebbe il lavoro fatto dopo",
    "consensus_run_not_found": "confronto non trovato",
    "consensus_pages_missing": "una o più pagine non appartengono al progetto",
    "consensus_pages_range": "seleziona da 1 a {max} pagine",
    "consensus_models_range": "seleziona da {min} a {max} modelli diversi",
    "consensus_run_active": "il confronto è ancora in corso: attendi che finisca",
    "recognition_stopped": "fermato dopo {n} errori uguali di fila: {error}",
    "consensus_model_stopped": "fermato dopo {n} errori uguali di fila (crediti finiti o chiave non valida?): {error}",
    "consensus_nothing_to_retry": "in questo confronto non c'è niente da riprovare",
    "playground_empty_image": "file immagine vuoto",
    "playground_image_too_large": "immagine troppo grande",
    "playground_invalid_image": "formato immagine non valido o danneggiato",
}

_EN: dict[str, str] = {
    "work_conflict": "The assignment changed. Reload before continuing.",
    "work_manager_only": "Only the owner and administrators can assign work.",
    "work_distinct": "Annotator and reviewer must be different people.",
    "work_member_required": "Choose active people with edit access to the project.",
    "work_annotator_only": "Only the assigned annotator can submit this page for review.",
    "work_reviewer_only": "Only the assigned reviewer can decide on a page submitted by another person.",
    "work_revision_changed": "The page changed. Reload and check the latest version.",
    "work_note_required": "Describe what the annotator needs to correct.",
    "work_not_approved": "Only an approved page can be reopened for correction.",
    "work_reopen_forbidden": "Only the page's reviewer or a project manager can reopen it.",
    "work_use_review": "This page has an assigned review. Use Submit for review or Review in the Studio.",

    "page_not_found": "page not found",
    "project_not_found": "project not found",
    "block_not_found": "block not found",
    "tag_not_found": "tag not found",
    "comment_not_found": "comment not found",
    "comment_empty": "comment cannot be empty",
    "source_not_found": "source file not found",
    "page_not_in_project": "page {id} not in project",
    "page_not_found_in_project": "page not found in project",
    "image_unavailable": "source image not available",
    "no_fields": "no fields to update",
    "invalid_status": "invalid status: {status}",
    "archive_dir_missing": "the source folder does not exist",
    "archive_dir_invalid": "invalid archive_dir",
    "destructive": "destructive operation: pass ?confirm=true to delete the project",
    "no_file_selected": "no file selected",
    "file_unreadable": "{name}: the file cannot be read as an image",
    "tiff_first_page_only": "{name}: a TIFF with several pages, only the first was imported. Upload it from the browser to get them all",
    "file_unsupported_fmt": "{name}: unsupported format",
    "format_unsupported": "unsupported format: internal|coco|html|page|alto",
    "block_no_points": "block without points",
    "block_no_points_valid": "block without valid points",
    "crop_empty": "empty crop",
    "tile_invalid": "invalid tile",
    "tile_out_image": "tile outside the image",
    "vllm_unreachable": "vLLM unreachable ({url}): {exc}",
    "ssh_key_refused": (
        "Instance {host}:{port} refused Tabularium's SSH key. If this is an ssh*.vast.ai "
        "forwarder, try the direct address instead: the Vast.ai console shows it on the "
        "\u201cDirect SSH Connect\u201d line. ({detail})"
    ),
    "ssh_hostkey_mismatch": (
        "The host key of {host}:{port} does not match the pinned one: the instance was "
        "recreated on the same endpoint, or the host changed. ({detail})"
    ),
    "ssh_host_unresolved": "SSH host {host} cannot be resolved: check the address. ({detail})",
    "ssh_unreachable": (
        "No SSH answer from {host}:{port}: the instance may not have started sshd yet, or the "
        "port is unreachable. ({detail})"
    ),
    "ssh_failed": "SSH to {host}:{port} exited with an unrecognized error. ({detail})",
    "ocr_unavailable": (
        "No OCR engine available: install rapidocr-onnxruntime or paddleocr "
        "(or set TABULARIUM_OCR_ENGINE)."
    ),
    "model_unavailable": (
        "Base model unreachable at {url}: start it from the Models page "
        "(“Start as local server”) or use the OCR engine."
    ),
    "playground_needs_layout": (
        "model {model} does not produce a page layout: the playground draws boxes, "
        "so it needs a model that returns them (MonkeyOCRv2, MinerU2.5, Qwen3-VL). "
        "For a whole page use Recognize."
    ),
    "run_not_active": "the session is not running: it cannot be paused or resumed.",
    "pages_in_active_run": (
        "recognition #{run} is already processing these pages: wait for it to "
        "finish, or cancel it, before starting another."
    ),
    "model_host_cpu_no_avx2": (
        "this model cannot run on this server: its official pipeline uses PaddlePaddle 3, "
        "which needs a CPU with AVX2, and this one has none. Choose another model on the "
        "Models page."
    ),
    "model_no_document_mode": "this model does not read whole documents: start the recognition page by page.",
    "model_endpoint_unreachable": (
        "the inference endpoint {url} is not responding: check model and "
        "provider on the Models page before starting a recognition."
    ),
    "ocr_engine_failed": (
        "The OCR engine “{engine}” is installed but fails to start: {exc}. "
        "Install rapidocr-onnxruntime in the environment running the backend, "
        "or force the engine with TABULARIUM_OCR_ENGINE."
    ),
    "deskew_has_blocks": (
        "the page has {n} blocks: deskew changes the coordinates. "
        "Pass ?confirm=true to delete them and start over."
    ),
    "page_not_ready": "page not ready",
    "no_blocks": "no annotated blocks",
    "geometry_missing": "block {id}: missing geometry",
    "not_confirmed": "block {id}: not confirmed",
    "empty_transcription": "block {id}: empty transcription",
    "table_grid_missing": "block {id}: missing table grid",
    "table_grid_invalid": "block {id}: invalid grid ({exc})",
    "gold_review": "gold set: a second independent review is required",
    "review_low_conf": "review {n} low-confidence OCR drafts",
    "confirm_ocr": "confirm or correct the OCR drafts",
    "annotate_structure": "annotate structure and reading order",
    "quality_check": "run the quality check",
    "already_worked": "sample already done",
    "no_pages_rendered": "no page rendered",
    "gold_excluded": "{n} gold pages excluded from train/validation",
    "page_image_unavailable_w": "page {id}: source image not available",
    "crop_failed": "block {id}: crop failed ({exc})",
    "points_missing": "block {id}: missing points, excluded from layout",
    "bbox_invalid": "block {id}: invalid bbox ({exc}), excluded from layout",
    "empty_transcription_skip": "block {id} ({label}): empty transcription, skipped",
    "text_rec_unclear_gap_excluded": "{n} text blocks tagged unclear or gap excluded from text_rec",
    "table_grid_missing_skip": "block {id} (Table): missing grid, skipped",
    "table_error": "block {id} (Table): {exc}",
    "table_band_failed": "block {id} (Table): band generation failed ({exc})",
    "table_band_no_boundaries": "block {id} (Table): bands not generated because verified row boundaries are missing",
    "table_unverified_cells": "block {id} (Table): {n}/{total} unverified draft text cells",
    "train_tables_excluded": "The dataset excluded {n} tables from approved pages. Confirm their cell contents and rebuild the dataset before starting a training run.",
    "table_unverified_skip": "block {id} (Table): {n}/{total} unverified draft cells — table skipped in the approved-only build",
    "formula_empty": "block {id} (Formula): empty content",
    "dataset_would_be_empty": "the selection holds no sample: the existing dataset was left as it was",
    "dataset_empty": "no page with exportable annotations: the dataset is empty",
    "dataset_no_samples": "no sample written: every exported family is empty",
    "inference_failed": "page {id}: inference failed ({exc})",
    "eval_source_missing": "page {id}: source image not found ({path}), left out of the measure",
    "table_error_w": "table block {id}: {exc}",
    "text_error_w": "text block {id}: {exc}",
    "vllm_ping": (
        "vLLM server unreachable at {url}/models — results will be invisible "
        "until the model is served"
    ),
    "no_pages_annotated": "no annotated pages",
    "no_val_pages": "no pages in the val split (increase the dataset size)",
    "otsl_unparsable": "OTSL not parseable",
    "action_add_similar": "add similar examples: layout not detected",
    "action_review_order": "review reading order",
    "action_fix_cer": "fix transcriptions with high CER",
    "action_review_tables": "review these complex tables",
    "missing_train": "missing {name}: build the dataset first",
    "unreadable_train": "cannot read {name}: {exc}",
    "min_train": "at least 2 training samples are required",
    "empty_val": "validation is empty: at least one independent sample is required before training",
    "empty_val_w": "empty validation: generalization metrics will be unreliable",
    "no_table_train_w": "no table samples in training: this training run will not improve OTSL extraction",
    "dataset_stale_w": "the dataset snapshot ({built}, {snapshot} pages) is older than the pages: {eligible} pages are eligible today and {changed} were approved or edited after it. Rebuild the dataset to train on current data.",
    "dataset_stale": "the dataset snapshot ({built}, {snapshot} pages) is older than the pages: {eligible} pages are eligible today and {changed} were approved or edited after it. Rebuild the dataset, or confirm that you want to train on the old snapshot.",
    "repo_not_configured": "TABULARIUM_TRAIN_REPO is not configured",
    "repo_invalid": "invalid MonkeyOCRv2 repo: {path}",
    "python_not_found": "training python not found: {path}",
    "conda_not_found": "conda not found and TABULARIUM_TRAIN_PYTHON is not configured",
    "ssh_host_missing": "the SSH host of the remote GPU is missing",
    "ssh_repo_missing": "the training repo path on the remote GPU is missing (parsing/train)",
    "ssh_python_missing_w": "no Python given for the remote GPU: the script will activate the monkeyocrv2-train conda env",
    "train_env_not_ready": "the training environment on the GPU is not ready yet (installation in progress: .train_ready marker missing)",
    "train_gpu_not_visible": "the GPU is not visible on the training host (torch.cuda unavailable): the container has no NVIDIA device",
    "train_recipe_unavailable": "model {id} cannot be trained: {reason}",
    "train_recipe_not_ready": "the {toolchain} recipe for {id} is not runnable from Tabularium yet: {doc}",
    "train_type_unsupported": "this model does not support «{type}» training (allowed: {allowed}): {doc}",
    "toolchain_dir_missing": "{toolchain}: set {env} to the official checkout",
    "toolchain_cli_missing": "{toolchain}: command {command} not found in the training environment",
    "swift_not_found": "ms-swift not found: install the training environment or set TABULARIUM_TRAIN_PYTHON",
    "monkey_swift_submodule_missing": "the official ms-swift fork is missing at {path}/ms-swift: initialise the submodule (git submodule update --init --recursive)",
    "vram_unknown_w": "no VRAM estimate for {model}: only free memory is checked",
    "vram_prealloc_too_small": "PaddleFormers preallocates {need} GB (pre_alloc_memory) but GPU {index} has {free} free: use the official low-VRAM variant or a larger card",
    "playground_ocr_unavailable": "no local OCR engine installed (RapidOCR or PaddleOCR)",
    "eval_interrupted": "evaluation interrupted: the backend was restarted, start it again",
    "no_gold_pages": "no approved page to use as ground truth: approve the corrected pages in the Studio",
    "no_gpu_w": "no NVIDIA GPU detected: training requires CUDA",
    "train_cpu_w": "no NVIDIA GPU detected: PP-DocLayoutV3 trains on the CPU, much more slowly",
    "train_cpu_apple_e": "PP-DocLayoutV3 does not train on an Apple Silicon Mac's CPU (the gradients diverge at the first step): use a GPU over SSH or one-click training",
    "gpu_missing": "requested GPUs not available: {list}",
    "gpu_busy": "GPU {index} is busy: {free} GB free out of {total} GB; stop vLLM or other CUDA processes",
    "gpu_low_vram_w": "GPU {index}: only {free} GB free; reduce batch/pixels or free the GPU",
    "vram_too_small": "this configuration needs ~{need} GB of VRAM but GPU {index} has {free} GB free: the dominant term is the logits ({logits} GB, {vocab}-token vocabulary). Set batch_size 1 and max_length {suggest}, and raise grad_accum to keep the effective batch",
    "vram_no_length_fits_w": "not even the smallest max_length fits in the {free} GB free on GPU {index}: free the GPU (is vLLM running?) or train on crops instead of full pages",
    "vram_tight_w": "this configuration needs ~{need} GB of the {free} GB free on GPU {index}: it fits but with no margin, and the estimate ignores allocator fragmentation",
    "disk_blocking": "insufficient disk space for a reproducible training run: {gb} GB free",
    "low_disk": "low remaining disk space: {gb} GB",
    "disk_unknown_w": "cannot check the disk space",
    "image_not_available": "image not available",
    "result_needs_source_pixels": "the page has been straightened: a result read on the original scan does not match it",
    "auth_required": "authentication required",
    "admin_required": "administrator privileges required",
    "permission_denied": "insufficient permissions",
    "project_permission_denied": "insufficient permissions on this project",
    "invalid_credentials": "invalid credentials",
    "registration_closed": "registration is closed by the administrator",
    "setup_done": "first-run setup has already been completed",
    "setup_token_invalid": "setup token missing or wrong: it is in the server log and in <data>/setup-token",
    "username_invalid": "invalid username (3-40 characters, letters, digits, . _ -)",
    "password_short": "password too short (minimum 8 characters)",
    "role_invalid": "invalid role: {role}",
    "username_taken": "username already exists",
    "email_taken": "email already used by another user",
    "email_set_by_admin_sso": "with SSO sign-in, an administrator sets the email",
    "user_not_found": "user not found",
    "last_admin": "you cannot delete or demote the last administrator",
    "self_password_reset": "use change password for your own account",
    "prefill_confirm": "destructive page recognition: confirmation required",
    "align_has_blocks": "the page has {n} blocks: alignment changes the coordinates. Pass ?confirm=true.",
    "transform_has_blocks": "the page has {n} blocks: accepting the transform changes the coordinates. Pass ?confirm=true.",
    "block_not_on_page": "block {id} does not belong to page {page}",
    "system_window_unavailable": "system dialog not available: {exc}",
    "workflow_not_object": "'workflow' must be an object",
    "runpod_key_required": "RunPod API key is required.",
    "vast_key_missing": "Vast.ai API key not configured: add it in Models → Cloud.",
    "vast_key_required": "Vast.ai API key is required.",
    "key_and_pod_required": "API key and Pod ID are required.",
    "key_and_instance_required": "API key and instance ID are required.",
    "ssh_host_port_required": "SSH host and port are required.",
    "ssh_host_port_model_required": "SSH host, port and fine-tuned model are required.",
    "inference_off_prefill": "Model inference (GPU/Cloud) is turned off. Turn it on in Settings or use OCR recognition or none.",
    "inference_off_ocr": "Model inference (GPU/Cloud) is turned off. Turn it on in Settings or use local OCR.",
    "finetuned_model_required": "A fine-tuned model is required.",
    "account_disabled": "account disabled",
    "wait_session_end": "wait for the recognition to finish before retrying",
    "activate_model_first": "activate a model before starting recognition",
    "auth_disabled": "authentication is turned off",
    "backup_not_found": "backup not found",
    "folder_unreadable": "folder not readable",
    "folder_not_found": "folder not found",
    "cell_outside_grid": "cell outside the grid",
    "cell_too_small": "cell too small",
    "training_config_missing": "training configuration missing",
    "vault_invalid": "credential vault not configured or invalid",
    "must_change_password": "you must change your password before continuing",
    "endpoint_unresolvable": "endpoint cannot be resolved",
    "endpoint_invalid_url": "invalid endpoint: use an http(s) URL without credentials",
    "endpoint_private": "endpoints on a private network or metadata service are not allowed",
    "export_invalid": "invalid export",
    "ngram_needs_processor": "generation.no_repeat_ngram_size needs a logits processor declared by the model recipe",
    "remote_needs_https": "remote endpoints must use HTTPS",
    "owner_not_member": "the owner cannot be a member",
    "max_lt_min_pixels": "image.max_pixels must be greater than or equal to image.min_pixels",
    "min_pixels_not_exposed": "image.min_pixels is not exposed for this model",
    "mlx_unavailable": "MLX settings are not available for this model",
    "model_settings_invalid": "invalid model settings",
    "header_not_found": "header not found",
    "invite_invalid": "invalid or expired invitation",
    "local_no_password": "local mode has no password",
    "local_no_profile": "local mode has no profile",
    "reset_has_blocks": "the page has annotated blocks: the reset changes the coordinates. Pass ?confirm=true to delete them and start over.",
    "member_not_found": "member not found",
    "mlx_repo_invalid": "mlx.repo is not an available variant",
    "update_mode_invalid": "invalid update mode",
    "recognition_engine_invalid": "invalid recognition engine",
    "vast_no_offer": "no Vast.ai offer meets these minimums",
    "vast_offer_not_x86": "this GPU ({gpu}) is on a {arch} host, not x86_64: Tabularium's images are amd64 only and would not start. Pick another offer.",
    "vast_offer_mining_gpu": "this GPU ({gpu}) is an NVIDIA CMP mining card: no display outputs, a narrowed PCIe link and throttled FP16 throughput make it unfit for training or serving. Pick another offer.",
    "vast_offer_not_datacenter": "this offer ({gpu}) is not on a Vast.ai datacenter (Secure Cloud) host, and datacenter only was requested. Pick another offer.",
    "vast_no_datacenter_offer": "no datacenter Vast.ai offer under ${dph}/h with at least {vram} GB: raise the budget or turn off \"datacenter only\". Community hosts are not used instead.",
    "vast_container_error": "Vast.ai reports a container error: {detail}",
    "vast_cuda_unavailable": "the rented GPU does not answer CUDA: {detail}",
    "vast_status_stuck": "the instance has been stuck in \"{status}\" for {minutes} min",
    "vast_host_replaced": "the Vast.ai host (machine {machine}) is not usable: {reason}. GPU deleted; renting another offer (host {attempt} of {total})…",
    "vast_hosts_exhausted": "{total} Vast.ai hosts in a row were not usable (last: {reason}). GPUs deleted; those machines are excluded for 24 hours. Try again later or change the budget/GPU.",
    "vast_no_other_host": "no other Vast.ai offer under ${dph}/h after {failed} failed hosts: the failed machines are excluded for 24 hours.",
    "header_name_empty": "empty header name",
    "self_demote": "you cannot demote the last administrator",
    "self_deactivate": "you cannot deactivate your own account",
    "self_delete": "you cannot delete your own account",
    "not_found_generic": "not found",
    "mlx_param_unknown": "unknown mlx parameter",
    "serving_param_unknown": "unknown serving parameter",
    "current_password_invalid": "current password is not valid",
    "stop_policy_invalid": "invalid stop policy",
    "compute_profile_not_found": "compute profile not found",
    "session_no_retry_pages": "this recognition has no pages to retry",
    "model_own_image_prep": "this model prepares images itself: adjust the options of the official workflow",
    "restore_confirm": "destructive restore: confirmation required",
    "row_columns_cardinality": "row_columns: invalid number of inner boundaries",
    "row_columns_rows": "row_columns: must contain one entry per grid row",
    "row_columns_order": "row_columns: boundaries must be increasing and between 0 and 1",
    "row_columns_proven_rows": "row_columns_proven: must contain one entry per grid row",
    "scan_job_not_found": "scan job not found",
    "select_a_page": "select at least one page",
    "dtype_invalid": "invalid serving.dtype",
    "dtype_not_exposed": "serving.dtype is not exposed by the official MonkeyOCRv2 wrapper",
    "recognition_session_not_found": "recognition not found",
    "only_owner_deletes": "only the project owner can delete it",
    "only_owner_shares": "only the owner can manage access",
    "only_admin_inference_off": "only an administrator can turn off inference globally",
    "protected_transition": "protected status transition: use QA review or the /approve endpoint",
    "transfer_ownership_first": "transfer the user's projects first",
    "too_many_attempts": "too many attempts, try again later",
    "pages_not_in_project": "one or more pages do not belong to the project",
    "session_page_cap": "a recognition can contain at most 10000 pages",
    "use_approved_profile": "use the inference profile approved by the administrator",
    "user_id_mismatch": "inconsistent user_id",
    "active_user_not_found": "active user not found",
    "workflow_must_validate": "workflow must be validated for the selected model",
    "workflow_custom_unavailable": "custom workflow not available for this model",
    "label_name_invalid": "invalid class name: “{name}” (letter first, then letters, digits, space, . _ -, max 40)",
    "label_name_conflict": "“{name}” is a default class: it cannot be redefined",
    "label_name_duplicate": "duplicate class “{name}”",
    "label_color_invalid": "invalid colour for “{name}”: use #RGB or #RRGGBB",
    "label_short_invalid": "invalid abbreviation for “{name}”: 1–6 characters",
    "label_kind_invalid": "invalid class kind for “{name}”: {kind}",
    "label_prompt_missing": "class “{name}” of kind {kind} requires a prompt",
    "label_alias_invalid": "invalid alias for “{name}”: “{alias}”",
    "unmapped_native_label": "unmapped native classes: {labels} — fell back to Text",
    "collection_name_taken": "a collection named “{name}” already exists in this project",
    "collection_not_found": "collection not found",
    "zip_upload_not_found": "ZIP upload not found",
    "zip_not_zip": "the file is not a .zip archive",
    "zip_empty": "the archive is empty",
    "zip_too_large": "the archive is over the {mb} MB limit",
    "zip_already_imported": "this archive was already imported",
    "zip_chunk_order": "archive part out of order: byte {expected} expected",
    "zip_chunk_too_large": "archive part too large",
    "zip_incomplete": "the archive has not been fully uploaded yet",
    "zip_invalid": "the file is not a readable ZIP archive",
    "zip_too_many_entries": "the archive holds more than {n} entries: split it into smaller archives",
    "zip_too_large_unpacked": "unpacked, the archive is over {mb} MB: split it into smaller archives",
    "zip_target_ambiguous": "choose an existing collection or a new name, not both",
    "zip_chunk_interrupted": "the connection dropped during the upload: the piece must be sent again",
    "zip_job_not_found": "import not found",
    "scope_empty": "choose at least one collection, or “No collection”",
    "collection_cover_not_member": "the cover must be a page of the collection",
    "collection_filter_invalid": "invalid collection filter: an id or “none”",
    "api_token_read_only": "this API token is read-only",
    "api_token_no_account": "an API token cannot manage the account: sign in from the browser",
    "api_token_not_found": "API token not found",
    "api_token_local": "local mode needs no API tokens: requests pass without one",
    "iiif_collection": "this address is a IIIF collection, a list of volumes: open one volume and paste its manifest",
    "iiif_not_manifest": "this address is not a IIIF manifest",
    "iiif_empty": "the manifest has no images",
    "iiif_range": "the page range is not valid: the manifest has {total}",
    "iiif_too_large": "the answer of {host} is over the {mb} MB limit",
    "iiif_http": "{host} answered {status}",
    "iiif_unreachable": "{host} does not answer",
    "iiif_page_failed": "page {n}: {reason}",
    "iiif_gave_up": "import stopped: {n} pages in a row were refused. {reason}",
    "iiif_job_not_found": "IIIF import not found",
    "deposit_incomplete": "a deposit needs a title and at least one author",
    "deposit_empty": "there are no tables to deposit with this choice",
    "table_series_gone": "this group of tables no longer exists: the tables changed, reload the list",
    "table_series_too_long": "{rows} rows do not fit in an Excel sheet ({max} at most): export to Parquet",
    "collection_pages_not_found": "some pages do not belong to this project",
    "collection_delete_confirm": "deleting the pages too cannot be undone: pass ?confirm=true",
    "collection_delete_owner": "only the project owner can delete pages",
    "collection_pages_busy": "a recognition is still working on these pages: wait for it to finish",
    "consensus_profile_name": "the profile name must be 1 to 80 characters",
    "consensus_model_not_found": "this model is not part of the comparison",
    "consensus_block_not_found": "this block is not in the model's reading",
    "saved_model_not_found": "saved model not found",
    "saved_model_key_missing": "you have not added your API key for “{name}” yet: add it under Recognition › Model comparison › Saved models",
    "saved_model_key_empty": "the API key is empty or too long",
    "consensus_profile_exists": "a profile with this name already exists",
    "profile_adapter_unavailable": "the model “{name}” is no longer available: choose another model",
    "consensus_profile_not_found": "profile not found",
    "consensus_profile_active": "the active profile cannot be deleted",
    "consensus_decision_invalid": "incomplete decision: the area, cell, model or comment is missing",
    "consensus_decision_not_found": "decision not found",
    "consensus_decision_reverted": "this decision has already been reverted",
    "consensus_decision_not_revertible": "this decision replaced blocks and cannot be reverted from the history",
    "consensus_decision_changed": "the value changed after this decision: reverting it would discard the later work",
    "consensus_run_not_found": "comparison not found",
    "consensus_pages_missing": "one or more pages are not in the project",
    "consensus_pages_range": "select 1 to {max} pages",
    "consensus_models_range": "select {min} to {max} different models",
    "consensus_run_active": "the comparison is still running: wait for it to finish",
    "recognition_stopped": "stopped after {n} identical errors in a row: {error}",
    "consensus_model_stopped": "stopped after {n} identical errors in a row (out of credits or invalid key?): {error}",
    "consensus_nothing_to_retry": "nothing in this comparison to try again",
    "playground_empty_image": "empty image file",
    "playground_image_too_large": "image is too large",
    "playground_invalid_image": "invalid or corrupted image format",
}

_FR: dict[str, str] = {
    "work_conflict": "L’affectation a changé. Rechargez avant de continuer.",
    "work_manager_only": "Seuls le propriétaire et les administrateurs peuvent affecter le travail.",
    "work_distinct": "L’annotateur et le réviseur doivent être différents.",
    "work_member_required": "Choisissez des personnes actives autorisées à modifier le projet.",
    "work_annotator_only": "Seul l’annotateur affecté peut soumettre cette page.",
    "work_reviewer_only": "Seul le réviseur affecté peut statuer sur une page soumise par une autre personne.",
    "work_revision_changed": "La page a changé. Rechargez et vérifiez la dernière version.",
    "work_note_required": "Indiquez les corrections demandées à l’annotateur.",
    "work_not_approved": "Seule une page approuvée peut être rouverte pour correction.",
    "work_reopen_forbidden": "Seul le réviseur de la page ou un gestionnaire du projet peut la rouvrir.",
    "work_use_review": "Cette page suit une révision affectée. Utilisez Soumettre ou Réviser dans le Studio.",

    "page_not_found": "page introuvable",
    "project_not_found": "projet introuvable",
    "block_not_found": "bloc introuvable",
    "tag_not_found": "balise introuvable",
    "comment_not_found": "commentaire introuvable",
    "comment_empty": "le commentaire ne peut pas être vide",
    "source_not_found": "fichier source introuvable",
    "page_not_in_project": "page {id} absente du projet",
    "page_not_found_in_project": "page introuvable dans le projet",
    "image_unavailable": "image source indisponible",
    "no_fields": "aucun champ à mettre à jour",
    "invalid_status": "statut invalide : {status}",
    "archive_dir_missing": "le dossier source n'existe pas",
    "archive_dir_invalid": "archive_dir invalide",
    "destructive": "opération destructive : passez ?confirm=true pour supprimer le projet",
    "no_file_selected": "aucun fichier sélectionné",
    "file_unreadable": "{name} : le fichier ne peut pas être lu comme image",
    "tiff_first_page_only": "{name} : TIFF de plusieurs pages, seule la première est importée. Importez-le depuis le navigateur pour les avoir toutes",
    "file_unsupported_fmt": "{name} : format non pris en charge",
    "format_unsupported": "format non pris en charge : internal|coco|html|page|alto",
    "block_no_points": "bloc sans points",
    "block_no_points_valid": "bloc sans points valides",
    "crop_empty": "recadrage vide",
    "tile_invalid": "tuile invalide",
    "tile_out_image": "tuile hors de l'image",
    "vllm_unreachable": "vLLM injoignable ({url}) : {exc}",
    "ssh_key_refused": (
        "L'instance {host}:{port} a refusé la clé SSH de Tabularium. S'il s'agit d'un relais "
        "ssh*.vast.ai, essayez l'adresse directe : la console Vast.ai l'affiche sur la ligne "
        "« Direct SSH Connect ». ({detail})"
    ),
    "ssh_hostkey_mismatch": (
        "La clé d'hôte de {host}:{port} ne correspond pas à celle enregistrée : l'instance a été "
        "recréée sur le même point d'accès, ou l'hôte a changé. ({detail})"
    ),
    "ssh_host_unresolved": "Hôte SSH {host} introuvable : vérifiez l'adresse. ({detail})",
    "ssh_unreachable": (
        "Aucune réponse SSH de {host}:{port} : l'instance n'a peut-être pas encore démarré sshd, "
        "ou le port est injoignable. ({detail})"
    ),
    "ssh_failed": "SSH vers {host}:{port} s'est terminé sur une erreur non reconnue. ({detail})",
    "ocr_unavailable": (
        "Aucun moteur OCR disponible : installez rapidocr-onnxruntime ou "
        "paddleocr (ou définissez TABULARIUM_OCR_ENGINE)."
    ),
    "model_unavailable": (
        "Modèle de base injoignable sur {url} : démarrez-le depuis la page Modèles "
        "(« Démarrer comme serveur local ») ou utilisez le moteur OCR."
    ),
    "playground_needs_layout": (
        "le modèle {model} ne produit pas de layout de page : le playground dessine des "
        "cadres, il faut donc un modèle qui les renvoie (MonkeyOCRv2, MinerU2.5, Qwen3-VL). "
        "Pour une page entière, utilisez Reconnaître."
    ),
    "run_not_active": "la session n'est pas en cours : impossible de la mettre en pause ou de la reprendre.",
    "pages_in_active_run": (
        "la reconnaissance n°{run} traite déjà ces pages : attendez qu'elle se "
        "termine, ou annulez-la, avant d'en lancer une autre."
    ),
    "model_host_cpu_no_avx2": (
        "ce modèle ne peut pas fonctionner sur ce serveur : son pipeline officiel utilise "
        "PaddlePaddle 3, qui exige un processeur avec AVX2, et celui-ci n'en a pas. Choisissez "
        "un autre modèle dans la page Modèles."
    ),
    "model_no_document_mode": "ce modèle ne lit pas des documents entiers : lancez la reconnaissance page par page.",
    "model_endpoint_unreachable": (
        "le point d'accès d'inférence {url} ne répond pas : vérifiez le modèle "
        "et le fournisseur dans la page Modèles avant de lancer une reconnaissance."
    ),
    "ocr_engine_failed": (
        "Le moteur OCR « {engine} » est installé mais ne démarre pas : {exc}. "
        "Installez rapidocr-onnxruntime dans l'environnement qui exécute le "
        "backend, ou forcez le moteur avec TABULARIUM_OCR_ENGINE."
    ),
    "deskew_has_blocks": (
        "la page contient {n} blocs : le redressement change les coordonnées. "
        "Passez ?confirm=true pour les supprimer et repartir de zéro."
    ),
    "page_not_ready": "page non prête",
    "no_blocks": "aucun bloc annoté",
    "geometry_missing": "bloc {id} : géométrie manquante",
    "not_confirmed": "bloc {id} : non confirmé",
    "empty_transcription": "bloc {id} : transcription vide",
    "table_grid_missing": "bloc {id} : grille de tableau absente",
    "table_grid_invalid": "bloc {id} : grille invalide ({exc})",
    "gold_review": "gold set : une seconde révision indépendante est obligatoire",
    "review_low_conf": "revoyez {n} brouillons OCR à faible confiance",
    "confirm_ocr": "confirmez ou corrigez les brouillons OCR",
    "annotate_structure": "annotez la structure et l'ordre de lecture",
    "quality_check": "effectuez le contrôle qualité",
    "already_worked": "échantillon déjà traité",
    "no_pages_rendered": "aucune page rendue",
    "gold_excluded": "{n} pages gold exclues de train/validation",
    "page_image_unavailable_w": "page {id} : image source indisponible",
    "crop_failed": "bloc {id} : recadrage impossible ({exc})",
    "points_missing": "bloc {id} : points manquants, exclu du layout",
    "bbox_invalid": "bloc {id} : bbox invalide ({exc}), exclue du layout",
    "empty_transcription_skip": "bloc {id} ({label}) : transcription vide, ignoré",
    "text_rec_unclear_gap_excluded": "{n} blocs de texte marqués « unclear » ou « gap » exclus de text_rec",
    "table_grid_missing_skip": "bloc {id} (Table) : grille absente, ignoré",
    "table_error": "bloc {id} (Table) : {exc}",
    "table_band_failed": "bloc {id} (Table) : échec de génération de la bande ({exc})",
    "table_band_no_boundaries": "bloc {id} (Table) : bandes non générées car les limites de lignes vérifiées sont absentes",
    "table_unverified_cells": "bloc {id} (Table) : {n}/{total} cellules de texte en brouillon non vérifiées",
    "train_tables_excluded": "Le jeu de données a exclu {n} tableaux de pages approuvées. Confirmez le contenu des cellules et reconstruisez le jeu de données avant l’entraînement.",
    "table_unverified_skip": "bloc {id} (Table) : {n}/{total} cellules en brouillon non vérifiées — table exclue de la build « approuvées uniquement »",
    "formula_empty": "bloc {id} (Formule) : contenu vide",
    "dataset_would_be_empty": "la sélection ne contient aucun échantillon : le jeu de données existant est conservé",
    "dataset_empty": "aucune page avec des annotations exportables : le dataset est vide",
    "dataset_no_samples": "aucun échantillon écrit : toutes les familles exportées sont vides",
    "inference_failed": "page {id} : inférence impossible ({exc})",
    "eval_source_missing": "page {id} : image source introuvable ({path}), exclue de la mesure",
    "table_error_w": "tableau bloc {id} : {exc}",
    "text_error_w": "texte bloc {id} : {exc}",
    "vllm_ping": (
        "serveur vLLM injoignable à {url}/models — les résultats resteront "
        "invisibles tant que le modèle n'est pas servi"
    ),
    "no_pages_annotated": "aucune page annotée",
    "no_val_pages": "aucune page dans le split de validation (augmentez la taille du dataset)",
    "otsl_unparsable": "OTSL non analysable",
    "action_add_similar": "ajoutez des exemples similaires : layout non détecté",
    "action_review_order": "revoyez l'ordre de lecture",
    "action_fix_cer": "corrigez les transcriptions à CER élevé",
    "action_review_tables": "revoyez ces tableaux complexes",
    "missing_train": "fichier manquant {name} : construisez d'abord le dataset",
    "unreadable_train": "impossible de lire {name} : {exc}",
    "min_train": "il faut au moins 2 échantillons d'entraînement",
    "empty_val": "validation vide : au moins un échantillon indépendant est requis avant l'entraînement",
    "empty_val_w": "validation vide : les métriques de généralisation ne seront pas fiables",
    "no_table_train_w": "aucun échantillon de tableau dans l'entraînement : cet entraînement n'améliorera pas l'extraction OTSL",
    "dataset_stale_w": "l'instantané du jeu de données ({built}, {snapshot} pages) est plus ancien que les pages : {eligible} pages sont éligibles aujourd'hui et {changed} ont été approuvées ou modifiées depuis. Reconstruisez le jeu de données pour entraîner sur les données actuelles.",
    "dataset_stale": "l'instantané du jeu de données ({built}, {snapshot} pages) est plus ancien que les pages : {eligible} pages sont éligibles aujourd'hui et {changed} ont été approuvées ou modifiées depuis. Reconstruisez le jeu de données, ou confirmez l'entraînement sur l'ancien instantané.",
    "repo_not_configured": "TABULARIUM_TRAIN_REPO n'est pas configuré",
    "repo_invalid": "dépôt MonkeyOCRv2 invalide : {path}",
    "python_not_found": "python d'entraînement introuvable : {path}",
    "conda_not_found": "conda introuvable et TABULARIUM_TRAIN_PYTHON non configuré",
    "ssh_host_missing": "l'hôte SSH du GPU distant manque",
    "ssh_repo_missing": "le chemin du dépôt d'entraînement sur le GPU distant manque (parsing/train)",
    "ssh_python_missing_w": "aucun Python indiqué pour le GPU distant : le script activera l'environnement conda monkeyocrv2-train",
    "train_env_not_ready": "l'environnement d'entraînement sur le GPU n'est pas encore prêt (installation en cours : marqueur .train_ready manquant)",
    "train_gpu_not_visible": "le GPU n'est pas visible sur l'hôte d'entraînement (torch.cuda indisponible) : le conteneur n'a pas de device NVIDIA",
    "train_recipe_unavailable": "le modèle {id} n'est pas entraînable : {reason}",
    "train_recipe_not_ready": "la recette {toolchain} de {id} n'est pas encore exécutable depuis Tabularium : {doc}",
    "train_type_unsupported": "ce modèle ne prend pas en charge l'entraînement « {type} » (autorisés : {allowed}) : {doc}",
    "toolchain_dir_missing": "{toolchain} : définissez {env} sur le checkout officiel",
    "toolchain_cli_missing": "{toolchain} : commande {command} introuvable dans l'environnement d'entraînement",
    "swift_not_found": "ms-swift introuvable : installez l'environnement d'entraînement ou définissez TABULARIUM_TRAIN_PYTHON",
    "monkey_swift_submodule_missing": "le fork officiel ms-swift manque dans {path}/ms-swift : initialisez le submodule (git submodule update --init --recursive)",
    "vram_unknown_w": "estimation VRAM indisponible pour {model} : seule la mémoire libre est contrôlée",
    "vram_prealloc_too_small": "PaddleFormers réserve {need} Go (pre_alloc_memory) mais la GPU {index} n’en a que {free} libres : utilisez la variante low-VRAM officielle ou une carte plus grande",
    "playground_ocr_unavailable": "aucun moteur OCR local installé (RapidOCR ou PaddleOCR)",
    "eval_interrupted": "évaluation interrompue : le backend a redémarré, relancez-la",
    "no_gold_pages": "aucune page approuvée à utiliser comme vérité : approuvez les pages corrigées dans le Studio",
    "no_gpu_w": "aucune GPU NVIDIA détectée : l'entraînement nécessite CUDA",
    "train_cpu_w": "aucune GPU NVIDIA détectée : PP-DocLayoutV3 s'entraîne sur le CPU, beaucoup plus lentement",
    "train_cpu_apple_e": "PP-DocLayoutV3 ne s'entraîne pas sur le CPU d'un Mac Apple Silicon (les gradients divergent dès le premier pas) : utilisez un GPU via SSH ou l'entraînement en un clic",
    "gpu_missing": "GPU demandées indisponibles : {list}",
    "gpu_busy": "GPU {index} occupée : {free} Go libres sur {total} Go ; arrêtez vLLM ou les autres processus CUDA",
    "gpu_low_vram_w": "GPU {index} : seulement {free} Go libres ; réduisez le batch/les pixels ou libérez la GPU",
    "vram_too_small": "cette configuration demande ~{need} Go de VRAM alors que la GPU {index} en a {free} Go libres : le terme dominant est celui des logits ({logits} Go, vocabulaire de {vocab} jetons). Mettez batch_size 1 et max_length {suggest}, et augmentez grad_accum pour garder le lot effectif",
    "vram_no_length_fits_w": "même la plus petite max_length ne tient pas dans les {free} Go libres de la GPU {index} : libérez la GPU (vLLM actif ?) ou entraînez sur des rognages plutôt que des pages entières",
    "vram_tight_w": "cette configuration demande ~{need} Go des {free} Go libres sur la GPU {index} : cela tient mais sans marge, et l'estimation ignore la fragmentation",
    "disk_blocking": "espace disque insuffisant pour un entraînement reproductible : {gb} Go libres",
    "low_disk": "espace disque résiduel faible : {gb} Go",
    "disk_unknown_w": "impossible de vérifier l'espace disque",
    "image_not_available": "image indisponible",
    "result_needs_source_pixels": "la page a été redressée : un résultat lu sur la numérisation d'origine ne lui correspond pas",
    "auth_required": "authentification requise",
    "admin_required": "privilèges d'administrateur requis",
    "permission_denied": "permissions insuffisantes",
    "project_permission_denied": "permissions insuffisantes sur ce projet",
    "invalid_credentials": "identifiants invalides",
    "registration_closed": "l'inscription est fermée par l'administrateur",
    "setup_done": "la configuration initiale a déjà été effectuée",
    "setup_token_invalid": "jeton de configuration manquant ou incorrect : il figure dans le journal du serveur et dans <data>/setup-token",
    "username_invalid": "nom d'utilisateur invalide (3-40 caractères, lettres, chiffres, . _ -)",
    "password_short": "mot de passe trop court (8 caractères minimum)",
    "role_invalid": "rôle invalide : {role}",
    "username_taken": "ce nom d'utilisateur existe déjà",
    "email_taken": "e-mail déjà utilisée par un autre utilisateur",
    "email_set_by_admin_sso": "avec la connexion SSO, c'est un administrateur qui définit l'e-mail",
    "user_not_found": "utilisateur introuvable",
    "last_admin": "vous ne pouvez pas supprimer ou rétrograder le dernier administrateur",
    "self_password_reset": "utilisez le changement de mot de passe pour votre propre compte",
    "prefill_confirm": "reconnaissance de la page destructive : confirmation requise",
    "align_has_blocks": "la page contient {n} blocs : l'alignement change les coordonnées. Passez ?confirm=true.",
    "transform_has_blocks": "la page contient {n} blocs : accepter la transformation change les coordonnées. Passez ?confirm=true.",
    "block_not_on_page": "le bloc {id} n'appartient pas à la page {page}",
    "system_window_unavailable": "fenêtre système non disponible : {exc}",
    "workflow_not_object": "'workflow' doit être un objet",
    "runpod_key_required": "La clé API RunPod est obligatoire.",
    "vast_key_missing": "Clé API Vast.ai non configurée : ajoutez-la dans Modèles → Cloud.",
    "vast_key_required": "La clé API Vast.ai est obligatoire.",
    "key_and_pod_required": "La clé API et l'ID du pod sont obligatoires.",
    "key_and_instance_required": "La clé API et l'ID de l'instance sont obligatoires.",
    "ssh_host_port_required": "L'hôte et le port SSH sont obligatoires.",
    "ssh_host_port_model_required": "L'hôte, le port SSH et le modèle affiné sont obligatoires.",
    "inference_off_prefill": "L'inférence du modèle (GPU/Cloud) est désactivée. Activez-la dans les paramètres ou utilisez la reconnaissance OCR ou aucune.",
    "inference_off_ocr": "L'inférence du modèle (GPU/Cloud) est désactivée. Activez-la dans les paramètres ou utilisez l'OCR local.",
    "finetuned_model_required": "Un modèle affiné est obligatoire.",
    "account_disabled": "compte désactivé",
    "wait_session_end": "attendez la fin de la reconnaissance avant de réessayer",
    "activate_model_first": "activez un modèle avant de lancer la reconnaissance",
    "auth_disabled": "l'authentification est désactivée",
    "backup_not_found": "sauvegarde introuvable",
    "folder_unreadable": "dossier illisible",
    "folder_not_found": "dossier introuvable",
    "cell_outside_grid": "cellule hors de la grille",
    "cell_too_small": "cellule trop petite",
    "training_config_missing": "configuration d'entraînement manquante",
    "vault_invalid": "coffre d'identifiants non configuré ou invalide",
    "must_change_password": "vous devez changer votre mot de passe avant de continuer",
    "endpoint_unresolvable": "point de terminaison introuvable",
    "endpoint_invalid_url": "point de terminaison invalide : utilisez une URL http(s) sans identifiants",
    "endpoint_private": "les points de terminaison vers un réseau privé ou un service de métadonnées ne sont pas autorisés",
    "export_invalid": "export invalide",
    "ngram_needs_processor": "generation.no_repeat_ngram_size nécessite un logits processor prévu par la recette du modèle",
    "remote_needs_https": "les points de terminaison distants doivent utiliser HTTPS",
    "owner_not_member": "le propriétaire ne peut pas être membre",
    "max_lt_min_pixels": "image.max_pixels doit être supérieur ou égal à image.min_pixels",
    "min_pixels_not_exposed": "image.min_pixels n'est pas exposé pour ce modèle",
    "mlx_unavailable": "paramètres MLX non disponibles pour ce modèle",
    "model_settings_invalid": "paramètres du modèle invalides",
    "header_not_found": "en-tête introuvable",
    "invite_invalid": "invitation invalide ou expirée",
    "local_no_password": "le mode local n'a pas de mot de passe",
    "local_no_profile": "le mode local n'a pas de profil",
    "reset_has_blocks": "la page contient des blocs annotés : la réinitialisation change les coordonnées. Passez ?confirm=true pour les supprimer et repartir de zéro.",
    "member_not_found": "membre introuvable",
    "mlx_repo_invalid": "mlx.repo n'est pas une variante disponible",
    "update_mode_invalid": "mode de mise à jour invalide",
    "recognition_engine_invalid": "moteur de reconnaissance invalide",
    "vast_no_offer": "aucune offre Vast.ai ne respecte ces minimums",
    "vast_offer_not_x86": "ce GPU ({gpu}) est sur un hôte {arch}, pas x86_64 : les images de Tabularium sont uniquement amd64 et ne démarreraient pas. Choisissez une autre offre.",
    "vast_offer_mining_gpu": "ce GPU ({gpu}) est une carte de minage NVIDIA CMP : sans sorties vidéo, avec un PCIe réduit et un débit FP16 bridé, il ne convient ni à l'entraînement ni au service. Choisissez une autre offre.",
    "vast_offer_not_datacenter": "cette offre ({gpu}) n'est pas sur un hôte datacenter (Secure Cloud) de Vast.ai, alors que seul le datacenter a été demandé. Choisissez une autre offre.",
    "vast_no_datacenter_offer": "aucune offre Vast.ai datacenter sous {dph} $/h avec au moins {vram} Go : augmentez le budget ou désactivez « datacenter uniquement ». Les hôtes community ne sont pas utilisés à la place.",
    "vast_container_error": "Vast.ai signale une erreur du conteneur : {detail}",
    "vast_cuda_unavailable": "le GPU loué ne répond pas à CUDA : {detail}",
    "vast_status_stuck": "l'instance est bloquée dans l'état « {status} » depuis {minutes} min",
    "vast_host_replaced": "l'hôte Vast.ai (machine {machine}) n'est pas utilisable : {reason}. GPU supprimé ; je loue une autre offre (hôte {attempt} sur {total})…",
    "vast_hosts_exhausted": "{total} hôtes Vast.ai d'affilée n'étaient pas utilisables (dernier : {reason}). GPU supprimés ; ces machines sont exclues pendant 24 heures. Réessayez plus tard ou changez le budget/GPU.",
    "vast_no_other_host": "aucune autre offre Vast.ai sous {dph} $/h après {failed} hôtes en échec : les machines en échec sont exclues pendant 24 heures.",
    "header_name_empty": "nom d'en-tête vide",
    "self_demote": "vous ne pouvez pas rétrograder le dernier administrateur",
    "self_deactivate": "vous ne pouvez pas désactiver votre propre compte",
    "self_delete": "vous ne pouvez pas supprimer votre propre compte",
    "not_found_generic": "introuvable",
    "mlx_param_unknown": "paramètre mlx inconnu",
    "serving_param_unknown": "paramètre de serving inconnu",
    "current_password_invalid": "mot de passe actuel invalide",
    "stop_policy_invalid": "politique d'arrêt invalide",
    "compute_profile_not_found": "profil de calcul introuvable",
    "session_no_retry_pages": "cette reconnaissance ne contient aucune page à réessayer",
    "model_own_image_prep": "ce modèle prépare lui-même les images : réglez les options du workflow officiel",
    "restore_confirm": "restauration destructive : confirmation requise",
    "row_columns_cardinality": "row_columns : nombre de limites internes invalide",
    "row_columns_rows": "row_columns : doit contenir une entrée par ligne de la grille",
    "row_columns_order": "row_columns : les limites doivent être croissantes et comprises entre 0 et 1",
    "row_columns_proven_rows": "row_columns_proven : doit contenir une entrée par ligne de la grille",
    "scan_job_not_found": "tâche d'analyse introuvable",
    "select_a_page": "sélectionnez au moins une page",
    "dtype_invalid": "serving.dtype invalide",
    "dtype_not_exposed": "serving.dtype n'est pas exposé par le wrapper officiel MonkeyOCRv2",
    "recognition_session_not_found": "reconnaissance introuvable",
    "only_owner_deletes": "seul le propriétaire du projet peut le supprimer",
    "only_owner_shares": "seul le propriétaire peut gérer l'accès",
    "only_admin_inference_off": "seul un administrateur peut désactiver l'inférence globale",
    "protected_transition": "transition d'état protégée : utilisez la révision QA ou le point de terminaison /approve",
    "transfer_ownership_first": "transférez d'abord la propriété des projets de l'utilisateur",
    "too_many_attempts": "trop de tentatives, réessayez plus tard",
    "pages_not_in_project": "une ou plusieurs pages n'appartiennent pas au projet",
    "session_page_cap": "une reconnaissance peut contenir au maximum 10000 pages",
    "use_approved_profile": "utilisez le profil d'inférence approuvé par l'administrateur",
    "user_id_mismatch": "user_id incohérent",
    "active_user_not_found": "utilisateur actif introuvable",
    "workflow_must_validate": "le workflow doit être validé pour le modèle sélectionné",
    "workflow_custom_unavailable": "workflow personnalisé non disponible pour ce modèle",
    "label_name_invalid": "nom de classe invalide : « {name} » (lettre au début, puis lettres, chiffres, espace, . _ -, max 40)",
    "label_name_conflict": "« {name} » est une classe par défaut : elle ne peut pas être redéfinie",
    "label_name_duplicate": "classe « {name} » répétée",
    "label_color_invalid": "couleur invalide pour « {name} » : utilisez #RGB ou #RRGGBB",
    "label_short_invalid": "abréviation invalide pour « {name} » : 1–6 caractères",
    "label_kind_invalid": "type de classe invalide pour « {name} » : {kind}",
    "label_prompt_missing": "la classe « {name} » de type {kind} exige un prompt",
    "label_alias_invalid": "synonyme invalide pour « {name} » : « {alias} »",
    "unmapped_native_label": "classes natives non mappées : {labels} — repli sur Text",
    "collection_name_taken": "une collection « {name} » existe déjà dans ce projet",
    "collection_not_found": "collection introuvable",
    "zip_upload_not_found": "téléversement ZIP introuvable",
    "zip_not_zip": "le fichier n’est pas une archive .zip",
    "zip_empty": "l’archive est vide",
    "zip_too_large": "l’archive dépasse la limite de {mb} Mo",
    "zip_already_imported": "cette archive a déjà été importée",
    "zip_chunk_order": "partie de l’archive dans le désordre : octet {expected} attendu",
    "zip_chunk_too_large": "partie de l’archive trop grande",
    "zip_incomplete": "l’archive n’a pas encore été entièrement téléversée",
    "zip_invalid": "le fichier n’est pas une archive ZIP lisible",
    "zip_too_many_entries": "l’archive contient plus de {n} éléments : divisez-la en archives plus petites",
    "zip_too_large_unpacked": "décompressée, l’archive dépasse {mb} Mo : divisez-la en archives plus petites",
    "zip_target_ambiguous": "choisissez une collection existante ou un nouveau nom, pas les deux",
    "zip_chunk_interrupted": "connexion interrompue pendant le téléversement : la partie doit être renvoyée",
    "zip_job_not_found": "importation introuvable",
    "scope_empty": "choisissez au moins une collection, ou « Sans collection »",
    "collection_cover_not_member": "la couverture doit être une page de la collection",
    "collection_filter_invalid": "filtre de collection invalide : un id ou « none »",
    "api_token_read_only": "ce jeton d’API est en lecture seule",
    "api_token_no_account": "un jeton d’API ne peut pas gérer le compte : connectez-vous depuis le navigateur",
    "api_token_not_found": "jeton d’API introuvable",
    "api_token_local": "le mode local n’a pas besoin de jetons d’API : les requêtes passent sans",
    "iiif_collection": "cette adresse est une collection IIIF, c’est-à-dire une liste de volumes : ouvrez un volume et collez son manifeste",
    "iiif_not_manifest": "cette adresse n’est pas un manifeste IIIF",
    "iiif_empty": "le manifeste ne contient aucune image",
    "iiif_range": "l’intervalle de pages n’est pas valide : le manifeste en compte {total}",
    "iiif_too_large": "la réponse de {host} dépasse la limite de {mb} Mo",
    "iiif_http": "{host} a répondu {status}",
    "iiif_unreachable": "{host} ne répond pas",
    "iiif_page_failed": "page {n} : {reason}",
    "iiif_gave_up": "importation interrompue : {n} pages de suite refusées. {reason}",
    "iiif_job_not_found": "importation IIIF introuvable",
    "deposit_incomplete": "un dépôt demande un titre et au moins un auteur",
    "deposit_empty": "aucun tableau à déposer avec ce choix",
    "table_series_gone": "ce groupe de tableaux n’existe plus : les tableaux ont changé, rechargez la liste",
    "table_series_too_long": "{rows} lignes ne tiennent pas dans une feuille Excel ({max} au maximum) : exportez en Parquet",
    "collection_pages_not_found": "certaines pages n’appartiennent pas à ce projet",
    "collection_delete_confirm": "supprimer aussi les pages est irréversible : passez ?confirm=true",
    "collection_delete_owner": "seul le propriétaire du projet peut supprimer des pages",
    "collection_pages_busy": "une reconnaissance traite encore ces pages : attendez qu’elle se termine",
    "consensus_profile_name": "le nom du profil doit compter de 1 à 80 caractères",
    "consensus_model_not_found": "ce modèle ne fait pas partie de la comparaison",
    "consensus_block_not_found": "ce bloc ne figure pas dans la lecture du modèle",
    "saved_model_not_found": "modèle enregistré introuvable",
    "saved_model_key_missing": "vous n’avez pas encore ajouté votre clé API pour « {name} » : ajoutez-la dans Reconnaissance › Comparaison de modèles › Modèles enregistrés",
    "saved_model_key_empty": "la clé API est vide ou trop longue",
    "consensus_profile_exists": "un profil portant ce nom existe déjà",
    "profile_adapter_unavailable": "le modèle « {name} » n’est plus disponible : choisissez un autre modèle",
    "consensus_profile_not_found": "profil introuvable",
    "consensus_profile_active": "le profil actif ne peut pas être supprimé",
    "consensus_decision_invalid": "décision incomplète : il manque la zone, la cellule, le modèle ou le commentaire",
    "consensus_decision_not_found": "décision introuvable",
    "consensus_decision_reverted": "cette décision a déjà été annulée",
    "consensus_decision_not_revertible": "cette décision a remplacé des blocs et ne peut pas être annulée depuis l'historique",
    "consensus_decision_changed": "la valeur a changé après cette décision : l'annuler effacerait le travail fait ensuite",
    "consensus_run_not_found": "comparaison introuvable",
    "consensus_pages_missing": "une ou plusieurs pages n’appartiennent pas au projet",
    "consensus_pages_range": "sélectionnez de 1 à {max} pages",
    "consensus_models_range": "sélectionnez de {min} à {max} modèles différents",
    "consensus_run_active": "la comparaison est encore en cours : attendez qu’elle se termine",
    "recognition_stopped": "arrêté après {n} erreurs identiques d’affilée : {error}",
    "consensus_model_stopped": "arrêté après {n} erreurs identiques d’affilée (crédits épuisés ou clé invalide ?) : {error}",
    "consensus_nothing_to_retry": "rien à relancer dans cette comparaison",
    "playground_empty_image": "fichier image vide",
    "playground_image_too_large": "image trop volumineuse",
    "playground_invalid_image": "format d’image invalide ou endommagé",
}

CATALOG: dict[str, dict[str, str]] = {"it": _IT, "en": _EN, "fr": _FR}


def parse_lang(header: str | None) -> str:
    """`it|en|fr` from an Accept-Language header; English when none is supported."""
    if not header:
        return DEFAULT
    for part in header.split(","):
        code = part.strip().split(";")[0].strip().lower()
        base = code.split("-")[0]
        if base in SUPPORTED:
            return base
    return DEFAULT


def msg(key: str, lang: str | None = None, **kwargs: Any) -> str:
    """The localised message, `{name}` placeholders filled. No language: English."""
    lang = lang if lang in SUPPORTED else DEFAULT
    template = CATALOG[lang].get(key) or CATALOG[DEFAULT].get(key) or _IT.get(key) or key
    if not kwargs:
        return template
    try:
        return template.format(**kwargs)
    except (KeyError, IndexError, ValueError):
        return template


# --- reverse adapter for HTTP details and stored messages --------------------------
# Given a text rendered from a catalog template (Italian, the language of the details in
# the code, or English, what a job without a request stores), recognise the code and
# render it in the reader's language. Used by the handler in main.py and by the views
# that show stored run errors.
def _template_pattern(template: str) -> re.Pattern[str] | None:
    try:
        parts = re.split(r"\{(\w+)\}", template)
    except re.error:
        return None
    if len(parts) == 1:
        return re.compile(re.escape(parts[0]) + "$")
    pattern = ""
    groups: list[str] = []
    for i, part in enumerate(parts):
        if i % 2 == 0:  # literal text
            pattern += re.escape(part)
        else:  # group name
            groups.append(part)
            pattern += rf"(?P<{part}>.+?)"
    if not "".join(parts[0::2]).strip():
        return None  # a bare placeholder would match any text
    try:
        return re.compile(pattern + "$")
    except re.error:
        return None


_COMPILED: list[tuple[str, str, re.Pattern[str]]] = [
    (source, code, pat)
    for source in (SOURCE, DEFAULT)
    for code, template in CATALOG[source].items()
    if (pat := _template_pattern(template)) is not None
]


def localize_detail(detail: str, lang: str | None = None) -> str:
    """Render a catalog text (Italian or English) in `lang`; English when none."""
    lang = lang if lang in SUPPORTED else DEFAULT
    for source, code, pattern in _COMPILED:
        match = pattern.match(detail)
        if match:
            if source == lang:
                return detail
            return msg(code, lang, **match.groupdict())
    return detail
