# quail-ea

Error-analysis workbench and Claude Code plugin powered by [Quail](https://github.com/fsdatalab/quail) (`qwen4-35b-a3b-fp8` AI-SQL on GPUs) and [LanceDB](https://lancedb.com) (open Arrow-native storage on local disk or S3/R2).

## Quickstart

```bash
# Install Python backend + build React/Vite web UI
uv sync --extra dev
cd web && npm install && npm run build && cd ..

# Launch with 60 real multi-turn trajectories from internlm/WildClawBench-Trajectories (MIT)
uv run quail-ea demo
# Or pull all 720 trajectories across all 12 frontier models:
# uv run quail-ea demo --runs all --tasks 60
# Open http://127.0.0.1:8420
```

### Import your own dumped traces

Supports **Claude Code** (`~/.claude/projects/...`), **Codex CLI** (`~/.codex/sessions/...`), **Cursor** (`~/.cursor/...`), **Antigravity**, **OpenClaw / WildClawBench**, **OpenTelemetry / OTLP JSON**, **Langfuse**, **Braintrust**, and **generic JSONL** (single files, folders, or `.zip` archives via CLI or the UI's **Upload traces** button):

```bash
uv run quail-ea import ~/.claude/projects/my-project/ --dataset claude-dev
uv run quail-ea serve
```

### Connect to Quail on a GPU (Modal H100 or Remote Self-Hosted)

No local CUDA GPU or `quail-engine` install is needed on your laptop — `quail-ea` talks directly to a remote GPU worker over Arrow Flight gRPC (`quail-server`) or authenticated HTTPS (`modal_worker/app.py`):

```bash
# Option 1: Modal H100 worker (builds fsdatalab/quail from `main`, runs qwen4-35b-a3b-fp8 on H100!)
modal deploy modal_worker/app.py
# Copy the printed https://<workspace>--quail-ea-gpu-quailworker-web.modal.run URL:
QUAIL_EA_QUAIL_SERVER_TOKEN=<token> \
  uv run quail-ea demo --quail-endpoint https://<workspace>--quail-ea-gpu-quailworker-web.modal.run

# Option 2: Self-hosted GPU box (install Quail from `main`, forward port 50051 via SSH/Tailscale)
# On GPU host:
#   git clone https://github.com/fsdatalab/quail.git && cd quail && tools/build.sh
#   uv run --no-sync quail-server --model qwen4-35b-a3b-fp8 --device h100-sxm --listen 127.0.0.1:50051
uv run quail-ea demo --quail-endpoint grpc://127.0.0.1:50051 --model qwen4-35b-a3b-fp8
```

### Install as a Claude Code Plugin

```bash
claude --plugin-dir /path/to/error-analysis-plugin-quail
```

Exposes `/ea:import`, `/ea:code`, `/ea:axial`, `/ea:query`, skills (`error-analysis`, `quail-sql-traces`), the `quail-ea` MCP server (`quail-ea-mcp`), and an opt-in `SessionEnd` hook (`hooks/session-capture.json`).

## Datasette-Style URLs

Every view exposes `.json`, `.csv`, `.jsonl`, and `.parquet` siblings:
- `/d.json` — datasets
- `/d/{dataset}/traces.json?outcome=fail&axial_code=masked_test_failure` (`.csv`, `.jsonl`, `.parquet`)
- `/d/{dataset}/traces/{trace_id}.json` — full sequential turns, spans, notes, open code, and axial codes
- `/d/{dataset}/compare/{left_id}/{right_id}.json` — structural + Quail `AI.MAP` semantic divergence
- `/d/{dataset}/axial-codes.json`, `/d/{dataset}/open-codes.json`, `/d/{dataset}/charts.json`, `/d/{dataset}/sql.json?sql=...`

## Inspiration

- **UI & Agent Workspace:** Inspired by Simon Willison's [Datasette](https://datasette.io), [`datasette-agent`](https://github.com/datasette/datasette-agent), and [`datasette-charts`](https://charts.datasette.io/docs/) — stable bookmarkable URLs with `.json`/`.csv` exports, simple inline filter boxes, annotated charts with inspectable SQL, and the `1/3 Chat | 2/3 Live Panel` agent workspace — adapted for nested, multi-turn agent traces.
- **Interactive Cross-Filtered Charts:** Powered by and inspired by UW IDL's [Mosaic](https://idl.uw.edu/mosaic/) (`@uwdata/mosaic-core`, `@uwdata/vgplot`, `@uwdata/mosaic-spec`), compiling interactive bar toggles and interval brushes directly to Arrow IPC SQL queries over LanceDB tables.
