"""Dependency-free SVG renderer for Pure Data patch diagrams."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass
from html import escape
import os
from pathlib import Path
import re
import subprocess
import sys
import textwrap

from .diagram_layout import Box, Point, label_lines, patch_cords, pd_port_x, port_x, positions
from .models import NodeSpec, PatchSpec, _numeric_ramp_segments, is_signal_connection
from .verbose_comments import explain_box


DEFAULT_OUTPUT_DIR = Path.home() / "Documents" / "Pure Data Diagrams"
SAFE_FILENAME = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._-]*\.svg$")


@dataclass(frozen=True)
class TextLine:
    x: int
    baseline: int
    text: str
    style: str
    source_id: str | None = None


@dataclass(frozen=True)
class PatchComment:
    text: str
    source_id: str | None = None


@dataclass(frozen=True)
class PatchLayout:
    nodes: list[NodeSpec]
    boxes: dict[str, Box]
    inlets: dict[str, int]
    outlets: dict[str, int]
    routes: list[list[Point]]
    note_numbers: dict[str, int]
    headings: list[TextLine]
    comments: list[TextLine]
    native_comments: list[TextLine]
    legend_y: int
    width: int
    height: int


def _svg_node(
    node: NodeSpec,
    box: Box,
    inlet_count: int,
    outlet_count: int,
    note_index: int | None = None,
    *,
    canvas_id: str = "",
    pd_style: bool = False,
) -> str:
    label = escape(node.display_label, quote=True)
    caption = f"{node.display_label} — {node.note}" if node.note else node.display_label
    element_id = f"{canvas_id}:{node.id}" if canvas_id else f"pd-{node.id}"
    parts = [
        f'<g class="node node-{node.kind}" id="{element_id}" aria-label="{escape(node.kind)}: {label}" '
        f'data-pd-id="{escape(node.id)}" data-pd-kind="{escape(node.kind)}" '
        f'data-pd-label="{label}"><title>{escape(caption)}</title>'
    ]
    x, y, w, h = box.x, box.y, box.width, box.height
    right, bottom = box.right, box.bottom

    if node.kind == "message":
        corner = min(h / 4, 10)
        points = (
            f"{x},{y} {right},{y} {right-corner},{y+corner} "
            f"{right-corner},{bottom-corner} {right},{bottom} {x},{bottom}"
        )
        parts.append(f'<polygon points="{points}" class="shape"/>')
    elif node.kind == "number":
        corner = min(h / 4, 10)
        points = f"{x},{y} {right-corner},{y} {right},{y+corner} {right},{bottom} {x},{bottom}"
        parts.append(f'<polygon points="{points}" class="shape"/>')
    else:
        parts.append(
            f'<rect x="{x}" y="{y}" width="{w}" height="{h}" class="shape"/>'
        )
    text_x = x + (2 if pd_style else 11)
    if node.kind == "toggle" and not pd_style:
        parts.append(f'<rect x="{x+9}" y="{y+9}" width="13" height="13" rx="2" class="gui-icon"/>')
        parts.append(f'<path d="M {x+12} {y+12} L {x+19} {y+19} M {x+19} {y+12} L {x+12} {y+19}" class="gui-ink"/>')
        text_x += 19
    if node.kind == "bang":
        if pd_style:
            parts.append(f'<circle cx="{x+w/2}" cy="{y+h/2}" r="6" class="gui-icon"/>')
        else:
            parts.append(f'<circle cx="{x+15}" cy="{y+16}" r="6" class="gui-icon"/>')
            text_x += 19
    lines = [] if pd_style and node.kind in {"toggle", "bang"} else label_lines(node, pd_style=pd_style)
    baseline, leading = (14, 15) if pd_style else (19, 17)
    for index, line in enumerate(lines):
        parts.append(f'<text x="{text_x}" y="{y+baseline+leading*index}" class="box-label">{escape(line)}</text>')
    if node.kind == "slider" and node.value is not None:
        left, end = x + 12, right - 12
        track_y = bottom - 23
        fraction = (node.value - node.minimum) / (node.maximum - node.minimum)
        thumb = left + fraction * (end - left)
        parts.append(f'<path d="M {left} {track_y} H {end}" class="slider-track"/>')
        parts.append(f'<circle cx="{thumb}" cy="{track_y}" r="4" class="slider-thumb"/>')
        parts.append(
            f'<text x="{left}" y="{bottom-8}" class="box-value">{node.minimum:g}–{node.maximum:g}</text>'
            f'<text x="{end}" y="{bottom-8}" text-anchor="end" class="box-value">{node.value:g}</text>'
        )
    if node.kind == "number" and node.value is not None and not pd_style:
        parts.append(f'<text x="{text_x}" y="{bottom-7}" class="box-value">{node.value:g}</text>')

    if node.kind != "comment":
        anchor_x = pd_port_x if pd_style else port_x
        port_height = 2 if pd_style else 4
        for index in range(inlet_count):
            px = anchor_x(box, index, inlet_count)
            inlet_y = y if pd_style else y - 2
            parts.append(f'<rect x="{px-3}" y="{inlet_y}" width="6" height="{port_height}" class="port"><title>Inlet {index+1}</title></rect>')
        for index in range(outlet_count):
            px = anchor_x(box, index, outlet_count)
            parts.append(f'<rect x="{px-3}" y="{bottom-2}" width="6" height="{port_height}" class="port"><title>Outlet {index+1}</title></rect>')

    if note_index is not None:
        badge_x, badge_y = right - 1, y + 1
        parts.append(f'<circle cx="{badge_x}" cy="{badge_y}" r="8" class="note-badge"/>')
        parts.append(
            f'<text x="{badge_x}" y="{badge_y + 3}" text-anchor="middle" '
            f'class="note-badge-label">{note_index}</text>'
        )
    parts.append("</g>")
    return "".join(parts)


def _patch_comments(
    spec: PatchSpec, boxes: dict[str, Box], verbose: bool,
) -> dict[str, list[PatchComment]]:
    """Collect the author's comments and add explanations of common Pd stages."""
    if verbose:
        comments: dict[str, list[PatchComment]] = defaultdict(list)
        for node in spec.nodes:
            if node.kind == "comment" and node.id not in boxes:
                comments[""].append(PatchComment(node.label.lstrip("| ").rstrip("| "), node.id))
            elif node.kind != "comment":
                comments[node.id].append(PatchComment(explain_box(node)))
        return comments
    nodes = {n.id: n for n in spec.nodes if n.id in boxes}
    outgoing = defaultdict(list)
    incoming = defaultdict(list)
    for edge in spec.connections:
        outgoing[edge.source].append(edge)
        incoming[edge.target].append(edge)

    def first(*names: str) -> NodeSpec | None:
        return next((n for name in names for n in nodes.values()
                     if n.kind == "object" and n.label.split()[0] == name), None)

    clock = first("metro")
    wrap = first("mod")
    counter = next((nodes[edge.target] for edge in outgoing[wrap.id]
                    if edge.inlet == 1 and nodes[edge.target].label.split()[0] in {"f", "float"}),
                   None) if wrap else None
    counter = counter or first("f", "float") or wrap
    pattern = first("sel", "select", "route")
    envelope = first("vline~", "line~")
    sound = first("osc~", "noise~", "phasor~")
    output = first("dac~")
    roles = {
        "clock": clock, "counter": counter, "pattern": pattern, "voice": envelope or sound,
        "envelope": envelope, "output": output, "mix": output, "stop": clock,
        "echo": first("delwrite~", "delread~", "delread4~", "vd~"),
    }
    comments = defaultdict(list)
    authored = set()
    for node in spec.nodes:
        if node.kind != "comment" or node.id in boxes:
            continue
        prefix = node.label.partition(":")[0].lower().strip()
        anchor = roles.get(prefix)
        if anchor is None and node.y is not None:
            candidates = [n for n in nodes.values() if n.y is not None]
            anchor = min(candidates, key=lambda n: abs(n.y - node.y)
                         + abs((n.x or 0) - (node.x or 0)) / 3, default=None)
        key = anchor.id if anchor else ""
        comments[key].append(PatchComment(node.label.lstrip("| ").rstrip("| "), node.id))
        if prefix in roles and anchor:
            authored.add(anchor.id)

    defaults = [
        (clock, "Clock", "Sends one bang per interval. The left inlet starts or stops it; the right inlet sets the interval in milliseconds."),
        (counter, "Counter", "Wraps the running count. The remainder is the step inside the loop."
         if counter and counter.label.split()[0] == "mod" else "Outputs the stored count. The right inlet updates it without sending a tick."),
        (pattern, "Pattern", "A bang comes out of the matching outlet of [sel]. Its final outlet carries values that did not match."
         if pattern and pattern.label.split()[0] in {"sel", "select"} else "Routes a matching message to the corresponding outlet."),
        (envelope, "Envelope", "Turns a message into a smooth signal. A ramp gives a target and duration; [vline~] also accepts a delay."),
        (sound, "Voice", "Produces an audio signal. Follow the thick cord to see how the patch shapes it."),
        (output, "Output", "Sends the audio to the speakers. Follow its incoming signal cords back to the final gain or mix."),
    ]
    if counter and wrap and any(edge.target == counter.id and edge.inlet == 1
                                for edge in outgoing[wrap.id]):
        node, name, explanation = defaults[1]
        defaults[1] = (node, name, explanation + f" [{wrap.label}] wraps the next step before it is stored.")
    for node, name, explanation in defaults:
        if node and node.id not in authored:
            comments[node.id].append(PatchComment(f"{name}: {explanation}"))
    described = 0
    for node in nodes.values():
        if node.kind != "object" or node.label.split()[0] != "vline~":
            continue
        destinations = [(nodes[e.target].label.split()[0], e.inlet) for e in outgoing[node.id]]
        frequency = any(name in {"osc~", "phasor~"} and inlet == 0 for name, inlet in destinations)
        gain = any(name == "*~" and inlet == 1 for name, inlet in destinations)
        if not frequency and not gain:
            continue
        message = next((nodes[e.source] for e in incoming[node.id]
                        if e.inlet == 0 and nodes[e.source].kind == "message"), None)
        if not message:
            continue
        segments = _numeric_ramp_segments(message.label)
        if not segments or len(segments) != 2:
            continue
        unit = " Hz" if frequency else ""
        (start, rise, initial_delay), (end, fall, later_delay) = segments
        first_action = f"sets {start:g}{unit} immediately" if rise == 0 else f"reaches {start:g}{unit} in {rise:g} ms"
        if initial_delay:
            first_action += f", after waiting {initial_delay:g} ms"
        then = f"at {later_delay:g} ms, " if later_delay else "then "
        effect = "Pitch" if frequency else "Gain"
        comments[message.id].append(PatchComment(
            f"{effect}: {first_action}; {then}ramps to {end:g}{unit} over {fall:g} ms."
        ))
        described += 1
        if described == 2:
            break
    for node in spec.nodes:
        if node.note:
            comments[node.id if node.id in boxes else ""].append(PatchComment(node.note))
    return comments


