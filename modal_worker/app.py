"""Modal H100 GPU worker for quail-ea running real Quail AI-SQL (`qwen4-35b-a3b-fp8`).

Exposes an authenticated HTTPS ASGI endpoint so a local `quail-ea serve` / `quail-ea demo`
process on a MacBook or CPU machine can execute real Quail `AI.MAP`, `AI.CLASSIFY`, `AI.IF`,
`AI.SCORE`, and `AI.EXTRACT` queries on Modal H100 GPUs with zero local CUDA install.

Deploy once:
    modal deploy modal_worker/app.py

Then point local quail-ea at the printed HTTPS URL:
    QUAIL_EA_QUAIL_SERVER_TOKEN=<token> \\
      uv run quail-ea demo --quail-endpoint https://<workspace>--quail-ea-gpu-quailworker-web.modal.run

Requires a Modal secret named `quail-service-token` containing:
    - QUAIL_SERVER_TOKEN: bearer token shared with your local quail-ea process
    - HF_TOKEN: Hugging Face token (optional for public checkpoints)
"""

from __future__ import annotations

import base64
import json
import os
import threading
from typing import Any

import modal

APP_NAME = "quail-ea-gpu"
DEFAULT_MODEL = os.environ.get("QUAIL_MODEL", "qwen4-35b-a3b-fp8")
DEFAULT_DEVICE = os.environ.get("QUAIL_DEVICE", "h100-sxm")
SCALEDOWN_S = 15 * 60

app = modal.App(APP_NAME)

hf_cache = modal.Volume.from_name("quail-hf-cache", create_if_missing=True)
kernel_cache = modal.Volume.from_name("quail-kernel-cache", create_if_missing=True)
secret = modal.Secret.from_name("quail-service-token")

gpu_image = (
    modal.Image.from_registry("nvidia/cuda:13.0.0-devel-ubuntu24.04", add_python="3.12")
    .entrypoint([])
    .apt_install("git")
    .pip_install("uv", "fastapi", "uvicorn", "pyarrow")
    .run_commands("uv pip install --system quail-engine hf-transfer")
    .env(
        {
            "HF_HOME": "/root/.cache/huggingface",
            "QUAIL_KERNEL_CACHE": "/root/.cache/kernels",
            "HF_HUB_ENABLE_HF_TRANSFER": "1",
        }
    )
)


def _ipc_b64_to_table(ipc_b64: str):
    import pyarrow as pa
    import pyarrow.ipc as ipc

    raw = base64.b64decode(ipc_b64)
    with ipc.open_stream(pa.BufferReader(raw)) as reader:
        return reader.read_all()


def _expected_token() -> str | None:
    return os.environ.get("QUAIL_SERVER_TOKEN") or os.environ.get("QUAIL_SERVICE_TOKEN")


@app.cls(
    image=gpu_image,
    gpu="H100!",
    memory=98_304,
    scaledown_window=SCALEDOWN_S,
    max_containers=4,
    timeout=3600,
    volumes={
        "/root/.cache/huggingface": hf_cache,
        "/root/.cache/kernels": kernel_cache,
    },
    secrets=[secret],
)
@modal.concurrent(max_inputs=16)
class QuailWorker:
    """One H100 container hosting a warm `quail.Session` over authenticated HTTPS."""

    @modal.enter()
    def boot(self) -> None:
        import quail

        self._lock = threading.Lock()
        self._cancel_ids: set[str] = set()
        self._cfg = quail.EngineConfig(model=DEFAULT_MODEL, device=DEFAULT_DEVICE)
        self._session = quail.Session(config=self._cfg)
        self._session.__enter__()

    @modal.exit()
    def shutdown(self) -> None:
        if getattr(self, "_session", None) is not None:
            self._session.__exit__(None, None, None)

    @modal.asgi_app()
    def web(self):
        from fastapi import FastAPI, HTTPException, Request
        from fastapi.responses import StreamingResponse

        api = FastAPI(title="quail-ea-gpu")

        def _auth(request: Request) -> None:
            expected = _expected_token()
            if not expected:
                return
            header = request.headers.get("authorization", "")
            if header != f"Bearer {expected}":
                raise HTTPException(status_code=401, detail="Invalid or missing QUAIL_SERVER_TOKEN")

        @api.get("/health")
        def health() -> dict[str, Any]:
            return {
                "status": "ready",
                "backend": "quail-modal-http",
                "model": DEFAULT_MODEL,
                "device": DEFAULT_DEVICE,
            }

        @api.post("/v1/cancel/{query_id}")
        def cancel_query(query_id: str, request: Request) -> dict[str, Any]:
            _auth(request)
            self._cancel_ids.add(query_id)
            return {"cancelled": True, "query_id": query_id}

        @api.post("/v1/explain")
        async def explain(request: Request) -> dict[str, Any]:
            _auth(request)
            body = await request.json()
            sql = str(body.get("sql") or "")
            tables = body.get("tables") or {}
            with self._lock:
                for name, spec in tables.items():
                    tbl = _ipc_b64_to_table(spec["ipc_b64"])
                    self._session.register(name, tbl, id_col=spec.get("id_col"))
                plan_text = str(self._session.sql(sql).explain())
            return {"plan_text": plan_text, "model": DEFAULT_MODEL, "device": DEFAULT_DEVICE}

        @api.post("/v1/execute")
        async def execute(request: Request):
            _auth(request)
            body = await request.json()
            query_id = str(body.get("query_id") or "")
            sql = str(body.get("sql") or "")
            batch_rows = int(body.get("batch_rows") or 32)
            tables = body.get("tables") or {}
            self._cancel_ids.discard(query_id)

            def _stream():
                try:
                    with self._lock:
                        for name, spec in tables.items():
                            tbl = _ipc_b64_to_table(spec["ipc_b64"])
                            self._session.register(name, tbl, id_col=spec.get("id_col"))
                        query = self._session.sql(sql)
                        for batch in query.execute_stream(batch_rows=batch_rows):
                            if query_id and query_id in self._cancel_ids:
                                return
                            rows = batch.to_pylist()
                            yield json.dumps({"type": "batch", "rows": rows}, default=str) + "\n"
                except Exception as exc:
                    yield json.dumps({"type": "error", "error": str(exc)}) + "\n"

            return StreamingResponse(_stream(), media_type="application/x-ndjson")

        return api
