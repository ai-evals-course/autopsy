import asyncio
import json
from types import SimpleNamespace

import pytest

from autopsy import mcp_server
from autopsy.agent import build_agent_context
from autopsy.codex import Connection
from autopsy.demo_data import seed_demo_dataset
from autopsy.store import StoreRegistry


async def test_codex_streams_tools_once_and_reports_failure():
    reader = asyncio.StreamReader()
    rpc = Connection(SimpleNamespace(stdout=reader))

    def event(method, **params):
        reader.feed_data(json.dumps({"method": method, "params": params}).encode() + b"\n")

    event(
        "item/started",
        item={"type": "mcpToolCall", "tool": "ea_run_sql", "arguments": {"sql": "SELECT 1"}},
    )
    event("item/agentMessage/delta", turnId="other", itemId="x", delta="ignore")
    event("item/agentMessage/delta", turnId="one", itemId="x", delta="result")
    event("item/completed", item={"id": "x", "type": "agentMessage", "text": "result"})
    event("turn/completed", turn={"id": "one", "status": "completed"})
    event(
        "turn/completed",
        turn={"id": "two", "status": "failed", "error": {"message": "quota exceeded"}},
    )
    reader.feed_eof()
    events = [ev async for ev in rpc.events("one")]
    assert "".join(ev.get("text", "") for ev in events).strip() == "result"
    assert [ev["sql"] for ev in events if ev["type"] == "tool_sql"] == ["SELECT 1"]
    with pytest.raises(RuntimeError, match="quota exceeded"):
        await anext(rpc.events("two"))


async def test_browser_tools_are_scoped_and_compare_on_cpu(tmp_path, monkeypatch):
    reg = StoreRegistry(str(tmp_path))
    monkeypatch.setattr(mcp_server, "_registry", reg)
    monkeypatch.setattr(mcp_server, "_scope", "review")
    store = reg.get_dataset("review")
    ids = (await seed_demo_dataset(store))["trace_ids"]
    assert "Blind review" in build_agent_context(store)
    assert "ea_add_note" not in mcp_server._READ_TOOLS
    with pytest.raises(ValueError):
        mcp_server.ea_list_notes("other")
    hit = json.loads(mcp_server.ea_queue("review", size=1))["hits"][0]
    assert hit["trace_id"]
    pair = ("review", ids["django__14915_sonnet"], ids["django__14915_qwen"])
    assert json.loads(await mcp_server.ea_compare_traces(*pair))["semantic_divergence"] is None
    with pytest.raises(ValueError):
        await mcp_server.ea_compare_traces(*pair, semantic=True)
    assert "error" in json.loads(await mcp_server.ea_run_sql("review", "DROP TABLE traces"))
    assert store.table("traces").count_rows() == 60
