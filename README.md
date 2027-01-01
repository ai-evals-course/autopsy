# autopsy

Autopsy helps you read agent traces, annotate evidence and check recurring failure patterns. You can complete a review locally on CPU. Codex and Claude Code can suggest patterns and investigate the evidence. [Quail](https://github.com/fsdatalab/quail) can apply labels at scale.

![Traces table with turn sparklines, open codes, and axial code filters](assets/traces.png)

## Quickstart

You need Python 3.12, [`uv`](https://docs.astral.sh/uv/), and Node.js 18+. Clone the repository, install dependencies, build the web viewer, and run the demo:

```bash
git clone https://github.com/ai-evals-course/autopsy.git
cd autopsy
./tools/install.sh
uv run --no-sync autopsy demo
```

`autopsy demo` downloads 834 paired traces from [`AgentSuite/tau2-bench-trajectories`](https://huggingface.co/datasets/AgentSuite/tau2-bench-trajectories) (278 Airline, Retail, and Telecom tasks across GPT-5, Claude 4.5 Sonnet, and Gemini 2.5 Pro). Pass `--source dtap`, `--source resolvebench`, or `--source wildclawbench` to load a different public benchmark. The demo opens the web viewer at `http://127.0.0.1:8420`.

`tools/install.sh` builds the viewer and installs the locked CPU environment. Use `uv run --no-sync autopsy demo --offline-synthetic --dataset tutorial` for 60 practice traces without a download. Use `./tools/install.sh --gpu` for local Quail or `./tools/install.sh --compile` for a source build.

## Workflow

1. **Start a review.** Click **Review 30 random traces** with filters cleared. Autopsy draws from the whole dataset and hides grades, models and prior notes. Read in order. Write what the user wanted and the first place the conversation went off track, if any. A recovered tool error may be harmless. A plausible answer can still be wrong. **Sample settings** lets you change the size and seed, cycle through domains, models and outcomes, review unannotated traces or find outliers by turn count, duration and tool errors. Varied samples help discover patterns. Record the sample method before reporting a rate.
2. **Read and annotate.** Use **Blind review** to hide prior labels, notes, model and outcome. Select evidence or use **+ Note** in the left margin. Link any earlier constraint or later consequence. Record observations, suspicions and missing information separately. A short label for a behavior is an *open code*. Press Ctrl/⌘+Enter to save. The tab keeps unfinished drafts in session storage. Saving a note leaves labels unchanged. **Use as Quail example** marks a note for standard coding. Assisted coding has a separate example picker.

![Trace reader with turn-aligned notes and open code](assets/trace-reader.png)

3. **Check the evidence.** Use J/K for traces, U/Shift+U for unreviewed traces, [ and ] for turns, P/N for notes and A to annotate the focused turn. **Find similar** opens the best matching turn from another trace. It ranks errors from the same tool first, then uses shared terms and tool names. Check the match yourself. **Compare with success** opens another run of the same task. You can also select two rows. A structural difference locates a change in actions. Confirm the goals and initial conditions before interpreting it.

![Side-by-side compare view showing shared turns and the first divergent turn](assets/compare.png)

4. **Group notes.** Click **Group notes** after the last trace to use the sample, or open **Axial Codes → Group notes** for the dataset. Choose Codex or Claude Code and click **Propose two groupings**. One request compares specific behaviors with broader error types. Autopsy shows one draft if both group the same notes. Expand a group to read its notes and check near misses. Pick a draft, rewrite definitions and use **Move to…** to rearrange notes. **Approve group** saves one category (an *axial code*) and tags its traces as human examples. The category keeps its AI provenance. Unapproved drafts last only while the editor stays open. **Group manually** works offline. Edit a definition or merge overlapping categories. **More → Split** moves selected examples into a new category. **Discovery** shows first appearances of human labels in batches of ten reviewed traces. A plateau can reflect task mix or sparse labeling. **Suggest from labels** creates one candidate per distinct machine label.
5. **Repeat with assistance.** After writing notes on 30 distinct traces and approving a category, open **Assisted open coding → Choose examples**. Review the suggested examples, including a contrasting success when available. **Preview AI.MAP** shows the exact prompt, scope and an estimate before you commit. Quail drafts a behavior for every four-turn window of remaining traces. The viewer keeps the earliest located issue per trace. A new run replaces unreviewed drafts. Human notes, decisions, approved examples and accepted codes protect a trace from reruns.
6. **Review 30 more.** Autopsy draws up to 30 remaining traces before seeing the predictions. Save a note and choose **Issue**, **Looks OK** or **Unsure** for each. Return to **Assisted open coding** to resume. Compare the hidden drafts with your observations after finishing the sample. **Regroup all human notes** brings the full review back to Codex or Claude. Compare both proposals, add examples to existing groups or approve new groups. Close the drafts and **Confirm taxonomy** to allow another round. **Review without AI** runs the same review cycle on CPU. A final batch can contain fewer than 30 traces.
7. **Challenge a category.** Use **Find counterexamples** to inspect tagged successes and similar untagged cases. **Validate labels** draws a separate blind sample from tagged and untagged traces. Record Match, Doesn’t match or Unsure. Change the seed under **Review settings** for another sample. **Export evidence** includes trace IDs, notes, outcomes and tag sources. Handle exports as private data.
8. **Interpret the counts.** Autopsy compares the latest validation per trace against the tag recorded at decision time. Definition changes start a new round. Prior judgments remain in the full export. Checks include human examples and may overlap discovery. Use independent held-out tasks to evaluate a classifier. Balanced checks alone cannot estimate prevalence or recall. **More → Estimate frequency** draws a separate uniform sample. The final screen gives an approximate Wilson interval for independent cases or bounds on the observed sample when decisions remain uncertain. **Inspect potential misses** ranks untagged cases for discovery.

![Axial codes table and cross-filtered charts](assets/axial-codes.png)

9. **Explore findings.** Use the **Dashboard & Agent** tab to inspect charts. Codex and Claude Code can generate [Mosaic](https://idl.uw.edu/mosaic/) previews. Drag chart cards onto the dashboard to pin and reorder charts.

![Dashboard tab with agent chat and pinned Mosaic charts](assets/dashboard.png)

## Import Your Own Traces

`autopsy` imports files, folders, and `.zip` archives from Claude Code (`~/.claude/projects/`), Codex CLI (`~/.codex/sessions/`), Cursor (`~/.cursor/`), OpenTelemetry (OTLP JSON), Langfuse, Braintrust, and generic JSONL. Upload files with **Upload traces** in the web viewer, or import files from the command line:

```bash
uv run --no-sync autopsy import ~/.claude/projects/my-project/ --dataset my-traces
uv run --no-sync autopsy serve
```

## Connect a Quail GPU

Trace browsing, notes, SQL queries, and charts run locally on CPU. Quail AI-SQL queries (`AI.MAP`, `AI.CLASSIFY`, and `AI.IF`) require a CUDA GPU (H100, B200, RTX PRO 6000, or L40S). `autopsy` detects a local GPU automatically or connects to a remote GPU worker through `--quail-endpoint`.

### Modal H100 Worker

Click **Connect Quail GPU** in the web viewer to deploy `modal_worker/app.py` on a Modal H100 (`qwen4-35b-a3b-fp8`). The GPU worker scales to zero (shuts down) after 15 minutes of idle time. Deploy the GPU worker from the command line instead:

```bash
modal deploy modal_worker/app.py
AUTOPSY_QUAIL_SERVER_TOKEN=<token> \
  uv run --no-sync autopsy serve \
    --quail-endpoint https://<workspace>--autopsy-gpu-quailworker-web.modal.run
```

### Self-Hosted GPU Machine

Install and start `quail-server` from [`fsdatalab/quail`](https://github.com/fsdatalab/quail) on your GPU machine:

```bash
git clone https://github.com/fsdatalab/quail.git
cd quail && tools/build.sh
uv run --no-sync quail-server \
  --model qwen4-35b-a3b-fp8 \
  --device h100-sxm \
  --listen 127.0.0.1:50051
```

Forward port `50051` to your laptop over SSH or Tailscale. Point `autopsy` at the forwarded port:

```bash
uv run --no-sync autopsy serve \
  --quail-endpoint grpc://127.0.0.1:50051 \
  --model qwen4-35b-a3b-fp8
```

## Use an assistant

**Manual** keeps review local. Select an assistant in **Dashboard & Agent** or **Optional assistant** in the category editor. Sending a request lets the local CLI share selected dataset content with its provider. Review drafts before applying them. The viewer keeps separate chats per tab, dataset and provider. Start a new chat after restarting the server.

**Codex** uses your installed CLI and [Codex App Server](https://developers.openai.com/codex/app-server/). Run `codex login` and choose ChatGPT with an eligible subscription. Check `codex login status`. The browser integration requires a ChatGPT account and does not fall back to API keys. Your plan limits and local CLI policies apply.

**Claude Code** uses the local `claude` CLI. Complete the CLI sign-in before selecting it. Autopsy uses streaming print mode and resumes the local session.

Serve on loopback only. Treat the server as a single-user local application. Browser assistants receive dataset-scoped MCP tools for reading, SQL and chart previews. The viewer reserves changes and GPU actions for the reviewer. Local CLI configuration, plugins and permissions remain part of your trust boundary.

### Terminal workflows

Both CLIs share the [error-analysis skill](skills/error-analysis/SKILL.md). Run from the checkout after installation. Connect the local Model Context Protocol (MCP) server once for Codex.

```bash
codex mcp add autopsy -- "$PWD/.venv/bin/autopsy-mcp"
codex
```

Use `$error-analysis` in Codex. Launch the Claude plugin with `claude --plugin-dir "$PWD"`. Both use `~/.autopsy` by default. Set `AUTOPSY_STORAGE_URI` to the same absolute storage path for both processes if you use custom storage. Set `AUTOPSY_URL` to the viewer origin for live chart previews. Terminal mode exposes additional tools including writes, imports and GPU runs. Set `AUTOPSY_DATASET` to a single dataset slug in the MCP environment to restrict the tool set to browser mode.

## Export Data

Every dataset view exposes `.json`, `.csv`, `.jsonl`, and `.parquet` URLs (inspired by [Datasette](https://datasette.io)):

- `/d.json` — datasets
- `/d/{dataset}/assessments.csv` — full human decision history including seed, filters, definition and tag source
- `/d/{dataset}/findings/{category_id}.json` — evidence for the current definition
- `/d/{dataset}/traces.json?outcome=fail&export=true` — all matching traces. JSON otherwise pages by 100. CSV, JSONL and Parquet export all matches by default
- `/d/{dataset}/traces/{trace_id}.json` — turns, spans, notes, open code, and axial codes
- `/d/{dataset}/compare/{left_id}/{right_id}.json` — paired trace diff
- `/d/{dataset}/axial-codes.json`, `/d/{dataset}/open-codes.json`, `/d/{dataset}/charts.json`, `/d/{dataset}/sql.json?sql=...`

## Benchmark the viewer

Run `python tools/benchmark_review.py --chromium /path/to/chromium` with Playwright installed. Use a disposable loopback server on port 8420 with the default τ²-bench dataset and `autopsy demo --source resolvebench --dataset resolve --seed-only`. The benchmark records views, writes a temporary note on a fixed public case and removes the note after each run. It measures automated interactions, excluding human reading and deliberation. Its retrieval check looks for an exact tool error at the suggested turn. Evaluate category quality separately with independent human labels.
