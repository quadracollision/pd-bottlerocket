"""Read saved Pd canvases and check the exact wiring for a lesson step."""

from __future__ import annotations

from dataclasses import dataclass, field
from hashlib import sha256
import os
from pathlib import Path
import re
from typing import Literal

from pydantic import BaseModel, Field

from .models import VANILLA_REPLACEMENTS
from .pd_validation import (
    PD_GRAPHICAL_RECORDS, ProbeCanvas, find_pd_binary, metro_interval,
    validate_audio_output_with_runtime, validate_pd_with_runtime,
)
from .render import output_directory


@dataclass
class Box:
    kind: str
    label: str
    line: int
    child: Canvas | None = None
    x: int = 0
    unresolved: bool = False


@dataclass
class Canvas:
    boxes: list[Box] = field(default_factory=list)
    cords: list[tuple[int, int, int, int, int]] = field(default_factory=list)


LessonBoxKind = Literal["object", "message", "number", "bang", "toggle", "slider", "subpatch"]
NUMBER_BOX_MENU = "Put → Number"


def is_number_box_check(label: str, kind: LessonBoxKind | None) -> bool:
    name = label.strip().lower()
    return (kind in (None, "number") and name == "floatatom") or (
        kind == "number" and name in {"number", "number box"}
    )


class LessonCheck(BaseModel):
    """An object or cord to look for in one saved canvas."""

    canvas: list[str] = Field(default_factory=list, description="Nested subpatch names, outermost first")
    source: str = Field(min_length=1, description="Exact box text without square brackets")
    target: str | None = Field(default=None, description="Exact destination box text for a cord check")
    source_kind: LessonBoxKind | None = None
    target_kind: LessonBoxKind | None = None
    outlet: int = Field(default=0, ge=0)
    inlet: int = Field(default=0, ge=0)
    absent: bool = Field(default=False, description="Require this box or cord to be absent")


class UnresolvedBox(BaseModel):
    canvas: list[int] = Field(max_length=64)
    index: int = Field(ge=0)


RECORD = re.compile(r"(?:\\.|[^;\\])+", re.DOTALL)
# Counts for common fixed-arity boxes. Pd itself resolves anything outside this table.
PORT_COUNTS = {
    "f": (2, 1), "float": (2, 1), "metro": (2, 1), "mod": (2, 1),
    "+": (2, 1), "-": (2, 1), "*": (2, 1), "/": (2, 1),
    "+~": (2, 1), "-~": (2, 1), "*~": (2, 1), "/~": (2, 1),
    "osc~": (2, 1), "phasor~": (2, 1), "loadbang": (0, 1),
    "inlet": (0, 1), "inlet~": (0, 2), "outlet": (1, 0), "outlet~": (1, 0),
}


def saved_patch_path(path: str, workspace: Path | None = None) -> Path:
    root = (workspace or output_directory()).resolve()
    candidate = (root / Path(path).expanduser()).resolve()
    if not candidate.is_relative_to(root) or candidate.suffix.lower() != ".pd":
        raise ValueError(f"Choose a .pd file inside {root}")
    if not candidate.is_file():
        raise ValueError(f"Save {candidate.name} in Pd, then check it again.")
    return candidate


def _box_label(text: str) -> str:
    text = re.sub(r"\s*,\s*f\s+\d+\s*$", "", text)
    text = re.sub(r"\\([,;$ ])", r"\1", text)
    return " ".join(text.split())