def layout_patch(spec: PatchSpec, canvas_name: str | None = None, *, verbose: bool = False) -> PatchLayout:
    """Plan box anchors and teaching comments for both patch formats."""
    verbose = verbose or spec.verbose_comments
    title_y = 42
    headings = []
    title = f"pd {canvas_name}" if canvas_name else spec.title
    if canvas_name and spec.title != "Pure Data patch":
        title = f"{title} / {spec.title}"
    for line in textwrap.wrap(title, width=45):
        headings.append(TextLine(30, title_y, line, "title"))
        title_y += 33
    if spec.subtitle:
        for line in textwrap.wrap(spec.subtitle, width=84):
            headings.append(TextLine(30, title_y, line, "subtitle"))
            title_y += 22

    legend_y = title_y + 5
    top = legend_y + 70
    connected = {end for e in spec.connections for end in (e.source, e.target)}
    graph_nodes = [n for n in spec.nodes if n.kind != "comment" or n.id in connected]
    boxes = positions(spec.model_copy(update={"nodes": graph_nodes}), top) if graph_nodes else {}
    node_by_id = {node.id: node for node in spec.nodes}
    inlet_counts = {node.id: len(node.patch.ports("inlet")) if node.patch else 0 for node in spec.nodes}
    outlet_counts = {node.id: len(node.patch.ports("outlet")) if node.patch else 0 for node in spec.nodes}
    for edge in spec.connections:
        inlet_counts[edge.target] = max(inlet_counts[edge.target], edge.inlet + 1)
        outlet_counts[edge.source] = max(outlet_counts[edge.source], edge.outlet + 1)

    routes = patch_cords(spec, boxes, inlet_counts, outlet_counts) if spec.connections else []
    max_x = max(max((box.right for box in boxes.values()), default=0), max((x for path in routes for x, _ in path), default=0))
    max_y = max(max((box.bottom for box in boxes.values()), default=top), max((y for path in routes for _, y in path), default=0))
    comments = _patch_comments(spec, boxes, verbose)
    comment_x = round(max_x + 34)
    width = max(760, round(comment_x + 330) if comments else round(max_x + 30))
    ordered_comments = sorted(
        comments, key=lambda node_id: (boxes[node_id].y, boxes[node_id].x) if node_id in boxes else (0, 0)
    )
    note_numbers = {node_id: index for index, node_id in enumerate((key for key in ordered_comments if key), start=1)}
    comment_lines = []
    native_comments = []
    annotation_y = top + 14
    for node_id in ordered_comments:
        if node_id:
            annotation_y = max(annotation_y, round(boxes[node_id].y) + 14)
            label = node_by_id[node_id].display_label
            title = f"{note_numbers[node_id]}. {label}"
        else:
            title = "Patch comments"
        coalesce = bool(node_id and verbose)
        if coalesce:
            native_comments.append(TextLine(comment_x, annotation_y, f"{title}: {comments[node_id][0].text}", "annotation"))
        for line in textwrap.wrap(title, width=38):
            comment_lines.append(TextLine(comment_x, annotation_y, line, "annotation-heading"))
            if not coalesce:
                native_comments.append(comment_lines[-1])
            annotation_y += 18
        for comment in comments[node_id]:
            for line in textwrap.wrap(comment.text, width=41) or [""]:
                comment_lines.append(TextLine(comment_x, annotation_y, line, "annotation", comment.source_id))
                if not coalesce and comment.source_id is None:
                    native_comments.append(comment_lines[-1])
                annotation_y += 18
            annotation_y += 3
        annotation_y += 12
    return PatchLayout(
        graph_nodes, boxes, inlet_counts, outlet_counts, routes, note_numbers,
        headings, comment_lines, native_comments, legend_y, width, round(max(annotation_y, max_y) + 30),
    )


