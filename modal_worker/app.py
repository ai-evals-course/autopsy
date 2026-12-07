"""Modal deployment for quail-ea: live CPU web app (FastAPI + React SPA + LanceDB + Mosaic)
backed by a persistent Modal Volume synced to local POSIX disk for Lance atomic commits.

Deploy live web app:
    modal deploy modal_worker/app.py
"""

from __future__ import annotations

import asyncio
import os
import shutil
from pathlib import Path

import modal

APP_NAME = "quail-ea"
REPO_ROOT = Path(__file__).resolve().parents[1]

app = modal.App(APP_NAME)

lancedb_vol = modal.Volume.from_name("quail-ea-lancedb", create_if_missing=True)

web_image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install(
        "lancedb>=0.21.0",
        "pyarrow>=18.0.0",
        "datafusion>=43.0.0",
        "duckdb>=1.1.0",
        "fastapi>=0.115.0",
        "uvicorn[standard]>=0.32.0",
        "sse-starlette>=2.2.0",
        "pydantic>=2.10.0",
        "pydantic-settings>=2.6.0",
        "python-multipart>=0.0.17",
        "httpx>=0.28.0",
        "typer>=0.15.0",
        "rich>=13.9.0",
        "mcp>=1.3.0",
    )
    .env({"PYTHONPATH": "/app/src"})
    .add_local_dir(str(REPO_ROOT / "src" / "quail_ea"), remote_path="/app/src/quail_ea")
    .add_local_dir(str(REPO_ROOT / "web" / "dist"), remote_path="/app/web/dist")
)


def _is_valid_lance_dataset(path: Path) -> bool:
    vdir = path / "traces.lance" / "_versions"
    return vdir.is_dir() and any(vdir.glob("*.manifest"))


def _sync_dir(src: Path, dst: Path, *, only_valid_datasets: bool = False) -> None:
    if not src.exists():
        return
    dst.mkdir(parents=True, exist_ok=True)
    for item in src.iterdir():
        if not item.is_dir():
            continue
        if only_valid_datasets and not _is_valid_lance_dataset(item):
            continue
        shutil.copytree(item, dst / item.name, dirs_exist_ok=True)


@app.function(
    image=web_image,
    cpu=2.0,
    memory=4096,
    scaledown_window=600,
    max_containers=1,
    volumes={"/data/lancedb": lancedb_vol},
)
@modal.asgi_app(label="quail-ea")
def web_app():
    from fastapi import Request

    from quail_ea.config import Settings
    from quail_ea.demo_data import seed_demo_dataset
    from quail_ea.server import create_app

    vol_root = Path("/data/lancedb")
    local_root = Path("/tmp/quail-ea-lancedb")
    local_root.mkdir(parents=True, exist_ok=True)

    # Restore valid persisted LanceDB datasets from Modal Volume onto local POSIX disk
    lancedb_vol.reload()
    _sync_dir(vol_root, local_root, only_valid_datasets=True)

    settings = Settings(
        storage_uri=str(local_root),
        web_dist_dir="/app/web/dist",
        quail_endpoint=os.environ.get("QUAIL_EA_QUAIL_ENDPOINT"),
        quail_server_token=os.environ.get("QUAIL_SERVER_TOKEN"),
        quail_model=os.environ.get("QUAIL_EA_QUAIL_MODEL", "qwen4-35b-a3b-fp8"),
        quail_device=os.environ.get("QUAIL_EA_QUAIL_DEVICE", "h100-sxm"),
    )
    fastapi_app = create_app(settings)

    registry = fastapi_app.state.registry
    if not registry.list_datasets():
        ds = registry.create_dataset("swe-bench-qwen")
        asyncio.run(seed_demo_dataset(ds))
        _sync_dir(local_root, vol_root)
        lancedb_vol.commit()

    @fastapi_app.middleware("http")
    async def persist_writes_to_volume(request: Request, call_next):
        response = await call_next(request)
        if (
            request.method in ("POST", "PATCH", "DELETE")
            and response.status_code < 400
            and not request.url.path.endswith(("/mosaic", "/agent/chat", "/sql"))
        ):
            try:
                _sync_dir(local_root, vol_root)
                lancedb_vol.commit()
            except Exception:
                pass
        return response

    return fastapi_app