def parse_saved_patch(text: str) -> tuple[Canvas, list[str]]:
    """Index Pd records by canvas. Each restore occupies one parent box index."""
    stack: list[Canvas] = []
    root = None
    errors = []
    line, previous_end = 1, 0
    for match in RECORD.finditer(text):
        line += text.count("\n", previous_end, match.start())
        raw = match.group()
        record_line = line + raw[:len(raw) - len(raw.lstrip())].count("\n")
        line += raw.count("\n")
        previous_end = match.end()
        record = raw.strip()
        if not record:
            continue
        if match.end() == len(text) or text[match.end()] != ";":
            errors.append(f"Line {record_line}: missing record terminator.")
        parts = record.split(maxsplit=4)
        if len(parts) < 2:
            errors.append(f"Line {record_line}: incomplete Pd record.")
            continue
        prefix, kind = parts[:2]
        if prefix == "#N" and kind == "canvas":
            stack.append(Canvas())
            if root is None:
                root = stack[0]
        elif prefix == "#X" and stack:
            canvas = stack[-1]
            if kind == "restore":
                if len(stack) < 2:
                    errors.append(f"Line {record_line}: restore without a child canvas.")
                else:
                    child = stack.pop()
                    label = _box_label(parts[4]) if len(parts) == 5 else ""
                    stack[-1].boxes.append(Box("subpatch", label, record_line, child))
            elif kind == "connect":
                try:
                    source, outlet, target, inlet = map(int, record.split()[2:])
                    if min(source, outlet, target, inlet) < 0:
                        raise ValueError
                    canvas.cords.append((source, outlet, target, inlet, record_line))
                except ValueError:
                    errors.append(f"Line {record_line}: invalid connection record.")
            elif kind in PD_GRAPHICAL_RECORDS:
                label = _box_label(parts[4]) if len(parts) == 5 else kind
                x = int(parts[2]) if kind == "obj" and len(parts) == 5 and parts[2].lstrip("-").isdigit() else 0
                canvas.boxes.append(Box(kind, label, record_line, x=x))
    if root is None:
        raise ValueError("This file does not contain a Pd canvas.")
    if len(stack) != 1:
        errors.append("A nested canvas is missing its restore record.")
    return root, errors


def _ports(box: Box) -> tuple[int | None, int | None]:
    if box.child is not None:
        names = [entry.label.split()[0] for entry in box.child.boxes if entry.kind == "obj" and entry.label]
        return sum(n in {"inlet", "inlet~"} for n in names), sum(n in {"outlet", "outlet~"} for n in names)
    if box.kind == "text":
        return 0, 0
    if box.kind in {"msg", "floatatom", "symbolatom", "listbox"}:
        return 1, 1
    name, *args = box.label.split() or [""]
    if name == "dac~":
        return len(args) or 2, 0
    if name in {"trigger", "t"}:
        return 1, len(args) or 2
    if name in {"select", "sel"}:
        return (2 if len(args) <= 1 else 1), (len(args) or 1) + 1
    if name == "unpack" and args:
        return 1, len(args)
    if name == "pack" and args:
        return len(args), 1
    return PORT_COUNTS.get(name, (None, None))


def _canvases(canvas: Canvas, path: tuple[str, ...] = ()):
    yield path, canvas
    for box in canvas.boxes:
        if box.child is not None:
            yield from _canvases(box.child, (*path, box.label.removeprefix("pd ")))


def _wiring_errors(path: tuple[str, ...], canvas: Canvas) -> list[str]:
    errors = []
    location = " / ".join(path) or "Main canvas"
    for source, outlet, target, inlet, line in canvas.cords:
        if max(source, target) >= len(canvas.boxes):
            errors.append(f"{location}, line {line}: a cord refers to a missing box.")
            continue
        inputs = _ports(canvas.boxes[target])[0]
        outputs = _ports(canvas.boxes[source])[1]
        if outputs is not None and outlet >= outputs:
            errors.append(f"{location}, line {line}: [{canvas.boxes[source].label}] has no outlet {outlet + 1}.")
        if inputs is not None and inlet >= inputs:
            errors.append(f"{location}, line {line}: [{canvas.boxes[target].label}] has no inlet {inlet + 1}.")
    return errors


def _check_box_label(label: str, kind: LessonBoxKind | None) -> str:
    if is_number_box_check(label, kind):
        return "Number box"
    if kind == "message":
        return f"Message “{label}”"
    return f"[{label}]"


