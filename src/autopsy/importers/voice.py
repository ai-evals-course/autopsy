"""Import timestamped voice events as spans and keep recordings out of text exports."""

from __future__ import annotations

import json
from pathlib import PurePosixPath
from typing import Any
from zipfile import ZipFile

from autopsy.importers.common import RawSpan, RawTrace, scrub_text

_AUDIO_TYPES = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
}


class VoiceImportError(ValueError):
    pass


def read_tracks(
    tracks: dict[str, str], archive: ZipFile | None, source_name: str
) -> dict[str, tuple[str, bytes]]:
    """Only read siblings of the manifest in the supplied ZIP. Never resolve host paths."""
    audio = {}
    for lane, filename in tracks.items():
        if lane not in ("caller", "model") or not isinstance(filename, str):
            raise VoiceImportError("Expected caller and/or model audio filenames in voice.tracks")
        mime = _AUDIO_TYPES.get(PurePosixPath(filename).suffix.lower())
        if not mime or "/" in filename or "\\" in filename:
            raise VoiceImportError("Use a WAV, MP3, Ogg or FLAC filename next to the trace JSON")
        if archive is None:
            raise VoiceImportError("Upload a ZIP containing the trace JSON and its recordings")
        try:
            info = archive.getinfo(str(PurePosixPath(source_name).with_name(filename)))
        except KeyError as exc:
            raise VoiceImportError(f"Missing recording for {lane} in {source_name}") from exc
        if not 0 < info.file_size <= 64 * 1024 * 1024:
            raise VoiceImportError("Each recording must be nonempty and at most 64 MiB")
        audio[lane] = (mime, archive.read(info))
    if len(audio) == 2 and audio["caller"][1] == audio["model"][1]:
        raise VoiceImportError("Provide distinct recordings for caller and model")
    return audio


def _time(value: Any) -> int:
    if type(value) not in (float, int) or not 0 <= value <= 2_147_483_647:
        raise VoiceImportError("Voice events require a nonnegative start_ms or offset_ms")
    return round(value)


def parse_voice(trace: RawTrace, voice: dict[str, Any], *, scrub_secrets: bool) -> None:
    """Keep the original event type and payload, including point events with no text."""
    tracks, events = voice.get("tracks", {}), voice.get("events", [])
    if not isinstance(tracks, dict) or not isinstance(events, list) or not (tracks or events):
        raise VoiceImportError("Expected voice.tracks or voice.events")
    if len(events) > 10000:
        raise VoiceImportError("Split voice sessions with more than 10,000 events before import")
    trace.source_format = "voice"
    trace.audio_files = tracks
    trace.metadata = {**trace.metadata, "voice_tracks": list(tracks)}
    trace.spans = []
    for event in events:
        if not isinstance(event, dict) or not isinstance(event.get("type"), str):
            raise VoiceImportError("Each voice event needs a type")
        # Redact before deriving identifiers, labels and the inspectable payload.
        if scrub_secrets:
            event = json.loads(scrub_text(json.dumps(event)))
        start = _time(event.get("start_ms", event.get("offset_ms")))
        end = _time(event.get("end_ms", start))
        if end < start:
            raise VoiceImportError("end_ms precedes start_ms")
        name = event["type"]
        lane = event.get("lane")
        if lane is None:
            if name.startswith("session.input_"):
                lane = "caller"
            elif name.startswith("response."):
                lane = "background"
            else:
                lane = "model"
        if lane not in ("caller", "model", "background"):
            raise VoiceImportError("Voice lanes are caller, model and background")
        # The Responses stream can be wrapped inside a response.event envelope.
        payload = event.get("event") if name == "response.event" else event
        if not isinstance(payload, dict):
            payload = event
        item = payload.get("item")
        if not isinstance(item, dict):
            item = payload
        kind = "user" if lane == "caller" else "assistant"
        if item.get("type") in ("function_call", "tool_call"):
            kind = "tool_call"
        elif item.get("type") in ("function_call_output", "tool_result"):
            kind = "tool_result"
        value = event.get("value")
        if value is None:
            value = payload.get(
                "delta", payload.get("transcript", payload.get("text", item.get("output")))
            )
        if value is None:
            value = event.get("delegation", item.get("arguments", name))
        args = item.get("arguments", {})
        trace.duration_ms = max(trace.duration_ms, end)
        trace.spans.append(
            RawSpan(
                turn_number=0,
                kind=kind,
                name=str(item.get("name") or name),
                content=value if isinstance(value, str) else json.dumps(value, ensure_ascii=False),
                args_json=args if isinstance(args, str) else json.dumps(args),
                external_span_id=str(event.get("event_id") or ""),
                parent_external_id=str(event.get("parent_event_id") or ""),
                latency_ms=end - start,
                metadata={
                    "lane": lane,
                    "start_ms": start,
                    "end_ms": end,
                    "event": event,
                },
            )
        )

    # Turn numbers are annotation anchors. Time is independent and spans may overlap.
    trace.spans.sort(key=lambda s: s.metadata["start_ms"])
    for n, span in enumerate(trace.spans, 1):
        span.turn_number = n
