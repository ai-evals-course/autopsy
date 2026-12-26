"""Package the OpenAI Cookbook's recorded duplex evaluation for Autopsy."""

import argparse
import io
import json
import re
import wave
import zipfile
from array import array
from pathlib import Path

LANES = {
    "USER": "caller",
    "ASSISTANT": "model",
    "DELEGATION": "model",
    "BACKEND": "background",
    "TOOL": "background",
}


def convert(folder: Path, output: Path) -> None:
    events = []
    for line in (folder / "transcript.txt").read_text(encoding="utf-8").splitlines():
        match = re.fullmatch(r"(\w+) (\d+)(?:\.\.(\d+))?ms: (.*)", line)
        if not match:
            raise ValueError(f"Unexpected transcript line: {line}")
        name, start, end, text = match.groups()
        events.append(
            {
                "type": name,
                "lane": LANES[name],
                "start_ms": int(start),
                "end_ms": int(end or start),
                "value": text,
            }
        )

    with wave.open(str(folder / "conversation.wav")) as recording:
        if recording.getnchannels() != 2 or recording.getsampwidth() != 2:
            raise ValueError("Expected the original stereo 16-bit WAV")
        rate = recording.getframerate()
        frames = recording.getnframes()
        samples = array("h", recording.readframes(frames))

    tracks = {"caller": "caller.wav", "model": "model.wav"}
    manifest = {
        "id": "cookbook-restaurant",
        "task_id": "Table for two",
        "model": "OpenAI Cookbook",
        "duration_ms": round(1000 * frames / rate),
        "summary": "Restaurant booking with a simulated caller",
        "voice": {"tracks": tracks, "events": events},
    }
    with zipfile.ZipFile(output, "x", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("call.json", json.dumps(manifest, indent=2))
        for channel, filename in enumerate(tracks.values()):
            data = io.BytesIO()
            with wave.open(data, "wb") as mono:
                mono.setparams((1, 2, rate, frames, "NONE", "not compressed"))
                mono.writeframes(samples[channel::2].tobytes())
            archive.writestr(filename, data.getvalue())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("recording_folder", type=Path)
    parser.add_argument("output_zip", type=Path)
    args = parser.parse_args()
    convert(args.recording_folder, args.output_zip)
