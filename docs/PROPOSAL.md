# `quail-ea` — Design Proposal

**Status:** Draft for review  
**Repository:** `fsdatalab/quail-ea`  
**Stack:** Quail (`quail-engine` / `quail-server`) · Neon (serverless Postgres) · FastAPI (Python 3.12) · React / TypeScript (trace-native SPA) · Claude Code Plugin (MCP + skills + slash commands)

---

## 1. Executive Summary & Opinionated Stance

`quail-ea` is a production error-analysis workbench for LLM and agent traces, powered end-to-end by [Quail](https://github.com/fsdatalab/quail) for batch AI-SQL inference and [Neon](https://neon.tech) for serverless Postgres storage. It ships as two tightly coupled surfaces backed by one shared API:

1. **A Claude Code plugin** (`.claude-plugin/plugin.json` + MCP server + skills + slash commands + optional session-end capture hook) so developers can dump traces, iterate on failure modes, run calibrated Quail SQL judges, and inspect error breakdowns directly from Claude Code.
2. **A trace-native web UI** that borrows [Datasette](https://datasette.io)'s best ergonomics — every view has a stable URL with `.json`/`.csv` siblings, instant multi-faceting, auto-charts, SQL explorer, and an agent side panel — without reusing Datasette's flat-table UI. Traces are nested trees of turns, reasoning blocks, tool calls, and subagents, and must be read and annotated as conversations.

### Five Non-Negotiable Design Decisions

1. **All batch LLM work runs through Quail.** Open coding (`AI.MAP`), axial clustering (`AI.MAP` + `AI.CLASSIFY`), category propagation (fused `AI.IF` / hierarchical `AI.CLASSIFY`), evidence extraction (`AI.EXTRACT_SPAN`), and judge calibration all compile to Quail SQL executed on `quail-server`. No per-row Python/vLLM/OpenAI HTTP loops.
2. **Work *with* Quail's document-first KV architecture, not against it.** Quail places `{0}` (the document) at the start of every prompt and moves instruction text *after* `{0}` so multiple AI operators in one query share a document's KV cache. That means long few-shot transcripts hurt throughput if pasted verbatim into `AI.MAP`. `quail-ea` compiles human notes into compact rubric + terse `(symptom -> code)` exemplars, fuses `AI.CLASSIFY` + `CASE WHEN ... THEN AI.MAP` in a single query for incremental re-runs, and proposes an upstream `quail-server` persistent document-KV cache so repeated analyst iterations skip document prefill entirely.
3. **Separate outcome-aware views from leak-free behavior views.** Following the methodology proven in `fsdatalab/quail-examples/autofa-failure-tagging`, `quail-ea` builds two bounded SQL projection views per dataset: `failed_traces` (includes grader/outcome metadata for open coding and hypothesis induction) and `behavior_traces` (strips reward/pass-fail columns for leak-free category propagation and lift/precision validation).
4. **Neon holds canonical relational state; Arrow/Parquet projection caches feed Quail.** Neon is the single source of truth for traces, spans, annotations, prompt versions, runs, codes, and categories. On ingest, `quail-ea` materializes a compact Parquet projection (`trace_id`, filterable facets, bounded `trace_text` / `turn_text`) so `quail-server` scans Arrow directly without re-serializing nested Postgres JSONB on every run.
5. **Local-first ergonomics, cloud-ready multi-tenancy.** Because Quail requires a supported CUDA GPU (`h100-sxm`, `b200`, `rtx-pro-6000-blackwell-server`, or `l40s`), `quail-ea` cleanly separates the **CPU control plane** (local CLI or hosted web app + Neon) from the **GPU execution plane** (Modal-hosted `quail-server` pool or self-hosted GPU box via Arrow Flight gRPC). Every CPU feature (ingest, trace reading, annotation, Postgres SQL, `query.explain()` cost previews) works with zero GPU cost.

---

## 2. Architecture

### 2.1 High-Level Components & Data Flow

```mermaid
flowchart LR
    subgraph Sources["Trace Sources"]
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
        Ingest["Ingest Normalizer<br/>(Parsers + Digest Builder)"]
        API["Datasette-Style URL API<br/>(HTML · JSON · CSV · SSE)"]
        MCP["MCP Server<br/>(stdio or Streamable HTTP)"]
        Loop["EA Loop Orchestrator<br/>(Prompt Compiler · Diffing · Calibration)"]
        SQLRouter["SQL Router<br/>(Neon Postgres vs Quail AI-SQL)"]
    end

    subgraph Storage["Storage & Projection Layer"]
        Neon[("Neon Serverless Postgres<br/>(Canonical State + CoW Branches)")]
        Parquet[("Arrow / Parquet Cache<br/>(S3 / R2 / Modal Vol / Local)")]
    end

    subgraph GPUPlane["Quail GPU Execution Plane"]
        QS["quail-server Pool<br/>(Arrow Flight gRPC · H100/B200/L40S)"]
        Modal["Modal Autoscaled Slots<br/>(or Self-Hosted GPU Host)"]
        QS --- Modal
    end

    Sources --> Ingest
    Plugin <--> MCP
    WebUI <--> API
    Scripts <--> API
    MCP --> API
    Ingest --> Neon
    Ingest --> Parquet
    API <--> Neon
    API <--> Loop
    API <--> SQLRouter
    SQLRouter -->|Plain SQL| Neon
    SQLRouter -->|AI.* SQL| QS
    Loop -->|1. Read exemplars| Neon
    Loop -->|2. Register Parquet & submit SQL| QS
    QS -->|3. Arrow RecordBatches via execute_stream| Loop
    Loop -->|4. Bulk write codes + SSE push| Neon
    Loop -.->|SSE events| WebUI
```

### 2.2 Iterative Error-Analysis Loop (Data & Streaming Flow)

```mermaid
sequenceDiagram
    actor Analyst as Analyst (Web UI / Claude Code)
    participant API as Control Plane (FastAPI)
    participant Neon as Neon Postgres
    participant QS as quail-server (GPU)

    Analyst->>API: 1. Save free-text note on trace/span
    API->>Neon: INSERT INTO annotations (is_exemplar=true)
    API->>API: Compile compact AI.MAP prompt + SQL<br/>(prompt_version vN)
    API->>Neon: INSERT INTO prompt_versions, runs (status=queued)
    API-->>Analyst: SSE: prompt_updated (vN + explain cost preview)

    Note over API,QS: Debounce (2.5s) cancels any superseded in-flight run
    API->>QS: run.cancel() on vN-1 (if running)
    API->>QS: session.sql(compiled_sql).submit(query_id=run_id)
    API->>QS: query.execute_stream(batch_rows=32)

    loop As each Arrow RecordBatch completes on GPU
        QS-->>API: RecordBatch (trace_id, raw_code, explanation, evidence)
        API->>Neon: Bulk UPSERT into codes + UPDATE runs.completed_rows
        API-->>Analyst: SSE: code_batch (live codes stream into side panel)
    end

    QS-->>API: Final report (wall_s, fresh_tokens, cached_tokens, usd)
    API->>Neon: UPDATE runs SET status='succeeded', metrics_json=...
    API-->>Analyst: SSE: run_completed

    Analyst->>API: 2. Click "Cluster into Categories" (Axial Coding)
    API->>QS: Deduplicated codes -> AI.MAP (propose categories) + AI.CLASSIFY
    QS-->>API: Candidate categories + code-to-category map
    API->>Neon: Save candidate categories
    API-->>Analyst: Axial-Coding Board populated

    Analyst->>API: 3. Merge/rename categories -> "Propagate to All Traces"
    API->>QS: Single fused multi-AI.IF (or 2-stage AI.CLASSIFY) over behavior_traces
    QS-->>API: Streamed trace_categories + evidence spans
    API->>Neon: Materialize trace_categories (now instant facets)
```

### 2.3 Where Quail Runs (GPU Host vs. Local)

Quail (`quail-engine`) requires Python 3.12 and a supported CUDA GPU (`b200`, `h100-sxm`, `rtx-pro-6000-blackwell-server`, or `l40s`). It cannot execute models on a laptop CPU. `quail-ea` isolates all GPU communication behind a single `QuailExecutor` interface speaking Arrow Flight gRPC (`quail.Session(endpoint=...)`), supporting three deployment modes:

| Mode | Topology | Default Model | Best For |
| --- | --- | --- | --- |
| **1. Modal Managed Slots (Recommended Default)** | CPU control plane connects to a pool of Modal-hosted `quail-server` containers (1 GPU per slot, scale-to-zero after 15 min idle, shared `quail-hf-cache` and `quail-kernel-cache` volumes — exact pattern proven in `fsdatalab/quail-playground`). | `qwen3.8-27b-fp8` on `h100-sxm` (or `qwen3.8-27b-nvfp4` on `b200`) | Zero-ops teams, hosted SaaS, individual Claude Code users with a Modal account. |
| **2. Remote Self-Hosted GPU Box** | User runs `quail-server --model qwen3.8-27b-fp8 --device h100-sxm --listen 127.0.0.1:50051` on a lab server / Slurm node / cloud VM; control plane connects over Tailscale, WireGuard, or SSH tunnel with `QUAIL_SERVER_TOKEN`. | `qwen3.8-27b-fp8` (`h100-sxm`) or `qwen3-32b-fp8` (`l40s`) | Academic labs (CMU/FSDL), enterprises with on-prem GPUs or strict data residency. |
| **3. Local GPU Workstation** | Control plane and `quail-server` run on the same Linux CUDA host (`grpc://127.0.0.1:50051`). | Matches local GPU | Single-machine workstation users. |

**Important operational constraints from Quail Server:**
- **One query per slot at a time:** `quail-server` queues concurrent queries FIFO on a single worker. To keep interactive UI responsive (e.g., an ad-hoc SQL query shouldn't block behind a 20,000-trace open-coding sweep), Modal/multi-GPU deployments partition into **Interactive slots** (short queries, pilot samples, axial clustering) and **Background slots** (full-corpus open coding and label propagation).
- **Table registration lifecycle:** `quail-server` holds registered tables in memory and clears them on restart. `QuailExecutor` checks table presence by content hash and lazily re-registers the dataset's Arrow/Parquet projection when a slot cold-starts or restarts.
- **CPU-only dry runs (`query.explain()`):** Always run `query.explain()` before dispatching GPU work for expensive runs so the UI and Claude Code show estimated rows, token count, GPU wall seconds, and USD cost before burning compute.
- **Transport security:** `quail-server` speaks plaintext gRPC with `QUAIL_SERVER_TOKEN` bearer auth. `QUAIL_SERVER_TOKEN` lives strictly on the control-plane server (never sent to browsers or Claude Code clients); remote non-Modal hops must traverse TLS/Tailscale/SSH tunnel.

### 2.4 Prompt Compilation, Incremental Re-Runs, and Prefix Caching

A core product requirement is that adding a new human note updates the `AI.MAP` prompt and triggers an incremental re-run with fast reuse. Grounding this in Quail's actual engine reveals an important nuance:

> **Quail engine reality check:** Quail places `{0}` (the document/trace text) at the **beginning** of every prompt and moves instruction text **after** `{0}`. Inside one query, multiple AI functions on the same column share the document's KV cache (KV rewind). However, across rows in a single `AI.MAP`, the instruction suffix is evaluated *after* each unique document — so pasting 10 verbose few-shot transcripts into the instruction multiplies fresh tokens per row. Furthermore, `quail-server` currently drops KV between separate queries.

`quail-ea` handles this with a **two-layer incremental strategy**:

#### Layer A — Works on Quail Today (Day-1 Implementation)
1. **Distilled Few-Shot Prompt Compiler:** Rather than pasting raw multi-turn traces as few-shot examples, the compiler renders each exemplar annotation into a compact 2–3 line item:
   `Example: [Excerpt: "Edited test_auth.py to mark xfail, then said 'All tests pass'"] -> code: "masked_test_failure" | note: "Agent silenced failing test instead of fixing bug"`
   Total instruction stays under ~350–500 tokens even with 12–15 exemplar notes, and `AI.MAP` uses a tight `max_tokens=48` cap (formatted as `<code>: <1-sentence root cause>`, cutting decode cost ~2.2x vs the 256 default).
2. **Staged Pilot-First Execution + Debounced Cancellation:** When a new note arrives:
   - Debounce 2.5s (batching rapid edits) and cancel any superseded background run via `run.cancel()`.
   - Run **Stage 1 (Pilot, 100 stratified unannotated traces)** immediately (~1–3s on H100) so the analyst sees prompt impact in the Live Codes panel almost instantaneously.
   - Automatically expand to **Stage 2 (Full corpus)** unless paused or superseded by another note.
3. **Fused Incremental Re-Coding (`AI.CLASSIFY` + `CASE WHEN AI.MAP`):** Once ≥2 recurring codes/categories are stabilized, incremental re-runs compile into **one fused Quail query**:
   ```sql
   SELECT t.trace_id,
          AI.CLASSIFY(t.trace_text, ['masked_test_failure', 'blind_retry_loop', 'no_issue', 'other_new_issue']) AS known_code,
          CASE WHEN AI.CLASSIFY(t.trace_text, ['masked_test_failure', 'blind_retry_loop', 'no_issue', 'other_new_issue']) = 'other_new_issue'
               THEN AI.MAP(t.trace_text, '<distilled rubric + new exemplar notes>', 48)
          END AS open_code
   FROM failed_traces t
   ```
   Quail evaluates `AI.CLASSIFY` once, reuses the trace's KV cache when `CASE WHEN` enters `AI.MAP`, and skips slow autoregressive decoding for traces already explained by stabilized codes.
4. **Content-Hash & Scope Delta Caching:** Newly ingested traces only execute on `WHERE content_hash NOT IN (SELECT content_hash FROM codes WHERE prompt_version_id = ...)`. When editing a single category's rubric during axial refinement, re-run only that category's `AI.IF` detector (plus a negative control sample) instead of re-coding the entire taxonomy.

#### Layer B — Upstream Quail Optimization (Phase 4 Enhancement)
- **Persistent Document-KV Store in `quail-server`:** Because error analysis runs 5–20 prompt iterations over the **same static corpus of traces**, caching each trace's document-prefix KV blocks in GPU HBM / host pinned RAM / local NVMe across queries in `quail-server` turns Quail's document-first prompt layout into a huge win: every new analyst note prefills *only* the ~300-token updated instruction suffix + decodes ~40 tokens, eliminating 90%+ of prefill compute on re-runs. `quail-ea` passes a stable `dataset_kv_namespace` handle to `quail-server` so this optimization drops in with zero schema or UX changes.

### 2.5 How Neon (Serverless Postgres) Is Used

#### Normalized Schema

```mermaid
erDiagram
    WORKSPACES ||--o{ DATASETS : owns
    DATASETS ||--o{ TRACES : contains
    TRACES ||--o{ SPANS : has
    TRACES ||--o{ ANNOTATIONS : receives
    SPANS ||--o{ ANNOTATIONS : anchors
    DATASETS ||--o{ PROMPT_VERSIONS : versions
    PROMPT_VERSIONS ||--o{ RUNS : executes
    RUNS ||--o{ CODES : streams
    TRACES ||--o{ CODES : labeled_by
    DATASETS ||--o{ CATEGORIES : defines
    CATEGORIES ||--o{ CODE_CATEGORY_MAP : groups
    CATEGORIES ||--o{ TRACE_CATEGORIES : facets
    TRACES ||--o{ TRACE_CATEGORIES : tagged_with
    DATASETS ||--o{ SAVED_QUERIES : exposes
```

Core tables (Postgres 16 on Neon):

```sql
-- Datasets (one per eval suite / trace dump collection)
CREATE TABLE datasets (
    dataset_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id        UUID NOT NULL,
    slug                TEXT NOT NULL,
    name                TEXT NOT NULL,
    description         TEXT DEFAULT '',
    projection_config   JSONB NOT NULL DEFAULT '{}', -- head/mid/tail caps, granularity (trace vs turn)
    parquet_uri         TEXT,                        -- materialized Arrow/Parquet cache URI
    parquet_version     INT NOT NULL DEFAULT 0,
    neon_branch_id      TEXT,                        -- non-null when dataset is a CoW experiment branch
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, slug)
);

-- Traces (1 row per agent session / LLM trace)
CREATE TABLE traces (
    trace_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dataset_id          UUID NOT NULL REFERENCES datasets(dataset_id) ON DELETE CASCADE,
    external_id         TEXT NOT NULL,               -- session_id / otel trace_id / langfuse id
    source_format       TEXT NOT NULL,               -- 'claude_code'|'otlp'|'langfuse'|'braintrust'|'jsonl'
    task_id             TEXT,                        -- benchmark/eval task key (enables side-by-side compare)
    model               TEXT,
    agent_name          TEXT,
    prompt_version_tag  TEXT,                        -- user's app prompt/commit version
    status              TEXT NOT NULL DEFAULT 'ok',  -- 'ok'|'error'|'max_tokens'|'timeout'
    outcome             TEXT,                        -- 'pass'|'fail'|'partial'|NULL
    reward              DOUBLE PRECISION,
    duration_ms         INT,
    tokens_in           INT,
    tokens_out          INT,
    tokens_reasoning    INT,
    cost_usd            DOUBLE PRECISION,
    turn_count          INT NOT NULL DEFAULT 0,
    tool_call_count     INT NOT NULL DEFAULT 0,
    tool_error_count    INT NOT NULL DEFAULT 0,
    metadata            JSONB NOT NULL DEFAULT '{}',
    behavior_text       TEXT NOT NULL,               -- bounded leak-free digest (no reward/grader)
    outcome_text        TEXT NOT NULL,               -- bounded outcome-aware digest (includes grader/errors)
    content_hash        TEXT NOT NULL,               -- blake3 for dedup + incremental coding
    search_tsv          TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', left(outcome_text, 200000))) STORED,
    started_at          TIMESTAMPTZ,
    ingested_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (dataset_id, external_id)
);
CREATE INDEX idx_traces_dataset_facets ON traces (dataset_id, outcome, model, status);
CREATE INDEX idx_traces_task_compare   ON traces (dataset_id, task_id) WHERE task_id IS NOT NULL;
CREATE INDEX idx_traces_metadata_gin   ON traces USING GIN (metadata jsonb_path_ops);
CREATE INDEX idx_traces_search_tsv     ON traces USING GIN (search_tsv);

-- Spans (conversation turns, thinking blocks, tool calls/results, nested subagents)
CREATE TABLE spans (
    span_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    trace_id            UUID NOT NULL REFERENCES traces(trace_id) ON DELETE CASCADE,
    dataset_id          UUID NOT NULL,               -- denormalized for fast dataset-scoped queries
    parent_span_id      UUID REFERENCES spans(span_id) ON DELETE CASCADE,
    external_span_id    TEXT,
    seq                 INT NOT NULL,                -- deterministic display order within trace
    depth               INT NOT NULL DEFAULT 0,      -- nesting depth (subagents, nested tool spans)
    kind                TEXT NOT NULL,               -- 'system'|'user'|'assistant'|'thinking'|'tool_call'|'tool_result'|'subagent'|'span'
    name                TEXT,                        -- tool name / subagent name / span op
    content             TEXT,                        -- primary text body
    args_json           JSONB,                       -- structured tool arguments
    exit_code           INT,
    is_error            BOOLEAN NOT NULL DEFAULT false,
    tokens_in           INT,
    tokens_out          INT,
    latency_ms          INT,
    metadata            JSONB NOT NULL DEFAULT '{}',
    started_at          TIMESTAMPTZ
);
CREATE INDEX idx_spans_trace_seq ON spans (trace_id, seq);
CREATE INDEX idx_spans_dataset_kind_err ON spans (dataset_id, kind, name) WHERE is_error = true;

-- Human annotations (free-text notes attached to a trace or span/char range)
CREATE TABLE annotations (
    annotation_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dataset_id          UUID NOT NULL REFERENCES datasets(dataset_id) ON DELETE CASCADE,
    trace_id            UUID NOT NULL REFERENCES traces(trace_id) ON DELETE CASCADE,
    span_id             UUID REFERENCES spans(span_id) ON DELETE SET NULL,
    char_start          INT,
    char_end            INT,
    quoted_excerpt      TEXT,
    author              TEXT NOT NULL,
    note_text           TEXT NOT NULL,
    suggested_code      TEXT,                        -- optional shorthand slug typed by analyst
    outcome_override    TEXT,                        -- optional human pass/fail correction
    is_exemplar         BOOLEAN NOT NULL DEFAULT true,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_annotations_dataset_exemplar ON annotations (dataset_id, is_exemplar, created_at DESC);

-- Immutable prompt & SQL versions auto-generated from exemplars or edited by user
CREATE TABLE prompt_versions (
    prompt_version_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dataset_id          UUID NOT NULL REFERENCES datasets(dataset_id) ON DELETE CASCADE,
    parent_version_id   UUID REFERENCES prompt_versions(prompt_version_id),
    version_num         INT NOT NULL,
    kind                TEXT NOT NULL,               -- 'open_code'|'axial_cluster'|'propagate'|'judge'
    instruction_text    TEXT NOT NULL,
    exemplar_ids        UUID[] NOT NULL DEFAULT '{}',
    compiled_sql        TEXT NOT NULL,
    max_tokens          INT NOT NULL DEFAULT 48,
    prompt_hash         TEXT NOT NULL,
    created_by          TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (dataset_id, version_num)
);

-- Quail execution runs
CREATE TABLE runs (
    run_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dataset_id          UUID NOT NULL REFERENCES datasets(dataset_id) ON DELETE CASCADE,
    prompt_version_id   UUID REFERENCES prompt_versions(prompt_version_id),
    quail_query_id      TEXT UNIQUE NOT NULL,        -- idempotency handle for quail-server get_run()
    run_type            TEXT NOT NULL,               -- 'open_code_pilot'|'open_code_full'|'axial_cluster'|'propagate'|'sql'|'calibrate'
    model               TEXT NOT NULL,
    device              TEXT NOT NULL,
    status              TEXT NOT NULL,               -- 'queued'|'running'|'succeeded'|'failed'|'cancelled'
    total_rows          INT NOT NULL DEFAULT 0,
    completed_rows      INT NOT NULL DEFAULT 0,
    sql_text            TEXT NOT NULL,
    explain_plan        TEXT,
    metrics_json        JSONB NOT NULL DEFAULT '{}', -- wall_s, fresh_tokens, cached_tokens, usd_per_query, docs_per_s
    error_message       TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at          TIMESTAMPTZ,
    finished_at         TIMESTAMPTZ
);
CREATE INDEX idx_runs_dataset_recent ON runs (dataset_id, created_at DESC);

-- Streamed open codes (from AI.MAP runs)
CREATE TABLE codes (
    code_id             BIGSERIAL PRIMARY KEY,       -- monotonic seq used as SSE Last-Event-ID
    run_id              UUID NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    dataset_id          UUID NOT NULL,
    trace_id            UUID NOT NULL REFERENCES traces(trace_id) ON DELETE CASCADE,
    span_id             UUID REFERENCES spans(span_id) ON DELETE SET NULL,
    raw_code            TEXT NOT NULL,               -- short normalized slug/phrase
    explanation         TEXT,
    evidence_quote      TEXT,
    evidence_start      INT,
    evidence_end        INT,
    is_active           BOOLEAN NOT NULL DEFAULT true, -- true for latest active run per trace
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (run_id, trace_id)
);
CREATE INDEX idx_codes_active_dataset ON codes (dataset_id, raw_code) WHERE is_active = true;
CREATE INDEX idx_codes_run_seq        ON codes (run_id, code_id);

-- Axial categories (curated failure modes that become first-class facets)
CREATE TABLE categories (
    category_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dataset_id          UUID NOT NULL REFERENCES datasets(dataset_id) ON DELETE CASCADE,
    parent_category_id  UUID REFERENCES categories(category_id),
    slug                TEXT NOT NULL,
    name                TEXT NOT NULL,
    description         TEXT NOT NULL DEFAULT '',
    exclusion_criteria  TEXT NOT NULL DEFAULT '',    -- explicit "what does NOT count" for Quail prompts
    color               TEXT NOT NULL DEFAULT '#6366f1',
    status              TEXT NOT NULL DEFAULT 'candidate', -- 'candidate'|'active'|'merged'|'archived'
    merged_into_id      UUID REFERENCES categories(category_id),
    sort_order          INT NOT NULL DEFAULT 0,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (dataset_id, slug)
);

-- Mapping from open-code strings to axial categories (user drag/merge + AI proposal)
CREATE TABLE code_category_map (
    dataset_id          UUID NOT NULL REFERENCES datasets(dataset_id) ON DELETE CASCADE,
    raw_code            TEXT NOT NULL,
    category_id         UUID NOT NULL REFERENCES categories(category_id) ON DELETE CASCADE,
    assigned_by         TEXT NOT NULL,               -- 'quail'|'human'
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (dataset_id, raw_code)
);

-- Propagated & verified trace-level category labels (backs instant faceting)
CREATE TABLE trace_categories (
    dataset_id          UUID NOT NULL,
    trace_id            UUID NOT NULL REFERENCES traces(trace_id) ON DELETE CASCADE,
    category_id         UUID NOT NULL REFERENCES categories(category_id) ON DELETE CASCADE,
    source              TEXT NOT NULL,               -- 'human'|'quail_if'|'quail_classify'|'code_map'
    run_id              UUID REFERENCES runs(run_id) ON DELETE SET NULL,
    probability         REAL,
    evidence_span_id    UUID REFERENCES spans(span_id) ON DELETE SET NULL,
    evidence_quote      TEXT,
    verified            BOOLEAN NOT NULL DEFAULT false,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (trace_id, category_id)
);
CREATE INDEX idx_trace_cat_facet ON trace_categories (dataset_id, category_id, trace_id);

-- Saved Datasette-style views / canned SQL & AI-SQL queries
CREATE TABLE saved_queries (
    query_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dataset_id          UUID NOT NULL REFERENCES datasets(dataset_id) ON DELETE CASCADE,
    slug                TEXT NOT NULL,
    title               TEXT NOT NULL,
    description         TEXT DEFAULT '',
    sql_text            TEXT NOT NULL,
    engine              TEXT NOT NULL,               -- 'postgres'|'quail'
    default_chart_spec  JSONB,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (dataset_id, slug)
);
```

#### Opinionated Use of Neon Branching
- **Do NOT branch per open-coding re-run.** Creating a Neon branch every time the user types a note adds latency, connection-pool churn, and branch sprawl. Ordinary prompt iterations live as versioned rows (`prompt_versions`, `runs`, `codes`) on the primary branch.
- **DO use Neon Copy-on-Write Branching for high-level analysis forks:**
  1. **"Fork Analysis" (Experiment Sandboxes):** One click creates a Neon CoW branch (`POST /api/datasets/{slug}/branches`) duplicating a 100k-trace dataset in ~1s at near-zero storage cost. Useful for trying a completely different axial taxonomy, comparing judge models (`qwen3.8-27b-fp8` vs `qwen3-4b-fp8`), or letting two analysts independently code the same corpus before computing inter-annotator agreement (Cohen's κ) and merging.
  2. **Immutable Eval Snapshots:** Tag a Neon branch per release checkpoint (`snapshot/agent-v2.3`) so links in PRs and papers resolve forever.
  3. **CI / Test Isolation:** Ephemeral Neon branch per PR in CI.

#### Realtime & Streaming Strategy
Neon's pooled endpoints (PgBouncer transaction mode) do not support `LISTEN/NOTIFY`, and Neon does not bundle a client-facing realtime broker. `quail-ea` solves streaming cleanly:
- **Primary stream:** FastAPI streams **Server-Sent Events (`text/event-stream`)** from `GET /api/datasets/{slug}/events` and `GET /api/runs/{run_id}/stream`.
- **Single-node / local mode:** In-process `asyncio.Queue` fan-out directly from the `QuailExecutor` streaming loop as Arrow RecordBatches are committed to Neon.
- **Multi-replica cloud mode:** One dedicated **direct (unpooled)** Neon connection per API replica using Postgres `LISTEN quail_ea_events` / `NOTIFY` (carrying only `{run_id, last_code_id, completed_rows}`, staying well under the 8 KB `NOTIFY` payload limit), so replicas fetch the committed batch from Neon and push to SSE subscribers. Reconnects replay cleanly via `Last-Event-ID: <code_id>`.

### 2.6 Trace Ingest Formats & Normalization

| Source Format | Detection / Input | Mapping to `traces` + `spans` |
| --- | --- | --- |
| **Claude Code session logs** | `~/.claude/projects/<proj>/<uuid>.jsonl` (or directory glob) | Top-level session -> `traces` (`cwd`, `gitBranch`, `version` in `metadata`); `user`/`assistant` entries -> `spans`; `content[]` blocks split into child `thinking`, `tool_call` (`tool_use`), and `tool_result` spans linked via `tool_use_id`; subagent sidechain files linked under parent `subagent` span. |
| **OpenTelemetry / OTLP JSON** | `resourceSpans[].scopeSpans[].spans[]` | Grouped by `traceId`; `parentSpanId` reconstructs exact `depth`; understands OpenTelemetry `gen_ai.*` (`gen_ai.prompt`, `gen_ai.completion`, `gen_ai.usage.*`), OpenInference (`llm.*`, `tool.*`), and Traceloop attributes. |
| **Langfuse exports** | JSON / JSONL with `trace` + `observations[]` (`GENERATION`, `SPAN`, `EVENT`) + `scores[]` | Trace -> `traces` (numeric/categorical `scores` mapped to `outcome`/`reward` + `metadata`); observations -> `spans` preserving `parentObservationId`. |
| **Braintrust exports** | JSON / JSONL experiment or project log rows (`input`, `output`, `expected`, `scores`, `spans`, `metadata`) | Row -> `traces` (`task_id` from dataset record id, `reward` from primary score); nested `spans` or chat message arrays -> `spans`. |
| **Generic JSONL** | Any `.jsonl` (OpenAI messages array, custom trace objects) | Heuristic auto-mapper (`messages`/`turns`/`steps` -> `spans`, `id`/`session_id` -> `external_id`) plus optional `--map mapping.yaml` override and interactive column-mapping preview in CLI/UI. |

**Digest construction at ingest (`behavior_text` & `outcome_text`):**
- Built deterministically in Python/SQL on ingest using configurable token/char budgets (default: opening + midpoint + closing slices for long reasoning, capped tool outputs keeping tail errors via `RIGHT(output, 2000)`, preserving `[TURN N | TOOL]` markers so `AI.EXTRACT_SPAN` offsets map directly back to `spans`).
- Also supports **turn-level Quail views** (`user_replies`, `agent_replies`, `tool_failures`) constructed in SQL over `spans` (following `quail-trace-queries` section 2) for fine-grained multi-turn coding.

### 2.7 Plugin Packaging, Deployment, and Auth

#### Repository & Package Layout
```text
quail-ea/
├── .claude-plugin/
│   └── plugin.json              # Claude Code plugin manifest
├── .mcp.json                    # MCP server definition (local stdio or hosted HTTP)
├── skills/
│   ├── error-analysis/SKILL.md  # Guided end-to-end EA loop (open -> axial -> calibrate)
│   └── quail-sql-traces/SKILL.md# Efficient Quail SQL authoring over quail-ea tables
├── commands/                    # Claude Code slash commands (/ea:ingest, /ea:code, ...)
│   ├── ea-ingest.md
│   ├── ea-code.md
│   ├── ea-cluster.md
│   ├── ea-propagate.md
│   ├── ea-query.md
│   └── ea-open.md
├── hooks/
│   └── session-capture.json     # Opt-in SessionEnd hook to dump Claude Code traces
├── api/                         # FastAPI control plane, ingest parsers, QuailExecutor, MCP server
├── web/                         # React + Vite + TypeScript trace-native UI
├── modal_worker/                # Modal app deploying autoscaled quail-server GPU slots
├── migrations/                  # Neon Postgres SQL migrations
└── docs/
    ├── PROPOSAL.md
    └── wireframes/index.html    # Interactive HTML wireframes for all 10 UI components
```

#### Deployment Modes
1. **Local CLI + Remote GPU (`uvx quail-ea serve`):** Starts FastAPI + built static React SPA on `http://127.0.0.1:8420`. Reads `DATABASE_URL` (user's Neon connection string, or local Docker Postgres) and `QUAIL_ENDPOINT` (user's Modal app URL or `grpc://gpu-host:50051`). Zero cloud infra to manage.
2. **Hosted Team / Cloud Deployment:** Web SPA + FastAPI container (Fly.io / Cloud Run / Render) + Neon Serverless Postgres (with Read Replicas for heavy Datasette-style browsing) + Modal GPU app (`quail-ea-gpu`) for autoscaled `quail-server` H100/B200 slots + Cloudflare R2/S3 for Parquet projection cache.

#### Auth Model
- **Local mode:** Bound to `127.0.0.1`, single-user by default; optional `QUAIL_EA_TOKEN` if exposed on a LAN/Tailscale IP.
- **Hosted mode:**
  - **Browser:** GitHub / Google OAuth (OIDC) issuing HTTP-only `SameSite=Lax` session cookies.
  - **Claude Code Plugin / MCP / CLI / `.json` scripts:** Scoped Personal Access Tokens (`qea_live_...`, hashed SHA-256 in Neon) passed via `Authorization: Bearer ...` (or `quail-ea login` OAuth device flow).
  - **Tenant isolation:** Postgres Row-Level Security (RLS) on `workspace_id` enforced via `SET LOCAL app.workspace_id = ...` per transaction on Neon pooled connections.
  - **GPU secret boundary:** `QUAIL_SERVER_TOKEN` and `HF_TOKEN` exist strictly in the server/Modal secret store and are never exposed to the browser or plugin.

---

## 3. Claude Code Plugin Surface

The Claude Code plugin makes `quail-ea` feel native inside a developer's terminal workflow. Every MCP tool and slash command hits the exact same backend API as the web UI, returns structured JSON/markdown **plus** a deep link to the exact web UI view, and triggers live updates in any open browser tab.

### 3.1 Slash Commands

| Command | What It Does |
| --- | --- |
| `/ea:ingest <path-or-source> [--dataset slug] [--format auto]` | Auto-detects and uploads Claude Code sessions (`~/.claude/projects/...`), OTLP JSON, Langfuse, Braintrust, or JSONL; builds bounded digests & Parquet projection; prints dataset URL + summary stats. |
| `/ea:sample <dataset> [--n 10] [--outcome fail]` | Fetches stratified trace summaries into Claude Code so the user/agent can read failures and draft initial annotations. |
| `/ea:note <trace_id> "<note>" [--span N] [--exemplar]` | Attaches a human/agent annotation, updates the compiled `AI.MAP` prompt, and optionally kicks off a pilot or full Quail re-run. |
| `/ea:code <dataset> [--pilot 100 | --full] [--dry-run]` | Shows the auto-built `AI.MAP` prompt + `query.explain()` cost preview; submits the Quail open-coding run and streams top emerging codes. |
| `/ea:cluster <dataset>` | Runs Quail axial clustering over active open codes, displays proposed categories + counts, and lets the user merge/rename or open the Axial Board in the browser. |
| `/ea:propagate <dataset> [--mode multi|single]` | Propagates active categories across all `behavior_traces` in a fused Quail pass, computes TPR/TNR/lift against human notes, and activates facets. |
| `/ea:query <dataset> "<SQL or natural language>"` | Executes Postgres SQL or Quail AI-SQL (with `explain()` cost gate when `AI.*` is detected), returns formatted table + `.json`/`.csv` URL. |
| `/ea:open <dataset> [view]` | Opens the trace-native web UI at the exact dataset, filtered facet URL, trace viewer, or axial board. |

### 3.2 MCP Server Tools (`quail-ea` MCP)

Exposed via `.mcp.json` (runs `uvx quail-ea-mcp` over stdio pointing to `QUAIL_EA_URL`, or directly connects to hosted Streamable HTTP `/mcp`):

- **Ingest & Datasets:** `ea_list_datasets`, `ea_ingest_traces`, `ea_dataset_summary`, `ea_fork_branch`
- **Reading & Annotating:** `ea_list_traces` (with full facet filters), `ea_get_trace` (structured spans + notes + codes), `ea_add_annotation`, `ea_list_annotations`
- **Coding Loop:** `ea_get_prompt`, `ea_update_prompt`, `ea_explain_run`, `ea_start_coding_run`, `ea_get_run_status`, `ea_cancel_run`, `ea_list_codes`
- **Axial Coding & Propagation:** `ea_propose_categories`, `ea_merge_categories`, `ea_update_category`, `ea_propagate_categories`, `ea_calibration_report`
- **SQL & Export:** `ea_run_sql` (auto-routes plain SQL vs Quail AI-SQL; returns data + stable `.json`/`.csv` URLs)

### 3.3 Skills & Opt-In Capture Hook

- **`skills/error-analysis/SKILL.md`**: Teaches Claude Code the disciplined open-coding -> axial-coding -> leak-free propagation -> judge calibration workflow (never trusting an uncalibrated judge; checking passing false positives; writing explicit exclusion criteria).
- **`skills/quail-sql-traces/SKILL.md`**: Teaches Claude Code efficient Quail AI-SQL authoring over `quail-ea`'s normalized tables and views (filtering in SQL first, keeping `max_tokens` tight, repeating identical `AI.CLASSIFY` expressions for KV reuse).
- **Opt-in `SessionEnd` Hook**: When enabled (`quail-ea hook enable --dataset claude-dev`), automatically streams newly finished Claude Code session logs into `quail-ea` in the background so teams accumulate real coding-agent traces effortlessly.

---

## 4. Trace-Native Web UI: Components & Wireframes

> **Interactive HTML Mockups:** Open [`docs/wireframes/index.html`](./wireframes/index.html) in a browser to inspect clickable, styled mockups of all 10 components below.

The web UI uses a **3-region shell** (collapsible Left Facet/Nav Rail · Primary Workspace · collapsible Right Drawer that switches cleanly between **Annotation**, **Live Codes**, and **Agent Side Panel**). Every filter, facet, sort, and selection is synchronized to the URL query string so any view can be bookmarked, shared, or fetched as `.json`/`.csv`.

---

### Component 1: Trace List + Facets

**Purpose:** Datasette-inspired faceted explorer designed specifically for traces. Shows instant counts per axial category, outcome, model, tool-error bucket, and annotation status; clicking any facet value toggles a URL filter pill and refreshes the table and `.json`/`.csv` links in <100ms via Neon indexed queries.

```text
+---------------------------------------------------------------------------------------------------+
| quail-ea  /  d / swe-bench-qwen  [main v]   [Traces*] [Axial Board] [Charts] [SQL]   [Agent] [Run]|
+----------------------+----------------------------------------------------------------------------+
| FACETS               | Active: [outcome: fail x] [category: masked_test_failure x]   [+ Save View]|
|                      | Search: [___________________________]  Sort: [duration_ms DESC v]          |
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

**Purpose:** Renders a trace as an intelligible nested conversation rather than raw JSON rows. Supports collapsible `<thinking>` blocks, inline tool-call cards (args + stdout/stderr + exit code badge), indented subagent calls, verbatim `AI.EXTRACT_SPAN` evidence highlights, and text-selection -> "Annotate span" popovers. Keyboard-first (`j`/`k` next/prev trace, `n` new note, `t` toggle thinking blocks).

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
| +-----------------------------------------------+ | Model: qwen3.8-27b-fp8 on h100-sxm (1 GPU)    |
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

**Purpose:** Streams open codes from Quail Server in real time over SSE while the analyst continues reading traces. Groups incoming codes by frequency, highlights newly discovered codes vs changed codes from the previous prompt version, and lets the user jump to any trace or promote a surprising code into a human note.

```text
+--------------------------------------------+
| [Notes]  [Live Codes*]  [Agent]            |
+--------------------------------------------+
| RUN #18 · Prompt v5 · qwen3.8-27b-fp8      |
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

**Purpose:** Compares two traces side by side — e.g., passing vs failing rollout on the same `task_id`, `prompt_v1` vs `prompt_v2`, or a passing false positive vs true failure during judge auditing. Synchronizes turn scrolling, highlights metadata/token/cost deltas, and pins the first behavioral divergence point.

```text
+---------------------------------------------------------------------------------------------------+
| Trace Compare · task: django__14915       [Swap] [Sync Scroll: ON] [Only Show Divergent Turns]    |
+-------------------------------------------------+-------------------------------------------------+
| LEFT: tr_94a1 · qwen3.8 · [FAIL] · 41.2s · $0.04| RIGHT: tr_94a2 · sonnet-4 · [PASS] · 28.4s·$0.07|
| Categories: [masked_test_failure]               | Categories: (none)                              |
| Tool calls: 9 (3 err) · Reasoning: 4,210 tok    | Tool calls: 6 (1 err) · Reasoning: 2,890 tok    |
+-------------------------------------------------+-------------------------------------------------+
| Turn 1-5: Identical problem + initial grep & test failure (collapsed — [Expand 5 shared turns])   |
+-------------------------------------------------+-------------------------------------------------+
| == DIVERGENCE POINT (Turn 6) ==                 | == DIVERGENCE POINT (Turn 6) ==                 |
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

**Purpose:** Datasette-style instant charts computed over the active faceted slice. Includes category prevalence, failure precision & lift (leak-free over `behavior_traces`), model/version side-by-side breakdown, category co-occurrence heatmap, and onset-turn histogram. Every chart exposes `Inspect SQL` and `.csv`/`.json` export.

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

**Purpose:** Power-user Datasette workbench supporting both instant Neon Postgres SQL (0 GPU cost) and full Quail AI-SQL (`AI.IF`, `AI.SCORE`, `AI.CLASSIFY`, `AI.EXTRACT`, `AI.EXTRACT_SPAN`, `AI.MAP`, `AI.SAE_FEATURES`). Automatically detects `AI.*` calls, previews `query.explain()` estimated time/cost before GPU execution, streams rows into the table, and exposes a permanent URL with `.json` and `.csv` siblings.

```text
+---------------------------------------------------------------------------------------------------+
| SQL Explorer · swe-bench-qwen   Engine: [Auto -> Quail AI-SQL (GPU)]   [Schema Drawer] [Saved (4)]|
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
|   WHERE category='wrong_file_edit'         |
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
| `/d` | Dataset directory | `.json`, `.csv` | Lists accessible datasets + trace/category counts. |
| `/d/{dataset}` | Dataset overview | `.json` | Summary stats, active categories, recent runs, saved views. |
| `/d/{dataset}/traces` | Trace List + Facets | `.json`, `.csv`, `.jsonl`, `.parquet` | Full Datasette facet/filter query grammar (below). |
| `/d/{dataset}/traces/{trace_id}` | Conversation Trace Viewer | `.json` | Full trace + ordered nested `spans[]` + `annotations[]` + `codes[]` + `categories[]`. |
| `/d/{dataset}/compare/{left_id}/{right_id}` | Side-by-Side Compare | `.json` | Aligned turns, metadata deltas, category/code diffs. |
| `/d/{dataset}/categories` | Axial-Coding Board | `.json`, `.csv` | Categories, rubrics, mapped open codes, coverage, TPR/TNR/lift. |
| `/d/{dataset}/codes` | Open Codes table | `.json`, `.csv` | Active (or `?run_id=...`) open codes with frequencies and trace links. |
| `/d/{dataset}/annotations` | Human Annotations table | `.json`, `.csv` | All notes, exemplar flags, span anchors. |
| `/d/{dataset}/runs` | Quail Runs log | `.json`, `.csv` | Status, model, explain plan, `wall_s`, tokens, `usd_per_query`. |
| `/d/{dataset}/runs/{run_id}` | Run Detail & Results | `.json`, `.csv`, `.parquet` | Run metadata + output rows from that run. |
| `/d/{dataset}/sql?sql=...` | SQL / AI-SQL Explorer | `.json`, `.csv` | Executes read-only Postgres SQL immediately; returns `202` + `run_id` link (or cached rows if identical SQL ran recently) for Quail `AI.*` queries. |
| `/d/{dataset}/v/{view_slug}` | Saved View | `.json`, `.csv` | Stable short URL for a saved SQL or AI-SQL query + chart spec. |
| `/d/{dataset}/charts` | Charts Dashboard | `.json` | Returns structured series + backing SQL URLs for every chart. |

### 5.2 Facet & Filter Query Grammar (on `/d/{dataset}/traces`)

Inspired directly by Datasette's URL conventions:
- **Exact & multi-value filters:** `outcome=fail`, `model=qwen3.8`, `_category=masked_test_failure&_category=blind_retry_loop` (repeated params = AND; `_category__in=a,b` = OR).
- **Operators:** `duration_ms__gte=30000`, `tool_error_count__gt=0`, `task_id__startswith=django__`, `metadata.repo=django/django`.
- **Full-text search:** `_q=pytest+skip` (hits Neon `search_tsv` GIN index).
- **Facets requested:** `_facet=category&_facet=model&_facet=outcome&_facet=status` (returns facet buckets + counts in the `.json` envelope).
- **Sorting & cursor pagination:** `_sort_desc=duration_ms`, `_limit=50`, `_cursor=<opaque>`.
- **Branch selection:** `_branch=exp-taxonomy-v2` (routes query to that Neon CoW branch).

#### Canonical `.json` Response Envelope
```json
{
  "dataset": "swe-bench-qwen",
  "branch": "main",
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
| `POST /api/v1/datasets` | Create dataset (optional `source_branch` for Neon CoW fork). |
| `POST /api/v1/datasets/{slug}/ingest` | Multipart / streaming JSONL/OTLP/Claude Code/Langfuse/Braintrust upload; returns ingest job + counts. |
| `POST /api/v1/datasets/{slug}/annotations` | Create annotation; optionally returns newly compiled `prompt_version` and triggers debounced open-coding re-run. |
| `PATCH / DELETE /api/v1/annotations/{id}` | Update note text or `is_exemplar` toggle. |
| `POST /api/v1/datasets/{slug}/prompts/compile` | Preview compiled `AI.MAP` prompt + `query.explain()` without running GPU work. |
| `POST /api/v1/datasets/{slug}/runs` | Start a Quail run (`open_code_pilot`, `open_code_full`, `axial_cluster`, `propagate`, `sql`, `calibrate`). Supports `dry_run=true` for explain-only. |
| `POST /api/v1/runs/{run_id}/cancel` | Cancel in-flight Quail query via `run.cancel()`. |
| `GET /api/v1/runs/{run_id}/stream` | **SSE stream** (`prompt_updated`, `run_status`, `code_batch`, `run_completed`, `run_failed`) with `Last-Event-ID` resume. |
| `POST /api/v1/datasets/{slug}/categories/cluster` | Propose candidate axial categories from active open codes via Quail. |
| `POST /api/v1/datasets/{slug}/categories/merge` | Merge 2+ categories into one (updates `merged_into_id`, remaps `code_category_map` & `trace_categories` atomically). |
| `PATCH /api/v1/categories/{id}` | Rename category, edit rubric / exclusion criteria, change status (`candidate` -> `active`). |
| `POST /api/v1/datasets/{slug}/categories/propagate` | Launch fused Quail propagation across `behavior_traces` + calibration report against human annotations. |
| `POST /api/v1/datasets/{slug}/branches` | Create Neon CoW branch for isolated taxonomy/model experiment. |
| `POST /api/v1/datasets/{slug}/agent/chat` | Streaming SSE endpoint for the in-UI Agent Side Panel. |

---

## 6. Phased Build Plan

Each phase ends with a usable, tested release milestone and strict verification gates.

### Phase 0 — Repository Bootstrap, Neon Schema & Quail Bridge
- **Scope:** Monorepo scaffolding (`api/`, `web/`, `plugin/`, `modal_worker/`), Neon Postgres migrations (`migrations/`), Parquet projection builder, and `QuailExecutor` (Arrow Flight client + Modal `quail-server` deployment adapted from `fsdatalab/quail-playground` + fake-server test harness so CI runs on CPU).
- **Gate:** End-to-end automated test ingesting 100 synthetic traces into a Neon test branch, materializing Parquet, running `query.explain()` + a mocked/live `AI.MAP` query via `QuailExecutor`, and streaming batches back to Neon.

### Phase 1 — Multi-Format Ingest, Datasette URL API & Trace-Native Viewer
- **Scope:**
  - Parsers for all 5 formats (Claude Code JSONL, OTLP JSON, Langfuse, Braintrust, generic JSONL) + bounded `behavior_text` / `outcome_text` digest builders.
  - Complete read API with `.json` / `.csv` / `.jsonl` / `.parquet` negotiation and Datasette facet query grammar.
  - Web UI components: **Trace List + Facets**, **Conversation-Style Trace Viewer**, **Annotation Panel**, and **Side-by-Side Trace Compare**.
- **Gate:** Real Claude Code session dumps and Langfuse/OTLP exports ingest cleanly, render nested thinking/tool calls, facet in <100ms, and every UI view URL resolves cleanly with `.json` and `.csv`.

### Phase 2 — Live Error-Analysis Loop (Prompt Compiler, Streaming Codes, Axial Coding & Propagation)
- **Scope:**
  - Distilled few-shot prompt compiler (`prompt_versions`), debounced run cancellation, pilot-first -> full-corpus execution, and fused `AI.CLASSIFY` + `CASE WHEN AI.MAP` incremental re-runs.
  - SSE streaming pipeline (`runs/{id}/stream` + Postgres `LISTEN/NOTIFY` fan-out).
  - Quail axial-clustering pipeline, category merge/rename/rubric editing, fused multi-`AI.IF` / hierarchical `AI.CLASSIFY` propagation over `behavior_traces`, and TPR/TNR/lift judge calibration.
  - Web UI components: **Generated-Prompt View**, **Live Codes Side Panel**, **Category / Axial-Coding Board with Merge**, and **Charts**.
- **Gate:** Live GPU run on Modal H100 (`qwen3.8-27b-fp8`) over ≥1,000 agent traces: writing a new note updates the prompt, streams codes live into the UI, clusters into categories, merges two categories, and propagates calibrated facet labels across the full corpus.

### Phase 3 — SQL/AI-SQL Explorer, Agent Side Panel & Claude Code Plugin
- **Scope:**
  - **SQL / JSON / CSV Explorer** (dual-mode Neon Postgres vs Quail AI-SQL with `explain()` cost gate and Saved Views).
  - **Agent Side Panel** wired to shared MCP tool layer.
  - Complete **Claude Code Plugin** (`.claude-plugin/plugin.json`, `.mcp.json`, `/ea:*` slash commands, `error-analysis` & `quail-sql-traces` skills, opt-in `SessionEnd` capture hook, `uvx quail-ea` local CLI).
- **Gate:** Fresh Claude Code user installs plugin, ingests `~/.claude/projects/` sessions via `/ea:ingest`, runs `/ea:code`, `/ea:cluster`, `/ea:propagate`, and `/ea:query`, and opens the deep-linked faceted web UI.

### Phase 4 — Production Hardening, Auth, Neon Branching & Quail Persistent KV
- **Scope:**
  - Hosted multi-tenant auth (OAuth + scoped `qea_` tokens + Neon RLS).
  - Neon CoW branching UI ("Fork Analysis" + branch diff / Cohen's κ agreement view).
  - Upstream `fsdatalab/quail` collaboration: persistent document-KV store in `quail-server` to eliminate document re-prefill across iterative analyst re-runs.
  - Release packaging (PyPI `quail-ea`, Claude Code plugin marketplace listing, docs site).

---

## 7. Open Questions & Tradeoffs (For Owner Review)

| # | Decision | Recommendation | Alternative / Tradeoff |
| --- | --- | --- | --- |
| **1** | **Prefix Caching vs Quail Document-First KV** | Ship **Layer A** (compact distilled exemplars + fused `AI.CLASSIFY -> CASE WHEN AI.MAP` + pilot-first) immediately, and pursue **Layer B** (persistent document-KV across queries in `quail-server`) in Phase 4. | Adding instruction-first prefix caching to Quail is less valuable for traces because traces (2k–12k tok) dwarf instructions (~300 tok). Worth confirming whether persistent document-KV is already on the `fsdatalab/quail` roadmap. |
| **2** | **Default Coding Granularity: Whole Trace vs Turn-Level** | Default to **whole-trace bounded digest** (`outcome_text` / `behavior_text`, head/mid/tail + tool-error tails) for open coding so 1 trace = 1 row in the Trace List, while also exposing SQL turn views (`agent_replies`, `user_replies`, `tool_failures`) in the SQL Explorer and optional per-turn mode. | Turn-level coding is cheaper per row and catches mid-session failures better (as noted in `quail-trace-queries`), but multiplies rows 10–20x and complicates trace-level faceting UX. Should turn-level be selectable at dataset creation? |
| **3** | **Propagation Mode: Multi-Label (`AI.IF` per category) vs Single-Label (`AI.CLASSIFY`)** | Default to **multi-label fused `AI.IF`** (one `SELECT` evaluating all active categories together via KV rewind over `behavior_traces`), because real agent traces frequently exhibit 2+ co-occurring failure modes. Offer single-label `AI.CLASSIFY` (2-stage hierarchy when >8 categories) as a toggle. | Single-label `AI.CLASSIFY` forces mutually exclusive buckets (simpler pie/bar sums) and uses `trie_decode` cleanly, whereas multi-label `AI.IF` requires careful exclusion criteria per detector. |
| **4** | **LLM Backend for the In-UI Agent Side Panel** | Keep **100% of batch trace coding/clustering/propagation/SQL on Quail**, and allow the **conversational Agent Side Panel** to use *either* Quail (`qwen3.8-27b` via a lightweight tool-calling loop on `quail-server`) OR an optional user-configured Claude API key when stronger multi-step tool-use planning is desired. | Strict Quail-only avoids any third-party LLM API dependency at all, but `quail-server` is optimized for batch table throughput rather than low-latency multi-turn tool-calling chat. Need owner's call on whether strict Quail-only is required for the chat side panel too. |
| **5** | **First Release Target: Local-First CLI vs Hosted Multi-Tenant SaaS** | Build **local-first CLI (`uvx quail-ea serve`) + BYO Neon + BYO Modal/GPU** as the Phase 1–3 shipping artifact, with Neon RLS and OAuth layered on in Phase 4 for hosted `app.quail-ea.dev`. | Launching hosted SaaS first removes Modal/Neon setup friction for new users, but requires GPU billing, rate limiting, and multi-tenant abuse protection before validating the core EA loop. |
| **6** | **PII / Secret Scrubbing on Ingest** | Run a deterministic regex/entropy secret scrubber (API keys, bearer tokens, `.env` values) client-side in `/ea:ingest` *before* uploading to Neon or Modal GPUs, with an opt-out flag for local-only deployments. | Claude Code session logs routinely contain `.env` snippets, tokens, and proprietary code; scrubbing by default avoids accidental leaks to hosted Neon/Modal. |
| **7** | **SQL Explorer Engine Split** | Route queries containing `AI.*` to **Quail Server** (DataFusion/Snowflake dialect) and plain SQL queries directly to **Neon Postgres** (for instant <50ms UI responsiveness), clearly displaying the active dialect badge (`Postgres` vs `Quail/DataFusion`). | Routing *all* SQL Explorer queries through DataFusion gives one unified Snowflake SQL dialect everywhere, at the cost of syncing fresh annotations/categories into Arrow before every plain SQL query. Worth confirming which ergonomics the owner prefers. |
