"""Fetch real full-duplex voice agent trajectories from Hugging Face tau2-voice repos.

Defaults to `pine-ai/pine-realtime-1.0-preview-tau2-voice-trajectories` (MIT license),
which contains 278 graded tau2-bench voice simulations across Airline, Retail, and
Telecom with 200ms tick logs (transcripts + tool calls) and stereo `.ogg` recordings.
"""

from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import httpx

from autopsy.importers.common import RawTrace, normalize_raw_trace
from autopsy.importers.voice import parse_voice
from autopsy.store import DatasetStore

DEFAULT_REPO = "pine-ai/pine-realtime-1.0-preview-tau2-voice-trajectories"
DEFAULT_DOMAINS: list[str] = ["airline", "retail", "telecom"]
DEFAULT_TASKS_PER_DOMAIN = 2


def select_balanced_sims(
    sim_index: list[dict[str, Any]],
    limit: int | None,
) -> list[dict[str, Any]]:
    """Select a deterministic mix of failed and passed simulations (failures first for error analysis)."""
    if limit is None or limit <= 0 or limit >= len(sim_index):
        return list(sim_index)
    fails = [s for s in sim_index if (s.get("reward") or 0) < 1.0]
    passes = [s for s in sim_index if (s.get("reward") or 0) >= 1.0]
    chosen: list[dict[str, Any]] = []
    fi = pi = 0
    while len(chosen) < limit and (fi < len(fails) or pi < len(passes)):
        if fi < len(fails):
            chosen.append(fails[fi])
            fi += 1
        if len(chosen) < limit and pi < len(passes):
            chosen.append(passes[pi])
            pi += 1
    return chosen


def tau2voice_sim_to_raw_trace(
    sim: dict[str, Any],
    *,
    domain: str,
    model_name: str,
    repo_id: str,
    task_purpose: str = "",
    duration_ms: int | None = None,
    has_audio: bool = False,
) -> RawTrace:
    """Convert one tau2-voice simulation JSON (200ms ticks) into a voice RawTrace."""
    sim_id = str(sim.get("id") or "unknown")
    raw_task_id = str(sim.get("task_id") if sim.get("task_id") is not None else "unknown")
    ticks = sim.get("ticks") or []
    events: list[dict[str, Any]] = []

    u_item = 0
    m_item = 0
    u_open = False
    m_open = False
    last_end_ms = 0

    for idx, tick in enumerate(ticks):
        step_ms = max(1, round(float(tick.get("tick_duration_seconds") or 0.2) * 1000))
        start_ms = idx * step_ms
        end_ms = start_ms + step_ms
        last_end_ms = max(last_end_ms, end_ms)

        uc = tick.get("user_chunk") or {}
        if isinstance(uc, dict) and uc.get("content"):
            if not u_open:
                u_item += 1
                u_open = True
            events.append(
                {
                    "type": "session.input_transcript.delta",
                    "lane": "caller",
                    "start_ms": start_ms,
                    "end_ms": end_ms,
                    "item_id": f"u_{u_item}",
                    "delta": str(uc["content"]),
                }
            )
        else:
            u_open = False

        ac = tick.get("agent_chunk") or {}
        if isinstance(ac, dict) and ac.get("content"):
            if not m_open:
                m_item += 1
                m_open = True
            events.append(
                {
                    "type": "session.output_transcript.delta",
                    "lane": "model",
                    "start_ms": start_ms,
                    "end_ms": end_ms,
                    "item_id": f"m_{m_item}",
                    "delta": str(ac["content"]),
                }
            )
        else:
            m_open = False

        for tc in tick.get("agent_tool_calls") or []:
            if not isinstance(tc, dict):
                continue
            call_id = str(tc.get("id") or f"call_{idx}")
            args = tc.get("arguments", {})
            events.append(
                {
                    "type": "response.event",
                    "lane": "background",
                    "start_ms": start_ms,
                    "end_ms": end_ms,
                    "event": {
                        "type": "response.output_item.done",
                        "item": {
                            "type": "function_call",
                            "call_id": call_id,
                            "name": str(tc.get("name") or "tool"),
                            "arguments": args
                            if isinstance(args, str)
                            else json.dumps(args, ensure_ascii=False),
                        },
                    },
                }
            )

        for tr in tick.get("agent_tool_results") or []:
            if not isinstance(tr, dict):
                continue
            call_id = str(tr.get("id") or f"call_{idx}")
            content = tr.get("content", "")
            events.append(
                {
                    "type": "function_call_output",
                    "lane": "background",
                    "start_ms": start_ms,
                    "end_ms": end_ms,
                    "call_id": call_id,
                    "value": content
                    if isinstance(content, str)
                    else json.dumps(content, ensure_ascii=False),
                }
            )

    reward_info = sim.get("reward_info") or {}
    raw_reward = reward_info.get("reward") if isinstance(reward_info, dict) else None
    reward = float(raw_reward) if isinstance(raw_reward, (int, float)) else None
    outcome = (
        "pass" if reward is not None and reward >= 1.0 else ("fail" if reward is not None else "")
    )
    term_reason = str(sim.get("termination_reason") or "")

    summary = task_purpose.strip() if task_purpose else f"{domain} task {raw_task_id}"
    if term_reason:
        summary = f"{summary} ({term_reason})"

    tracks = {"caller": "caller.ogg", "model": "model.ogg"} if has_audio else {}
    est_duration_ms = (
        duration_ms
        if duration_ms is not None
        else max(last_end_ms, round(float(sim.get("duration") or 0) * 1000))
    )

    trace = RawTrace(
        external_id=f"tau2voice:{repo_id}:{domain}:{sim_id}",
        source_format="voice",
        task_id=f"{domain}:{raw_task_id}",
        model=model_name,
        agent_name=model_name,
        outcome=outcome,
        reward=reward,
        duration_ms=est_duration_ms,
        summary=summary[:280],
        metadata={
            "domain": domain,
            "task_id": raw_task_id,
            "simulation_id": sim_id,
            "termination_reason": term_reason,
            "provider_session_id": str(sim.get("provider_session_id") or ""),
            "hf_repo": repo_id,
        },
    )
    parse_voice(trace, {"tracks": tracks, "events": events}, scrub_secrets=True)
    if duration_ms is not None:
        trace.duration_ms = max(trace.duration_ms, duration_ms)
    return trace


