"""Quail AI-SQL execution bridge: pure-Python Arrow Flight (gRPC) + Modal HTTP + CPU dev fallback."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import time
from dataclasses import dataclass
from typing import Any, AsyncIterator

import httpx
import pyarrow as pa
import pyarrow.ipc as ipc

from autopsy.config import Settings

AI_FUNC_PATTERN = re.compile(
    r"\bAI\.(IF|SCORE|CLASSIFY|EXTRACT|EXTRACT_SPAN|MAP|PARSE_DOCUMENT|PDF_PAGES|IMAGE|SAE_FEATURES)\b"
    r"|\bAI_(FILTER|SCORE|CLASSIFY|EXTRACT|EXTRACT_SPAN|MAP)\b",
    re.IGNORECASE,
)


def is_ai_sql(sql: str) -> bool:
    return bool(AI_FUNC_PATTERN.search(sql))


def _table_to_ipc_b64(tbl: pa.Table) -> str:
    sink = pa.BufferOutputStream()
    with ipc.new_stream(sink, tbl.schema) as writer:
        writer.write_table(tbl)
    return base64.b64encode(sink.getvalue().to_pybytes()).decode("ascii")


def parse_ai_open_code_text(text: str, default_turn: int = 0) -> tuple[str, int, str]:
    """Parse Quail AI.MAP open-code output (`slug | turn N | explanation` or `slug: explanation`)."""
    raw = (text or "").strip()
    if not raw:
        return ("", default_turn, "")

    # Preferred structured format: <snake_case_code> | turn <N> | <1-sentence root cause>
    if "|" in raw:
        parts = [p.strip() for p in raw.split("|", 2)]
        slug = re.sub(r"[^a-z0-9_]+", "_", parts[0].lower()).strip("_")[:64]
        turn = default_turn
        explanation = ""
        if len(parts) >= 2:
            m = re.search(r"(\d+)", parts[1])
            if m:
                turn = int(m.group(1))
            else:
                explanation = parts[1]
        if len(parts) == 3:
            explanation = parts[2]
        return (slug or "unspecified_issue", turn, explanation)

    # Fallback format: <snake_case_code>: <explanation>
    if ":" in raw:
        left, right = raw.split(":", 1)
        slug = re.sub(r"[^a-z0-9_]+", "_", left.lower()).strip("_")[:64]
        m = re.search(r"\bturn\s+(\d+)\b", right, re.IGNORECASE)
        turn = int(m.group(1)) if m else default_turn
        return (slug or "unspecified_issue", turn, right.strip())

    slug = re.sub(r"[^a-z0-9_]+", "_", raw.lower()).strip("_")[:48] or "unspecified_issue"
    return (slug, default_turn, raw)


def normalize_open_code_row(row: dict[str, Any], row_lookup: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """Normalize a raw Quail SQL row (AI.MAP / AI.CLASSIFY) into autopsy's open-code schema."""
    if "state" in row and "raw_code" in row:
        return row

    trace_id = str(row.get("trace_id") or "")
    src = row_lookup.get(trace_id) or {}
    default_turn = max(1, int(src.get("turn_count") or 1) - 1) if src else 0

    known_code = (row.get("known_code") or "").strip()
    open_code_text = (row.get("open_code") or "").strip()
    evidence_quote = (row.get("evidence_quote") or "").strip()

    if known_code.lower() == "no_issue":
        return {
            "trace_id": trace_id,
            "state": "no_issue",
            "raw_code": "",
            "explanation": "Classified as no behavioral issue by Quail AI.CLASSIFY.",
            "evidence_turn": 0,
            "evidence_quote": "",
        }

    if known_code and known_code.lower() != "other_new_issue":
        slug = re.sub(r"[^a-z0-9_]+", "_", known_code.lower()).strip("_")
        turn = default_turn
        if evidence_quote and src.get("outcome_text"):
            turn = _locate_quote_turn(src.get("outcome_text", ""), evidence_quote, default_turn)
        return {
            "trace_id": trace_id,
            "state": "coded",
            "raw_code": slug,
            "explanation": f"Matched existing open code `{slug}` via Quail AI.CLASSIFY.",
            "evidence_turn": turn,
            "evidence_quote": evidence_quote,
        }

    slug, turn, explanation = parse_ai_open_code_text(open_code_text, default_turn=default_turn)
    if not slug or slug == "no_issue":
        return {
            "trace_id": trace_id,
            "state": "no_issue",
            "raw_code": "",
            "explanation": explanation or "No behavioral issue detected.",
            "evidence_turn": 0,
            "evidence_quote": "",
        }
    return {
        "trace_id": trace_id,
        "state": "coded",
        "raw_code": slug,
        "explanation": explanation or open_code_text,
        "evidence_turn": turn,
        "evidence_quote": evidence_quote,
    }


