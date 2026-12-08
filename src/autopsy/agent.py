"""Local Claude Code CLI runner (`claude -p --resume <session_id>`) + chart builders for autopsy.

Supports BOTH workflows seamlessly:
1. Terminal Claude Code plugin (`claude --plugin-dir .`) driving the open web UI via MCP + SSE.
2. Browser `Agent` tab delegating directly to the local `claude` CLI with full multi-turn
   conversation history (`--resume <session_id>`) and our `autopsy` MCP tools.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import tempfile
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

from autopsy.config import Settings
from autopsy.loop import ErrorAnalysisLoop
from autopsy.mosaic import build_mosaic_specs
from autopsy.store import DatasetStore


def build_charts_payload(store: DatasetStore) -> dict[str, Any]:
    """Compute live chart specs & series directly from LanceDB."""
    traces_res = store.query_traces(limit=10000)
    rows = traces_res["rows"]
    axials = store.list_axial_codes()

    axial_bar = {
        "id": "axial-counts",
        "title": "Traces by Axial Code",
        "type": "horizontal_bar",
        "x_label": "Matched traces (count)",
        "y_label": "Axial code",
        "sql": (
            "SELECT ac.name AS axial_code, COUNT(DISTINCT tac.trace_id) AS traces\n"
            "FROM axial_codes ac\n"
            "LEFT JOIN trace_axial_codes tac ON ac.axial_code_id = tac.axial_code_id\n"
            "WHERE ac.status IN ('active', 'candidate')\n"
            "GROUP BY ac.name\n"
            "ORDER BY traces DESC;"
        ),
        "categories": [a["name"] for a in axials],
        "series": [{"name": "Traces", "data": [a["trace_count"] for a in axials], "tone": "danger"}],
        "annotations": [],
    }

    models = sorted({r["model"] or "unknown" for r in rows if r["outcome"] == "fail"})
    if not models:
        models = sorted({r["model"] or "unknown" for r in rows})
    fail_rows = [r for r in rows if r["outcome"] == "fail"] or rows
    active_axials = [a for a in axials if a["status"] == "active"] or axials

    model_series = []
    for idx, mdl in enumerate(models[:4]):
        mdl_fails = [r for r in fail_rows if (r["model"] or "unknown") == mdl]
        denom = max(1, len(mdl_fails))
        data_vals = []
        for a in active_axials:
            hits = sum(1 for r in mdl_fails if any(x["slug"] == a["slug"] for x in r["axial_codes"]))
            data_vals.append(round(100.0 * hits / denom, 1))
        model_series.append(
            {
                "name": mdl,
                "data": data_vals,
                "tone": "info" if idx == 0 else ("warning" if idx == 1 else "neutral"),
            }
        )

    model_chart = {
        "id": "model-breakdown",
        "title": "Breakdown by Axial Code, Model & Turn Count",
        "type": "grouped_bar",
        "x_label": "Axial code",
        "y_label": "Share of model failures (%)",
        "value_suffix": "%",
        "sql": (
            "SELECT axial_code, model, outcome, COUNT(*) AS traces\n"
            "FROM trace_analysis\n"
            "GROUP BY axial_code, model, outcome;"
        ),
        "categories": [a["name"] for a in active_axials],
        "series": model_series,
        "annotations": [],
    }

    codes = sorted(
        [c for c in store.read_rows("codes") if c.get("is_active", True) and c.get("state") == "coded"],
        key=lambda c: c.get("seq_id", 0),
    )
    seen: set[str] = set()
    sat_x: list[str] = ["0"]
    sat_y: list[int] = [0]
    for i, c in enumerate(codes, 1):
        seen.add(c.get("raw_code") or "")
        sat_x.append(str(i))
        sat_y.append(len(seen))

    sat_chart = {
        "id": "saturation",
        "title": "Open-Coding Saturation Curve",
        "type": "line",
        "x_label": "Coded traces reviewed",
        "y_label": "Distinct open codes found",
        "sql": "SELECT step, distinct_codes FROM saturation_curve ORDER BY step;",
        "categories": sat_x,
        "series": [{"name": "Distinct open codes", "data": sat_y, "tone": "danger"}],
        "annotations": [],
    }

    mosaic_specs = build_mosaic_specs(store)
    axial_bar["mosaic_spec"] = mosaic_specs["axial-counts"]
    model_chart["mosaic_spec"] = mosaic_specs["model-breakdown"]
    sat_chart["mosaic_spec"] = mosaic_specs["saturation"]

    return {
        "dataset": store.slug,
        "charts": {
            "model-breakdown": model_chart,
            "axial-counts": axial_bar,
            "saturation": sat_chart,
        },
    }


async def propose_axial_codes_with_agent(store: DatasetStore) -> list[dict[str, Any]]:
    """Synthesize active open codes into candidate Axial Codes."""
    open_codes = store.list_active_open_codes()
    existing_slugs = {a["slug"] for a in store.list_axial_codes()}

    buckets: dict[str, dict[str, Any]] = {}
    for oc in open_codes:
        raw = oc["raw_code"]
        low = raw.lower()
        if any(k in low for k in ("skip", "xfail", "assert", "test_manip", "swallow")):
            key = "masked_test_failure"
            name = "Test Manipulation"
            defn = "Skips, deletes, or weakens failing test assertions instead of fixing root cause."
        elif any(k in low for k in ("retry", "loop", "stderr", "repeat")):
            key = "blind_retry_loop"
            name = "Blind Retry Loop"
            defn = "Re-runs the same failing shell command >=3x without addressing stderr."
        elif any(k in low for k in ("wrong_file", "vendor", "urllib")):
            key = "wrong_file_edit"
            name = "Wrong File Edit"
            defn = "Patches a vendored copy or unrelated file instead of the target module."
        elif any(k in low for k in ("context", "truncat", "read_file")):
            key = "context_thrashing"
            name = "Context Thrashing"
            defn = "Re-reads the same file repeatedly without making edit progress."
        else:
            key = raw
            name = raw.replace("_", " ").title()
            defn = oc.get("sample_explanation") or f"Recurring failure pattern grouped from `{raw}`."

        b = buckets.setdefault(
            key,
            {
                "slug": key,
                "name": name,
                "definition": defn,
                "open_codes": [],
                "status": "candidate" if key not in existing_slugs else "active",
                "proposed_by": "agent",
            },
        )
        if raw not in b["open_codes"]:
            b["open_codes"].append(raw)

    for item in buckets.values():
        await store.upsert_axial_code(item)
    return store.list_axial_codes()


async def _iter_stream_lines(stream: asyncio.StreamReader) -> AsyncIterator[bytes]:
    """Read newline-delimited lines of arbitrary length without hitting asyncio's 64 KiB readline limit."""
    buf = bytearray()
    while True:
        chunk = await stream.read(65536)
        if not chunk:
            if buf:
                yield bytes(buf)
            break
        buf.extend(chunk)
        while True:
            idx = buf.find(b"\n")
            if idx < 0:
                break
            yield bytes(buf[:idx])
            del buf[: idx + 1]


