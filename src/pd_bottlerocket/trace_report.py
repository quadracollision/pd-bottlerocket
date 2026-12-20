"""Review Qwen's recorded reasoning and pd-bottlerocket's timings locally."""

from __future__ import annotations

import argparse
from collections import Counter
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
from statistics import median
from time import sleep

from .performance import qwen_response_event, trace_path

QWEN_LOG_DIR = Path.home() / ".local" / "share" / "qwen-coder" / "logs" / "openai"


def _timestamp(record: dict) -> datetime | None:
    try:
        value = datetime.fromisoformat(record["timestamp"])
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    except (KeyError, TypeError, ValueError):
        return None


def _tool_name(call: dict) -> str | None:
    function = call.get("function") or {}
    name = function.get("name")
    if name == "tool_call":
        try:
            target = json.loads(function.get("arguments") or "{}").get("name")
        except (AttributeError, TypeError, ValueError):
            return name
        if isinstance(target, str):
            name = target
    if isinstance(name, str):
        return name.rsplit("__", 1)[-1] if name.startswith("mcp__") else name
    return None


def _load_qwen_turn(path: Path) -> tuple[dict, set[str]]:
    record = json.loads(path.read_text())
    response = record.get("response") or {}
    calls = []
    for choice in response.get("choices", []):
        for call in (choice.get("message") or {}).get("tool_calls", []):
            if name := _tool_name(call):
                calls.append(name)
    request = record.get("request") or {}
    bridge_errors = {
        message["tool_call_id"] for message in request.get("messages", [])
        if message.get("role") == "tool" and message.get("tool_call_id")
        and "[tool_call bridge refused]" in str(message.get("content", ""))
    }
    return ({
        **qwen_response_event(response), "timestamp": record.get("timestamp"), "event_id": path.name,
        "source": "qwen_code", "session_id": (record.get("context") or {}).get("sessionId") or "",
        "model": request.get("model"), "tools": calls,
    }, bridge_errors)


def _qwen_turns(
    directory: Path, cutoff: datetime, session: str | None,
    cache: dict[Path, tuple[int, dict, set[str]]] | None = None,
) -> list[dict]:
    if cache is None:
        cache = {}
    seen = set()
    turns = []
    bridge_errors: set[str] = set()
    for path in directory.glob("*.json"):
        try:
            stat = path.stat()
            if stat.st_mtime < cutoff.timestamp() - 60:
                continue
            cached = cache.get(path)
            if cached is None or cached[0] != stat.st_mtime_ns:
                event, refused = _load_qwen_turn(path)
                cache[path] = (stat.st_mtime_ns, event, refused)
            else:
                _, event, refused = cached
        except (OSError, ValueError):
            continue
        stamp = _timestamp(event)
        if stamp is None or stamp < cutoff or (session and not event["session_id"].startswith(session)):
            continue
        seen.add(path)
        turns.append(event)
        bridge_errors.update(refused)
    for path in cache.keys() - seen:
        del cache[path]
    if bridge_errors:
        turns.append({"source": "bridge", "outcome": "refused", "count": len(bridge_errors), "event_id": "bridge"})
    return turns


def _trace_events(path: Path, cutoff: datetime) -> list[dict]:
    events = []
    try:
        with path.open(encoding="utf-8") as stream:
            for index, line in enumerate(stream):
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                stamp = _timestamp(event)
                if stamp and stamp >= cutoff:
                    events.append({**event, "event_id": f"trace:{index}"})
    except OSError:
        pass
    return events


