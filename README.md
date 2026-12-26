# autopsy

`autopsy` is an interactive tool to help you find failure patterns in LLM agent traces. You read failed traces and write notes on individual turns in the UI. `autopsy` turns your notes into [Quail](https://github.com/fsdatalab/quail) queries over traces stored in [LanceDB](https://lancedb.com). Quail labels every remaining trace with open codes (i.e., short labels for single failures). `autopsy` groups open codes into axial codes (named failure categories). You can also chat with your Claude Code agent in `autopsy` to create interactive [Mosaic](https://idl.uw.edu/mosaic/) charts.

![Traces table with turn sparklines, open codes, and axial code filters](assets/traces.png)

## Quickstart

You need Python 3.12+, [`uv`](https://docs.astral.sh/uv/), and Node.js 18+. Clone the repository, install dependencies, build the web viewer, and run the demo:

```bash
git clone https://github.com/ai-evals-course/autopsy.git
cd autopsy
./tools/install.sh
cd web && npm install && npm run build && cd ..
uv run --no-sync autopsy demo
```

`autopsy demo` downloads 834 paired traces from [`AgentSuite/tau2-bench-trajectories`](https://huggingface.co/datasets/AgentSuite/tau2-bench-trajectories) (278 Airline, Retail, and Telecom tasks across GPT-5, Claude 4.5 Sonnet, and Gemini 2.5 Pro). Pass `--source dtap`, `--source resolvebench`, or `--source wildclawbench` to load a different public benchmark. The demo opens the web viewer at `http://127.0.0.1:8420`.

`tools/install.sh` installs a prebuilt Rust wheel for Quail. Run `./tools/install.sh --compile` to build Quail from source.

## Workflow

1. **Read traces and write notes.** Open any failed trace in the web viewer to inspect turns, tool calls, and exit codes. Click `+ Note` beside a turn to record a failure you spot.

![Trace reader with turn-aligned notes and open code](assets/trace-reader.png)

2. **Compare paired traces.** Select two traces from the same task to inspect shared opening turns side by side. The compare view highlights the first turn where the two models diverge.

![Side-by-side compare view showing shared turns and the first divergent turn](assets/compare.png)

3. **Run open coding and axial coding.** `autopsy` compiles your notes into Quail `AI.IF`, `AI.CLASSIFY`, and `AI.MAP` queries over 4-turn windows and hides grader labels (pass or fail) from the LLM. Review the generated open codes, group open codes into axial codes, and filter traces by axial code, model, or turn count.

![Axial codes table and cross-filtered charts](assets/axial-codes.png)

4. **Build charts with Claude Code.** Ask Claude Code to create interactive [Mosaic](https://idl.uw.edu/mosaic/) charts in the **Dashboard** tab. Drag chart cards onto the dashboard to pin and reorder charts.

![Dashboard tab with agent chat and pinned Mosaic charts](assets/dashboard.png)

## Import Your Own Traces

`autopsy` imports files, folders, and `.zip` archives from Claude Code (`~/.claude/projects/`), Codex CLI (`~/.codex/sessions/`), Cursor (`~/.cursor/`), OpenTelemetry (OTLP JSON), Langfuse, Braintrust, and generic JSONL. Upload files with **Upload traces** in the web viewer, or import files from the command line:

```bash
uv run --no-sync autopsy import ~/.claude/projects/my-project/ --dataset my-traces
uv run --no-sync autopsy serve
```

### Voice sessions

Open a call from **Traces** to see the caller, voice model and background agent on one clock. Click either waveform to listen from that instant, or choose **Both voices** to hear overlap. Amber marks audio peaks outside timed transcript intervals. Noise and imprecise timestamps can also produce these marks.

![A delegation in the voice model lane while the background agent prepares a reply](assets/voice-reader.png)

Select an event to inspect its source, replay a clip or follow linked events. The reader joins adjacent transcript fragments for readability and keeps the individual deltas in the inspector. Type a note to pin it to the current playback time. The note links back to that instant even if no event was logged. Use **Previous** and **Next** to step through voice calls in the current results.

To try the recorded restaurant booking, download `conversation.wav` and `transcript.txt` from the [OpenAI Cookbook recording](https://github.com/openai/openai-cookbook/tree/main/examples/audio/duplex_voice_agent_evaluation/recorded-example) into one folder. The converter splits the stereo channels and preserves the event names in the published log.

```bash
python examples/voice.py /path/to/recorded-example booking.zip
uv run --no-sync autopsy import booking.zip --dataset voice
uv run --no-sync autopsy serve
```

#### Import a call

Zip a JSON file with its mono audio files in the same directory. Both recordings must start at the same session time. Use **Upload traces** or the CLI. The following example shows the input format.

```json
{
  "id": "call-1",
  "duration_ms": 12000,
  "voice": {
    "tracks": {"caller": "caller.wav", "model": "model.wav"},
    "events": [
      {"type": "session.input_transcript.delta", "start_ms": 1000, "end_ms": 1200, "delta": "What is"},
      {"type": "session.delegation.created", "offset_ms": 2400, "delegation": {"id": "d1", "target": "client"}},
      {"type": "response.event", "offset_ms": 2450, "delegation_id": "d1", "event": {"type": "response.created"}}
    ]
  }
}
```

- Give each session a unique `id`. A ZIP can contain several sessions. Omit missing tracks or use JSON alone for event-only review. Supported recordings are WAV, MP3, Ogg and FLAC up to 64 MiB per track, subject to browser codec support.
- Use milliseconds from the beginning of the recording. Events can overlap. Set `lane` to `caller`, `model` or `background` for custom event types and put display text in `value`. By default, `session.input_*` goes to the caller, `response.*` to the background agent and other events to the voice model. Use `is_transcript` for custom transcript events.
- Supply `event_id` and `parent_event_id`, `delegation_id` or `call_id` to link related events. Each event becomes a span with a turn number for annotations. The trace reader supports up to 10,000 events per session.
- Recordings stay in the dataset's separate audio table. Text exports and Quail prompts exclude audio. Secret scrubbing does not redact speech. Only import recordings you can store and share with users of the viewer.

## Connect a Quail GPU

Trace browsing, notes, SQL queries, and charts run locally on CPU. Quail AI-SQL queries (`AI.MAP`, `AI.CLASSIFY`, and `AI.IF`) require a CUDA GPU (H100, B200, RTX PRO 6000, or L40S). `autopsy` detects a local GPU automatically or connects to a remote GPU worker through `--quail-endpoint`.

### Modal H100 Worker

Click **Connect Quail GPU** in the web viewer to deploy `modal_worker/app.py` on a Modal H100 (`qwen4-35b-a3b-fp8`). The GPU worker scales to zero (shuts down) after 15 minutes of idle time. Deploy the GPU worker from the command line instead:

```bash
modal deploy modal_worker/app.py
AUTOPSY_QUAIL_SERVER_TOKEN=<token> \
  uv run --no-sync autopsy serve --quail-endpoint https://<workspace>--autopsy-gpu-quailworker-web.modal.run
```

### Self-Hosted GPU Machine

Install and start `quail-server` from [`fsdatalab/quail`](https://github.com/fsdatalab/quail) on your GPU machine:

```bash
git clone https://github.com/fsdatalab/quail.git
cd quail && tools/build.sh
uv run --no-sync quail-server --model qwen4-35b-a3b-fp8 --device h100-sxm --listen 127.0.0.1:50051
```

Forward port `50051` to your laptop over SSH or Tailscale. Point `autopsy` at the forwarded port:

```bash
uv run --no-sync autopsy serve --quail-endpoint grpc://127.0.0.1:50051 --model qwen4-35b-a3b-fp8
```

## Use the Claude Code Plugin

Launch Claude Code with the repository path to load the `autopsy` MCP server (Model Context Protocol server), slash commands (`/ea:import`, `/ea:code`, `/ea:axial`, `/ea:query`), and skills (`error-analysis`, `quail-sql-traces`):

```bash
claude --plugin-dir /path/to/autopsy
```

Claude Code shares the local LanceDB database and pushes live charts or trace views into any open web viewer tab.

## Export Data

Every dataset view exposes `.json`, `.csv`, `.jsonl`, and `.parquet` URLs (inspired by [Datasette](https://datasette.io)):

- `/d.json` — datasets
- `/d/{dataset}/traces.json?outcome=fail` — filtered traces
- `/d/{dataset}/traces/{trace_id}.json` — turns, spans, notes, open code, and axial codes
- `/d/{dataset}/compare/{left_id}/{right_id}.json` — paired trace diff
- `/d/{dataset}/axial-codes.json`, `/d/{dataset}/open-codes.json`, `/d/{dataset}/charts.json`, `/d/{dataset}/sql.json?sql=...`