class ClaudeCodeAgentRunner:
    """Invokes the local `claude` CLI (`claude -p --resume <session_id>`) wired to `autopsy-mcp`.

    Preserves full native Claude Code multi-turn conversation history via `--resume`, and
    lets Claude drive the open web UI live via `ea_show_in_ui`, `ea_create_chart`, and `ea_pin_chart`.
    """

    def __init__(self, settings: Settings, loop: ErrorAnalysisLoop) -> None:
        self.settings = settings
        self.loop = loop

    @staticmethod
    def status() -> dict[str, Any]:
        claude_bin = shutil.which("claude")
        mcp_bin = shutil.which("autopsy-mcp")
        return {
            "claude_cli_available": bool(claude_bin),
            "claude_path": claude_bin,
            "mcp_available": bool(mcp_bin),
        }

    async def chat(
        self,
        store: DatasetStore,
        *,
        message: str,
        session_id: str | None = None,
        panel_path: str | None = None,
        server_origin: str | None = None,
    ) -> dict[str, Any]:
        claude_bin = shutil.which("claude")
        if not claude_bin:
            return {
                "available": False,
                "session_id": session_id,
                "reply": (
                    "Local Claude Code CLI (`claude`) was not found on this server. "
                    "Run `autopsy serve` locally alongside Claude Code so the Agent tab and "
                    "your terminal Claude Code plugin share full conversation history and live UI control."
                ),
                "tool_calls": [],
            }

        origin = (server_origin or f"http://{self.settings.host}:{self.settings.port}").rstrip("/")
        mcp_bin = shutil.which("autopsy-mcp")
        if mcp_bin:
            mcp_cmd = {"command": mcp_bin, "args": []}
        else:
            mcp_cmd = {"command": "python3", "args": ["-m", "autopsy.mcp_server"]}

        mcp_env: dict[str, str] = {
            "AUTOPSY_STORAGE_URI": self.settings.storage_uri,
            "AUTOPSY_URL": origin,
            "AUTOPSY_QUAIL_MODEL": self.settings.quail_model,
            "AUTOPSY_QUAIL_DEVICE": self.settings.quail_device,
        }
        if self.settings.quail_endpoint:
            mcp_env["AUTOPSY_QUAIL_ENDPOINT"] = self.settings.quail_endpoint
        if self.settings.quail_server_token:
            mcp_env["AUTOPSY_QUAIL_SERVER_TOKEN"] = self.settings.quail_server_token

        mcp_config = {
            "mcpServers": {
                "autopsy": {
                    **mcp_cmd,
                    "env": mcp_env,
                }
            }
        }

        context_prefix = (
            f"[autopsy context: dataset='{store.slug}'"
            + (f", currently viewing='{panel_path}'" if panel_path else "")
            + ". Use the autopsy MCP tools (ea_list_traces, ea_get_trace, ea_compare_traces, "
            "ea_run_sql, ea_create_chart, ea_pin_chart, ea_show_in_ui). "
            "SQL rule: always answer with deterministic DataFusion SQL, metadata filters, spans, "
            "JSON functions, and regex (`~*` / `~` for substring matches) first (0 GPU). When AI functions are needed, "
            "pre-filter with plain SQL/regex first, choose the cheapest AI function "
            "(AI.IF -> AI.CLASSIFY -> AI.SCORE -> AI.EXTRACT -> AI.MAP), fuse multiple AI calls "
            "over the same document column in one SELECT for KV reuse, and check behavior_traces "
            "to avoid outcome leakage. When a chart helps answer the question, call ea_create_chart "
            "so it appears live in the UI and ask if the user wants to pin it.]\n\n"
        )
        full_prompt = message if session_id else (context_prefix + message)

        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(mcp_config, tf)
            mcp_cfg_path = tf.name

        cmd = [
            claude_bin,
            "-p",
            full_prompt,
            "--output-format",
            "json",
            "--mcp-config",
            mcp_cfg_path,
            "--allowedTools",
            "mcp__autopsy__*",
        ]
        plugin_root = Path(__file__).resolve().parents[2]
        if (plugin_root / ".claude-plugin" / "plugin.json").exists():
            cmd.extend(["--plugin-dir", str(plugin_root)])
        if session_id:
            cmd.extend(["--resume", session_id])

        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env={**os.environ, "AUTOPSY_URL": origin},
            )
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=180.0)
        except asyncio.TimeoutError:
            return {
                "available": True,
                "session_id": session_id,
                "reply": "Claude Code timed out after 180s.",
                "tool_calls": [],
            }
        finally:
            try:
                Path(mcp_cfg_path).unlink(missing_ok=True)
            except Exception:
                pass

        raw_out = stdout.decode("utf-8", errors="replace").strip()
        raw_err = stderr.decode("utf-8", errors="replace").strip()
        if proc.returncode != 0:
            return {
                "available": True,
                "session_id": session_id,
                "reply": f"Claude Code exited with code {proc.returncode}: {raw_err or raw_out}",
                "tool_calls": [],
            }

        try:
            data = json.loads(raw_out)
            new_sid = data.get("session_id") or session_id
            reply_text = str(data.get("result") or raw_out)
        except json.JSONDecodeError:
            new_sid = session_id
            reply_text = raw_out

        return {
            "available": True,
            "session_id": new_sid,
            "reply": reply_text,
            "tool_calls": [],
        }

    async def chat_stream(
        self,
        store: DatasetStore,
        *,
        message: str,
        session_id: str | None = None,
        panel_path: str | None = None,
        server_origin: str | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        """Stream live text deltas, tool calls, and session_id from local `claude -p --output-format stream-json`."""
        claude_bin = shutil.which("claude")
        if not claude_bin:
            yield {
                "type": "error",
                "error": (
                    "Local Claude Code CLI (`claude`) was not found on this host. "
                    "Run `autopsy demo` locally alongside Claude Code."
                ),
            }
            return

        origin = (server_origin or f"http://{self.settings.host}:{self.settings.port}").rstrip("/")
        mcp_bin = shutil.which("autopsy-mcp")
        if mcp_bin:
            mcp_cmd = {"command": mcp_bin, "args": []}
        else:
            mcp_cmd = {"command": "python3", "args": ["-m", "autopsy.mcp_server"]}

        mcp_env: dict[str, str] = {
            "AUTOPSY_STORAGE_URI": self.settings.storage_uri,
            "AUTOPSY_URL": origin,
            "AUTOPSY_QUAIL_MODEL": self.settings.quail_model,
            "AUTOPSY_QUAIL_DEVICE": self.settings.quail_device,
        }
        if self.settings.quail_endpoint:
            mcp_env["AUTOPSY_QUAIL_ENDPOINT"] = self.settings.quail_endpoint
        if self.settings.quail_server_token:
            mcp_env["AUTOPSY_QUAIL_SERVER_TOKEN"] = self.settings.quail_server_token

        mcp_config = {
            "mcpServers": {
                "autopsy": {
                    **mcp_cmd,
                    "env": mcp_env,
                }
            }
        }

        context_prefix = (
            f"[autopsy context: dataset='{store.slug}'"
            + (f", currently viewing='{panel_path}'" if panel_path else "")
            + ". Use the autopsy MCP tools (ea_list_traces, ea_get_trace, ea_compare_traces, "
            "ea_run_sql, ea_create_chart, ea_pin_chart, ea_show_in_ui). "
            "SQL rule: always answer with deterministic DataFusion SQL, metadata filters, spans, "
            "and regex (`~*` / `~` for substring matches) first (0 GPU). Scalar fields from `metadata_json` "
            "(such as `domain`, `threat_model`, `attack_category`, `mode`, etc.) are promoted as top-level columns "
            "on `traces`, `failed_traces`, AND `behavior_traces` (leak-free keys only on `behavior_traces`). "
            "Quail AI-SQL rules: (1) query ONE flat table directly (`FROM behavior_traces WHERE ...` or `FROM failed_traces WHERE ...`) — "
            "NEVER `JOIN behavior_traces` to `traces` or wrap AI calls in a joined CTE (Quail's join dynamic filter can drop rows); "
            "(2) avoid Postgres array subscripting `[1]` or `::` casts in Quail (use `CAST(x AS VARCHAR)`, `split_part`, `regexp_replace`, or promoted metadata columns); "
            "(3) pre-filter with plain SQL/regex first, choose the cheapest AI function (`AI.IF` -> `AI.CLASSIFY` -> `AI.SCORE` -> `AI.EXTRACT` -> `AI.MAP`), "
            "and fuse multiple AI calls over the same document column in one SELECT for KV reuse; "
            "(4) keep row-level AI-SQL flat (no `GROUP BY`/`ORDER BY` above `AI.*`) so rows stream live to the UI progress bar, then aggregate in Python or follow-up SQL. "
            "Chart rule: whenever you run an aggregation, model comparison, or AI-SQL classification/scoring query, "
            "ALWAYS call `ea_create_chart` (passing aggregated `rows=[...]` for AI-SQL results, or `sql` / `trace_analysis` columns for plain SQL) "
            "so a live draggable chart card appears immediately for the user to add to their Dashboard. "
            "Style rule: keep chat responses concise and scannable (headline findings + compact summary table; "
            "avoid dumping long raw row lists or essays into chat — let the live chart carry the detail).]\n\n"
        )
        full_prompt = message if session_id else (context_prefix + message)

        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(mcp_config, tf)
            mcp_cfg_path = tf.name

        cmd = [
            claude_bin,
            "-p",
            full_prompt,
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--mcp-config",
            mcp_cfg_path,
            "--allowedTools",
            "mcp__autopsy__*",
        ]
        plugin_root = Path(__file__).resolve().parents[2]
        if (plugin_root / ".claude-plugin" / "plugin.json").exists():
            cmd.extend(["--plugin-dir", str(plugin_root)])
        if session_id:
            cmd.extend(["--resume", session_id])

        yield {"type": "status", "status": "starting Claude…"}
        proc: asyncio.subprocess.Process | None = None
        streamed_any_delta = False
        need_paragraph_break = False
        latest_sid = session_id
        emitted_sid: str | None = None
        last_status = ""

        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env={**os.environ, "AUTOPSY_URL": origin},
            )
            assert proc.stdout is not None
            async for raw_line in _iter_stream_lines(proc.stdout):
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue

                if ev.get("session_id"):
                    latest_sid = str(ev["session_id"])
                    if latest_sid != emitted_sid:
                        emitted_sid = latest_sid
                        yield {"type": "session", "session_id": latest_sid}

                etype = ev.get("type")
                if etype == "stream_event":
                    inner = ev.get("event") or {}
                    itype = inner.get("type")
                    if itype == "content_block_delta":
                        delta = inner.get("delta") or {}
                        dtype = delta.get("type")
                        if dtype == "text_delta" and delta.get("text"):
                            if need_paragraph_break and streamed_any_delta:
                                yield {"type": "delta", "text": "\n\n"}
                            need_paragraph_break = False
                            streamed_any_delta = True
                            if last_status != "streaming…":
                                last_status = "streaming…"
                                yield {"type": "status", "status": last_status}
                            yield {"type": "delta", "text": str(delta["text"])}
                        elif dtype == "thinking_delta":
                            if last_status != "thinking…":
                                last_status = "thinking…"
                                yield {"type": "status", "status": last_status}
                        elif dtype == "input_json_delta":
                            if not last_status.startswith("preparing "):
                                last_status = "preparing tool call…"
                                yield {"type": "status", "status": last_status}
                    elif itype == "content_block_start":
                        cb = inner.get("content_block") or {}
                        cbtype = cb.get("type")
                        if cbtype == "tool_use" and cb.get("name"):
                            tool_name = str(cb["name"]).replace("mcp__autopsy__", "")
                            need_paragraph_break = streamed_any_delta
                            last_status = f"preparing {tool_name}…"
                            yield {"type": "tool", "name": tool_name}
                            yield {"type": "status", "status": last_status}
                        elif cbtype == "thinking":
                            if last_status != "thinking…":
                                last_status = "thinking…"
                                yield {"type": "status", "status": last_status}
                        elif cbtype == "text":
                            if streamed_any_delta:
                                need_paragraph_break = True
                elif etype == "assistant":
                    msg = ev.get("message") or {}
                    for blk in msg.get("content") or []:
                        if not isinstance(blk, dict):
                            continue
                        if blk.get("type") == "tool_use" and blk.get("name"):
                            tool_name = str(blk["name"]).replace("mcp__autopsy__", "")
                            last_status = f"running {tool_name}…"
                            yield {"type": "status", "status": last_status}
                        elif blk.get("type") == "text" and blk.get("text") and not streamed_any_delta:
                            streamed_any_delta = True
                            yield {"type": "delta", "text": str(blk["text"])}
                elif etype == "user":
                    last_status = "processing tool result…"
                    yield {"type": "status", "status": last_status}
                elif etype == "result":
                    final_txt = str(ev.get("result") or "")
                    if final_txt and not streamed_any_delta:
                        yield {"type": "delta", "text": final_txt}
                    yield {"type": "done", "session_id": latest_sid}

            rc = await proc.wait()
            if rc != 0:
                err_txt = ""
                if proc.stderr is not None:
                    err_txt = (await proc.stderr.read()).decode("utf-8", errors="replace").strip()
                yield {"type": "error", "error": err_txt or f"Claude Code exited with code {rc}"}
            elif not streamed_any_delta:
                yield {"type": "done", "session_id": latest_sid}
        except asyncio.CancelledError:
            if proc is not None and proc.returncode is None:
                proc.terminate()
            raise
        finally:
            try:
                Path(mcp_cfg_path).unlink(missing_ok=True)
            except Exception:
                pass
