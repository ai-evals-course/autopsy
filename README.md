# quail-ea

`quail-ea` runs error analysis on LLM and agent traces (recorded multi-turn execution logs). The tool combines [Quail](https://github.com/fsdatalab/quail) (an AI-SQL engine for GPU inference) with [LanceDB](https://lancedb.com) (an embedded columnar database stored on local disk or object storage). You inspect traces in a local web UI or drive the same workflow through a Claude Code plugin.

## Quickstart

Install Python 3.12+, [`uv`](https://docs.astral.sh/uv/), and Node.js 18+, then clone the repository and launch the demo:

```bash
git clone https://github.com/ai-evals-course/error-analysis-plugin-quail.git
cd error-analysis-plugin-quail
uv sync --extra dev
cd web && npm install && npm run build && cd ..
uv run quail-ea demo
```

The demo downloads 60 graded traces (3 models across 20 shared tasks) from [`internlm/WildClawBench-Trajectories`](https://huggingface.co/datasets/internlm/WildClawBench-Trajectories) and starts the local web UI at `http://127.0.0.1:8420`. Pass `--runs all --tasks 60` to download all 720 traces across all 12 models.

## Connect a Quail GPU Server

Local CPU mode runs a deterministic simulator for browsing and testing. Connect a remote Quail GPU server to execute real Quail AI functions (`AI.MAP`, `AI.CLASSIFY`, and `AI.IF`) for open coding (assigning free-form failure labels to traces), axial coding (grouping open codes into reusable failure categories), and pairwise trace divergence. Your laptop needs no CUDA GPU or local `quail-engine` installation because `quail-ea` streams Arrow data directly to the remote Quail GPU server.

### Option 1: Modal H100 Worker

Deploy the included Modal worker, which builds `fsdatalab/quail` from `main` and serves `qwen4-35b-a3b-fp8` over HTTPS:

```bash
modal deploy modal_worker/app.py
```

Copy the printed Modal URL and pass the URL with your bearer token (`QUAIL_SERVER_TOKEN` from the `quail-service-token` Modal secret):

```bash
QUAIL_EA_QUAIL_SERVER_TOKEN=<token> \
  uv run quail-ea demo --quail-endpoint https://<workspace>--quail-ea-gpu-quailworker-web.modal.run
```

### Option 2: Self-Hosted GPU Machine

Build `quail-server` from `fsdatalab/quail` `main` on your GPU machine:

```bash
git clone https://github.com/fsdatalab/quail.git
cd quail
tools/build.sh
uv run --no-sync quail-server --model qwen4-35b-a3b-fp8 --device h100-sxm --listen 127.0.0.1:50051
```

Forward port `50051` to your laptop over SSH or Tailscale, then point `quail-ea` at the gRPC Arrow Flight endpoint:

```bash
uv run quail-ea demo --quail-endpoint grpc://127.0.0.1:50051 --model qwen4-35b-a3b-fp8
```

## Import Local Traces

`quail-ea` imports single files, folders, and `.zip` archives from Claude Code (`~/.claude/projects/`), Codex CLI (`~/.codex/sessions/`), Cursor (`~/.cursor/`), Antigravity, OpenClaw / WildClawBench, OpenTelemetry (OTLP JSON), Langfuse, Braintrust, and generic JSONL. Upload traces through the **Upload traces** button in the web UI or import traces from the command line:

```bash
uv run quail-ea import ~/.claude/projects/my-project/ --dataset claude-dev
uv run quail-ea serve
```

## Use the Claude Code Plugin

Launch Claude Code with the repository directory to load the `quail-ea` MCP server (`quail-ea-mcp`), slash commands (`/ea:import`, `/ea:code`, `/ea:axial`, `/ea:query`), skills (`error-analysis`, `quail-sql-traces`), and an opt-in `SessionEnd` hook (`hooks/session-capture.json`):

```bash
claude --plugin-dir /path/to/error-analysis-plugin-quail
```

Claude Code shares the same LanceDB store and pushes live charts or trace views into any open web UI tab.

## Exportable URLs

Every view exposes `.json`, `.csv`, `.jsonl`, and `.parquet` endpoints:

- `/d.json` — datasets
- `/d/{dataset}/traces.json?outcome=fail&axial_code=masked_test_failure`
- `/d/{dataset}/traces/{trace_id}.json` — turns, spans, notes, open code, and axial codes
- `/d/{dataset}/compare/{left_id}/{right_id}.json` — structural alignment and Quail `AI.MAP` divergence
- `/d/{dataset}/axial-codes.json`, `/d/{dataset}/open-codes.json`, `/d/{dataset}/charts.json`, `/d/{dataset}/sql.json?sql=...`

## Inspiration

- **Web UI and Agent Workspace:** Simon Willison's [Datasette](https://datasette.io), [`datasette-agent`](https://github.com/datasette/datasette-agent), and [`datasette-charts`](https://charts.datasette.io/docs/) inspired the bookmarkable export URLs, inline filter bars, inspectable SQL charts, and split chat-and-panel layout.
- **Interactive Cross-Filtered Charts:** UW IDL's [Mosaic](https://idl.uw.edu/mosaic/) (`@uwdata/mosaic-core`, `@uwdata/vgplot`, `@uwdata/mosaic-spec`) compiles bar selections and range brushes directly to Arrow IPC SQL queries over LanceDB tables.