def _svg_text(lines: list[TextLine]) -> str:
    return "".join(
        f'<text x="{line.x}" y="{line.baseline}" class="{line.style}">{escape(line.text)}</text>'
        for line in lines
    )


def _child_canvas_id(canvas_id: str, index: int) -> str:
    return f"{canvas_id or 'canvas'}-{index}"


def _svg_canvases(
    spec: PatchSpec, name: str | None = None, canvas_id: str = "", *, verbose: bool = False,
) -> Iterator[tuple[PatchSpec, str | None, str, bool]]:
    verbose = verbose or spec.verbose_comments
    yield spec, name, canvas_id, verbose
    for index, node in enumerate(spec.nodes):
        if node.patch is not None:
            yield from _svg_canvases(node.patch, node.label, _child_canvas_id(canvas_id, index), verbose=verbose)


def _svg_canvas(spec: PatchSpec, layout: PatchLayout, canvas_id: str) -> str:
    legend_y = layout.legend_y
    node_by_id = {node.id: node for node in spec.nodes}
    wires: list[str] = []
    for edge_index, (edge, points) in enumerate(zip(spec.connections, layout.routes)):
        source, target = node_by_id[edge.source], node_by_id[edge.target]
        signal = is_signal_connection(source, edge)
        wire_class = "wire signal-wire" if signal else "wire control-wire"
        path = "M " + " L ".join(f"{x:g} {y:g}" for x, y in points)
        cable_type = "Audio" if signal else "Control"
        description = escape(
            f"{cable_type}: {source.display_label} outlet {edge.outlet + 1} → "
            f"{target.display_label} inlet {edge.inlet + 1}"
        )
        wires.append(
            f'<path d="{path}" class="wire-halo" aria-hidden="true"/>'
            f'<path d="{path}" class="{wire_class}" data-pd-edge="{edge_index}" '
            f'data-pd-source="{escape(edge.source)}" data-pd-target="{escape(edge.target)}" '
            f'data-pd-outlet="{edge.outlet}" data-pd-inlet="{edge.inlet}"><title>{description}</title></path>'
        )

    nodes = []
    child_ids = {
        node.id: _child_canvas_id(canvas_id, index)
        for index, node in enumerate(spec.nodes) if node.patch is not None
    }
    for node in layout.nodes:
        box = _svg_node(
            node, layout.boxes[node.id], layout.inlets[node.id],
            layout.outlets[node.id], layout.note_numbers.get(node.id), canvas_id=canvas_id,
        )
        if node.id in child_ids:
            box = f'<a class="canvas-link" href="#{child_ids[node.id]}">{box}</a>'
        nodes.append(box)
    return f'''
{_svg_text(layout.headings)}
<g aria-label="Legend" transform="translate(30 {legend_y})">
  <rect x="0" y="0" width="22" height="15" rx="2" class="shape key-object"/><text x="31" y="12" class="legend-label">Object (⌘1)</text>
  <polygon points="145,0 166,0 162,4 162,11 166,15 145,15" class="shape key-message"/><text x="175" y="12" class="legend-label">Message (⌘2)</text>
  <rect x="307" y="0" width="16" height="15" rx="2" class="shape key-gui"/><text x="332" y="12" class="legend-label">Toggle, bang or slider (Put menu)</text>
  <polygon points="579,0 596,0 600,4 600,15 579,15" class="shape key-number"/><text x="609" y="12" class="legend-label">Number (⌘3)</text>
  <line x1="0" y1="34" x2="28" y2="34" class="wire control-wire"/><text x="37" y="38" class="legend-label">Control / messages</text>
  <line x1="208" y1="34" x2="236" y2="34" class="wire signal-wire"/><text x="245" y="38" class="legend-label">Audio signal (~)</text>
  <text x="400" y="38" class="legend-label">Hover a cord for outlet → inlet</text>
</g>
<g class="wires">{''.join(wires)}</g>
<g class="nodes">{''.join(nodes)}</g>
<g class="annotations">{_svg_text(layout.comments)}</g>
'''


