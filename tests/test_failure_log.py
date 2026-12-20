import asyncio
import json
from types import SimpleNamespace

from pd_bottlerocket.failure_log import log_tool_failures


def test_failed_render_call_is_logged_as_jsonl(tmp_path, monkeypatch) -> None:
    log_path = tmp_path / "failures.jsonl"
    monkeypatch.setenv("PD_DIAGRAM_FAILURE_LOG", str(log_path))
    arguments = {
        "filename": "bad.svg",
        "spec": {"nodes": [{"id": "bad", "kind": "object", "label": "counter 0 4"}]},
    }
    ctx = SimpleNamespace(
        method="tools/call",
        params={"name": "render_pd_diagram", "arguments": arguments},
    )

    async def fail(_ctx):
        return {
            "content": [{"type": "text", "text": "Unsupported Pure Data Vanilla object: 'counter'"}],
            "isError": True,
        }

    result = asyncio.run(log_tool_failures(ctx, fail))
    record = json.loads(log_path.read_text(encoding="utf-8"))

    assert result["isError"] is True
    assert record["tool"] == "render_pd_diagram"
    assert record["arguments"] == arguments
    assert "counter" in record["error"]
    assert record["timestamp"].endswith("+00:00")


def test_successful_call_is_not_logged(tmp_path, monkeypatch) -> None:
    log_path = tmp_path / "failures.jsonl"
    monkeypatch.setenv("PD_DIAGRAM_FAILURE_LOG", str(log_path))
    ctx = SimpleNamespace(
        method="tools/call",
        params={"name": "render_pd_diagram", "arguments": {"spec": {}}},
    )

    async def succeed(_ctx):
        return {"content": [{"type": "text", "text": "ok"}], "isError": False}

    asyncio.run(log_tool_failures(ctx, succeed))

    assert not log_path.exists()