def _report(events: list[dict], minutes: int) -> str:
    lines = [f"pd-bottlerocket trace · last {minutes} min"]
    model_events = [e for e in events if e.get("source") in {"qwen_code", "tutor"}]
    if model_events:
        input_tokens = sum(e.get("prompt_tokens") or 0 for e in model_events)
        output_tokens = sum(e.get("completion_tokens") or 0 for e in model_events)
        chars = sum(e.get("reasoning_chars") or 0 for e in model_events)
        lines.append(f"Qwen: {len(model_events)} replies · {input_tokens:,} input tokens · "
                     f"{output_tokens:,} output tokens · {chars:,} reasoning characters")
        reported_reasoning = [e["reasoning_tokens"] for e in model_events if e.get("reasoning_tokens") is not None]
        if reported_reasoning:
            lines.append(f"Reasoning tokens: {sum(reported_reasoning):,} reported across "
                         f"{len(reported_reasoning)} replies")
        tutor_times = [e["elapsed_ms"] for e in model_events if e.get("source") == "tutor" and "elapsed_ms" in e]
        if tutor_times:
            lines.append(f"Tutor model response median: {median(tutor_times) / 1000:.2f} s")
        calls = Counter(tool for e in model_events for tool in e.get("tools", []))
        if calls:
            lines.append("Qwen requested: " + ", ".join(f"{name} ×{count}" for name, count in calls.most_common()))
    bridge_count = sum(e["count"] for e in events if e.get("source") == "bridge")
    if bridge_count:
        lines.append(f"Qwen Code refused {bridge_count} tool call(s) before they reached the MCP.")
    mcp_events = [e for e in events if e.get("source") == "mcp"]
    for tool in sorted({e["tool"] for e in mcp_events if isinstance(e.get("tool"), str)}):
        matching = [e for e in mcp_events if e["tool"] == tool]
        failures = Counter(e.get("failure_kind", "other") for e in matching if e.get("outcome") == "error")
        times = [e["elapsed_ms"] for e in matching]
        phase_totals: Counter[str] = Counter()
        for event in matching:
            phase_totals.update(event.get("phases_ms", {}))
        lines.append(f"{tool}: {len(matching)} received · {sum(failures.values())} failed · "
                     f"median {median(times):.1f} ms")
        repairs = [event["repair_edits"] for event in matching if "repair_edits" in event]
        if repairs:
            lines.append(f"  Small retries: {len(repairs)} calls carrying {sum(repairs)} edit(s)")
        if failures:
            lines.append("  Failures: " + ", ".join(f"{name} ×{count}" for name, count in failures.most_common()))
        if phase_totals:
            lines.append("  Total across calls: " + ", ".join(
                f"{name} {elapsed:.1f} ms" for name, elapsed in phase_totals.most_common()
            ))
    if len(lines) == 1:
        lines.append("No Qwen or MCP events in this window.")
    return "\n".join(lines)


def _write_reasoning(event: dict) -> None:
    label = event.get("session_id") or event.get("model") or event["source"]
    # Keep terminal control characters inert. The source logs retain the original reply.
    reasoning = re.sub(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]", lambda ch: repr(ch[0])[1:-1], event["reasoning"])
    print(f"\n[{event['timestamp']}] {label}\n{reasoning}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--minutes", type=int, default=30, help="Look-back window (default: 30 minutes)")
    parser.add_argument("--reasoning", action="store_true", help="Print Qwen's recorded reasoning text")
    parser.add_argument("--watch", action="store_true", help="Show new completed replies and update the report")
    parser.add_argument("--session", help="Only include Qwen Code replies from this session ID or prefix")
    parser.add_argument("--qwen-dir", type=Path, default=QWEN_LOG_DIR)
    parser.add_argument("--trace-file", type=Path, default=trace_path())
    args = parser.parse_args()
    if args.minutes < 1:
        parser.error("--minutes must be at least 1")
    previous_report = None
    displayed: set[str] = set()
    qwen_cache: dict[Path, tuple[int, dict, set[str]]] = {}
    try:
        while True:
            cutoff = datetime.now(timezone.utc) - timedelta(minutes=args.minutes)
            events = _qwen_turns(args.qwen_dir.expanduser(), cutoff, args.session, qwen_cache)
            events += _trace_events(args.trace_file.expanduser(), cutoff)
            report = _report(events, args.minutes)
            if report != previous_report:
                print(report, flush=True)
                previous_report = report
            if args.reasoning:
                for event in sorted(events, key=lambda e: e.get("timestamp", "")):
                    if event.get("reasoning") and event["event_id"] not in displayed:
                        _write_reasoning(event)
                        displayed.add(event["event_id"])
            if not args.watch:
                break
            sleep(2)
    except KeyboardInterrupt:
        pass
