"""Serialize validated diagram specifications as executable Pure Data patches."""

from __future__ import annotations

from pathlib import Path
import re

from .diagram_layout import label_lines
from .models import NodeSpec, PatchSpec
from .pd_validation import validate_audio_output_with_runtime, validate_pd_with_runtime
from .performance import timed_phase
from .render import SAFE_FILENAME, layout_patch, output_directory


SAFE_PD_FILENAME = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._-]*\.pd$")


def _escape_pd(text: str) -> str:
    return (
        text.replace("\\", "\\\\")
        .replace("$", "\\$")
        .replace(",", "\\,")
        .replace(";", "\\;")
    )


def _escape_pd_message(text: str) -> str:
    """Escape a message while keeping comma separators as standalone Pd atoms."""
    escaped = text.replace("\\", "\\\\").replace("$", "\\$").replace(";", "\\;")
    return re.sub(r"\s*,\s*", r" \\, ", escaped).strip()


def _node_line(node: NodeSpec, x: int, y: int) -> str:
    label = _escape_pd(node.label)
    if node.kind == "object":
        width = ", f 34" if len(label_lines(node)) > 1 else ""
        return f"#X obj {x} {y} {label}{width};"
    if node.kind == "message":
        width = ", f 34" if len(label_lines(node)) > 1 else ""
        return f"#X msg {x} {y} {_escape_pd_message(node.label)}{width};"
    if node.kind == "comment":
        return f"#X text {x} {y} {label};"
    if node.kind == "number":
        atom_label = _escape_pd(node.label.replace(" ", "_"))
        return f"#X floatatom {x} {y} 7 0 0 0 {atom_label} - - 0;"
    if node.kind == "slider":
        gui_label = _escape_pd(node.label.replace(" ", "_"))
        return (
            f"#X obj {x} {y} hsl 160 18 {node.minimum:g} {node.maximum:g} "
            f"0 0 empty empty {gui_label} -2 -9 0 12 #dfdfdf #000000 #000000 0 1;"
        )
    if node.kind == "toggle":
        gui_label = _escape_pd(node.label.replace(" ", "_"))
        return (
            f"#X obj {x} {y} tgl 20 0 empty empty {gui_label} 24 10 0 12 "
            "#dfdfdf #000000 #000000 0 1;"
        )
    if node.kind == "bang":
        gui_label = _escape_pd(node.label.replace(" ", "_"))
        return (
            f"#X obj {x} {y} bng 20 250 50 0 empty empty {gui_label} 24 10 0 12 "
            "#dfdfdf #000000 #000000;"
        )
    raise AssertionError(f"Unhandled node kind: {node.kind}")


def render_pd(spec: PatchSpec) -> str:
    """Return a complete .pd file from the same graph used for the SVG."""
    return _render_canvas(spec)


