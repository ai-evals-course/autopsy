"""Configuration for quail-ea control plane, LanceDB storage, and Quail GPU execution."""

from __future__ import annotations

from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="QUAIL_EA_", env_file=".env", extra="ignore")

    # LanceDB storage root: local directory or s3://bucket/prefix
    storage_uri: str = str(Path.home() / ".quail-ea")

    # Quail Server connection (Modal managed slot or remote self-hosted GPU box)
    quail_endpoint: str | None = None
    quail_server_token: str | None = None
    quail_model: str = "qwen4-35b-a3b-fp8"
    quail_device: str = "h100-sxm"
    quail_max_tokens: int = 48

    # Open-coding loop tuning
    rerun_debounce_s: float = 2.5
    auto_pilot_limit: int = 250
    large_dataset_threshold: int = 5000

    # Agent chat model (optional Anthropic / OpenAI / OpenAI-compatible key; falls back cleanly)
    agent_provider: str = "auto"
    anthropic_api_key: str | None = None
    openai_api_key: str | None = None
    agent_model: str = "claude-sonnet-4-5"

    # Server
    host: str = "127.0.0.1"
    port: int = 8420
    api_token: str | None = None
    web_dist_dir: str | None = None


def get_settings() -> Settings:
    return Settings()
