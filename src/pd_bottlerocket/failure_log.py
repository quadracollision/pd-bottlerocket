"""Persistent JSONL logging for rejected pd-bottlerocket MCP tool calls."""

from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
from typing import Any, Awaitable, Callable

from pydantic import BaseModel


DEFAULT_FAILURE_LOG = Path.home() / ".local" / "state" / "pd-bottlerocket" / "failures.jsonl"
LOGGED_TOOLS = frozenset(
    {"create_pd_patch", "render_pd_diagram", "render_pd_template", "explain_pd_diagram"}
)


def failure_log_path() -> Path:
    configured = os.environ.get("PD_DIAGRAM_FAILURE_LOG")
    return Path(configured).expanduser() if configured else DEFAULT_FAILURE_LOG


def _dump(value: Any) -> Any:
    if isinstance(value, BaseModel):
        return value.model_dump(by_alias=True, mode="json")
    return value


def _error_text(result: Any) -> str:
    payload = _dump(result)
    if not isinstance(payload, dict):
        return str(payload)
    content = payload.get("content", [])
    messages: list[str] = []
    for item in content:
        item = _dump(item)
        if isinstance(item, dict) and isinstance(item.get("text"), str):
            messages.append(item["text"])
    return "\n".join(messages) or "MCP tool call failed"


def _is_error(result: Any) -> bool:
    payload = _dump(result)
    return isinstance(payload, dict) and bool(payload.get("isError", payload.get("is_error", False)))


def append_failure(tool: str, arguments: Any, error: str) -> Path:
    """Append one self-contained failure record and return the log path."""
    path = failure_log_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    record = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "tool": tool,
        "error": error,
        "arguments": arguments,
    }
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(record, ensure_ascii=False, separators=(",", ":"), default=str))
        stream.write("\n")
    return path


async def log_tool_failures(ctx: Any, call_next: Callable[[Any], Awaitable[Any]]) -> Any:
    """MCP middleware that records failed diagram calls without changing responses."""
    if ctx.method != "tools/call" or not isinstance(ctx.params, dict):
        return await call_next(ctx)
    tool = ctx.params.get("name")
    if tool not in LOGGED_TOOLS:
        return await call_next(ctx)
    arguments = ctx.params.get("arguments", {})
    try:
        result = await call_next(ctx)
    except Exception as exc:
        append_failure(str(tool), arguments, str(exc))
        raise
    if _is_error(result):
        append_failure(str(tool), arguments, _error_text(result))
    return result