def _render_canvas(spec: PatchSpec, name: str | None = None, *, verbose: bool = False) -> str:
    verbose = verbose or spec.verbose_comments
    layout = layout_patch(spec, name, verbose=verbose)
    authored_comments = {}
    for line in layout.comments:
        if line.source_id is not None:
            authored_comments.setdefault(line.source_id, line)
    lines = []
    for node in spec.nodes:
        if node.id in layout.boxes:
            box = layout.boxes[node.id]
            x, y = int(box.x), int(box.y)
            if node.patch is not None:
                child = _render_canvas(node.patch, node.label, verbose=verbose)
                lines.append(f"{child}#X restore {x} {y} pd {node.label};")
            else:
                lines.append(_node_line(node, x, y))
        else:
            # Preserve a single editable Pd comment and its original object index.
            line = authored_comments[node.id]
            label = _escape_pd(node.label.lstrip("| ").rstrip("| ") or node.label)
            lines.append(f"#X text {line.x} {line.baseline - 14} {label}, f 41;")
    indexes = {node.id: index for index, node in enumerate(spec.nodes)}
    initializers: list[tuple[int, int, int]] = []
    controls = [n for n in layout.nodes if n.kind in {"number", "slider"} and n.value is not None]
    columns = max(1, (layout.width - 60) // 120)
    height = layout.height
    for i, node in enumerate(controls):
        # Keep runtime-only controls out of the shared teaching canvas.
        x = 30 + 120 * (i % columns)
        y = layout.height + 24 + 74 * (i // columns)
        loadbang_index = len(lines)
        lines.append(f"#X obj {x} {y} loadbang;")
        lines.append(f"#X msg {x} {y + 30} {node.value:g};")
        initializers.append((loadbang_index, loadbang_index + 1, indexes[node.id]))
        height = y + 60
    if controls:
        lines.append(f"#X text 30 {layout.height} Control defaults;")
    for line in layout.headings + layout.native_comments:
        # Pd text is positioned by its top edge, SVG text by its baseline.
        width = ", f 41" if verbose and line.style == "annotation" else ""
        lines.append(f"#X text {line.x} {line.baseline - 14} {_escape_pd(line.text)}{width};")
    for node_id, number in layout.note_numbers.items():
        box = layout.boxes[node_id]
        lines.append(f"#X text {int(box.right) - 19} {int(box.y) - 16} [{number}];")
    for edge in spec.connections:
        lines.append(
            f"#X connect {indexes[edge.source]} {edge.outlet} "
            f"{indexes[edge.target]} {edge.inlet};"
        )
    for loadbang_index, message_index, number_index in initializers:
        lines.append(f"#X connect {loadbang_index} 0 {message_index} 0;")
        lines.append(f"#X connect {message_index} 0 {number_index} 0;")
    settings = f"{name} 0" if name is not None else "12"
    canvas = f"#N canvas 80 80 {max(640, layout.width)} {max(480, min(900, height))} {settings};"
    return "\n".join([canvas, *lines]) + "\n"


def write_pd(spec: PatchSpec, filename: str) -> Path:
    """Write an executable .pd patch beside the rendered SVG."""
    if not SAFE_PD_FILENAME.fullmatch(filename) or Path(filename).name != filename:
        raise ValueError("filename must be a simple safe name ending in .pd")
    destination_dir = output_directory()
    destination_dir.mkdir(parents=True, exist_ok=True)
    destination = destination_dir / filename
    destination.write_text(render_pd(spec), encoding="utf-8")
    return destination


def pd_filename_for_svg(svg_filename: str) -> str:
    if not SAFE_FILENAME.fullmatch(svg_filename):
        raise ValueError("filename must be a simple safe name ending in .svg")
    return f"{Path(svg_filename).stem}.pd"


def write_runtime_validated_pd(
    spec: PatchSpec, filename: str, *,
    quiet_after_ms: int | None = None,
    stop_after_ms: int | None = None,
) -> tuple[Path, dict[str, object]]:
    """Generate, load-test, and only then persist an executable .pd patch."""
    destination_name = filename if filename.endswith(".pd") else f"{filename}.pd"
    with timed_phase("pd_render"):
        patch_text = render_pd(spec)
    with timed_phase("pd_load"):
        syntax_validation = validate_pd_with_runtime(patch_text)
    audio_options = {"quiet_after_ms": quiet_after_ms} if quiet_after_ms is not None else {}
    if stop_after_ms is not None:
        audio_options["stop_after_ms"] = stop_after_ms
    with timed_phase("audio_probe"):
        audio_validation = validate_audio_output_with_runtime(patch_text, spec, **audio_options)
    validation = {"syntax": syntax_validation, "audio": audio_validation, "status": "accepted"}
    if not SAFE_PD_FILENAME.fullmatch(destination_name) or Path(destination_name).name != destination_name:
        raise ValueError("filename must be a simple safe name ending in .pd")
    destination = output_directory() / destination_name
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(patch_text, encoding="utf-8")
    return destination, validation