def _mean_volume_db(path: Path, start_s: float, window_s: float = 3.0) -> float:
    proc = subprocess.run(
        [
            "ffmpeg",
            "-ss",
            f"{max(0.0, start_s):.2f}",
            "-t",
            f"{window_s:.2f}",
            "-i",
            str(path),
            "-af",
            "volumedetect",
            "-f",
            "null",
            "-",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        check=False,
    )
    for line in proc.stdout.splitlines():
        if "mean_volume:" in line:
            try:
                return float(line.split("mean_volume:")[1].split("dB")[0].strip())
            except ValueError:
                return -99.0
    return -99.0


def _split_stereo_ogg(
    ogg_bytes: bytes, probe_model_s: float = 0.0
) -> tuple[int, dict[str, tuple[str, bytes]]]:
    """Split stereo tau2-voice `both.ogg` into mono `caller` and `model` Ogg tracks via ffmpeg."""
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        both = tmp_path / "both.ogg"
        both.write_bytes(ogg_bytes)
        ch0 = tmp_path / "ch0.ogg"
        ch1 = tmp_path / "ch1.ogg"

        subprocess.run(
            ["ffmpeg", "-y", "-i", str(both), "-af", "pan=mono|c0=c0", str(ch0)],
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ["ffmpeg", "-y", "-i", str(both), "-af", "pan=mono|c0=c1", str(ch1)],
            check=True,
            capture_output=True,
        )

        dur_out = subprocess.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(both),
            ],
            text=True,
        ).strip()
        duration_ms = round(float(dur_out) * 1000)

        v0 = _mean_volume_db(ch0, probe_model_s)
        v1 = _mean_volume_db(ch1, probe_model_s)
        model_path, caller_path = (ch0, ch1) if v0 >= v1 else (ch1, ch0)
        return duration_ms, {
            "caller": ("audio/ogg", caller_path.read_bytes()),
            "model": ("audio/ogg", model_path.read_bytes()),
        }