def _check_step(check: LessonCheck, matches: list[Canvas]) -> dict:
    prefix = f"{' / '.join(check.canvas)} · " if check.canvas else ""
    label = prefix + _check_box_label(check.source, check.source_kind)
    if check.target is not None:
        target_label = _check_box_label(check.target, check.target_kind)
        label += f" outlet {check.outlet + 1} → {target_label} inlet {check.inlet + 1}"
    if check.absent:
        label = f"Remove {label}"
    if len(matches) != 1:
        reason = "Canvas not found" if not matches else "More than one canvas has this name"
        return {"label": label, "passed": False, "detail": reason}
    canvas = matches[0]
    found_sources = {i for i, box in enumerate(canvas.boxes) if _matches_box(box, check.source, check.source_kind)}
    sources = {i for i in found_sources if check.absent or not canvas.boxes[i].unresolved}
    if check.target is None:
        passed = bool(sources)
        detail = "Box found" if passed else "Box could not be created" if found_sources else "Box not found"
        if not found_sources and check.source_kind == "message":
            detail = f"Choose Put → Message and enter “{check.source}”."
        elif not found_sources and is_number_box_check(check.source, check.source_kind):
            detail = f"Choose {NUMBER_BOX_MENU} to add the Number box."
    else:
        found_targets = {i for i, box in enumerate(canvas.boxes) if _matches_box(box, check.target, check.target_kind)}
        targets = {i for i in found_targets if check.absent or not canvas.boxes[i].unresolved}
        actual_ports = sorted({
            (outlet, inlet)
            for source, outlet, target, inlet, _ in canvas.cords
            if source in sources and target in targets
        })
        passed = (check.outlet, check.inlet) in actual_ports
        if passed:
            detail = "Cord found"
        elif actual_ports:
            ports = ", ".join(f"outlet {outlet + 1} → inlet {inlet + 1}" for outlet, inlet in actual_ports)
            detail = f"Found {ports} instead"
        elif (found_sources and not sources) or (found_targets and not targets):
            detail = "A box in this connection could not be created"
        elif ((not sources and is_number_box_check(check.source, check.source_kind)) or
              (not targets and is_number_box_check(check.target, check.target_kind))):
            detail = f"Choose {NUMBER_BOX_MENU}, then connect the cord."
        else:
            detail = "Cord not found"
    if check.absent:
        return {"label": label, "passed": not passed, "detail": "Still present" if passed else "Absent"}
    return {"label": label, "passed": passed, "detail": detail}


def _matches_box(box: Box, label: str, kind: LessonBoxKind | None = None) -> bool:
    if box.kind == "text":
        return False
    if is_number_box_check(label, kind):
        return box.kind == "floatatom"
    if kind:
        name = box.label.split(" ", 1)[0] if box.kind == "obj" else ""
        actual = {"tgl": "toggle", "bng": "bang", "hsl": "slider", "vsl": "slider", "nbx": "number"}.get(name)
        actual = actual or {"obj": "object", "msg": "message", "floatatom": "number",
                            "subpatch": "subpatch"}.get(box.kind)
        if kind != actual:
            return False
    if box.label == label:
        return True
    if box.kind in {"floatatom", "symbolatom", "listbox"}:
        return label == box.kind
    if box.kind == "obj":
        return box.label.split(" ", 1)[0] == label and label in {"tgl", "bng", "hsl", "vsl", "nbx", "vradio", "hradio"}
    return False


def _has_signal_outlet(box: Box, outlet: int) -> bool:
    if box.child is not None:
        ports = sorted(
            (child for child in box.child.boxes if child.kind == "obj" and child.label in {"outlet", "outlet~"}),
            key=lambda child: child.x,
        )
        return outlet < len(ports) and ports[outlet].label == "outlet~"
    name = box.label.split(" ", 1)[0]
    return box.kind == "obj" and name.endswith("~") and name not in {
        "env~", "snapshot~", "threshold~", "samplerate~", "vsnapshot~",
    } and (name != "inlet~" or outlet == 0)


def _probe_saved_canvas(canvas: Canvas) -> ProbeCanvas:
    probe = ProbeCanvas()
    for index, box in enumerate(canvas.boxes):
        if box.child is not None:
            probe.children.append(_probe_saved_canvas(box.child))
        if box.kind != "obj":
            continue
        name = box.label.split(" ", 1)[0]
        if name == "tgl":
            probe.toggles.append(index)
        elif name == "bng":
            probe.bangs.append(index)
        elif (interval := metro_interval(box.label)) is not None:
            probe.metro_intervals.append(interval)
    for source, outlet, target, inlet, _ in canvas.cords:
        destination = canvas.boxes[target]
        if destination.kind == "obj" and destination.label.split(" ", 1)[0] == "dac~":
            if _has_signal_outlet(canvas.boxes[source], outlet):
                probe.dac_inputs.append((source, outlet, min(inlet, 1)))
    return probe


