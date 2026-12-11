# autopsy

autopsy is a local tool for reading traces from language model agents. A trace is one recorded run. Each message or tool call in that run is stored as its own row. You keep the rows in a LanceDB database on your computer, and you read them in a web page. You can write a note on any turn. autopsy turns your notes into SQL queries for Quail. Quail calls a language model on each row and writes a short label for each failure. The labels are called open codes. You group open codes that describe the same kind of failure. Each group is an axial code.

![Traces table with a bar for each turn, open codes, and filters](assets/traces.png)

## How to run the demo

You need Python 3.12 or newer, uv, and Node.js 18 or newer. Clone the repository and run the commands below.

```bash
git clone https://github.com/ai-evals-course/autopsy.git
cd autopsy
./tools/install.sh
cd web && npm install && npm run build && cd ..
uv run --no-sync autopsy demo
```

You download 834 traces from [tau2-bench](https://huggingface.co/datasets/AgentSuite/tau2-bench-trajectories) when you run the demo. The dataset has 278 tasks from airline, retail, and telecom support. Each task was run once with GPT-5, once with Claude 4.5 Sonnet, and once with Gemini 2.5 Pro. Pass `--source dtap`, `--source resolvebench`, or `--source wildclawbench` to load a different public dataset. The web page is at `http://127.0.0.1:8420`.

`tools/install.sh` installs a prebuilt Quail package. Run `./tools/install.sh --compile` if you want to build Quail from source.

## Read traces and write notes

Open a trace to read the turns, the tool calls, and the exit codes. Click `+ Note` beside a turn to record a failure you see.

![Trace reader with a note beside the turn it refers to](assets/trace-reader.png)

You can also open two traces from the same task next to each other. The compare page marks the first turn where the two runs differ.

![Compare page with the shared turns and the first turn that differs](assets/compare.png)

When you run open coding, autopsy builds a Quail query from your notes. The query reads each trace in windows of 4 turns. The query leaves out the benchmark's pass or fail score, so the label comes from the conversation. After the query finishes, you review the labels and group the ones that name the same failure. You can then filter the table by that group, by model, or by how many turns a trace has.

![Table of axial codes and charts](assets/axial-codes.png)

On the Dashboard tab, you can ask Claude Code for a Mosaic chart. Drag a chart card onto the dashboard to keep it there, and drag the cards to change their order.

![Dashboard with the chat and pinned charts](assets/dashboard.png)

## Import your own traces

You can import a file, a folder, or a zip archive from the web page or from the shell. Point the importer at Claude Code sessions in `~/.claude/projects/`, Codex CLI sessions in `~/.codex/sessions/`, or Cursor sessions in `~/.cursor/`. You can also import OpenTelemetry JSON, Langfuse exports, Braintrust exports, and generic JSONL. The button in the web page is `Upload traces`.

```bash
uv run --no-sync autopsy import ~/.claude/projects/my-project/ --dataset my-traces
uv run --no-sync autopsy serve
```

## Connect a GPU

You can browse traces and write notes on the CPU. You can also run ordinary SQL and make charts on the CPU. A Quail query that calls a language model needs an NVIDIA GPU. If the machine has a GPU, you can run that query on it. If the machine has no GPU, pass `--quail-endpoint` with the address of a machine that has one. The supported GPUs are the H100, the B200, the RTX PRO 6000, and the L40S.

### A Modal H100

Click `Connect Quail GPU` in the web page to deploy `modal_worker/app.py` on a Modal H100. The model on that machine is `qwen4-35b-a3b-fp8`. The machine is off after 15 minutes with no requests. You can deploy the same worker from the shell instead.

```bash
modal deploy modal_worker/app.py
AUTOPSY_QUAIL_SERVER_TOKEN=<token> \
  uv run --no-sync autopsy serve --quail-endpoint https://<workspace>--autopsy-gpu-quailworker-web.modal.run
```

### A machine you already have

Install and start `quail-server` from [Quail](https://github.com/fsdatalab/quail) on the GPU machine.

```bash
git clone https://github.com/fsdatalab/quail.git
cd quail && tools/build.sh
uv run --no-sync quail-server --model qwen4-35b-a3b-fp8 --device h100-sxm --listen 127.0.0.1:50051
```

Forward port `50051` to your laptop with SSH or Tailscale. Then start autopsy against that port.

```bash
uv run --no-sync autopsy serve --quail-endpoint grpc://127.0.0.1:50051 --model qwen4-35b-a3b-fp8
```

## Use autopsy from Claude Code

Start Claude Code with this repository as a plugin. Claude Code then loads the autopsy tools, the slash commands, and the skills. Claude Code calls the autopsy tools through the Model Context Protocol.

```bash
claude --plugin-dir /path/to/autopsy
```

The commands are `/ea:import`, `/ea:code`, `/ea:axial`, and `/ea:query`. The skills are `error-analysis` and `quail-sql-traces`.

Claude Code uses the same LanceDB database as the web page. If a web page is already open, Claude Code can show a chart or a trace in that page.

## Export the data

Every dataset view has a URL that returns the same rows as `.json`, `.csv`, `.jsonl`, or `.parquet`. The URL layout matches [Datasette](https://datasette.io).

The URLs are:

- `/d.json` for the list of datasets
- `/d/{dataset}/traces.json?outcome=fail` for filtered traces
- `/d/{dataset}/traces/{trace_id}.json` for one trace, including turns, spans, notes, the open code, and the axial codes
- `/d/{dataset}/compare/{left_id}/{right_id}.json` for a side by side diff
- `/d/{dataset}/axial-codes.json`, `/d/{dataset}/open-codes.json`, `/d/{dataset}/charts.json`, and `/d/{dataset}/sql.json?sql=...`