def render_svg(spec: PatchSpec) -> str:
    """Render the patch and its nested canvases in one SVG."""
    panels = []
    width = height = 0
    for canvas, name, canvas_id, verbose in _svg_canvases(spec):
        layout = layout_patch(canvas, name, verbose=verbose)
        panels.append(
            f'<g id="{canvas_id or "canvas-root"}" transform="translate(0 {height})">'
            f'{_svg_canvas(canvas, layout, canvas_id)}</g>'
        )
        width = max(width, layout.width)
        height += layout.height
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}" role="img" aria-labelledby="title desc">
<title id="title">{escape(spec.title)}</title>
<desc id="desc">Read top to bottom. Thin gray cords carry control messages. Thick blue cords carry audio. Click a subpatch box to jump to its canvas.</desc>
<style>
  svg {{ background: #fff; display: block; max-width: 100%; height: auto; margin: auto; }}
  text {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; fill: #18202a; }}
  .title {{ font: 700 26px ui-monospace, SFMono-Regular, Menlo, monospace; }}
  .subtitle {{ font: 400 14px ui-monospace, SFMono-Regular, Menlo, monospace; fill: #364251; }}
  .annotation {{ font: 400 13px ui-monospace, SFMono-Regular, Menlo, monospace; fill: #364251; }}
  .box-label {{ font: 600 14px ui-monospace, SFMono-Regular, Menlo, monospace; }}
  .box-value {{ font: 550 11px ui-monospace, SFMono-Regular, Menlo, monospace; fill: #42536a; }}
  .note-badge {{ fill: #344559; stroke: #fff; stroke-width: 1.5; }}
  .note-badge-label {{ fill: white; font-size: 9px; font-weight: 700; }}
  .annotation-heading {{ font: 700 14px ui-monospace, SFMono-Regular, Menlo, monospace; }}
  .canvas-link:hover .shape {{ stroke: #12619b; stroke-width: 2; }}
  .shape {{ stroke: #283440; stroke-width: 1.25; fill: #fff; }}
  .node-comment .shape {{ fill: #fff; stroke: none; }}
  .node-comment .box-label {{ font: 600 13px system-ui, sans-serif; }}
  .slider-track, .gui-icon, .gui-ink {{ fill: none; stroke: #634a87; stroke-width: 1.5; }}
  .slider-thumb {{ fill: #634a87; }}
  .port {{ fill: #26354c; }}
  .wire, .wire-halo {{ fill: none; stroke-linejoin: round; }}
  .wire-halo {{ stroke: #fff; stroke-width: 5.5; pointer-events: none; }}
  .control-wire {{ stroke: #53647a; stroke-width: 1.65; }}
  .signal-wire {{ stroke: #12619b; stroke-width: 3; }}
  [data-pd-edge]:hover {{ stroke: #a64225; stroke-width: 4; }}
  .legend-label {{ font-size: 13px; font-weight: 600; }}
</style>
{''.join(panels)}
</svg>'''


def output_directory() -> Path:
    """Return the dedicated, configurable output directory."""
    configured = os.environ.get("PD_DIAGRAM_OUTPUT_DIR")
    return Path(configured).expanduser() if configured else DEFAULT_OUTPUT_DIR


def write_svg(spec: PatchSpec, filename: str) -> Path:
    """Render inside the dedicated output directory only."""
    if not SAFE_FILENAME.fullmatch(filename) or Path(filename).name != filename:
        raise ValueError("filename must be a simple safe name ending in .svg")
    destination_dir = output_directory()
    destination_dir.mkdir(parents=True, exist_ok=True)
    destination = destination_dir / filename
    destination.write_text(render_svg(spec), encoding="utf-8")
    return destination


def open_diagram(path: Path) -> bool:
    """Open a rendered diagram in the system's default viewer without blocking."""
    try:
        if sys.platform == "darwin":
            command = ["open", str(path)]
        elif os.name == "nt":
            os.startfile(path)  # type: ignore[attr-defined]
            return True
        else:
            command = ["xdg-open", str(path)]
        subprocess.Popen(
            command,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return True