def check_saved_patch(
    path: str, checks: list[LessonCheck] | None = None, *, runtime: bool = False, audio: bool = False,
    workspace: Path | None = None,
) -> dict:
    file = saved_patch_path(path, workspace)
    with file.open("rb") as stream:
        content = stream.read(2_000_001)
        modified = os.fstat(stream.fileno()).st_mtime_ns
    if len(content) > 2_000_000:
        raise ValueError("The saved patch exceeds the 2 MB lesson checker limit.")
    return _check_text(content.decode("utf-8-sig"), str(file), str(modified), checks, runtime, audio)


def check_patch_snapshot(
    text: str, name: str, checks: list[LessonCheck] | None = None,
    unresolved: list[UnresolvedBox] | None = None,
) -> dict:
    """Check a browser editor's current document without writing or running it."""
    digest = sha256(text.encode()).hexdigest()
    return _check_text(text, Path(name).name, digest, checks, False, False, unresolved=unresolved)


def _mark_unresolved(root: Canvas, unresolved: list[UnresolvedBox]) -> None:
    for item in unresolved:
        canvas = root
        for index in item.canvas:
            if index < 0 or index >= len(canvas.boxes) or canvas.boxes[index].child is None:
                break
            canvas = canvas.boxes[index].child
        else:
            if item.index < len(canvas.boxes):
                canvas.boxes[item.index].unresolved = True


def _check_text(
    patch_text: str, label: str, revision: str, checks: list[LessonCheck] | None,
    runtime: bool, audio: bool, unresolved: list[UnresolvedBox] | None = None,
) -> dict:
    patch, errors = parse_saved_patch(patch_text)
    if unresolved:
        _mark_unresolved(patch, unresolved)
    canvases = list(_canvases(patch))
    summary = []
    for names, canvas in canvases:
        errors.extend(_wiring_errors(names, canvas))
        for box in canvas.boxes:
            if box.unresolved:
                location = " / ".join(names) or "Main canvas"
                name = box.label.split()[0].rsplit("/", 1)[-1] if box.label else ""
                hint = VANILLA_REPLACEMENTS.get(name, "")
                if box.kind == "obj" and name == "floatatom":
                    hint = f"Delete this Object box and choose {NUMBER_BOX_MENU} to place a Number box."
                errors.append(f"{location}: [{box.label}] could not be created in Browser Pd. {hint}".rstrip())
        summary.append({
            "canvas": list(names),
            "boxes": [{"index": i, "kind": b.kind, "label": b.label, **({"unresolved": True} if b.unresolved else {})}
                      for i, b in enumerate(canvas.boxes) if b.kind != "text"],
            "connections": [{"source": s, "outlet": o, "target": t, "inlet": j}
                            for s, o, t, j, _ in canvas.cords],
        })
    results = [_check_step(check, [c for names, c in canvases if tuple(check.canvas) == names])
               for check in checks or []]
    runtime_result, audio_result = {"status": "skipped"}, {"status": "skipped"}
    if (runtime or audio) and not errors:
        if find_pd_binary() is None:
            runtime_result = {"status": "unavailable", "diagnostics": "Vanilla Pd executable was not found."}
        else:
            try:
                runtime_result = validate_pd_with_runtime(patch_text, source_path=Path(label))
            except ValueError as exc:
                runtime_result = {"status": "failed", "diagnostics": str(exc)}
            if audio and runtime_result["status"] == "accepted":
                try:
                    audio_result = validate_audio_output_with_runtime(
                        patch_text, _probe_saved_canvas(patch), source_path=Path(label),
                    )
                except ValueError as exc:
                    audio_result = {"status": "failed", "diagnostics": str(exc)}
    return {
        "path": label, "revision": revision, "valid": not errors,
        "errors": errors, "checks": results, "canvases": summary, "runtime": runtime_result,
        "audio": audio_result,
    }