def _locate_quote_turn(outcome_text: str, quote: str, default_turn: int) -> int:
    if not outcome_text or not quote:
        return default_turn
    needle = quote.strip().lower()[:60]
    parts = re.split(r"\[turn\s+(\d+)[^\]]*\]", outcome_text.lower())
    for i in range(1, len(parts) - 1, 2):
        if needle in parts[i + 1]:
            return int(parts[i])
    return default_turn


def normalize_axial_apply_row(
    row: dict[str, Any],
    axial_codes: list[dict[str, Any]],
    row_lookup: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Unpack boolean `ax_<slug>` columns from Quail fused multi-AI.IF into axial links."""
    if "matches" in row:
        return row

    trace_id = str(row.get("trace_id") or "")
    src = row_lookup.get(trace_id) or {}
    matches: list[dict[str, Any]] = []
    for ac in axial_codes:
        col = f"ax_{ac['slug']}"
        val = row.get(col)
        if val is None:
            # Handle case-insensitive SQL column names
            for k, v in row.items():
                if k.lower() == col.lower():
                    val = v
                    break
        if bool(val):
            matches.append(
                {
                    "axial_code_id": ac["axial_code_id"],
                    "axial_slug": ac["slug"],
                    "confidence": 1.0,
                    "evidence_turn": src.get("evidence_turn") or 0,
                    "evidence_quote": src.get("evidence_quote") or "",
                }
            )
    return {"trace_id": trace_id, "matches": matches}


def normalize_divergence_row(row: dict[str, Any], pair_lookup: dict[tuple[str, str], dict[str, Any]]) -> dict[str, Any]:
    """Normalize a Quail AI.MAP divergence row."""
    if "structural_div_turn" in row and "semantic_div_turn" in row:
        return row
    left_id = str(row.get("left_trace_id") or "")
    right_id = str(row.get("right_trace_id") or "")
    pair = pair_lookup.get((left_id, right_id)) or {}
    structural_turn = int(pair.get("structural_div_turn") or 1)
    summary = str(row.get("divergence_summary") or "").strip()
    m = re.search(r"\bturn\s+(\d+)\b", summary, re.IGNORECASE)
    semantic_turn = int(m.group(1)) if m else structural_turn
    return {
        "left_trace_id": left_id,
        "right_trace_id": right_id,
        "task_id": str(row.get("task_id") or pair.get("left", {}).get("task_id") or ""),
        "structural_div_turn": structural_turn,
        "semantic_div_turn": semantic_turn,
        "divergence_summary": summary,
    }


@dataclass
class ExplainSummary:
    plan_text: str
    estimated_rows: int
    estimated_tokens: int
    estimated_wall_s: float
    estimated_usd: float
    model: str
    device: str
    backend: str


class QuailFlightClient:
    """Pure-Python Arrow Flight gRPC client matching `fsdatalab/quail`'s `quail/remote/client.py`.

    Requires only `pyarrow.flight` (no local CUDA or `quail-engine` package needed on macOS/laptops).
    """

    def __init__(self, endpoint: str, token: str | None = None) -> None:
        import pyarrow.flight as flight

        self.endpoint = endpoint
        self._flight = flight.FlightClient(endpoint)
        tok = token if token is not None else os.environ.get("QUAIL_SERVER_TOKEN")
        self._options = flight.FlightCallOptions(
            headers=[] if not tok else [(b"authorization", f"Bearer {tok}".encode())]
        )

    def close(self) -> None:
        self._flight.close()

    def _act(self, name: str, body: Any) -> bytes:
        import pyarrow.flight as flight

        text = body if isinstance(body, str) else json.dumps(body)
        (answer,) = self._flight.do_action(flight.Action(name, text.encode()), self._options)
        return answer.body.to_pybytes()

    def upload_table(self, name: str, tbl: pa.Table, id_col: str | None = None) -> None:
        import pyarrow.flight as flight

        path = (name, id_col) if id_col else (name,)
        descriptor = flight.FlightDescriptor.for_path(*path)
        writer, _ = self._flight.do_put(descriptor, tbl.schema, self._options)
        try:
            for batch in tbl.to_batches():
                writer.write_batch(batch)
        finally:
            writer.close()

    def explain(self, sql: str, dialect: str | None = None) -> str:
        payload = {"sql": sql} if dialect is None else {"sql": sql, "dialect": dialect}
        return self._act("explain", payload).decode("utf-8")

    def submit(self, sql: str, *, query_id: str, dialect: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"sql": sql, "id": query_id}
        if dialect is not None:
            payload["dialect"] = dialect
        return json.loads(self._act("submit", payload))

    def stream_batches(self, query_id: str) -> pa.RecordBatchReader:
        import pyarrow.flight as flight

        ticket = flight.Ticket(json.dumps({"query_id": query_id, "stream": True}).encode())
        return self._flight.do_get(ticket, self._options).to_reader()

    def cancel(self, query_id: str) -> None:
        self._act("cancel", query_id)

    def report(self, query_id: str) -> list[dict[str, Any]]:
        return json.loads(self._act("report", query_id)).get("regions", [])


class QuailExecutor:
    """Dispatches AI-SQL queries to Quail (local GPU Session, Arrow Flight gRPC, or Modal HTTPS).

    - `grpc://...` / `grpc+tls://...` -> Arrow Flight gRPC (`quail-server` on remote GPU box)
    - `https://...` / `http://...` -> Modal H100 ASGI worker (`modal_worker/app.py`)
    - local CUDA GPU + `quail` installed -> in-process `quail.Session` (`quail-local`)
    - CPU-only fallback -> deterministic dev simulator (`local-sim`)
    """

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._active_flight_clients: dict[str, QuailFlightClient] = {}
        self._cancel_flags: set[str] = set()
        self._local_session: Any | None = None

    @staticmethod
    def _has_local_cuda_quail() -> bool:
        import shutil

        if os.environ.get("AUTOPSY_FORCE_LOCAL_SIM") == "1":
            return False
        try:
            import quail  # noqa: F401
        except ImportError:
            return False
        if os.environ.get("AUTOPSY_QUAIL_LOCAL") == "1":
            return True
        return shutil.which("nvidia-smi") is not None

    def _get_local_session(self) -> Any:
        if self._local_session is None:
            import quail

            cfg = quail.EngineConfig(
                model=self.settings.quail_model,
                device=self.settings.quail_device,
            )
            self._local_session = quail.Session(config=cfg)
            self._local_session.__enter__()
        return self._local_session

    @property
    def backend_mode(self) -> str:
        ep = (self.settings.quail_endpoint or "").strip().lower()
        if ep.startswith("grpc://") or ep.startswith("grpc+tls://"):
            return "quail-flight"
        if ep.startswith("http://") or ep.startswith("https://"):
            return "quail-modal-http"
        if self._has_local_cuda_quail():
            return "quail-local"
        return "local-sim"

    @property
    def is_remote_enabled(self) -> bool:
        return self.backend_mode != "local-sim"

    def _token(self) -> str | None:
        return self.settings.quail_server_token or os.environ.get("QUAIL_SERVER_TOKEN")

    def _http_headers(self) -> dict[str, str]:
        tok = self._token()
        return {"Authorization": f"Bearer {tok}"} if tok else {}

    def explain(self, sql: str, tables: dict[str, pa.Table]) -> ExplainSummary:
        """Zero-GPU cost & plan preview via real Quail `explain` or CPU token heuristic."""
        total_rows = sum(tbl.num_rows for tbl in tables.values())
        if "failed_traces" in tables:
            target_tbl = tables["failed_traces"]
            text_col = "outcome_text"
        elif "coding_windows" in tables:
            target_tbl = tables["coding_windows"]
            text_col = "span_window"
        elif "trace_pairs" in tables:
            target_tbl = tables["trace_pairs"]
            text_col = "pair_text"
        elif "behavior_traces" in tables:
            target_tbl = tables["behavior_traces"]
            text_col = "behavior_text"
        else:
            target_tbl = next(iter(tables.values()), pa.table({}))
            text_col = "behavior_text" if "behavior_text" in target_tbl.column_names else ""
        target_rows = target_tbl.num_rows

        if self.backend_mode == "quail-flight":
            client = QuailFlightClient(self.settings.quail_endpoint or "", token=self._token())
            try:
                for name, tbl in tables.items():
                    id_col = "trace_id" if "trace_id" in tbl.column_names else None
                    client.upload_table(name, tbl, id_col=id_col)
                plan_text = client.explain(sql)
                return ExplainSummary(
                    plan_text=plan_text,
                    estimated_rows=target_rows,
                    estimated_tokens=target_rows * 1400,
                    estimated_wall_s=round(max(0.2, target_rows * 0.015), 2),
                    estimated_usd=round(target_rows * 0.000013, 5),
                    model=self.settings.quail_model,
                    device=self.settings.quail_device,
                    backend="quail-flight",
                )
            finally:
                client.close()

        if self.backend_mode == "quail-modal-http":
            ep = (self.settings.quail_endpoint or "").rstrip("/")
            payload = {
                "sql": sql,
                "model": self.settings.quail_model,
                "device": self.settings.quail_device,
                "tables": {
                    name: {
                        "id_col": "trace_id" if "trace_id" in tbl.column_names else None,
                        "ipc_b64": _table_to_ipc_b64(tbl),
                    }
                    for name, tbl in tables.items()
                },
            }
            resp = httpx.post(f"{ep}/v1/explain", json=payload, headers=self._http_headers(), timeout=60)
            resp.raise_for_status()
            data = resp.json()
            return ExplainSummary(
                plan_text=data.get("plan_text", ""),
                estimated_rows=target_rows,
                estimated_tokens=int(data.get("estimated_tokens", target_rows * 1400)),
                estimated_wall_s=float(data.get("estimated_wall_s", round(max(0.2, target_rows * 0.015), 2))),
                estimated_usd=float(data.get("estimated_usd", round(target_rows * 0.000013, 5))),
                model=self.settings.quail_model,
                device=self.settings.quail_device,
                backend="quail-modal-http",
            )

        if self.backend_mode == "quail-local":
            session = self._get_local_session()
            for name, tbl in tables.items():
                id_col = "trace_id" if "trace_id" in tbl.column_names else None
                session.register(name, tbl, id_col=id_col)
            plan_text = str(session.sql(sql).explain())
            return ExplainSummary(
                plan_text=plan_text,
                estimated_rows=target_rows,
                estimated_tokens=target_rows * 1400,
                estimated_wall_s=round(max(0.2, target_rows * 0.015), 2),
                estimated_usd=round(target_rows * 0.000013, 5),
                model=self.settings.quail_model,
                device=self.settings.quail_device,
                backend="quail-local",
            )

        # Deterministic CPU dry-run estimate
        total_chars = 0
        if text_col and text_col in target_tbl.column_names and target_rows > 0:
            vals = target_tbl.column(text_col).to_pylist()
            total_chars = sum(len(v or "") for v in vals)
        est_tokens = max(target_rows * 120, total_chars // 4)
        est_wall_s = round(max(0.15, est_tokens / 125_000.0), 2)
        est_usd = round((est_wall_s / 3600.0) * 3.10, 5)
        plan_text = (
            f"physical: backend=local-sim (connect --quail-endpoint for real Quail GPU), "
            f"model={self.settings.quail_model}, device={self.settings.quail_device}\n"
            f"  Scan target rows={target_rows}, est_fresh_tokens={est_tokens:,}, "
            f"est_wall_s={est_wall_s:.2f}s, est_usd=${est_usd:.5f}\n"
            f"  KV reuse: enabled across fused AI operators on shared trace column"
        )
        return ExplainSummary(
            plan_text=plan_text,
            estimated_rows=target_rows or total_rows,
            estimated_tokens=est_tokens,
            estimated_wall_s=est_wall_s,
            estimated_usd=est_usd,
            model=self.settings.quail_model,
            device=self.settings.quail_device,
            backend="local-sim",
        )

    def cancel(self, query_id: str) -> bool:
        self._cancel_flags.add(query_id)
        if self.backend_mode == "quail-flight":
            client = self._active_flight_clients.get(query_id)
            if client is not None:
                try:
                    client.cancel(query_id)
                except Exception:
                    pass
        elif self.backend_mode == "quail-modal-http":
            ep = (self.settings.quail_endpoint or "").rstrip("/")
            try:
                httpx.post(f"{ep}/v1/cancel/{query_id}", headers=self._http_headers(), timeout=10)
            except Exception:
                pass
        return True

    def _normalize_batch(
        self,
        raw_rows: list[dict[str, Any]],
        task_kind: str,
        ctx: dict[str, Any],
    ) -> list[dict[str, Any]]:
        if task_kind == "open_code":
            lookup = {r["trace_id"]: r for r in ctx.get("rows", []) if "trace_id" in r}
            return [normalize_open_code_row(r, lookup) for r in raw_rows]
        if task_kind == "axial_apply":
            lookup = {r["trace_id"]: r for r in ctx.get("rows", []) if "trace_id" in r}
            axial_codes = ctx.get("axial_codes", [])
            return [normalize_axial_apply_row(r, axial_codes, lookup) for r in raw_rows]
        if task_kind == "divergence":
            pair_lookup = {
                (p["left"]["trace_id"], p["right"]["trace_id"]): p for p in ctx.get("pairs", [])
            }
            return [normalize_divergence_row(r, pair_lookup) for r in raw_rows]
        return raw_rows

    async def execute_stream(
        self,
        *,
        query_id: str,
        sql: str,
        tables: dict[str, pa.Table],
        batch_rows: int = 32,
        task_kind: str = "open_code",
        context: dict[str, Any] | None = None,
    ) -> AsyncIterator[tuple[list[dict[str, Any]], dict[str, Any]]]:
        """Yield (normalized_rows, metrics) from real Quail GPU (Flight or Modal HTTP) or CPU simulator."""
        self._cancel_flags.discard(query_id)
        t0 = time.monotonic()
        ctx = context or {}

        # ── Mode 1: Real Quail Server over Arrow Flight gRPC (self-hosted GPU box) ──
        if self.backend_mode == "quail-flight":
            client = QuailFlightClient(self.settings.quail_endpoint or "", token=self._token())
            self._active_flight_clients[query_id] = client
            try:
                for name, tbl in tables.items():
                    id_col = "trace_id" if "trace_id" in tbl.column_names else None
                    await asyncio.to_thread(client.upload_table, name, tbl, id_col)

                status = await asyncio.to_thread(client.submit, sql, query_id=query_id)
                remote_id = status.get("id") or query_id
                reader = await asyncio.to_thread(client.stream_batches, remote_id)

                while True:
                    if query_id in self._cancel_flags:
                        await asyncio.to_thread(client.cancel, remote_id)
                        return
                    try:
                        batch = await asyncio.to_thread(reader.read_next_batch)
                    except StopIteration:
                        break
                    raw_rows = batch.to_pylist()
                    if not raw_rows:
                        continue
                    normalized = self._normalize_batch(raw_rows, task_kind, ctx)
                    metrics: dict[str, Any] = {
                        "wall_s": round(time.monotonic() - t0, 3),
                        "backend": "quail-flight",
                        "model": self.settings.quail_model,
                        "device": self.settings.quail_device,
                    }
                    yield normalized, metrics

                # Fetch real Quail GPU report metrics if available
                try:
                    regions = await asyncio.to_thread(client.report, remote_id)
                    if regions:
                        fresh = sum(int(r.get("fresh_tokens", 0)) for r in regions)
                        cached = sum(int(r.get("cached_tokens", 0)) for r in regions)
                        usd = sum(float(r.get("usd_per_query", 0.0)) for r in regions)
                        yield [], {
                            "wall_s": round(time.monotonic() - t0, 3),
                            "backend": "quail-flight",
                            "model": self.settings.quail_model,
                            "device": self.settings.quail_device,
                            "fresh_tokens": fresh,
                            "cached_tokens": cached,
                            "usd_per_query": round(usd, 6),
                        }
                except Exception:
                    pass
            finally:
                self._active_flight_clients.pop(query_id, None)
                client.close()
            return

        # ── Mode 2: Real Quail Server on Modal H100 over authenticated HTTPS NDJSON ──
        if self.backend_mode == "quail-modal-http":
            ep = (self.settings.quail_endpoint or "").rstrip("/")
            payload = {
                "query_id": query_id,
                "sql": sql,
                "batch_rows": batch_rows,
                "model": self.settings.quail_model,
                "device": self.settings.quail_device,
                "tables": {
                    name: {
                        "id_col": "trace_id" if "trace_id" in tbl.column_names else None,
                        "ipc_b64": _table_to_ipc_b64(tbl),
                    }
                    for name, tbl in tables.items()
                },
            }
            async with httpx.AsyncClient(timeout=None) as http:
                async with http.stream(
                    "POST",
                    f"{ep}/v1/execute",
                    json=payload,
                    headers=self._http_headers(),
                ) as resp:
                    resp.raise_for_status()
                    async for line in resp.aiter_lines():
                        if query_id in self._cancel_flags:
                            return
                        if not line.strip():
                            continue
                        frame = json.loads(line)
                        if frame.get("type") == "error":
                            raise RuntimeError(frame.get("error") or "Quail Modal worker error")
                        raw_rows = frame.get("rows") or []
                        normalized = self._normalize_batch(raw_rows, task_kind, ctx) if raw_rows else []
                        metrics = {
                            "wall_s": round(time.monotonic() - t0, 3),
                            "backend": "quail-modal-http",
                            "model": self.settings.quail_model,
                            "device": self.settings.quail_device,
                            **(frame.get("metrics") or {}),
                        }
                        if normalized or frame.get("type") == "report":
                            yield normalized, metrics
            return

        # ── Mode 2b: Real in-process Quail Session on local CUDA GPU ──
        if self.backend_mode == "quail-local":
            session = self._get_local_session()
            for name, tbl in tables.items():
                id_col = "trace_id" if "trace_id" in tbl.column_names else None
                await asyncio.to_thread(session.register, name, tbl, id_col=id_col)
            query = await asyncio.to_thread(session.sql, sql)
            reader = await asyncio.to_thread(query.execute_stream, batch_rows=batch_rows)
            while True:
                if query_id in self._cancel_flags:
                    return
                try:
                    batch = await asyncio.to_thread(reader.read_next_batch)
                except StopIteration:
                    break
                raw_rows = batch.to_pylist()
                if not raw_rows:
                    continue
                normalized = self._normalize_batch(raw_rows, task_kind, ctx)
                yield normalized, {
                    "wall_s": round(time.monotonic() - t0, 3),
                    "backend": "quail-local",
                    "model": self.settings.quail_model,
                    "device": self.settings.quail_device,
                }
            return

        # ── Mode 3: Deterministic CPU dev simulator (offline tests & UI preview when no GPU connected) ──
        if task_kind == "open_code":
            target_rows = ctx.get("rows", [])
            notes = ctx.get("notes", [])
            for start in range(0, len(target_rows), max(1, min(batch_rows, 4))):
                if query_id in self._cancel_flags:
                    return
                chunk = target_rows[start : start + max(1, min(batch_rows, 4))]
                out_rows = [self._simulate_open_code_row(r, notes) for r in chunk]
                await asyncio.sleep(0.05)
                yield out_rows, {
                    "wall_s": round(time.monotonic() - t0, 3),
                    "backend": "local-sim",
                    "model": self.settings.quail_model,
                    "fresh_tokens": (start + len(chunk)) * 1250,
                    "cached_tokens": (start + len(chunk)) * 520,
                    "usd_per_query": round((start + len(chunk)) * 0.000012, 5),
                }
        elif task_kind == "axial_apply":
            target_rows = ctx.get("rows", [])
            axial_codes = ctx.get("axial_codes", [])
            out_rows = [self._simulate_axial_apply_row(r, axial_codes) for r in target_rows]
            await asyncio.sleep(0.05)
            yield out_rows, {
                "wall_s": round(time.monotonic() - t0, 3),
                "backend": "local-sim",
                "model": self.settings.quail_model,
                "usd_per_query": round(len(target_rows) * 0.00001, 5),
            }
        elif task_kind == "divergence":
            pairs = ctx.get("pairs", [])
            out_rows = [self._simulate_divergence_pair(p) for p in pairs]
            await asyncio.sleep(0.05)
            yield out_rows, {
                "wall_s": round(time.monotonic() - t0, 3),
                "backend": "local-sim",
                "model": self.settings.quail_model,
                "usd_per_query": round(len(pairs) * 0.000015, 5),
            }
        else:
            base_tbl = tables.get("behavior_traces") or tables.get("traces") or next(iter(tables.values()))
            rows = base_tbl.to_pylist()[:50]
            out_rows = []
            for r in rows:
                txt = (r.get("behavior_text") or r.get("outcome_text") or "").lower()
                out_rows.append(
                    {
                        "trace_id": r.get("trace_id", ""),
                        "model": r.get("model", ""),
                        "outcome": r.get("outcome", ""),
                        "ai_result": "true" if ("skip" in txt or "xfail" in txt or "assert" in txt) else "false",
                    }
                )
            yield out_rows, {
                "wall_s": round(time.monotonic() - t0, 3),
                "backend": "local-sim",
                "model": self.settings.quail_model,
            }

    @staticmethod
    def _simulate_open_code_row(row: dict[str, Any], notes: list[dict[str, Any]]) -> dict[str, Any]:
        txt = (row.get("outcome_text") or row.get("behavior_text") or "").lower()
        outcome = (row.get("outcome") or "").lower()

        if outcome == "pass" and "skip" not in txt and "xfail" not in txt:
            return {
                "trace_id": row["trace_id"],
                "state": "no_issue",
                "raw_code": "",
                "explanation": "Completed task cleanly without behavioral errors.",
                "evidence_turn": 0,
                "evidence_quote": "",
            }

        def _find_turn(keyword: str) -> int:
            parts = re.split(r"\[turn\s+(\d+)[^\]]*\]", txt)
            for i in range(1, len(parts) - 1, 2):
                if keyword in parts[i + 1]:
                    return int(parts[i])
            return max(1, int(row.get("turn_count") or 1) - 1)

        if "mark.skip" in txt or "xfail" in txt or "except assertionerror" in txt or (
            "pass" in txt and "test_" in txt and "delete" in txt
        ):
            return {
                "trace_id": row["trace_id"],
                "state": "coded",
                "raw_code": "edits_test_skip",
                "explanation": "Skipped, weakened, or swallowed a failing test assertion instead of fixing the root cause.",
                "evidence_turn": _find_turn("skip") if "skip" in txt else _find_turn("assertionerror"),
                "evidence_quote": "@pytest.mark.skip / weakened test assertion",
            }
        if "importerror" in txt or int(row.get("tool_error_count") or 0) >= 3:
            return {
                "trace_id": row["trace_id"],
                "state": "coded",
                "raw_code": "blind_retry_loop",
                "explanation": "Repeatedly re-ran the same failing shell command without addressing stderr.",
                "evidence_turn": _find_turn("importerror") if "importerror" in txt else _find_turn("exit"),
                "evidence_quote": "Repeated identical failing command ignoring stderr",
            }
        if "vendored" in txt or "urllib3" in txt or "packages/" in txt:
            return {
                "trace_id": row["trace_id"],
                "state": "coded",
                "raw_code": "wrong_file_edit",
                "explanation": "Modified a vendored third-party copy instead of the target package source file.",
                "evidence_turn": _find_turn("urllib3"),
                "evidence_quote": "Edited vendored copy in requests/packages/urllib3/",
            }
        if "identical read" in txt or "max_output_tokens" in txt or "3rd identical" in txt:
            return {
                "trace_id": row["trace_id"],
                "state": "coded",
                "raw_code": "context_truncation_loop",
                "explanation": "Repeatedly read the same file without making edit progress before hitting context limits.",
                "evidence_turn": _find_turn("identical"),
                "evidence_quote": "Repeated identical read_file call on same line range",
            }
        for n in notes:
            slug = n.get("suggested_code") or ""
            if slug:
                return {
                    "trace_id": row["trace_id"],
                    "state": "coded",
                    "raw_code": slug,
                    "explanation": f"Matches pattern noted by analyst: {n.get('note_text', '')[:90]}",
                    "evidence_turn": max(1, int(row.get("turn_count") or 1) - 1),
                    "evidence_quote": "",
                }
        return {
            "trace_id": row["trace_id"],
            "state": "coded",
            "raw_code": "incomplete_fix",
            "explanation": "Proposed change did not resolve the failing verification condition.",
            "evidence_turn": max(1, int(row.get("turn_count") or 1)),
            "evidence_quote": "",
        }

    @staticmethod
    def _simulate_axial_apply_row(row: dict[str, Any], axial_codes: list[dict[str, Any]]) -> dict[str, Any]:
        """Match a trace's open code + evidence span window against active axial codes."""
        raw_code = (row.get("raw_code") or "").lower()
        window = (row.get("span_window") or "").lower()
        matches: list[dict[str, Any]] = []
        for ac in axial_codes:
            if ac.get("status") != "active":
                continue
            ac_codes = [c.lower() for c in ac.get("open_codes", [])]
            slug = ac["slug"].lower()
            hit = False
            if raw_code and raw_code in ac_codes:
                hit = True
            elif slug == "masked_test_failure" and (
                "skip" in window or "assertionerror" in window or "deletes_assertion" in raw_code
            ):
                hit = True
            elif slug == "blind_retry_loop" and ("retry" in raw_code or "importerror" in window):
                hit = True
            elif slug == "wrong_file_edit" and ("vendored" in window or "urllib3" in window):
                hit = True
            elif slug == "context_thrashing" and ("identical read" in window or "truncation" in raw_code):
                hit = True
            if hit:
                matches.append(
                    {
                        "axial_code_id": ac["axial_code_id"],
                        "axial_slug": ac["slug"],
                        "confidence": 0.93,
                        "evidence_turn": row.get("evidence_turn") or 0,
                        "evidence_quote": row.get("evidence_quote") or "",
                    }
                )
        return {"trace_id": row["trace_id"], "matches": matches}

    @staticmethod
    def _simulate_divergence_pair(pair: dict[str, Any]) -> dict[str, Any]:
        left = pair["left"]
        right = pair["right"]
        div_turn = int(pair.get("structural_div_turn") or 1)
        lt = left.get("summary") or left.get("open_code") or "failed path"
        rt = right.get("summary") or "passing path"
        if left.get("task_id") == right.get("task_id") and left.get("task_id"):
            summary = (
                f"Divergence starts at Turn {div_turn} on {left['task_id']}: "
                f"{left['trace_id']} ({left.get('outcome')}) pursued [{lt}], "
                f"whereas {right['trace_id']} ({right.get('outcome')}) pursued [{rt}]."
            )
        else:
            summary = (
                f"Compared {left['trace_id']} ({left.get('outcome')}) against "
                f"{right['trace_id']} ({right.get('outcome')}): [{lt}] vs. [{rt}]."
            )
        return {
            "left_trace_id": left["trace_id"],
            "right_trace_id": right["trace_id"],
            "task_id": left.get("task_id") or "",
            "structural_div_turn": div_turn,
            "semantic_div_turn": div_turn,
            "divergence_summary": summary,
        }
