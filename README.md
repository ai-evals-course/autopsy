# autopsy

`autopsy` is a command-line tool and local web viewer for finding failure patterns in LLM and agent traces. You import recorded traces (multi-turn execution logs) into a local [LanceDB](https://lancedb.com) database, read failed runs, and write margin notes on specific turns. `autopsy` compiles your notes into [Quail](https://github.com/fsdatalab/quail) AI-SQL queries (`AI.MAP`, `AI.CLASSIFY`, and `AI.IF`) to label every remaining trace with open codes (free-form failure labels) and axial codes (reusable failure categories). You also inspect and query the same database from Claude Code through the included plugin.

![Traces table with turn sparklines, open codes, and axial code filters](assets/traces.png)

## Quickstart

Install Python 3.12+, [`uv`](https://docs.astral.sh/uv/), and Node.js 18+, then clone the repository and start the demo:

```bash
git clone https://github.com/ai-evals-course/autopsy.git
cd autopsy
./tools/install.sh
cd web && npm install && npm run build && cd ..
uv run --no-sync autopsy demo
```

`tools/install.sh` installs `autopsy` and `quail-engine` from `fsdatalab/quail` `main` using Quail's prebuilt `_quail_native` Rust wheel. Run `./tools/install.sh --compile` (or `uv sync --extra dev`) instead to compile `_quail_native` from source with Rust.

The demo downloads 300 paired red-teaming and safety trajectories (150 tasks across Finance, Medical, Legal, Workflow, and CRM × Claude Opus 4.6 and Claude Sonnet 4.5) from [`AI-Secure/DTap-Bench-Agent-Trajectories`](https://huggingface.co/datasets/AI-Secure/DTap-Bench-Agent-Trajectories) and opens the local web viewer at `http://127.0.0.1:8420`. Pass `--source resolvebench` for customer-support trajectories (`Hubble42/ResolveBench`) or `--source wildclawbench` for coding/assistant trajectories (`internlm/WildClawBench-Trajectories`).

Open coding runs leak-free over 6-turn sliding windows (`trace_windows`, stride 4, with Turn 1's user goal pinned and all outcome/grader labels withheld) using a fused 2-stage Quail `AI.IF` -> `AI.CLASSIFY` / `AI.MAP` pipeline.

## Views

### Trace Reader and Margin Notes

Open any trace to read sequential turns (`1..N`), collapsible thinking blocks, tool calls, and exit codes. Click `+ Note` in the left margin beside any turn to add analyst notes and review Quail open-code findings in place.

![Trace reader with turn-aligned margin notes and open-code finding](assets/trace-reader.png)

### Side-by-Side Trace Compare

Select two traces from the same task to inspect shared opening turns and pinpoint the first divergent turn side by side.

![Side-by-side comparison showing dimmed shared turns and the first divergent turn](assets/compare.png)

### Axial Codes and Interactive Cross-Filtered Charts

Group open codes into named axial codes with plain-English definitions, apply active axial codes across all traces with Quail `AI.IF`, and cross-filter by axial code, model, and turn count.

![Axial codes table and interactive cross-filtered breakdown charts](assets/axial-codes.png)

### Unified Dashboard and Agent

Ask Claude Code to build Mosaic charts in the left column, then drag generated chart cards onto the dashboard dropzone on the right to pin and reorder them.

![Unified Dashboard and Agent tab with draggable Mosaic chart cards](assets/dashboard.png)

## Run Quail on a GPU

`autopsy` runs trace browsing, margin notes, DataFusion SQL, and interactive charts locally on CPU. AI-SQL queries (`AI.MAP`, `AI.CLASSIFY`, and `AI.IF`) require a Quail GPU. `autopsy` detects a local CUDA GPU (H100, B200, RTX PRO 6000, or L40S) automatically and opens an in-process `quail.Session`. Pass `--quail-endpoint` on a CPU laptop to connect a remote Quail GPU server.

### Option 1: Modal H100 Worker (One-Click in UI or CLI)

Click **Connect Quail GPU** in the top bar to provision a bearer token (`autopsy-gpu-token` Modal secret), deploy `modal_worker/app.py` on an H100 (`qwen4-35b-a3b-fp8`), save the connection to `~/.autopsy/quail_connection.json`, and verify the endpoint automatically. The worker scales down to zero after 15 minutes idle.

Or deploy manually from the CLI:

```bash
modal deploy modal_worker/app.py
AUTOPSY_QUAIL_SERVER_TOKEN=<token> \
  uv run --no-sync autopsy demo --quail-endpoint https://<workspace>--autopsy-gpu-quailworker-web.modal.run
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
uv run --no-sync autopsy demo --quail-endpoint grpc://127.0.0.1:50051 --model qwen4-35b-a3b-fp8
```

## Import Local Traces

`autopsy` imports single files, folders, and `.zip` archives from Claude Code (`~/.claude/projects/`), Codex CLI (`~/.codex/sessions/`), Cursor (`~/.cursor/`), Antigravity, OpenClaw / WildClawBench, OpenTelemetry (OTLP JSON), Langfuse, Braintrust, and generic JSONL. Upload traces through the **Upload traces** button in the local web viewer or import traces from the command line:

```bash
uv run --no-sync autopsy import ~/.claude/projects/my-project/ --dataset claude-dev
uv run --no-sync autopsy serve
```

## Claude Code Plugin

Launch Claude Code with the repository directory to load the `autopsy` MCP server (`autopsy-mcp`), slash commands (`/ea:import`, `/ea:code`, `/ea:axial`, `/ea:query`), skills (`error-analysis`, `quail-sql-traces`), and an opt-in `SessionEnd` hook (`hooks/session-capture.json`):

```bash
claude --plugin-dir /path/to/autopsy
```

Claude Code shares the same LanceDB store and pushes live charts or trace views into any open local web viewer tab.

## Exportable URLs

Every view exposes `.json`, `.csv`, `.jsonl`, and `.parquet` endpoints:

- `/d.json` — datasets
- `/d/{dataset}/traces.json?outcome=fail&axial_code=masked_test_failure`
- `/d/{dataset}/traces/{trace_id}.json` — turns, spans, notes, open code, and axial codes
- `/d/{dataset}/compare/{left_id}/{right_id}.json` — structural alignment and Quail `AI.MAP` divergence
- `/d/{dataset}/axial-codes.json`, `/d/{dataset}/open-codes.json`, `/d/{dataset}/charts.json`, `/d/{dataset}/sql.json?sql=...`

## Credits

- Simon Willison's [Datasette](https://datasette.io), [`datasette-agent`](https://github.com/datasette/datasette-agent), and [`datasette-charts`](https://charts.datasette.io/docs/) inspired the exportable URLs, inline filter bars, inspectable SQL charts, and split chat-and-panel layout.
- UW IDL's [Mosaic](https://idl.uw.edu/mosaic/) (`@uwdata/mosaic-core`, `@uwdata/vgplot`, `@uwdata/mosaic-spec`) compiles bar selections and range brushes directly to Arrow IPC SQL queries over LanceDB tables.
