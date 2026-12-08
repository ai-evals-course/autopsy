"""Modal H100 GPU worker for autopsy running real Quail AI-SQL (`qwen4-35b-a3b-fp8`).

Exposes an authenticated HTTPS ASGI endpoint so a local `autopsy serve` / `autopsy demo`
process on a MacBook or CPU machine can execute real Quail `AI.MAP`, `AI.CLASSIFY`, `AI.IF`,
`AI.SCORE`, and `AI.EXTRACT` queries on Modal H100 GPUs with zero local CUDA install.

Deploy once:
    modal deploy modal_worker/app.py

Then point local autopsy at the printed HTTPS URL:
    AUTOPSY_QUAIL_SERVER_TOKEN=<token> \\
      uv run autopsy demo --quail-endpoint https://<workspace>--autopsy-gpu-quailworker-web.modal.run

Requires a Modal secret named `quail-service-token` containing:
    - QUAIL_SERVER_TOKEN: bearer token shared with your local autopsy process
    - HF_TOKEN: Hugging Face token (optional for public checkpoints)
"""

import base64
import json
import os
import threading
from typing import Any

import modal

APP_NAME = "autopsy-gpu"
DEFAULT_MODEL = os.environ.get("QUAIL_MODEL", "qwen4-35b-a3b-fp8")
DEFAULT_DEVICE = os.environ.get("QUAIL_DEVICE", "h100-sxm")
SCALEDOWN_S = 15 * 60

app = modal.App(APP_NAME)

hf_cache = modal.Volume.from_name("quail-hf-cache", create_if_missing=True)
kernel_cache = modal.Volume.from_name("quail-kernel-cache", create_if_missing=True)
SECRET_NAME = os.environ.get("QUAIL_MODAL_SECRET", "autopsy-gpu-token")
secret = modal.Secret.from_name(SECRET_NAME)

CUDA_BASE = "nvidia/cuda:13.0.1-devel-ubuntu24.04"
QUAIL_REPO_URL = "https://github.com/fsdatalab/quail.git"
QUAIL_BRANCH = os.environ.get("QUAIL_BRANCH", "main")
QUAIL_NATIVE_WHEELS_URL = "https://github.com/fsdatalab/quail/releases/download/native-wheels"

CACHE_ENV = {
    "HF_HOME": "/root/.cache/huggingface",
    "QUAIL_CACHE_DIR": "/root/.cache/kernels",
    "FLASHINFER_WORKSPACE_BASE": "/root/.cache/kernels",
    "VLLM_CACHE_ROOT": "/root/.cache/kernels/vllm",
    "VLLM_LOGGING_LEVEL": "WARNING",
    "VLLM_USE_FLASHINFER_SAMPLER": "0",
    "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True",
    "HF_HUB_ENABLE_HF_TRANSFER": "1",
    "DG_CACHE_DIR": "/root/.cache/kernels/deep_gemm",
    "DG_JIT_CACHE_DIR": "/root/.cache/kernels/deep_gemm",
    "TRITON_CACHE_DIR": "/root/.cache/kernels/triton",
    "TORCHINDUCTOR_CACHE_DIR": "/root/.cache/kernels/torchinductor",
    "CUDA_CACHE_PATH": "/root/.cache/kernels/cuda",
}

INSTALL_QUAIL_FROM_MAIN = f"""bash -euo pipefail <<'QUAIL_INSTALL_EOF'
git clone --depth 15 --branch {QUAIL_BRANCH} {QUAIL_REPO_URL} /opt/quail
cd /opt/quail
MATCHED=""
for rev in $(git rev-list --max-count=10 origin/{QUAIL_BRANCH}); do
  git checkout -q "$rev"
  KEY="$(python /opt/quail/tools/native_key.py)"
  WHEEL_URL="{QUAIL_NATIVE_WHEELS_URL}/quail_native-${{KEY}}-linux-x86_64.whl"
  if curl -fsSL -o /tmp/quail_native.whl "$WHEEL_URL" 2>/dev/null; then
    MATCHED="$rev"
    break
  fi
done
# Install locked Python runtime dependencies + vLLM plugin from fsdatalab/quail@main (not PyPI)
uv export --frozen --no-hashes --no-dev --no-emit-project -o /tmp/quail-reqs.txt
uv pip install --system -r /tmp/quail-reqs.txt
if [ -d /opt/quail/quail/deploy/vllm_plugin ]; then
  uv pip install --system /opt/quail/quail/deploy/vllm_plugin
fi
if [ -n "$MATCHED" ]; then
  python -c "import sysconfig, zipfile; w=zipfile.ZipFile('/tmp/quail_native.whl'); w.extractall(sysconfig.get_paths()['platlib'], [n for n in w.namelist() if n.startswith('_quail_native/')])"
  rm -f /tmp/quail_native.whl
else
  git checkout -q origin/{QUAIL_BRANCH}
  curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
  export PATH="$HOME/.cargo/bin:$PATH"
  uv pip install --system "maturin>=1.10,<2"
  uv pip install --system --no-build-isolation --no-deps /opt/quail
fi
python -c "import pathlib, sysconfig; (pathlib.Path(sysconfig.get_paths()['platlib']) / 'quail_main.pth').write_text('/opt/quail\\n')"
python -c "import _quail_native, quail; print('Installed Quail from main:', quail.__file__)"
QUAIL_INSTALL_EOF"""

gpu_image = (
    modal.Image.from_registry(CUDA_BASE, add_python="3.12")
    .entrypoint([])
    .apt_install("git", "curl", "build-essential", "clang", "lld")
    .pip_install("uv", "fastapi", "uvicorn", "pyarrow", "hf-transfer")
    .env(CACHE_ENV)
    .run_commands(INSTALL_QUAIL_FROM_MAIN)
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

    def _reset_tables(self) -> None:
        import _quail_native
        from quail.catalog import Catalog

        self._session.catalog = Catalog()
        self._session.datafusion = _quail_native.DataFusionContext()

    @modal.exit()
    def shutdown(self) -> None:
        if getattr(self, "_session", None) is not None:
            self._session.__exit__(None, None, None)

    @modal.asgi_app()
    def web(self):
        from fastapi import FastAPI, HTTPException, Request
        from fastapi.responses import StreamingResponse

        api = FastAPI(title="autopsy-gpu")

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
            try:
                with self._lock:
                    self._reset_tables()
                    for name, spec in tables.items():
                        tbl = _ipc_b64_to_table(spec["ipc_b64"])
                        self._session.register(name, tbl, id_col=spec.get("id_col") or "")
                    plan_text = str(self._session.sql(sql).explain())
            except Exception as exc:
                raise HTTPException(status_code=400, detail=f"Quail explain error: {exc}") from exc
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
                        self._reset_tables()
                        for name, spec in tables.items():
                            tbl = _ipc_b64_to_table(spec["ipc_b64"])
                            self._session.register(name, tbl, id_col=spec.get("id_col") or "")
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
