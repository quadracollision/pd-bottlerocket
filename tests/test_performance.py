import asyncio
from datetime import datetime, timedelta, timezone
import json
from types import SimpleNamespace

from pd_bottlerocket.performance import record_tutor_reply, timed_phase, trace_mcp_call
from pd_bottlerocket.trace_report import _qwen_turns, _report, _trace_events


def test_trace_separates_work_from_payload(tmp_path, monkeypatch):
    path = tmp_path / "trace.jsonl"
    monkeypatch.setenv("PD_BOTTLEROCKET_TRACE", "1")
    monkeypatch.setenv("PD_BOTTLEROCKET_TRACE_LOG", str(path))
    call = SimpleNamespace(method="tools/call", params={
        "name": "create_pd_patch", "arguments": {
            "filename": "private-demo.pd",
            "spec": {"nodes": [{"patch": {"nodes": [{"label": "private-box"}]}}]},
        },
    })

    async def respond(_ctx):
        with timed_phase("pd_load"):
            return {"isError": True, "content": [{"text": "connection failed: private-label"}]}

    result = asyncio.run(trace_mcp_call(call, respond))
    assert result["isError"]
    assert "private" not in path.read_text()
    event = json.loads(path.read_text())
    assert (event["nodes"], event["subpatch_depth"]) == (2, 1)
    assert event["failure_kind"] == "wiring"
    assert "pd_load" in event["phases_ms"]


def test_raw_tutor_reasoning_requires_opt_in(tmp_path, monkeypatch):
    path = tmp_path / "trace.jsonl"
    monkeypatch.setenv("PD_BOTTLEROCKET_TRACE", "1")
    monkeypatch.setenv("PD_BOTTLEROCKET_TRACE_LOG", str(path))
    response = {"choices": [{"message": {"reasoning_content": "I should check the inlet."}}]}
    record_tutor_reply("Qwen4", response, 120)
    monkeypatch.setenv("PD_BOTTLEROCKET_LOG_REASONING", "1")
    record_tutor_reply("Qwen4", response, 120)
    first, last = [json.loads(line) for line in path.read_text().splitlines()]
    assert first["reasoning_chars"] == 25
    assert "reasoning" not in first
    assert last["reasoning"] == "I should check the inlet."
    assert "inlet" not in _report(_trace_events(path, datetime.now(timezone.utc) - timedelta(minutes=1)), 1)


def test_qwen_report_counts_bridge_refusals_and_retains_exact_reasoning(tmp_path):
    now = datetime.now(timezone.utc)
    entry = {
        "timestamp": now.isoformat(),
        "context": {"sessionId": "abc-123"},
        "request": {"model": "Qwen4", "messages": [
            {"role": "tool", "tool_call_id": "call_1", "content": "[tool_call bridge refused]"},
        ]},
        "response": {
            "choices": [{"message": {
                "reasoning_content": "Check the menu type first.",
                "tool_calls": [{"function": {"name": "tool_call", "arguments": json.dumps({
                    "name": "mcp__pd-bottlerocket__list_pd_put_items",
                })}}],
            }}],
            "usage": {"prompt_tokens": 15, "completion_tokens": 10},
        },
    }
    for name in ("first.json", "second.json"):
        (tmp_path / name).write_text(json.dumps(entry))
    events = _qwen_turns(tmp_path, now - timedelta(minutes=1), "abc")
    report = _report(events, 1)
    assert "Qwen Code refused 1 tool call(s)" in report
    assert "list_pd_put_items ×2" in report
    assert "Check the menu type first." not in report
    assert events[0]["reasoning"] == "Check the menu type first."
