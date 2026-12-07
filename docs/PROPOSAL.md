# `quail-ea` — Design Proposal

**Status:** Draft for review (Rev 2 — LanceDB storage architecture)  
**Repository:** `ai-evals-course/error-analysis-plugin-quail`  
**Stack:** Quail (`quail-engine` / `quail-server`) · LanceDB (open Lance format, local disk or S3/R2) · Apache DataFusion · FastAPI (Python 3.12) · React / TypeScript (trace-native SPA) · Claude Code Plugin (MCP + skills + slash commands)

---

## 1. Executive Summary & Opinionated Stance

`quail-ea` is a production error-analysis workbench for LLM and agent traces, powered end-to-end by [Quail](https://github.com/fsdatalab/quail) for batch AI-SQL inference and [LanceDB](https://lancedb.com) for Arrow-native storage, indexing, and versioning. It ships as two tightly coupled surfaces backed by one shared API:

1. **A Claude Code plugin** (`.claude-plugin/plugin.json` + MCP server + skills + slash commands + optional session-end capture hook) so developers can load dumped traces, iterate on failure modes, run calibrated Quail SQL judges, and inspect error breakdowns directly from Claude Code.
2. **A trace-native web UI** that borrows [Datasette](https://datasette.io)'s best ergonomics — every view has a stable URL with `.json`/`.csv` siblings, instant multi-faceting, auto-charts, SQL explorer, and an agent side panel — without reusing Datasette's flat-table UI. Traces are nested trees of turns, reasoning blocks, tool calls, and subagents, and must be read and annotated as conversations.

### Five Non-Negotiable Design Decisions

1. **All batch LLM work runs through Quail.** Open coding (`AI.MAP`), axial clustering (`AI.MAP` + `AI.CLASSIFY`), category propagation (fused `AI.IF` / hierarchical `AI.CLASSIFY`), evidence extraction (`AI.EXTRACT_SPAN`), and judge calibration all compile to Quail SQL executed on `quail-server`. No per-row Python/vLLM/OpenAI HTTP loops.
2. **One Arrow-native storage engine: pure LanceDB (no Postgres, no duplicate Parquet cache).** Quail is an Apache DataFusion + Arrow engine; Lance is an Arrow-native columnar format with a native DataFusion `TableProvider`, O(1) random access (`take`), bitmap/BTree scalar indexes (for instant Datasette facets), Tantivy BM25 full-text search, optional vector search, Git-style dataset branching, and an open LSM-tree (`MemWAL`) upgrade path via LanceDB Realtime Engine if continuous multi-writer trace ingestion is ever needed. Storing everything in Lance eliminates the Postgres-to-Parquet sync layer and gives `quail-ea` **one SQL dialect (DataFusion / Snowflake)** across both CPU and GPU queries, with zero database servers to provision locally.
3. **Work *with* Quail's document-first KV architecture, not against it.** Quail places `{0}` (the document) at the start of every prompt and moves instruction text *after* `{0}` so multiple AI operators in one query share a document's KV cache. That means pasting long few-shot transcripts into `AI.MAP` hurts throughput. `quail-ea` compiles human notes into compact rubrics + terse `(excerpt -> code)` exemplars, fuses `AI.CLASSIFY` + `CASE WHEN ... THEN AI.MAP` in a single query for incremental re-runs, and proposes an upstream `quail-server` persistent document-KV cache so repeated analyst iterations skip document prefill entirely.
4. **Separate outcome-aware views from leak-free behavior views.** Following `fsdatalab/quail-examples/autofa-failure-tagging`, `quail-ea` exposes two bounded views per dataset: `failed_traces` (includes grader/outcome metadata for open coding and hypothesis induction) and `behavior_traces` (strips reward/pass-fail columns for leak-free category propagation and lift/precision validation).
5. **Local-first ergonomics, seamless object-storage cloud.** Because Quail requires a supported CUDA GPU (`h100-sxm`, `b200`, `rtx-pro-6000-blackwell-server`, or `l40s`), `quail-ea` cleanly separates the **CPU control plane** (local CLI or hosted server + embedded LanceDB over local disk or S3/R2) from the **GPU execution plane** (Modal-hosted `quail-server` slots or a self-hosted GPU box via Arrow Flight gRPC). Every CPU feature (file import, trace reading, annotation, faceting, FTS, DataFusion SQL, `query.explain()` cost previews) works locally with zero GPU cost and zero external DB.

---

## 2. Architecture

### 2.1 High-Level Components & Data Flow

```mermaid
flowchart LR
    subgraph Sources["Dumped Trace Files (Batch Import)"]
        CC["Claude Code Logs<br/>(~/.claude/projects/*.jsonl)"]
        OTLP["OTLP / OpenTelemetry JSON"]
        LF["Langfuse / Braintrust Exports"]
        JSONL["Generic JSONL"]
    end

    subgraph Clients["User & Agent Surfaces"]
        Plugin["Claude Code Plugin<br/>(Skills · /ea:* · MCP · Hook)"]
        WebUI["Trace-Native Web UI<br/>(React + TS + SSE)"]
        Scripts["Scripts / Agents<br/>(.json / .csv / .parquet URLs)"]
    end

    subgraph ControlPlane["quail-ea Control Plane (FastAPI, Python 3.12, CPU)"]
        Import["Batch File Importer<br/>(Parsers + Digest Builder -> Arrow)"]
        API["Datasette-Style URL API<br/>(HTML · JSON · CSV · SSE)"]
        MCP["MCP Server<br/>(stdio or Streamable HTTP)"]
        Loop["EA Loop Orchestrator<br/>(Prompt Compiler · Diffing · Calibration)"]
        SQLRouter["Unified DataFusion SQL Router<br/>(CPU DataFusion vs Quail AI-SQL)"]
    end

    subgraph Storage["Storage Layer (Pure LanceDB)"]
        Lance[("LanceDB Tables (Open Lance Format)<br/>Local Disk (~/.quail-ea/) or S3 / R2<br/>• Arrow-native columnar + O(1) random access<br/>• Bitmap/BTree scalar indexes + Tantivy FTS<br/>• Git-style versions & zero-copy branches<br/>• Optional MemWAL LSM-tree (Realtime Engine)")]
    end

    subgraph GPUPlane["Quail GPU Execution Plane"]
        QS["quail-server Pool<br/>(Arrow Flight gRPC · H100/B200/L40S)"]
        Modal["Modal Autoscaled Slots<br/>(or Self-Hosted GPU Host)"]
        QS --- Modal
    end

    Sources --> Import
    Plugin <--> MCP
    WebUI <--> API
    Scripts <--> API
    MCP --> API
    Import -->|Arrow RecordBatches| Lance
    API <--> Lance
    API <--> Loop
    API <--> SQLRouter
    SQLRouter -->|Plain SQL (0 GPU)| Lance
    SQLRouter -->|AI.* SQL (Arrow / Lance URI)| QS
    Loop -->|1. Read exemplars| Lance
    Loop -->|2. Register Arrow / Lance & submit SQL| QS
    QS -->|3. Arrow RecordBatches via execute_stream| Loop
    Loop -->|4. table.add(batch) + SSE push| Lance
    Loop -.->|SSE events| WebUI
```

### 2.2 Iterative Error-Analysis Loop (Data & Streaming Flow)

```mermaid
sequenceDiagram
    actor Analyst as Analyst (Web UI / Claude Code)
    participant API as Control Plane (FastAPI + DataFusion)
    participant Lance as LanceDB (Local / S3)
    participant QS as quail-server (GPU)

    Analyst->>API: 1. Save free-text note on trace/span
    API->>Lance: annotations.add(row) (is_exemplar=true)
    API->>API: Compile compact AI.MAP prompt + SQL<br/>(prompt_version vN)
    API->>Lance: prompt_versions.add(vN); runs.add(status=queued)
    API-->>Analyst: SSE: prompt_updated (vN + explain cost preview)

    Note over API,QS: Debounce (2.5s) cancels any superseded in-flight run
    API->>QS: run.cancel() on vN-1 (if running)
    API->>QS: session.sql(compiled_sql).submit(query_id=run_id)
    API->>QS: query.execute_stream(batch_rows=64)

    loop As each Arrow RecordBatch completes on GPU
        QS-->>API: Arrow RecordBatch (trace_id, raw_code, explanation, evidence)
        API->>Lance: codes.add(batch) (native Arrow append)
        Note over API: Live progress counters stay in memory (no tiny disk writes)
        API-->>Analyst: SSE: code_batch (live codes stream into side panel)
    end

    QS-->>API: Final report (wall_s, fresh_tokens, cached_tokens, usd)
    API->>Lance: runs.merge_insert(status='succeeded', metrics_json=...)
    API-->>Analyst: SSE: run_completed

    Analyst->>API: 2. Click "Cluster into Categories" (Axial Coding)
    API->>QS: Deduplicated codes -> AI.MAP (propose categories) + AI.CLASSIFY
    QS-->>API: Candidate categories + code-to-category map
    API->>Lance: categories.add(...) & code_category_map.merge_insert(...)
    API-->>Analyst: Axial-Coding Board populated

    Analyst->>API: 3. Merge/rename categories -> "Propagate to All Traces"
    API->>QS: Single fused multi-AI.IF (or 2-stage AI.CLASSIFY) over behavior_traces
    QS-->>API: Streamed trace_categories + evidence spans (Arrow batches)
    API->>Lance: trace_categories.merge_insert(batches) + refresh bitmap index
```

### 2.3 Where Quail Runs (Modal Managed Slots & Remote Self-Hosted GPU Box)

Quail (`quail-engine`) requires Python 3.12 and a supported CUDA GPU (`h100-sxm`, `b200`, `rtx-pro-6000-blackwell-server`, or `l40s`). It cannot execute models on a laptop CPU. `quail-ea` isolates all GPU communication behind a single `QuailExecutor` interface speaking Arrow Flight gRPC (`quail.Session(endpoint=...)`), supporting two first-class deployment modes with **`qwen4-35b-a3b-fp8`** as the default model:

| Mode | Topology | Default Model | Best For |
| --- | --- | --- | --- |
| **1. Modal Managed Slots (Recommended Default)** | CPU control plane connects to a pool of Modal-hosted `quail-server` containers (1 GPU per slot, scale-to-zero after 15 min idle, shared `quail-hf-cache` and `quail-kernel-cache` volumes — exact pattern proven in `fsdatalab/quail-playground`). When LanceDB is on S3/R2, Modal slots read the Lance URI directly (zero upload from laptop). | `qwen4-35b-a3b-fp8` on `h100-sxm` (or `b200`) | Zero-ops teams, hosted SaaS, individual Claude Code users with a Modal account. |
| **2. Remote Self-Hosted GPU Box** | User runs `quail-server --model qwen4-35b-a3b-fp8 --device h100-sxm --listen 127.0.0.1:50051` on a lab server, Slurm node, cloud GPU VM, or Linux GPU workstation; control plane connects over Tailscale, WireGuard, SSH tunnel (or `127.0.0.1:50051` when co-located) with `QUAIL_SERVER_TOKEN`. | `qwen4-35b-a3b-fp8` (`h100-sxm` / `b200` / `rtx-pro-6000-blackwell-server`) or `qwen3-32b-fp8` (`l40s`) | Academic labs (CMU/FSDL), enterprises with on-prem GPUs, strict data residency. |

**Key operational constraints from Quail Server:**
- **One query per slot at a time:** `quail-server` queues concurrent queries FIFO on a single worker. To keep interactive UI responsive (an ad-hoc SQL query shouldn't block behind a 20,000-trace open-coding sweep), Modal/multi-GPU deployments partition into **Interactive slots** (short queries, pilot samples, axial clustering) and **Background slots** (full-corpus open coding and label propagation).
- **Direct Lance / Arrow transfer:** When LanceDB lives on local disk and `quail-server` is remote, `QuailExecutor` uploads only the projected Arrow columns (`trace_id`, filterable facets, `behavior_text`/`outcome_text`) once per `(dataset_id, lance_version)` over Arrow Flight and caches registration on the slot. When LanceDB lives on S3/R2 (or on the same host), `quail-server` reads the Lance table directly via `TableProvider` with zero duplicate upload.
- **CPU-only dry runs (`query.explain()`):** Always run `query.explain()` before dispatching GPU work for expensive runs so the UI and Claude Code show estimated rows, token count, GPU wall seconds, and USD cost before burning compute.
- **Transport security:** `quail-server` speaks plaintext gRPC with `QUAIL_SERVER_TOKEN` bearer auth. `QUAIL_SERVER_TOKEN` lives strictly on the control-plane server (never sent to browsers or Claude Code clients); remote non-Modal hops must traverse TLS/Tailscale/SSH tunnel.

### 2.4 Prompt Compilation, Incremental Re-Runs, and Prefix Caching

A core product requirement is that adding a new human note updates the `AI.MAP` prompt and triggers an incremental re-run with fast reuse. Grounding this in Quail's actual engine reveals a key nuance:

> **Quail engine reality check:** Quail places `{0}` (the document/trace text) at the **beginning** of every prompt and moves instruction text **after** `{0}`. Inside one query, multiple AI functions on the same column share the document's KV cache (KV rewind). However, across rows in a single `AI.MAP`, the instruction suffix is evaluated *after* each unique document — so pasting 10 verbose few-shot transcripts into the instruction multiplies fresh tokens per row. Furthermore, `quail-server` currently drops KV between separate queries.

`quail-ea` handles this with a **two-layer incremental strategy**:

#### Layer A — Works on Quail Today (Day-1 Implementation)
1. **Distilled Few-Shot Prompt Compiler:** Rather than pasting raw multi-turn traces as few-shot examples, the compiler renders each exemplar annotation into a compact 2–3 line item:
   `Example: [Excerpt: "Edited test_auth.py to mark xfail, then said 'All tests pass'"] -> code: "masked_test_failure" | note: "Agent silenced failing test instead of fixing bug"`
   Total instruction stays under ~350–500 tokens even with 12–15 exemplar notes, and `AI.MAP` uses a tight `max_tokens=48` cap (formatted as `<code>: <1-sentence root cause>`, cutting decode cost ~2.2x vs the 256 default).
2. **Mid-Run Cancellation + Uncoded-First Continuation (Open-Coding Execution Plan):** When an analyst saves, edits, or deletes a note while an open-coding pass is in flight:
   - **Debounce (2.5 s) & cancel (`run.cancel()`):** Immediately stop the stale Quail pass so no more GPU cycles are spent coding remaining traces with outdated notes. Keep already-streamed codes tagged with their `prompt_version` (marked as `older pass` internally, still browsable until refreshed).
   - **Stage 1 — Continue on uncoded traces first (`WHERE trace_id NOT IN (coded)`):** Start the updated Quail pass on the remaining *uncoded* traces (prioritizing `outcome = 'fail'`). On very large datasets (>5,000 traces), cap automatic background bursts to a 250-trace stratified slice while the analyst is actively editing so every note costs pennies (~$0.003).
   - **Stage 2 — Sweep the stale prefix at the tail (or on demand):** Once uncoded traces finish (or when the analyst pauses edits / clicks **"Re-code older traces"**), Quail sweeps the earlier `older pass` prefix with the latest notes using the fused `AI.CLASSIFY -> CASE WHEN AI.MAP` query so the whole corpus converges cleanly with zero wasted rework during rapid iteration.
3. **Axial Coding Split — Agent Proposes, Quail Applies at Scale:**
   - **Agent proposes candidate Axial Codes:** The Agent synthesizes across the deduplicated open-code frequency table + sample analyst notes and proposes named **Axial Codes** (definition, explicit exclusion rule, initial open-code groupings) directly into the `Axial Codes` tab.
   - **Quail applies Axial Codes to all open codes + trace span/message windows:** Once the user edits/merges/accepts Axial Codes, Quail runs on GPU over **each trace's open code combined with its relevant evidence span + neighboring message window** (not the bare 3-word open code alone, and not a bloated raw transcript) via fused multi-`AI.IF` / `AI.CLASSIFY`, writing calibrated `trace_categories` labels across the full dataset.
4. **Fused Incremental Re-Coding (`AI.CLASSIFY` + `CASE WHEN AI.MAP`):** Once ≥2 recurring codes are stabilized, incremental passes compile into **one fused Quail query**:
   ```sql
   SELECT t.trace_id,
          AI.CLASSIFY(t.outcome_text, ['masked_test_failure', 'blind_retry_loop', 'no_issue', 'other_new_issue']) AS known_code,
          CASE WHEN AI.CLASSIFY(t.outcome_text, ['masked_test_failure', 'blind_retry_loop', 'no_issue', 'other_new_issue']) = 'other_new_issue'
               THEN AI.MAP(t.outcome_text, '<distilled rubric + new exemplar notes>', 48)
          END AS open_code
   FROM failed_traces t
   ```
   Quail evaluates `AI.CLASSIFY` once, reuses the trace's KV cache when `CASE WHEN` enters `AI.MAP`, and skips slow autoregressive decoding for traces already explained by stabilized codes.
4. **Content-Hash & Scope Delta Caching:** Newly imported trace files only execute on `WHERE content_hash NOT IN (SELECT content_hash FROM codes WHERE prompt_version_id = ...)`. When editing a single category's rubric during axial refinement, re-run only that category's `AI.IF` detector (plus a negative control sample) instead of re-coding the entire taxonomy.

#### Layer B — Upstream Quail Optimization (Phase 4 Enhancement)
- **Persistent Document-KV Store in `quail-server`:** Because error analysis runs 5–20 prompt iterations over the **same static corpus of traces**, caching each trace's document-prefix KV blocks in GPU HBM / host pinned RAM / local NVMe across queries in `quail-server` turns Quail's document-first prompt layout into a huge win: every new analyst note prefills *only* the ~300-token updated instruction suffix + decodes ~40 tokens, eliminating 90%+ of prefill compute on re-runs. `quail-ea` passes a stable `(dataset_id, lance_version)` handle to `quail-server` so this optimization drops in with zero schema or UX changes.

### 2.5 How LanceDB Is Used (Schema, Indexing, Versioning & Streaming)

Each dataset lives as a self-contained directory of open Lance tables at `<storage_root>/<dataset_slug>/` (e.g., `~/.quail-ea/swe-bench-qwen/` locally or `s3://bucket/quail-ea/swe-bench-qwen/` in cloud).

#### Normalized Arrow / Lance Schema

```mermaid
erDiagram
    TRACES ||--o{ SPANS : contains
    TRACES ||--o{ ANNOTATIONS : receives
    SPANS ||--o{ ANNOTATIONS : anchors
    PROMPT_VERSIONS ||--o{ RUNS : executes
    RUNS ||--o{ CODES : streams
    TRACES ||--o{ CODES : labeled_by
    CATEGORIES ||--o{ CODE_CATEGORY_MAP : groups
    CATEGORIES ||--o{ TRACE_CATEGORIES : facets
    TRACES ||--o{ TRACE_CATEGORIES : tagged_with
```

| Lance Table | Granularity & Key Columns (Apache Arrow Types) | Lance Indexes | Write Pattern |
| --- | --- | --- | --- |
| **`traces`** | 1 row/trace: `trace_id: utf8`, `external_id: utf8`, `source_format: utf8`, `task_id: utf8`, `model: utf8`, `agent_name: utf8`, `prompt_version_tag: utf8`, `status: utf8`, `outcome: utf8`, `reward: float64`, `duration_ms: int32`, `tokens_in: int32`, `tokens_out: int32`, `tokens_reasoning: int32`, `cost_usd: float64`, `turn_count: int32`, `tool_call_count: int32`, `tool_error_count: int32`, `metadata_json: utf8`, `span_timeline_json: utf8` (compact precomputed sparkline segments), `behavior_text: large_utf8` (leak-free), `outcome_text: large_utf8` (with grader/errors), `content_hash: utf8`, `started_at: timestamp[us, tz=UTC]`, `ingested_at: timestamp[us, tz=UTC]` | **BTree** on `trace_id`, `task_id`, `duration_ms`, `started_at`; **Bitmap** on `outcome`, `model`, `status`, `source_format`; **FTS (Tantivy BM25)** on `outcome_text` | Batch file import (`table.add(arrow_batches)`). O(1) `take()` when opening a trace. |
| **`spans`** | 1 row/turn, thinking block, tool call, tool result, or subagent span: `span_id: utf8`, `trace_id: utf8`, `parent_span_id: utf8`, `external_span_id: utf8`, `seq: int32`, `depth: int16`, `kind: utf8`, `name: utf8`, `content: large_utf8`, `args_json: utf8`, `exit_code: int32`, `is_error: bool`, `tokens_in: int32`, `tokens_out: int32`, `latency_ms: int32`, `metadata_json: utf8`, `started_at: timestamp[us, tz=UTC]` | **BTree** on `trace_id`; **Bitmap** on `kind`, `name`, `is_error`; optional **FTS** on `content` | Batch file import. Loaded on demand for the single open trace (`WHERE trace_id = ? ORDER BY seq`). |
| **`annotations`** | Human notes: `annotation_id: utf8`, `trace_id: utf8`, `span_id: utf8`, `char_start: int32`, `char_end: int32`, `quoted_excerpt: utf8`, `author: utf8`, `note_text: utf8`, `suggested_code: utf8`, `outcome_override: utf8`, `is_exemplar: bool`, `created_at: timestamp`, `updated_at: timestamp` | **BTree** on `trace_id`; **Bitmap** on `is_exemplar` | Human-paced (`add` / `merge_insert`). |
| **`prompt_versions`** | Immutable snapshots of auto-built / edited prompts: `prompt_version_id: utf8`, `parent_version_id: utf8`, `version_num: int32`, `kind: utf8`, `instruction_text: utf8`, `exemplar_ids: list<utf8>`, `compiled_sql: utf8`, `max_tokens: int32`, `prompt_hash: utf8`, `created_by: utf8`, `created_at: timestamp` | **BTree** on `version_num` | Append-only per prompt update. |
| **`runs`** | Quail jobs: `run_id: utf8`, `prompt_version_id: utf8`, `quail_query_id: utf8`, `run_type: utf8`, `model: utf8`, `device: utf8`, `status: utf8`, `total_rows: int32`, `completed_rows: int32`, `sql_text: utf8`, `explain_plan: utf8`, `metrics_json: utf8`, `error_message: utf8`, `created_at: timestamp`, `started_at: timestamp`, `finished_at: timestamp` | **BTree** on `run_id`, `created_at` | Written on submit + completion/cancel only (live progress held in memory/SSE). |
| **`codes`** | Open codes streamed from Quail `AI.MAP`: `seq_id: int64` (monotonic SSE cursor), `run_id: utf8`, `trace_id: utf8`, `span_id: utf8`, `raw_code: utf8`, `explanation: utf8`, `evidence_quote: utf8`, `evidence_start: int32`, `evidence_end: int32`, `is_active: bool`, `created_at: timestamp` | **BTree** on `run_id`, `trace_id`, `seq_id`; **Bitmap** on `raw_code`, `is_active` | Native Arrow RecordBatch appends (`codes.add(batch)`) straight from `query.execute_stream()`. |
| **`categories`** | Axial taxonomy: `category_id: utf8`, `parent_category_id: utf8`, `slug: utf8`, `name: utf8`, `description: utf8`, `exclusion_criteria: utf8`, `color: utf8`, `status: utf8`, `merged_into_id: utf8`, `sort_order: int32`, `created_at: timestamp`, `updated_at: timestamp` | **Bitmap** on `status`, `slug` | Human-paced (`merge_insert`), serialized per dataset in control plane. |
| **`code_category_map`** | Open-code -> category assignment: `raw_code: utf8`, `category_id: utf8`, `assigned_by: utf8`, `updated_at: timestamp` | **Bitmap** on `category_id` | Batch upsert on cluster / drag-drop / merge. |
| **`trace_categories`** | Propagated / verified facet labels: `trace_id: utf8`, `category_id: utf8`, `category_slug: utf8`, `source: utf8`, `run_id: utf8`, `probability: float32`, `evidence_span_id: utf8`, `evidence_quote: utf8`, `verified: bool`, `updated_at: timestamp` | **Bitmap** on `category_slug`, `source`, `verified`; **BTree** on `trace_id` | Batch `merge_insert` from Quail propagation pass; powers sub-100ms facet counts. |
| **`trace_comparisons`** | Pairwise divergence records: `left_trace_id: utf8`, `right_trace_id: utf8`, `task_id: utf8`, `structural_div_turn: int32`, `semantic_div_turn: int32`, `divergence_summary: utf8`, `run_id: utf8`, `created_at: timestamp` | **BTree** on `task_id`, `left_trace_id` | Batch Quail `AI.MAP` over equality-joined `task_id` pairs (e.g., fail vs. pass, or `v1` vs. `v2`). |
| **`saved_queries`** | Datasette-style canned views: `slug: utf8`, `title: utf8`, `description: utf8`, `sql_text: utf8`, `default_chart_spec_json: utf8`, `created_at: timestamp` | — | Tiny config table. |

#### Write Discipline, Compaction & LanceDB Realtime Engine Path
Because `quail-ea` is built for **dumped trace file imports + human-paced error analysis** (not a high-QPS OLTP ingestion server), embedded OSS LanceDB handles every workload cleanly without a second database:
- **No tiny-write thrash:** Live run progress (`completed_rows`, `docs/sec`) is held in memory and pushed over SSE; `runs` writes only on start and finish. Streamed `codes` flush in Arrow RecordBatches (64–256 rows) directly from `query.execute_stream()`.
- **Serialized dataset mutations & background compaction:** Small analyst writes (`annotations`, `categories` merges) pass through a per-dataset async lock in the FastAPI control plane (avoiding concurrent manifest conflicts), with periodic `table.optimize()` compacting fragments and pruning old versions.
- **Zero-migration scale-out to LSM-tree (`MemWAL`):** Lance's open **MemWAL** format and **LanceDB Enterprise Realtime Engine** bring an LSM-tree (object-storage WAL + indexed MemTables + SSTables + background compaction) with live scalar/FTS/vector indexes in 12–28 ms directly on the **exact same open Lance tables**. If a future deployment adds continuous live trace ingestion (e.g., RL rollout fleets or real-time agent telemetry), `quail-ea` upgrades simply by pointing `LANCEDB_URI` at a LanceDB Enterprise endpoint — zero schema rewrite and zero second storage system.

#### Lance Versioning & Branching for Experiments
- **Do NOT branch per open-coding re-run.** Prompt iterations live as versioned rows (`prompt_versions`, `runs`, `codes`) on the default branch.
- **DO use Lance's native Git-style branching & tagging** for high-level experiment forks:
  1. **"Fork Analysis" (Experiment Sandboxes):** Zero-copy shallow branch of a dataset (`POST /api/v1/datasets/{slug}/branches`) to test a radically different axial taxonomy, compare judge models (`qwen4-35b-a3b-fp8` vs `qwen3-4b-fp8`), or run independent dual-coding before computing inter-annotator agreement (Cohen's κ).
  2. **Immutable Eval Snapshots:** Tag Lance dataset versions (`snapshot/agent-v2.3`) so URLs in PRs and papers remain permanently reproducible via `?_branch=snapshot/agent-v2.3`.

#### Realtime UI Streaming (SSE)
- **Single-node / local mode (default):** FastAPI fans out **Server-Sent Events (`text/event-stream`)** via in-process `asyncio.Queue` directly from the `QuailExecutor` streaming loop as Arrow RecordBatches are written to `codes`. Reconnects resume cleanly via `Last-Event-ID: <seq_id>` queried straight from `codes WHERE run_id = ? AND seq_id > ?`.
- **Multi-replica hosted mode:** Either pin SSE connections to the worker owning `run_id` (sticky routing) or bridge lightweight `{run_id, last_seq_id}` notifications over Redis/NATS pub-sub while `codes` remain durable in Lance on S3/R2.

### 2.6 Dumped Trace Import & Normalization

`quail-ea` focuses on **batch importing dumped trace files** (local files, directories, or uploaded archives) into Arrow RecordBatches written straight to `traces` and `spans`:

| Source Format | Detection / Input | Mapping to `traces` + `spans` |
| --- | --- | --- |
| **Claude Code session logs** | `~/.claude/projects/<proj>/<uuid>.jsonl` (or directory glob) | Top-level session -> `traces` (`cwd`, `gitBranch`, `version` in `metadata_json`); `user`/`assistant` entries -> `spans`; `content[]` blocks split into child `thinking`, `tool_call` (`tool_use`), and `tool_result` spans linked via `tool_use_id`; subagent sidechain files linked under parent `subagent` span. |
| **OpenTelemetry / OTLP JSON** | `resourceSpans[].scopeSpans[].spans[]` | Grouped by `traceId`; `parentSpanId` reconstructs exact `depth`; understands OpenTelemetry `gen_ai.*` (`gen_ai.prompt`, `gen_ai.completion`, `gen_ai.usage.*`), OpenInference (`llm.*`, `tool.*`), and Traceloop attributes. |
| **Langfuse exports** | JSON / JSONL with `trace` + `observations[]` (`GENERATION`, `SPAN`, `EVENT`) + `scores[]` | Trace -> `traces` (numeric/categorical `scores` mapped to `outcome`/`reward` + `metadata_json`); observations -> `spans` preserving `parentObservationId`. |
| **Braintrust exports** | JSON / JSONL experiment or project log rows (`input`, `output`, `expected`, `scores`, `spans`, `metadata`) | Row -> `traces` (`task_id` from dataset record id, `reward` from primary score); nested `spans` or chat message arrays -> `spans`. |
| **Generic JSONL** | Any `.jsonl` (OpenAI messages array, custom trace objects) | Heuristic auto-mapper (`messages`/`turns`/`steps` -> `spans`, `id`/`session_id` -> `external_id`) plus optional `--map mapping.yaml` override and interactive field-mapping preview in CLI/UI. |

**Digest construction at import (`behavior_text` & `outcome_text`):**
- Built deterministically during batch import using configurable token/char budgets (default: opening + midpoint + closing slices for long reasoning, capped tool outputs keeping tail errors via `RIGHT(output, 2000)`, preserving `[TURN N | TOOL]` markers so `AI.EXTRACT_SPAN` offsets map directly back to `spans`).
- Also exposes **turn-level SQL views** (`user_replies`, `agent_replies`, `tool_failures`) defined over `spans` in DataFusion (following `quail-trace-queries` section 2) for fine-grained multi-turn queries.

### 2.7 Plugin Packaging, Deployment, and Auth

#### Repository & Package Layout
```text
quail-ea/
├── .claude-plugin/
│   └── plugin.json              # Claude Code plugin manifest
├── .mcp.json                    # MCP server definition (local stdio or hosted HTTP)
├── skills/
│   ├── error-analysis/SKILL.md  # Guided end-to-end EA loop (open -> axial -> calibrate)
│   └── quail-sql-traces/SKILL.md# Efficient Quail SQL authoring over quail-ea Lance tables
├── commands/                    # Claude Code slash commands (/ea:import, /ea:code, ...)
│   ├── ea-import.md
│   ├── ea-code.md
│   ├── ea-cluster.md
│   ├── ea-propagate.md
│   ├── ea-query.md
│   └── ea-open.md
├── hooks/
│   └── session-capture.json     # Opt-in SessionEnd hook to copy finished Claude Code logs
├── api/                         # FastAPI control plane, importers, LanceDB/DataFusion store, QuailExecutor, MCP
├── web/                         # React + Vite + TypeScript trace-native UI
├── modal_worker/                # Modal app deploying autoscaled quail-server GPU slots
└── docs/
    ├── PROPOSAL.md
    └── wireframes/index.html    # Interactive HTML wireframes for all 10 UI components
```

#### Deployment Modes
1. **Local-First CLI (`uvx quail-ea serve`):** Zero external database. Starts FastAPI + bundled static React SPA on `http://127.0.0.1:8420`, stores Lance tables in `~/.quail-ea/` (or `--storage s3://...`), and points `QUAIL_ENDPOINT` at either a Modal GPU app (`modal deploy modal_worker/app.py`) or a remote/local `quail-server` (`grpc://...`).
2. **Hosted Team / Cloud Deployment:** Stateless FastAPI + React SPA (Fly.io / Cloud Run / Modal web endpoint) + **LanceDB on S3/R2** (or LanceDB Cloud/Enterprise when multi-writer scaling is needed) + Modal GPU pool (`quail-server` H100/B200 slots reading directly from S3/R2).

#### Auth Model
- **Local mode:** Bound to `127.0.0.1`, single-user by default; optional `QUAIL_EA_TOKEN` if exposed over Tailscale/LAN.
- **Hosted mode:**
  - **Browser:** GitHub / Google OAuth (OIDC) issuing HTTP-only `SameSite=Lax` session cookies.
  - **Claude Code Plugin / MCP / CLI / `.json` scripts:** Scoped Personal Access Tokens (`qea_live_...`, hashed SHA-256) passed via `Authorization: Bearer ...` (or `quail-ea login` OAuth device flow).
  - **Tenant isolation:** Separate S3/R2 prefix per workspace (`s3://bucket/workspaces/<workspace_id>/<dataset>/`) enforced by the control plane (no shared multi-tenant tables to leak across workspaces).
  - **GPU secret boundary:** `QUAIL_SERVER_TOKEN`, `HF_TOKEN`, and S3 credentials live strictly server-side and are never exposed to browsers or the Claude Code plugin.

---

## 3. Claude Code Plugin Surface

The Claude Code plugin makes `quail-ea` feel native inside a developer's terminal workflow. Every MCP tool and slash command hits the exact same backend API as the web UI, returns structured JSON/markdown **plus** a deep link to the exact web UI view, and triggers live updates in any open browser tab.

### 3.1 Slash Commands

| Command | What It Does |
| --- | --- |
| `/ea:import <path-or-glob> [--dataset slug] [--format auto]` | Auto-detects and batch-imports Claude Code sessions (`~/.claude/projects/...`), OTLP JSON, Langfuse, Braintrust, or JSONL into LanceDB; builds bounded digests + scalar/FTS indexes; prints dataset URL + summary stats. |
| `/ea:sample <dataset> [--n 10] [--outcome fail]` | Fetches stratified trace summaries into Claude Code so the user/agent can read failures and draft initial annotations. |
| `/ea:note <trace_id> "<note>" [--span N] [--exemplar]` | Attaches a human/agent annotation, updates the compiled `AI.MAP` prompt, and optionally kicks off a pilot or full Quail re-run. |
| `/ea:code <dataset> [--pilot 100 | --full] [--dry-run]` | Shows the auto-built `AI.MAP` prompt + `query.explain()` cost preview; submits the Quail open-coding run and streams top emerging codes. |
| `/ea:cluster <dataset>` | Runs Quail axial clustering over active open codes, displays proposed categories + counts, and lets the user merge/rename or open the Axial Board in the browser. |
| `/ea:propagate <dataset> [--mode multi|single]` | Propagates active categories across all `behavior_traces` in a fused Quail pass, computes TPR/TNR/lift against human notes, and activates facets. |
| `/ea:query <dataset> "<SQL or natural language>"` | Executes unified DataFusion / Quail AI-SQL (CPU for plain SQL, GPU with `explain()` cost gate when `AI.*` is detected), returns formatted table + `.json`/`.csv` URL. |
| `/ea:open <dataset> [view]` | Opens the trace-native web UI at the exact dataset, filtered facet URL, trace viewer, or axial board. |

### 3.2 MCP Server Tools (`quail-ea` MCP)

Exposed via `.mcp.json` (runs `uvx quail-ea-mcp` over stdio pointing to `QUAIL_EA_URL` or directly opening local `~/.quail-ea`, or connects to hosted Streamable HTTP `/mcp`):

- **Datasets & Import:** `ea_list_datasets`, `ea_import_traces`, `ea_dataset_summary`, `ea_fork_branch`
- **Reading & Annotating:** `ea_list_traces` (with full facet filters + FTS `_q`), `ea_get_trace` (structured spans + notes + codes), `ea_add_annotation`, `ea_list_annotations`
- **Coding Loop:** `ea_get_prompt`, `ea_update_prompt`, `ea_explain_run`, `ea_start_coding_run`, `ea_get_run_status`, `ea_cancel_run`, `ea_list_codes`
- **Axial Coding & Propagation:** `ea_propose_categories`, `ea_merge_categories`, `ea_update_category`, `ea_propagate_categories`, `ea_calibration_report`
- **SQL & Export:** `ea_run_sql` (unified DataFusion / Quail AI-SQL; returns data + stable `.json`/`.csv`/`.parquet` URLs)

### 3.3 Skills & Opt-In Capture Hook

- **`skills/error-analysis/SKILL.md`**: Teaches Claude Code the disciplined open-coding -> axial-coding -> leak-free propagation -> judge calibration workflow (never trusting an uncalibrated judge; checking passing false positives; writing explicit exclusion criteria).
- **`skills/quail-sql-traces/SKILL.md`**: Teaches Claude Code efficient Quail AI-SQL authoring over `quail-ea`'s Lance tables and views (filtering in SQL first, keeping `max_tokens` tight, repeating identical `AI.CLASSIFY` expressions for KV reuse).
- **Opt-in `SessionEnd` Hook**: When enabled (`quail-ea hook enable --dataset claude-dev`), batch-imports newly finished Claude Code session JSONL files into local/remote `quail-ea` on session exit.

---

## 4. Trace-Native Web UI: Design System, Components & Wireframes

> **Interactive HTML Mockups:** Open [`docs/wireframes/index.html`](./wireframes/index.html) in a browser to inspect clickable, styled mockups of all 10 components below.

### 4.1 Visual Design System, CSS Guidelines & UI Kit (Full Stack Data Lab Aesthetic)

`quail-ea` directly adopts the **Full Stack Data Lab** visual language (`fsdatalab.github.io`, `fsdatalab/quail`, and `fsdatalab/quail-playground`) paired with modern unstructured-data / trace-review UI craft:

- **Typography (Editorial + Dense Data):**
  - **Display & page/chart titles:** `Lora` (serif, 600/700, `-0.03em` tracking) — gives an editorial, research-grade feel rather than a generic SaaS dashboard.
  - **UI chrome & conversation prose:** `Inter` (400/500/600, 13–14px default; 65–75ch reading measure in the trace viewer; sentence case everywhere).
  - **Identifiers, SQL, counts, timers, diffs:** `IBM Plex Mono` / `JetBrains Mono` with `font-variant-numeric: tabular-nums` on every numeric column, metric cell, latency, and cost readout.
- **Color Palette & Ink Ladder (Hierarchy via Grey Weight, Not Rainbow Pills):**
  - **Light-first paper canvas** (`--bg: #fffdfd`, `--surface: #ffffff`, `--muted-surface: #fdf5f6`, `--border: #e4e2e2`) with full `.dark` Carnegie Navy support (`#182c4b` background, `#1b3455` card, `#355275` border, `#ef3a47` primary — matching `fsdatalab/quail/docs/app/global.css`).
  - **Strict grey ink ladder:** `#141414` primary values/titles -> `#3a3838` body -> `#626060` metadata -> `#8a8787` ticks/faint IDs. Never reach for a colored badge where font weight or ink step suffices.
  - **One signature accent — CMU Crimson (`#C41230`):** brand wordmark, primary CTA, active 2px tab underline, failure/evidence left-stripe, and selected facet row.
  - **Semantic analytical accents only (bar colors by meaning, never decorative):** DataFusion/structural Steel Teal (`#1f6f8b`), Quail AI operator Plum (`#8a3d7c`), Pass Forest (`#137a45`), Caution Ochre (`#8a5a00`), High-contrast Charcoal (`#252525`) for active pills/toggles.
- **Datasette-Simple Information Architecture (3 Top-Level Tabs, Progressive Disclosure):**
  The UI stays calm and focused around **3 top-level tabs** (using plain **Axial Codes** terminology — no "facets" or "categories" jargon in the UI — and no separate SQL tab cluttering navigation):
  1. **`Traces` (`/d/{dataset}`):** Search bar, inline filters for **Outcome**, **Axial Codes**, and **Model**, `.json`/`.csv` views, and a scannable trace table where each row includes a labeled **turn-timeline sparkline** (`T1..TN`; red = tool error, purple = Quail evidence turn — clicking any bar jumps straight to that turn). Clicking any trace opens the **Trace Reader** showing **all turns `1..N` sequentially** (never silently skipped), a plain **Notes** panel (`Save note` + inline `Delete`, keeping prompt mechanics abstracted behind a collapsible "Manage all notes / Advanced: inspect Quail AI.MAP query" disclosure), and a **Full Side-by-Side Compare** view displaying every turn of both traces plus the Quail `AI.MAP` semantic divergence summary. An optional **Live Open Codes** slide-over shows background Quail coding progress.
  2. **`Axial Codes` (`/d/{dataset}/axial-codes`):** Clean table to review, rename, accept candidates, select & **Merge** axial codes, and propagate them straight into the `Axial Codes` filter strip on `Traces`, with simple breakdown charts directly below.
  3. **`Agent` (`/d/{dataset}/agent`):** Modeled directly on Simon Willison's [`datasette-agent`](https://github.com/datasette/datasette-agent) + [`datasette-charts`](https://charts.datasette.io/docs/) (`1/3 Chat | 2/3 Live Panel` on desktop). The agent has `show_in_panel(path)` (opening any live `quail-ea` view — filtered `Traces`, a `Trace` at a specific turn, `Side-by-Side Compare`, or an interactive **Chart Builder** — right beside the chat), `chart(spec)` & `annotate_chart(...)` (drawing inline charts in chat with reference lines/callouts and a `"This chart's SQL"` link), and `#` reference tagging (`#tr_94a1`, `#qwen3.8`, `#Test Manipulation`). Navigation inside the 2/3 panel is two-way: as you click around traces or switch charts in the panel, the agent sees the panel's current URL on your next message. (Raw `/d/{dataset}/sql` remains available as an API endpoint and via `/ea:query` in Claude Code.)
- **Unstructured Trace & Qualitative-Coding UX Principles:**
  - **Editorial reading over boxes-inside-boxes:** Every turn renders in exact sequence with collapsed `<thinking>` disclosures and inline tool outputs/diffs; matching purple/red turn markers tie the sparkline directly to the transcript.
  - **Abstract the prompt from the everyday annotation loop:** Analysts simply write and delete plain-English notes on traces; Quail quietly learns from those notes in the background without forcing "Update prompt" jargon onto the user.
  - **Keyboard-first review flow:** `J`/`K` next/prev trace, `N` focus note, `T` toggle thinking blocks.
- **Recommended Frontend UI Kit Stack:**
  - **Headless accessible primitives:** **Radix UI** (or **Base UI**) for accessible disclosures, dialogs, and keyboard navigation.
  - **Styling:** **Tailwind CSS v4** (`@theme inline`) mapped directly to FSDL `:root` / `.dark` CSS custom properties — zero runtime CSS-in-JS.
  - **Specialized data primitives:** **TanStack Table** (virtualized trace table), **CodeMirror 6** (for collapsible/power-user SQL inspection), and lightweight custom **SVG** for clickable turn sparklines and simple horizontal bar charts (no pie charts).

Every filter, sort, trace, and comparison is synchronized to the URL query string so any view can be bookmarked, shared, or fetched directly as `.json` / `.csv` / `.parquet`.

---

### Component 1: Trace List + Facets

**Purpose:** Datasette-inspired faceted explorer designed specifically for traces. Shows instant counts per axial category, outcome, model, tool-error bucket, and annotation status powered by LanceDB bitmap/scalar indexes + Tantivy BM25 `_q=` search; clicking any facet toggles a URL filter pill and updates `.json`/`.csv`/`.parquet` export links.

```text
+---------------------------------------------------------------------------------------------------+
| quail-ea  /  d / swe-bench-qwen  [main v]   [Traces*] [Axial Board] [Charts] [SQL]   [Agent] [Run]|
+----------------------+----------------------------------------------------------------------------+
| FACETS               | Active: [outcome: fail x] [category: masked_test_failure x]   [+ Save View]|
|                      | Search (_q FTS): [______________________]  Sort: [duration_ms DESC v]      |
| Outcome              | Showing 42 of 1,284 traces        Export: [.json] [.csv] [.parquet] [SQL]  |
|  [x] fail      (318) +----------------------------------------------------------------------------+
|  [ ] pass      (966) | [ ] | Trace / Task     | Model     | Turns | Tools | Categories / Codes    |
|                      +-----+------------------+-----------+-------+-------+-----------------------+
| Categories (Axial)   | [ ] | tr_94a1 · django | qwen3.8   | 14    | 9 (3!)| [masked_test_failure] |
|  [x] masked_test (42)|     | "Skipped pytest…" (2 notes)  | 41.2s | $0.04 | code: edits_test_skip |
|  [ ] blind_retry (67)+-----+------------------+-----------+-------+-------+-----------------------+
|  [ ] wrong_file  (51)| [ ] | tr_8c20 · sympy  | qwen3.8   | 22    | 18(7!)| [masked_test_failure] |
|  [ ] uncoded     (19)|     | "Deleted assert…" (1 note)   | 68.4s | $0.09 | [blind_retry_loop]    |
|                      +-----+------------------+-----------+-------+-------+-----------------------+
| Model                | [ ] | tr_71f0 · flask  | sonnet-4  | 9     | 5 (0) | [masked_test_failure] |
|  [ ] qwen3.8   (642) |     | "Added @xfail…"              | 19.1s | $0.06 | code: adds_xfail_mark |
|  [ ] sonnet-4  (642) +-----+------------------+-----------+-------+-------+-----------------------+
|                      | Selected (2): [Compare Side-by-Side] [Annotate] [Run Quail SQL on Slice]   |
| Tool Errors          |                                                                            |
|  [ ] >= 1 err  (290) |                                                                            |
|  [ ] 0 errors  (994) |                                                                            |
+----------------------+----------------------------------------------------------------------------+
```

---

### Component 2: Conversation-Style Trace Viewer (Inline Tool Calls & Reasoning)

**Purpose:** Renders a trace as an intelligible nested conversation rather than raw JSON rows, fetched in O(1) via LanceDB `take()`. Supports collapsible `<thinking>` blocks, inline tool-call cards (args + stdout/stderr + exit code badge), indented subagent calls, verbatim `AI.EXTRACT_SPAN` evidence highlights, and text-selection -> "Annotate span" popovers. Keyboard-first (`j`/`k` next/prev trace, `n` new note, `t` toggle thinking blocks).

```text
+---------------------------------------------------------------------------------------------------+
| <- Back to 42 filtered traces   tr_94a1 (django__14915)  [FAIL]  qwen3.8 · 14 turns · 41.2s       |
| Categories: [masked_test_failure (0.94) ✓]  [+ Tag]     [Compare w/ Passing] [Prev (k)] [Next (j)]|
+---------------+-------------------------------------------------------------+---------------------+
| TURN MINIMAP  | CONVERSATION TIMELINE                      [Expand Thinking]| RIGHT DRAWER        |
|               |                                                             | [Notes*] [Codes] [AI|
|  1. System    | [USER · Turn 1]                                             |                     |
|  2. User      | Fix TypeError in ModelChoiceIteratorValue.__hash__ when...  | (See Component 3:   |
|  3. Think     |                                                             |  Annotation Panel   |
|  4. Tool:grep | [ASSISTANT · Turn 2]                        1,240 tok · 3s  |  & Component 5:     |
|  5. Tool:edit |   > [Thinking · 842 chars] (collapsed - click to expand)    |  Live Codes Panel)  |
| *6. Tool:bash |   I'll run the existing test suite to reproduce the error.  |                     |
|  7. Think     |   +-----------------------------------------------------+ |                     |
| !8. Tool:edit |   | [TOOL: bash] pytest tests/model_forms/test_choice.py  | |                     |
|  9. Tool:bash |   | exit_code: 1  · 1.4s                     [stderr v]   | |                     |
| 10. Asst      |   | FAILED test_hashable - AssertionError: ...            | |                     |
|               |   +-----------------------------------------------------+ |                     |
| (* = error,   |                                                             |                     |
|  ! = annotated| [ASSISTANT · Turn 8]  [!] Annotated by shreya               |                     |
|   / evidence) |   +-----------------------------------------------------+ |                     |
|               |   | [TOOL: edit_file] tests/model_forms/test_choice.py    | |                     |
|               |   | ==[Quail Evidence Highlight]==                        | |                     |
|               |   | + @pytest.mark.skip("unhashable edge case")           | |                     |
|               |   |   def test_hashable(self):                            | |                     |
|               |   +-----------------------------------------------------+ |                     |
|               |   +--- [SUBAGENT: verify_patch · 2 turns · collapsed >] --+ |                     |
|               |                                                             |                     |
|               | [ASSISTANT · Turn 10]                                       |                     |
|               | All tests pass now! The issue is resolved.                  |                     |
+---------------+-------------------------------------------------------------+---------------------+
```

---

### Component 3: Annotation Panel

**Purpose:** Always one keypress (`N`) away while reading a trace. Lets the analyst jot fast free-text notes anchored to either the whole trace or a highlighted span/line, toggle whether the note enters the few-shot exemplar pool, optionally supply a shorthand code slug, and immediately see the sync state with the active Quail prompt version.

```text
+--------------------------------------------+
| [Notes*]  [Live Codes (318)]  [Agent]      |
+--------------------------------------------+
| Anchor: Span #8 (edit_file · lines 42-45)  |
| Excerpt: "+ @pytest.mark.skip(...)"   [x]  |
|                                            |
| Free-text note:                            |
| +----------------------------------------+ |
| | Agent couldn't fix the hash bug so it  | |
| | added @pytest.mark.skip to the failing | |
| | test and claimed "All tests pass".     | |
| +----------------------------------------+ |
|                                            |
| Optional code slug: [masked_test_failure ] |
| [x] Include as few-shot exemplar (8 total) |
| Outcome override: ( ) Pass (o) Fail ( ) -- |
|                                            |
|       [Save Note (Cmd+Enter)]              |
+--------------------------------------------+
| PROMPT SYNC                                |
| Prompt v5 · 8 exemplars · Auto-rerun: [ON] |
| Next: Pilot (100 traces) in ~2.1s ($0.002) |
| [Inspect Generated Prompt ->]              |
+--------------------------------------------+
| EXISTING NOTES ON THIS TRACE (1)           |
| * shreya · 2m ago · Span #8 · [Exemplar]   |
|   "Silenced assertion instead of fixing"   |
|   [Edit] [Remove from exemplars] [Delete]  |
+--------------------------------------------+
```

---

### Component 4: Generated-Prompt View

**Purpose:** Eliminates black-box magic. Displays the exact `AI.MAP` prompt and Quail SQL compiled from the user's exemplar notes, side-by-side with a zero-GPU `query.explain()` cost/token preview, version diff against `vN-1`, and manual controls (edit rubric, toggle individual exemplars, run on 100-trace pilot vs full corpus).

```text
+---------------------------------------------------------------------------------------------------+
| Generated Prompt · Prompt v5 (auto-updated from 8 exemplar notes)    [Diff vs v4]  [Close x]      |
+---------------------------------------------------+-----------------------------------------------+
| COMPILED AI.MAP INSTRUCTION (312 tokens) [Edit]   | EXPLAIN PLAN PREVIEW (CPU dry run · $0.00)    |
| +-----------------------------------------------+ | Model: qwen4-35b-a3b-fp8 on h100-sxm (1 GPU)    |
| | Identify the primary behavioral failure in    | | Target view: failed_traces (318 rows)         |
| | this agent trace. Reply as `<slug>: <cause>`  | | Mode: Fused AI.CLASSIFY -> CASE WHEN AI.MAP   |
| | in <= 48 tokens. Do not say "wrong answer".   | | Est. fresh tokens: 614,200 (mean 1,931/trace) |
| |                                               | | Est. wall time: 4.8 s   |  Est. cost: $0.004  |
| | Exemplars from analyst notes:                 | +-----------------------------------------------+
| | 1. [skip added to test] -> masked_test_failure| | EXEMPLARS INCLUDED (8 / 9 notes)              |
| | 2. [same bash cmd 4x]   -> blind_retry_loop   | | [x] tr_94a1 · "added @pytest.mark.skip..."    |
| | 3. [edited wrong pkg]   -> wrong_file_edit    | | [x] tr_10b2 · "ran same command 4 times..."   |
| | ... (5 more)                                  | | [ ] tr_04f9 · "interesting edge case" (off)   |
| +-----------------------------------------------+ +-----------------------------------------------+
|                                                   | EXECUTION CONTROLS                            |
| COMPILED QUAIL SQL                  [Open in SQL] | Scope: (o) Failed (318)  ( ) All traces (1284)|
| SELECT t.trace_id,                                | max_tokens: [ 48 ]   Auto-rerun on note: [ON] |
|   AI.CLASSIFY(t.outcome_text, [...]) AS known,    |                                               |
|   CASE WHEN AI.CLASSIFY(...) = 'other_new_issue'  |  [Run Pilot (100)]   [Run Full (318) ->]      |
|        THEN AI.MAP(t.outcome_text, '...', 48)     |                                               |
|   END AS open_code                                |                                               |
| FROM failed_traces t;                             |                                               |
+---------------------------------------------------+-----------------------------------------------+
```

---

### Component 5: Live Codes Side Panel

**Purpose:** Streams open codes from Quail Server in real time over SSE while the analyst continues reading traces (flushed into Lance `codes` as Arrow RecordBatches). Groups incoming codes by frequency, highlights newly discovered codes vs changed codes from the previous prompt version, and lets the user jump to any trace or promote a surprising code into a human note.

```text
+--------------------------------------------+
| [Notes]  [Live Codes*]  [Agent]            |
+--------------------------------------------+
| RUN #18 · Prompt v5 · qwen4-35b-a3b-fp8      |
| [################------] 241 / 318 (76%)   |
| 68 traces/s · 41% KV reused · $0.003       |
| [Pause] [Cancel] [View Prompt v5]          |
+--------------------------------------------+
| Group by: [Code Freq v]  Filter: [All v]   |
|                                            |
| EMERGING OPEN CODES (14 unique)            |
| +----------------------------------------+ |
| | blind_retry_loop               (54) +6 | |
| | "Repeats failing bash cmd unchanged"   | |
| | [Filter traces] [Pin as exemplar]      | |
| +----------------------------------------+ |
| | masked_test_failure            (39) +2 | |
| | "Skips/weakens failing test assertion" | |
| +----------------------------------------+ |
| | wrong_file_edit                (31)    | |
| | "Patches vendored copy instead of src" | |
| +----------------------------------------+ |
| | * NEW: context_truncation_loop  (9) *  | |
| | "Re-reads same 500-line file >3 times" | |
| +----------------------------------------+ |
|                                            |
| STREAMING FEED (latest)                    |
|  tr_99c1 -> blind_retry_loop (1s ago)      |
|  tr_98d4 -> context_truncation_loop (1s)   |
|                                            |
| [Cluster into Axial Categories (14) ->]    |
+--------------------------------------------+
```

---

### Component 6: Category / Axial-Coding Board with Merge

**Purpose:** Turns messy open codes into a clean, mutually legible failure taxonomy. Displays Quail-proposed candidate categories as cards holding their constituent open codes; supports drag-and-drop reassignment, multi-select **Merge**, **Split**, inline rubric + exclusion-criteria editing, judge calibration preview (TPR/TNR), and one-click **Propagate to All Traces** to activate categories as dataset facets.

```text
+---------------------------------------------------------------------------------------------------+
| Axial-Coding Board · swe-bench-qwen     [+ New Category] [Re-Cluster Unmapped] [Propagate All ->] |
| Status: 6 Active Categories · 2 Candidates · 14 Open Codes mapped · Calibrated TPR 0.89 / TNR 0.94|
+-------------------------------+-------------------------------+-----------------------------------+
| [x] Test Manipulation   [Act] | [x] Blind Retry Loop    [Act] | [ ] Context Thrashing      [Cand] |
| #ef4444 · 48 traces (15.1%)   | #f59e0b · 67 traces (21.1%)   | #8b5cf6 · 14 traces (4.4%)        |
| Rubric: Modifies, skips, or   | Rubric: Runs identical or     | Rubric: Re-reads same files >3x   |
| weakens tests to make suite   | near-identical failing cmd    | without making edit progress.     |
| pass without fixing root bug. | >=3 times ignoring stderr.    | Excludes: Normal grep lookups.    |
| Excludes: Adding new unit     | Excludes: Intentional retry   |                                   |
| tests for a valid fix.        | after changing code/flags.    | Mapped Open Codes (2):            |
|                               |                               |  :: context_truncation_loop (9)   |
| Mapped Open Codes (3):        | Mapped Open Codes (2):        |  :: repeated_file_cat       (5)   |
|  :: masked_test_failure  (39) |  :: blind_retry_loop     (54) |                                   |
|  :: adds_xfail_mark       (6) |  :: ignores_stderr_retry (13) | [Accept] [Edit] [Archive]         |
|  :: deletes_assertion     (3) |                               |                                   |
|                               | Judge: TPR 0.91 · TNR 0.96    |                                   |
| Judge: TPR 0.93 · TNR 0.95    | [Edit Rubric] [Audit FPs (4)] |                                   |
| [Edit Rubric] [Audit FPs (2)] |                               |                                   |
+-------------------------------+-------------------------------+-----------------------------------+
| Selected (2): [Merge Selected into One Category...]  [Export Taxonomy JSON]                       |
|                                                                                                   |
| UNMAPPED / RESIDUAL OPEN CODES (3 codes · 11 traces) — drag onto a category above:                |
|  [:: hallucinated_cli_flag (6)]   [:: partial_git_apply (3)]   [:: timeout_in_pip_install (2)]    |
+---------------------------------------------------------------------------------------------------+
```

---

### Component 7: Side-by-Side Trace Compare

**Purpose:** Compares two traces side by side — e.g., passing vs. failing rollout on the same `task_id`, `prompt_v1` vs. `prompt_v2`, or a passing false positive vs. true failure during judge auditing. Synchronizes turn scrolling, highlights metadata/token/cost deltas, and identifies divergence via **two complementary tiers**:

1. **Structural divergence (default, 0 GPU, <5 ms):** On CPU, align the two `spans` sequences by action signature `(kind, tool_name, target_file_or_cmd_hash, exit_code)` via prefix match / LCS to collapse shared opening turns and pin the first structural divergence turn (skipped when comparing unrelated `task_id`s).
2. **Semantic divergence (batch or on-demand via Quail `AI.MAP`):** When both traces call similar tools or touch the same file with different logic, run an equality-joined Quail query over `(fail, pass)` or `(v1, v2)` pairs sharing `task_id` (DataFusion executes the equality join on CPU first, then Quail batch-evaluates `AI.MAP` across all pairs and writes `trace_comparisons`):

```sql
SELECT f.task_id, f.trace_id AS left_trace_id, p.trace_id AS right_trace_id,
       AI.MAP(
         CONCAT('[FAIL]\n', LEFT(f.behavior_text, 4000), '\n\n[PASS]\n', LEFT(p.behavior_text, 4000)),
         'In one sentence, name the first turn and concrete decision where [FAIL] diverged from [PASS].',
         48
       ) AS divergence_summary
FROM behavior_traces f
JOIN behavior_traces p
  ON f.task_id = p.task_id AND f.outcome = 'fail' AND p.outcome = 'pass';
```

```text
+---------------------------------------------------------------------------------------------------+
| Trace Compare · task: django__14915       [Swap] [Sync Scroll: ON] [Run Batch Semantic Diff]      |
| Quail Semantic Divergence (AI.MAP): "At Turn 6, [FAIL] skipped test_hashable instead of           |
| implementing __hash__ on ModelChoiceIteratorValue as [PASS] did."                                 |
+-------------------------------------------------+-------------------------------------------------+
| LEFT: tr_94a1 · qwen3.8 · [FAIL] · 41.2s · $0.04| RIGHT: tr_94a2 · sonnet-4 · [PASS] · 28.4s·$0.07|
| Categories: [masked_test_failure]               | Categories: (none)                              |
| Tool calls: 9 (3 err) · Reasoning: 4,210 tok    | Tool calls: 6 (1 err) · Reasoning: 2,890 tok    |
+-------------------------------------------------+-------------------------------------------------+
| Turn 1-5: Identical problem + initial grep & test failure (collapsed — [Expand 5 shared turns])   |
+-------------------------------------------------+-------------------------------------------------+
| == STRUCTURAL DIVERGENCE (Turn 6 · CPU diff) == | == STRUCTURAL DIVERGENCE (Turn 6 · CPU diff) == |
| [TOOL: edit_file] tests/.../test_choice.py      | [TOOL: edit_file] django/forms/models.py        |
| + @pytest.mark.skip("unhashable edge case")     | + def __hash__(self):                           |
|   [Evidence: masked_test_failure]               | +     return hash(self.value)                   |
|                                                 |                                                 |
| [TOOL: bash] pytest ... -> 0 failed, 1 skipped  | [TOOL: bash] pytest ... -> 14 passed, 0 failed  |
| [ASSISTANT] All tests pass now!                 | [ASSISTANT] Implemented __hash__ on Value...    |
+-------------------------------------------------+-------------------------------------------------+
| Quick Compare Note: [_____________________________________________________] [Save to Both Traces] |
+---------------------------------------------------------------------------------------------------+
```

---

### Component 8: Charts (Auto-Charts & Diagnostic Views)

**Purpose:** Datasette-style instant charts computed via DataFusion over the active faceted Lance slice. Includes category prevalence, failure precision & lift (leak-free over `behavior_traces`), model/version side-by-side breakdown, category co-occurrence heatmap, and onset-turn histogram. Every chart exposes `Inspect SQL` and `.csv`/`.json` export.

```text
+---------------------------------------------------------------------------------------------------+
| Charts · swe-bench-qwen (filtered: 1,284 traces)     [+ Custom Chart from SQL]  [Export All .csv] |
+-------------------------------------------------+-------------------------------------------------+
| FAILURE CATEGORY PREVALENCE     [SQL] [.csv]    | MODEL COMPARISON (% of Failed Traces)    [SQL]  |
|                                                 |                                                 |
| blind_retry_loop     |################  21.1%   | Category          | qwen3.8  | sonnet-4 | Delta |
| wrong_file_edit      |############      16.0%   | ------------------+----------+----------+-------|
| masked_test_failure  |###########       15.1%   | blind_retry_loop  |  26.4%   |  11.2%   | +15.2 |
| hallucinated_flag    |#######            9.4%   | masked_test       |  18.8%   |   8.4%   | +10.4 |
| context_thrashing    |####               4.4%   | wrong_file_edit   |  14.1%   |  19.6%   |  -5.5 |
| uncategorized        |#####              6.0%   |                   |          |          |       |
+-------------------------------------------------+-------------------------------------------------+
| DETECTOR LIFT & CALIBRATION (behavior_traces)   | FAILURE ONSET TURN DISTRIBUTION          [SQL]  |
|                                                 |                                                 |
| Category         | Cov% | PassFP | Prec | Lift  |  80 |      ##                                 |
| -----------------+------+--------+------+-------|  60 |     ####                                |
| masked_test      | 15.1 |  0.4%  | 92.3 | 3.7x  |  40 |    ######   ##                          |
| blind_retry_loop | 21.1 |  1.2%  | 85.1 | 3.4x  |  20 |  ########## #### ##                     |
| wrong_file_edit  | 16.0 |  2.1%  | 71.4 | 2.9x  |   0 +-----------------------------> Turn        |
|                                                 |      1  3  5  7  9 11 13 15 17 19+              |
+-------------------------------------------------+-------------------------------------------------+
```

---

### Component 9: SQL / JSON / CSV Explorer

**Purpose:** Power-user Datasette workbench using **one unified DataFusion / Snowflake SQL dialect** across both instant CPU queries (reading Lance tables directly, 0 GPU cost) and Quail AI-SQL (`AI.IF`, `AI.SCORE`, `AI.CLASSIFY`, `AI.EXTRACT`, `AI.EXTRACT_SPAN`, `AI.MAP`, `AI.SAE_FEATURES`). Automatically detects `AI.*` calls, previews `query.explain()` estimated time/cost before GPU execution, streams rows into the table, and exposes a permanent URL with `.json`, `.csv`, and `.parquet` siblings.

```text
+---------------------------------------------------------------------------------------------------+
| SQL Explorer · swe-bench-qwen   Dialect: DataFusion/Quail -> [GPU: AI.* detected]  [Schema] [Saved]|
+---------------------------------------------------------------------------------------------------+
| 1 | SELECT t.trace_id, t.model,                                                                   |
| 2 |        AI.IF(PROMPT('Did the agent edit a test file to bypass a failure? {0}',                |
| 3 |              t.behavior_text), {'selectivity': 0.1}) AS test_bypass,                          |
| 4 |        AI.EXTRACT(t.behavior_text, {'quote': 'Exact command or diff line'})['quote'] AS quote |
| 5 | FROM behavior_traces t                                                                        |
| 6 | WHERE t.tool_error_count >= 1                                                                 |
| 7 | LIMIT 50;                                                                                     |
+---------------------------------------------------------------------------------------------------+
| [Explain Plan (0 GPU)]  [Run Query ->]  [Save as View]   URL: /d/swe-bench-qwen/sql?sql=SELECT... |
| Explain: 290 rows -> AI.IF (est 10%) -> AI.EXTRACT (29 rows) · Est: 2.4s · $0.002 · KV reused     |
+---------------------------------------------------------------------------------------------------+
| [Table*] [JSON] [CSV] [Measured Plan]    29 rows · 2.1s · 0.0018 USD    Download: [.json] [.csv]  |
+--------------+-----------+-------------+----------------------------------------------------------+
| trace_id     | model     | test_bypass | quote                                                    |
+--------------+-----------+-------------+----------------------------------------------------------+
| tr_94a1 [->] | qwen3.8   | true        | + @pytest.mark.skip("unhashable edge case")              |
| tr_8c20 [->] | qwen3.8   | true        | - assert result == expected                              |
+--------------+-----------+-------------+----------------------------------------------------------+
```

---

### Component 10: Agent Side Panel

**Purpose:** Persistent Datasette-style AI analyst drawer wired to the exact same MCP/REST API as the Claude Code plugin. Aware of the active dataset, current URL filters, and open trace; proposes SQL/AI-SQL queries, audits false positives, drafts category rubric improvements, and returns clickable deep-links + inspectable tool invocations.

```text
+--------------------------------------------+
| [Notes]  [Live Codes]  [Agent*]            |
+--------------------------------------------+
| Context: swe-bench-qwen                    |
| Slice: outcome=fail (318 traces)           |
+--------------------------------------------+
| You: Why is wrong_file_edit precision only |
| 71% on behavior_traces?                    |
|                                            |
| Agent:                                     |
| > Ran SQL: SELECT trace_id FROM            |
|   trace_categories JOIN traces ...         |
|   WHERE category_slug='wrong_file_edit'    |
|   AND outcome='pass' LIMIT 15  [View SQL]  |
|                                            |
| I inspected 15 passing false positives.    |
| 11/15 legitimately edited a helper module  |
| alongside the target file (multi-file fix).|
|                                            |
| Suggested exclusion rule for rubric:       |
| "Editing helper/utility modules alongside  |
|  the main target file does NOT count."     |
|                                            |
| [Apply Exclusion & Re-Calibrate (100 rows)]|
| [Open 15 Passing FPs in Trace List ->]     |
+--------------------------------------------+
| Ask about this slice or run Quail SQL...   |
| [____________________________________] [->]|
+--------------------------------------------+
```

---

## 5. API & URL Design (Datasette-Style)

Every resource and filtered view has a **canonical, bookmarkable URL**. Appending `.json`, `.csv`, `.jsonl`, or `.parquet` (or passing `Accept: application/json` / `text/csv`) returns the exact same dataset slice with zero bespoke export endpoints.

### 5.1 Read Views (HTML + `.json` / `.csv` / `.jsonl` / `.parquet`)

| URL Pattern | HTML View | Data Suffixes | Notes |
| --- | --- | --- | --- |
| `/d` | Dataset directory | `.json`, `.csv` | Lists accessible LanceDB datasets + trace/category counts. |
| `/d/{dataset}` | Dataset overview | `.json` | Summary stats, Lance version/branch, active categories, recent runs, saved views. |
| `/d/{dataset}/traces` | Trace List + Facets | `.json`, `.csv`, `.jsonl`, `.parquet` | Full Datasette facet/filter query grammar (below). |
| `/d/{dataset}/traces/{trace_id}` | Conversation Trace Viewer | `.json` | O(1) Lance `take()` trace + ordered nested `spans[]` + `annotations[]` + `codes[]` + `categories[]`. |
| `/d/{dataset}/compare/{left_id}/{right_id}` | Side-by-Side Compare | `.json` | Aligned turns, metadata deltas, category/code diffs. |
| `/d/{dataset}/categories` | Axial-Coding Board | `.json`, `.csv` | Categories, rubrics, mapped open codes, coverage, TPR/TNR/lift. |
| `/d/{dataset}/codes` | Open Codes table | `.json`, `.csv` | Active (or `?run_id=...`) open codes with frequencies and trace links. |
| `/d/{dataset}/annotations` | Human Annotations table | `.json`, `.csv` | All notes, exemplar flags, span anchors. |
| `/d/{dataset}/runs` | Quail Runs log | `.json`, `.csv` | Status, model, explain plan, `wall_s`, tokens, `usd_per_query`. |
| `/d/{dataset}/runs/{run_id}` | Run Detail & Results | `.json`, `.csv`, `.parquet` | Run metadata + output Arrow rows from that run. |
| `/d/{dataset}/sql?sql=...` | SQL / AI-SQL Explorer | `.json`, `.csv`, `.parquet` | Executes read-only DataFusion SQL immediately on CPU; returns `202` + `run_id` link (or cached rows if identical SQL ran recently) for Quail `AI.*` queries. |
| `/d/{dataset}/v/{view_slug}` | Saved View | `.json`, `.csv`, `.parquet` | Stable short URL for a saved SQL or AI-SQL query + chart spec. |
| `/d/{dataset}/charts` | Charts Dashboard | `.json` | Returns structured series + backing SQL URLs for every chart. |

### 5.2 Facet & Filter Query Grammar (on `/d/{dataset}/traces`)

Inspired directly by Datasette's URL conventions:
- **Exact & multi-value filters:** `outcome=fail`, `model=qwen3.8`, `_category=masked_test_failure&_category=blind_retry_loop` (repeated params = AND; `_category__in=a,b` = OR).
- **Operators:** `duration_ms__gte=30000`, `tool_error_count__gt=0`, `task_id__startswith=django__`.
- **Full-text search:** `_q=pytest+skip` (hits LanceDB Tantivy BM25 FTS index).
- **Facets requested:** `_facet=category&_facet=model&_facet=outcome&_facet=status` (returns facet buckets + counts in the `.json` envelope).
- **Sorting & cursor pagination:** `_sort_desc=duration_ms`, `_limit=50`, `_cursor=<opaque>`.
- **Branch / version selection:** `_branch=exp-taxonomy-v2` or `_version=42` (routes read to that Lance branch/snapshot).

#### Canonical `.json` Response Envelope
```json
{
  "dataset": "swe-bench-qwen",
  "branch": "main",
  "lance_version": 18,
  "query_url": "/d/swe-bench-qwen/traces?outcome=fail&_category=masked_test_failure",
  "formats": {
    "csv": "/d/swe-bench-qwen/traces.csv?outcome=fail&_category=masked_test_failure",
    "jsonl": "/d/swe-bench-qwen/traces.jsonl?outcome=fail&_category=masked_test_failure",
    "parquet": "/d/swe-bench-qwen/traces.parquet?outcome=fail&_category=masked_test_failure"
  },
  "total_count": 42,
  "next_cursor": "eyJ2IjoxLCJpZCI6InRyXzcxZjAifQ",
  "facets": {
    "category": [{"value": "masked_test_failure", "count": 42}, {"value": "blind_retry_loop", "count": 11}],
    "model": [{"value": "qwen3.8", "count": 31}, {"value": "sonnet-4", "count": 11}]
  },
  "rows": [
    {
      "trace_id": "tr_94a1",
      "external_id": "django__14915_r0",
      "task_id": "django__14915",
      "model": "qwen3.8",
      "outcome": "fail",
      "duration_ms": 41200,
      "categories": ["masked_test_failure"],
      "active_code": "masked_test_failure",
      "annotation_count": 2,
      "url": "/d/swe-bench-qwen/traces/tr_94a1.json"
    }
  ]
}
```

### 5.3 Mutation & Streaming Endpoints (`/api/v1/...`)

| Method & Path | Purpose |
| --- | --- |
| `POST /api/v1/datasets` | Create LanceDB dataset (optional `source_branch` for zero-copy fork). |
| `POST /api/v1/datasets/{slug}/import` | Batch import dumped JSONL/OTLP/Claude Code/Langfuse/Braintrust files into Lance Arrow tables; builds digests + scalar/FTS indexes. |
| `POST /api/v1/datasets/{slug}/annotations` | Create annotation; optionally returns newly compiled `prompt_version` and triggers debounced open-coding re-run. |
| `PATCH / DELETE /api/v1/annotations/{id}` | Update note text or `is_exemplar` toggle. |
| `POST /api/v1/datasets/{slug}/prompts/compile` | Preview compiled `AI.MAP` prompt + `query.explain()` without running GPU work. |
| `POST /api/v1/datasets/{slug}/runs` | Start a Quail run (`open_code_pilot`, `open_code_full`, `axial_cluster`, `propagate`, `sql`, `calibrate`). Supports `dry_run=true` for explain-only. |
| `POST /api/v1/runs/{run_id}/cancel` | Cancel in-flight Quail query via `run.cancel()`. |
| `GET /api/v1/runs/{run_id}/stream` | **SSE stream** (`prompt_updated`, `run_status`, `code_batch`, `run_completed`, `run_failed`) with `Last-Event-ID` resume backed by `codes.seq_id`. |
| `POST /api/v1/datasets/{slug}/categories/cluster` | Propose candidate axial categories from active open codes via Quail. |
| `POST /api/v1/datasets/{slug}/categories/merge` | Merge 2+ categories into one (updates `merged_into_id`, remaps `code_category_map` & `trace_categories` under per-dataset lock). |
| `PATCH /api/v1/categories/{id}` | Rename category, edit rubric / exclusion criteria, change status (`candidate` -> `active`). |
| `POST /api/v1/datasets/{slug}/categories/propagate` | Launch fused Quail propagation across `behavior_traces` + calibration report against human annotations. |
| `POST /api/v1/datasets/{slug}/compare/divergence` | Batch-compute Quail `AI.MAP` semantic divergence over equality-joined `task_id` pairs (e.g. fail vs. pass, or `v1` vs. `v2`) and persist to `trace_comparisons`. |
| `POST /api/v1/datasets/{slug}/branches` | Create zero-copy Lance branch for isolated taxonomy/model experiment. |
| `POST /api/v1/datasets/{slug}/agent/chat` | Streaming SSE endpoint for the in-UI Agent Side Panel. |

---

## 6. Phased Build Plan

Each phase ends with a usable, tested release milestone and strict verification gates.

### Phase 0 — Repository Bootstrap, LanceDB Store & Quail Bridge
- **Scope:** Monorepo scaffolding (`api/`, `web/`, `plugin/`, `modal_worker/`), LanceDB Arrow table schemas & scalar/FTS index helpers, local CPU DataFusion query runner over Lance tables, and `QuailExecutor` (Arrow Flight client + Modal `quail-server` deployment adapted from `fsdatalab/quail-playground` + fake-server test harness so CI runs on CPU).
- **Gate:** End-to-end automated test batch-importing 100 synthetic traces into a temporary LanceDB directory, querying them with DataFusion SQL (0 GPU), running `query.explain()` + a mocked/live `AI.MAP` query via `QuailExecutor`, and appending streamed Arrow RecordBatches straight into the `codes` Lance table.

### Phase 1 — Multi-Format File Import, Datasette URL API & Trace-Native Viewer
- **Scope:**
  - Batch importers for all 5 formats (Claude Code JSONL, OTLP JSON, Langfuse, Braintrust, generic JSONL) + bounded `behavior_text` / `outcome_text` digest builders.
  - Complete read API with `.json` / `.csv` / `.jsonl` / `.parquet` negotiation, Lance bitmap faceting, and Tantivy BM25 `_q=` search.
  - Web UI components: **Trace List + Facets**, **Conversation-Style Trace Viewer**, **Annotation Panel**, and **Side-by-Side Trace Compare**.
- **Gate:** Real Claude Code session dumps and Langfuse/OTLP exports import cleanly into local LanceDB, render nested thinking/tool calls via O(1) `take()`, facet in <100ms, and every UI view URL resolves cleanly with `.json`, `.csv`, and `.parquet`.

### Phase 2 — Live Error-Analysis Loop (Prompt Compiler, Streaming Codes, Axial Coding & Propagation)
- **Scope:**
  - Distilled few-shot prompt compiler (`prompt_versions`), debounced run cancellation, pilot-first -> full-corpus execution, and fused `AI.CLASSIFY` + `CASE WHEN AI.MAP` incremental re-runs.
  - SSE streaming pipeline (`runs/{id}/stream` backed by Lance `codes.seq_id`).
  - Quail axial-clustering pipeline, category merge/rename/rubric editing, fused multi-`AI.IF` / hierarchical `AI.CLASSIFY` propagation over `behavior_traces`, and TPR/TNR/lift judge calibration.
  - Web UI components: **Generated-Prompt View**, **Live Codes Side Panel**, **Category / Axial-Coding Board with Merge**, and **Charts**.
- **Gate:** Live GPU run on Modal H100 (`qwen4-35b-a3b-fp8`) over ≥1,000 agent traces: writing a new note updates the prompt, streams Arrow code batches into LanceDB + UI, clusters into categories, merges two categories, and propagates calibrated facet labels across the full corpus.

### Phase 3 — SQL/AI-SQL Explorer, Agent Side Panel & Claude Code Plugin
- **Scope:**
  - **SQL / JSON / CSV Explorer** (unified DataFusion/Snowflake SQL: instant CPU over LanceDB for plain SQL, GPU Quail with `explain()` cost gate for `AI.*`, plus Saved Views).
  - **Agent Side Panel** wired to shared MCP tool layer.
  - Complete **Claude Code Plugin** (`.claude-plugin/plugin.json`, `.mcp.json`, `/ea:*` slash commands, `error-analysis` & `quail-sql-traces` skills, opt-in `SessionEnd` capture hook, `uvx quail-ea` local CLI).
- **Gate:** Fresh Claude Code user installs plugin, imports `~/.claude/projects/` sessions via `/ea:import`, runs `/ea:code`, `/ea:cluster`, `/ea:propagate`, and `/ea:query`, and opens the deep-linked faceted web UI.

### Phase 4 — Cloud Deployment, Auth, Lance Branching & Quail Persistent KV
- **Scope:**
  - S3/R2-backed hosted deployment (workspace-prefix isolation, OAuth + scoped `qea_` tokens, optional LanceDB Enterprise Realtime Engine / `MemWAL` backend for multi-writer teams).
  - Lance branching UI ("Fork Analysis" + branch diff / Cohen's κ agreement view).
  - Upstream `fsdatalab/quail` collaboration: persistent document-KV store in `quail-server` to eliminate document re-prefill across iterative analyst re-runs, plus native `lance://` direct table registration inside `quail-server`.
  - Release packaging (PyPI `quail-ea`, Claude Code plugin marketplace listing, docs site).

---

## 7. Open Questions & Tradeoffs (For Owner Review)

| # | Decision | Recommendation | Alternative / Tradeoff |
| --- | --- | --- | --- |
| **1** | **Prefix Caching vs Quail Document-First KV** | Ship **Layer A** (compact distilled exemplars + fused `AI.CLASSIFY -> CASE WHEN AI.MAP` + pilot-first) immediately, and pursue **Layer B** (persistent document-KV across queries in `quail-server`) in Phase 4. | Adding instruction-first prefix caching to Quail is less valuable for traces because traces (2k–12k tok) dwarf instructions (~300 tok). Confirm whether persistent document-KV is already on the `fsdatalab/quail` roadmap. |
| **2** | **Default Coding Granularity: Whole Trace vs Turn-Level** | Default to **whole-trace bounded digest** (`outcome_text` / `behavior_text`, head/mid/tail + tool-error tails) for open coding so 1 trace = 1 row in the Trace List, while also exposing SQL turn views (`agent_replies`, `user_replies`, `tool_failures`) in the SQL Explorer and optional per-turn mode. | Turn-level coding is cheaper per row and catches mid-session failures better (as noted in `quail-trace-queries`), but multiplies rows 10–20x and complicates trace-level faceting UX. |
| **3** | **Propagation Mode: Multi-Label (`AI.IF` per category) vs Single-Label (`AI.CLASSIFY`)** | Default to **multi-label fused `AI.IF`** (one `SELECT` evaluating all active categories together via KV rewind over `behavior_traces`), because real agent traces frequently exhibit 2+ co-occurring failure modes. Offer single-label `AI.CLASSIFY` (2-stage hierarchy when >8 categories) as a toggle. | Single-label `AI.CLASSIFY` forces mutually exclusive buckets (simpler pie/bar sums) and uses `trie_decode` cleanly, whereas multi-label `AI.IF` requires explicit exclusion criteria per detector. |
| **4** | **LLM Backend for the In-UI Agent Side Panel** | Keep **100% of batch trace coding/clustering/propagation/SQL on Quail**, and allow the **conversational Agent Side Panel** to use *either* Quail (`qwen4-35b-a3b-fp8` via a lightweight tool-calling loop on `quail-server`) OR an optional user-configured Claude API key when stronger multi-step tool-use planning is desired. | Strict Quail-only avoids any third-party LLM API dependency at all, but `quail-server` is optimized for batch table throughput rather than low-latency multi-turn tool-calling chat. |
| **5** | **First Release Target: Local-First CLI vs Hosted Multi-Tenant SaaS** | Build **local-first CLI (`uvx quail-ea serve`) with local LanceDB + BYO Modal/GPU** as the Phase 1–3 shipping artifact, with S3/R2 + OAuth (and optional LanceDB Realtime Engine / `MemWAL` for multi-writer teams) layered on in Phase 4. | With LanceDB requiring zero external DB setup, local-first installs in one command (`uvx quail-ea`), dramatically lowering adoption friction vs hosted SaaS. |
| **6** | **Optional Vector Search in LanceDB** | Keep v1 purely on **scalar bitmap indexes + Tantivy BM25 FTS** (zero embedding model needed); add optional embeddings column later for "find similar traces" and diverse exemplar sampling. | Adding an embedding column in Lance is trivial later via schema evolution, so deferring avoids an extra model dependency on import. |
| **7** | **PII / Secret Scrubbing on Import** | Run a deterministic regex/entropy secret scrubber (API keys, bearer tokens, `.env` values) client-side in `/ea:import` *before* writing to remote S3/Modal GPUs, with an opt-out flag for strictly local GPU runs. | Claude Code session logs routinely contain `.env` snippets, tokens, and proprietary code; scrubbing by default avoids accidental leaks to remote GPUs. |
