"""Modal GPU worker for quail-ea (`quail-server` running `qwen4-35b-a3b-fp8` on H100).

Run the quail-ea web UI locally (`uv run quail-ea serve`) alongside Claude Code, and optionally
point `--quail-endpoint` at this Modal GPU worker or your own remote self-hosted GPU box.

Deploy GPU worker:
    modal deploy modal_worker/app.py

Requires a Modal secret named `quail-service-token` containing:
    - QUAIL_SERVER_TOKEN: bearer token shared with your local quail-ea control plane
    - HF_TOKEN: Hugging Face token (optional for public models)
"""

from __future__ import annotations

import os
import subprocess

import modal

APP_NAME = "quail-ea-gpu"
DEFAULT_MODEL = os.environ.get("QUAIL_MODEL", "qwen4-35b-a3b-fp8")
DEFAULT_DEVICE = os.environ.get("QUAIL_DEVICE", "h100-sxm")

app = modal.App(APP_NAME)

hf_cache = modal.Volume.from_name("quail-hf-cache", create_if_missing=True)
kernel_cache = modal.Volume.from_name("quail-kernel-cache", create_if_missing=True)
results_vol = modal.Volume.from_name("quail-ea-results", create_if_missing=True)

gpu_image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("git")
    .pip_install("uv")
    .run_commands("uv pip install --system quail-engine")
    .env(
        {
            "HF_HOME": "/cache/hf",
            "QUAIL_KERNEL_CACHE": "/cache/kernels",
            "HF_HUB_ENABLE_HF_TRANSFER": "1",
        }
    )
)


@app.cls(
    image=gpu_image,
    gpu="H100",
    scaledown_window=900,
    max_containers=4,
    volumes={
        "/cache/hf": hf_cache,
        "/cache/kernels": kernel_cache,
        "/data/results": results_vol,
    },
    secrets=[modal.Secret.from_name("quail-service-token")],
)
class QuailServerSlot:
    """One H100 container hosting `quail-server` over Arrow Flight gRPC."""

    @modal.enter()
    def start_server(self) -> None:
        self.proc = subprocess.Popen(
            [
                "quail-server",
                "--model",
                DEFAULT_MODEL,
                "--device",
                DEFAULT_DEVICE,
                "--listen",
                "0.0.0.0:50051",
                "--data",
                "/data/results",
            ]
        )

    @modal.exit()
    def stop_server(self) -> None:
        if getattr(self, "proc", None) is not None:
            self.proc.terminate()

    @modal.method()
    def health(self) -> dict[str, str]:
        return {"status": "ready", "model": DEFAULT_MODEL, "device": DEFAULT_DEVICE}