async def import_tau2voice(
    store: DatasetStore,
    *,
    repo_id: str = DEFAULT_REPO,
    domains: list[str] | None = None,
    max_tasks_per_domain: int | None = DEFAULT_TASKS_PER_DOMAIN,
    include_audio: bool = True,
) -> dict[str, Any]:
    """Download real tau2-voice trajectories (and split stereo Ogg recordings if ffmpeg is present)."""
    chosen_domains = domains or list(DEFAULT_DOMAINS)
    base_url = f"https://huggingface.co/datasets/{repo_id}/resolve/main"
    has_ffmpeg = bool(include_audio and shutil.which("ffmpeg") and shutil.which("ffprobe"))

    model_name = repo_id.split("/")[-1]
    trace_rows: list[dict[str, Any]] = []
    span_rows: list[dict[str, Any]] = []
    audio_map: dict[str, dict[str, tuple[str, bytes]]] = {}

    async with httpx.AsyncClient(timeout=120.0, follow_redirects=True) as client:
        try:
            sub_resp = await client.get(f"{base_url}/submission.json")
            if sub_resp.status_code == 200:
                sub = sub_resp.json()
                model_name = str(sub.get("model_name") or model_name)
        except Exception:
            pass

        async def fetch_domain(
            domain: str,
        ) -> list[tuple[RawTrace, dict[str, tuple[str, bytes]] | None]]:
            res_resp = await client.get(f"{base_url}/trajectories/{domain}/results.json")
            if res_resp.status_code == 404:
                return []
            res_resp.raise_for_status()
            results = res_resp.json()

            purposes: dict[str, str] = {}
            for t in results.get("tasks") or []:
                desc = t.get("description") or {}
                purpose = desc.get("purpose") if isinstance(desc, dict) else ""
                if t.get("id") is not None and purpose:
                    purposes[str(t["id"])] = str(purpose)

            selected = select_balanced_sims(
                results.get("simulation_index") or [], max_tasks_per_domain
            )
            out: list[tuple[RawTrace, dict[str, tuple[str, bytes]] | None]] = []

            for entry in selected:
                sim_id = str(entry["id"])
                task_id = str(entry["task_id"])
                sim_resp = await client.get(
                    f"{base_url}/trajectories/{domain}/simulations/{sim_id}.json"
                )
                sim_resp.raise_for_status()
                sim = sim_resp.json()

                tracks_bytes: dict[str, tuple[str, bytes]] | None = None
                audio_dur_ms: int | None = None
                if has_ffmpeg:
                    ogg_url = f"{base_url}/trajectories/{domain}/artifacts/task_{task_id}/sim_{sim_id}/audio/both.ogg"
                    ogg_resp = await client.get(ogg_url)
                    if ogg_resp.status_code == 200 and ogg_resp.content:
                        # Probe RMS around the first non-empty agent chunk to verify channel assignment
                        probe_s = 0.0
                        for idx, tick in enumerate(sim.get("ticks") or []):
                            ac = tick.get("agent_chunk") or {}
                            if isinstance(ac, dict) and ac.get("content"):
                                probe_s = idx * float(tick.get("tick_duration_seconds") or 0.2)
                                break
                        audio_dur_ms, tracks_bytes = await asyncio.to_thread(
                            _split_stereo_ogg, ogg_resp.content, probe_s
                        )

                raw_trace = tau2voice_sim_to_raw_trace(
                    sim,
                    domain=domain,
                    model_name=model_name,
                    repo_id=repo_id,
                    task_purpose=purposes.get(task_id, ""),
                    duration_ms=audio_dur_ms,
                    has_audio=bool(tracks_bytes),
                )
                out.append((raw_trace, tracks_bytes))
            return out

        domain_batches = await asyncio.gather(*(fetch_domain(d) for d in chosen_domains))

    for batch in domain_batches:
        for rt, tracks_bytes in batch:
            tr_row, sp_rows = normalize_raw_trace(rt, scrub_secrets=True)
            trace_rows.append(tr_row)
            span_rows.extend(sp_rows)
            if tracks_bytes:
                audio_map[tr_row["trace_id"]] = tracks_bytes

    counts = store.add_traces_and_spans(trace_rows, span_rows, audio=audio_map)
    return {
        "repo_id": repo_id,
        "model": model_name,
        "domains": chosen_domains,
        "audio_tracks_imported": len(audio_map),
        "ffmpeg_available": has_ffmpeg,
        **counts,
    }
