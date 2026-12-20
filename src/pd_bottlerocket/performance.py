"""Opt-in timings for local model calls and MCP work."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
import json
import os
from pathlib import Path
from time import perf_counter
from typing import Any

from .failure_log import _error_text, _is_error

DEFAULT_TRACE = Path.home() / ".local" / "state" / "pd-bottlerocket" / "trace.jsonl"
_phases: ContextVar[dict[str, float] | None] = ContextVar("trace_phases", default=None)


def trace_path() -> Path:
    configured = os.environ.get("PD_BOTTLEROCKET_TRACE_LOG")
    return Path(configured).expanduser() if configured else DEFAULT_TRACE


def trace_enabled() -> bool:
    return os.environ.get("PD_BOTTLEROCKET_TRACE") == "1"


def write_trace(event: dict) -> None:
    """Keep instrumentation best-effort and never log tool arguments."""
    path = trace_path()
    record = {"timestamp": datetime.now(timezone.utc).isoformat(), **event}
    payload = (json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "wb") as stream:
            stream.write(payload)
    except OSError:
        # An unavailable log must not change a successful tool response.
        pass


@contextmanager
def timed_phase(name: str) -> Iterator[None]:
    phases = _phases.get()
    if phases is None:
        yield
        return
    start = perf_counter()
    try:
        yield
    finally:
        phases[name] = round(phases.get(name, 0) + (perf_counter() - start) * 1000, 2)


def _graph_counts(spec: dict) -> dict:
    stack = [(spec, 0)]
    nodes = cords = depth = 0
    while stack:
        canvas, level = stack.pop()
        depth = max(depth, level)
        box_list = canvas.get("nodes")
        if isinstance(box_list, list):
            nodes += len(box_list)
            for box in box_list:
                if isinstance(box, dict) and isinstance(box.get("patch"), dict):
                    stack.append((box["patch"], level + 1))
        edges = canvas.get("connections")
        if isinstance(edges, list):
            cords += len(edges)
    return {"nodes": nodes, "connections": cords, "subpatch_depth": depth}


def _failure_kind(message: str) -> str:
    message = message.lower()
    for text, kind in (
        ("clipped", "clipping"), ("silent", "silence"), ("connection failed", "wiring"),
        ("invalid cord", "wiring"),
        ("validation error", "arguments"), ("couldn't create", "object_creation"),
        ("timed out", "timeout"),
    ):
        if text in message:
            return kind
    return "other"


async def trace_mcp_call(ctx: Any, call_next: Callable[[Any], Awaitable[Any]]) -> Any:
    if not trace_enabled() or ctx.method != "tools/call" or not isinstance(ctx.params, dict):
        return await call_next(ctx)
    tool = ctx.params.get("name")
    args = ctx.params.get("arguments")
    event: dict = {"source": "mcp", "tool": tool, "outcome": "ok"}
    if isinstance(args, dict) and isinstance(args.get("spec"), dict):
        event.update(_graph_counts(args["spec"]))
    if isinstance(args, dict) and args.get("retry_id") and isinstance(args.get("edits"), list):
        event["repair_edits"] = len(args["edits"])
    phases: dict[str, float] = {}
    token = _phases.set(phases)
    start = perf_counter()
    try:
        outcome = await call_next(ctx)
        if _is_error(outcome):
            event.update(outcome="error", failure_kind=_failure_kind(_error_text(outcome)))
        return outcome
    except Exception as exc:
        event.update(outcome="error", failure_kind=_failure_kind(str(exc)))
        raise
    finally:
        elapsed_ms = round((perf_counter() - start) * 1000, 2)
        _phases.reset(token)
        write_trace({**event, "elapsed_ms": elapsed_ms, "phases_ms": phases})


def qwen_response_event(response: dict) -> dict:
    usage = response.get("usage") or {}
    choices = response.get("choices") or []
    texts = []
    for choice in choices:
        message = choice.get("message") or {}
        reasoning = message.get("reasoning_content") or message.get("reasoning")
        if isinstance(reasoning, str):
            texts.append(reasoning)
    details = usage.get("completion_tokens_details") or {}
    reasoning = "\n".join(texts)
    event = {
        "prompt_tokens": usage.get("prompt_tokens"),
        "completion_tokens": usage.get("completion_tokens"),
        "reasoning_tokens": details.get("reasoning_tokens"),
        "reasoning_chars": len(reasoning),
    }
    if reasoning:
        event["reasoning"] = reasoning
    return event


def record_tutor_reply(model: str, response: dict, elapsed_ms: float) -> None:
    if not trace_enabled():
        return
    event = qwen_response_event(response)
    choices = response.get("choices") or []
    choice = choices[0] if choices else {}
    content = (choice.get("message") or {}).get("content")
    event["finish_reason"] = choice.get("finish_reason")
    event["reply_chars"] = len(content.strip()) if isinstance(content, str) else 0
    if os.environ.get("PD_BOTTLEROCKET_LOG_REASONING") != "1":
        event.pop("reasoning", None)
    write_trace({"source": "tutor", "model": model, "elapsed_ms": elapsed_ms, **event})
