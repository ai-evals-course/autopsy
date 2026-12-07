# autopsy

`autopsy` runs error analysis on LLM and agent traces (recorded multi-turn execution logs). The tool combines [Quail](https://github.com/fsdatalab/quail) (an AI-SQL engine for GPU inference) with [LanceDB](https://lancedb.com) (an embedded columnar database stored on local disk or object storage). You inspect traces in a local web UI or drive the same workflow through a Claude Code plugin.

## Quickstart

Install Python 3.12+, [`uv`](https://docs.astral.sh/uv/), and Node.js 18+, then clone the repository and launch the demo:

```bash
git clone https://github.com/ai-evals-course/error-analysis-plugin-quail.git
cd error-analysis-plugin-quail
./tools/install.sh
cd web && npm install && npm run build && cd ..
uv run --no-sync autopsy demo
```

`tools/install.sh` installs `autopsy` and `quail-engine` from `fsdatalab/quail` `main` using Quail's prebuilt `_quail_native` Rust wheel. Run `./tools/install.sh --compile` (or `uv sync --extra dev`) instead to compile `_quail_native` from source with Rust.

The demo downloads 60 graded traces (3 models across 20 shared tasks) from [`internlm/WildClawBench-Trajectories`](https://huggingface.co/datasets/internlm/WildClawBench-Trajectories) and starts the local web UI at `http://127.0.0.1:8420`. Pass `--runs all --tasks 60` to download all 720 traces across all 12 models.

## Run Quail on a GPU

On a CUDA GPU machine (H100, B200, RTX PRO 6000, or L40S), `autopsy` opens a local in-process `quail.Session` automatically with no extra flags. On a CPU laptop, pass `--quail-endpoint` to connect a remote Quail GPU server (AI-SQL queries require a connected Quail GPU, while trace browsing, margin notes, DataFusion SQL, and Mosaic charts run locally on CPU). Quail runs real AI functions (`AI.MAP`, `AI.CLASSIFY`, and `AI.IF`) for open coding (assigning free-form failure labels to traces), axial coding (grouping open codes into reusable failure categories), and pairwise trace divergence.

### Option 1: Modal H100 Worker

Deploy the included Modal worker, which builds `fsdatalab/quail` from `main` and serves `qwen4-35b-a3b-fp8` over HTTPS:

```bash
modal deploy modal_worker/app.py
```

Copy the printed Modal URL and pass the URL with your bearer token (`QUAIL_SERVER_TOKEN` from the `quail-service-token` Modal secret):

```bash
AUTOPSY_QUAIL_SERVER_TOKEN=<token> \
  uv run autopsy demo --quail-endpoint https://<workspace>--autopsy-gpu-quailworker-web.modal.run
```

### Option 2: Self-Hosted GPU Machine

Build `quail-server` from `fsdatalab/quail` `main` on your GPU machine:

```bash
git clone https://github.com/fsdatalab/quail.git
cd quail
tools/build.sh
uv run --no-sync quail-server --model qwen4-35b-a3b-fp8 --device h100-sxm --listen 127.0.0.1:50051
```

Forward port `50051` to your laptop over SSH or Tailscale, then point `autopsy` at the gRPC Arrow Flight endpoint:

```bash
uv run autopsy demo --quail-endpoint grpc://127.0.0.1:50051 --model qwen4-35b-a3b-fp8
```

## Import Local Traces

`autopsy` imports single files, folders, and `.zip` archives from Claude Code (`~/.claude/projects/`), Codex CLI (`~/.codex/sessions/`), Cursor (`~/.cursor/`), Antigravity, OpenClaw / WildClawBench, OpenTelemetry (OTLP JSON), Langfuse, Braintrust, and generic JSONL. Upload traces through the **Upload traces** button in the web UI or import traces from the command line:

```bash
uv run autopsy import ~/.claude/projects/my-project/ --dataset claude-dev
uv run autopsy serve
```

## Use the Claude Code Plugin

Launch Claude Code with the repository directory to load the `autopsy` MCP server (`autopsy-mcp`), slash commands (`/ea:import`, `/ea:code`, `/ea:axial`, `/ea:query`), skills (`error-analysis`, `quail-sql-traces`), and an opt-in `SessionEnd` hook (`hooks/session-capture.json`):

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
