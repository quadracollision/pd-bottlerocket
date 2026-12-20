"""Draw a read-only ghost of the boxes and cords in Qwen's current step."""

from __future__ import annotations

from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from html import escape
from math import ceil, floor
from typing import TypedDict

from .diagram_layout import pd_port_x, positions
from .models import ConnectionSpec, NodeSpec, PatchSpec, is_signal_connection
from .patch_checker import Box, LessonBoxKind, LessonCheck, _ports, is_number_box_check
from .render import _svg_node


@dataclass
class _ReferenceCanvas:
    nodes: dict[tuple[str, str], NodeSpec] = field(default_factory=dict)
    cords: dict[tuple[str, int, str, int], ConnectionSpec] = field(default_factory=dict)

    def add(self, label: str, kind: LessonBoxKind | None = None) -> NodeSpec:
        label = label.strip()
        if is_number_box_check(label, kind):
            kind, label = "number", "Number"
        elif kind is None:
            kind = _DEFAULT_KINDS.get(label, "subpatch" if label.startswith("pd ") else "object")
        if kind == "subpatch":
            label = label.removeprefix("pd ")
        key = (kind, label)
        if key not in self.nodes:
            # A lesson may show part of a patch, including an unconnected metro
            # or an empty subpatch. These nodes are used for drawing only.
            self.nodes[key] = NodeSpec.model_construct(
                id=f"box{len(self.nodes)}", kind=kind, label=label,
            )
        return self.nodes[key]


_DEFAULT_KINDS = {
    "tgl": "toggle", "bng": "bang", "hsl": "slider", "vsl": "slider",
    "nbx": "number",
}
_HELP_FOR_KIND = {
    "subpatch": "pd", "message": "message", "toggle": "tgl",
    "bang": "bng", "number": "floatatom", "slider": "hsl",
}


class ReferenceBox(TypedDict):
    label: str
    operator: str
    x: float
    y: float
    width: float
    height: float


class ReferencePreview(TypedDict):
    title: str
    svg: str
    boxes: list[ReferenceBox]


def _box_ports(node: NodeSpec) -> tuple[int, int]:
    if node.kind == "subpatch":
        return 0, 0
    if node.kind != "object":
        return 1, 1
    inlet_count, outlet_count = _ports(Box("obj", node.label, 0))
    return inlet_count or 0, outlet_count or 0


def _preview(canvas: _ReferenceCanvas, title: str) -> ReferencePreview:
    edges = list(canvas.cords.values())
    nodes = list(canvas.nodes.values())
    incoming = Counter(edge.target for edge in edges)
    outgoing = Counter(edge.source for edge in edges)
    node_order = {node.id: index for index, node in enumerate(nodes)}
    # Keep one-cord branches of a fan-out in the same order as the parent's outlets.
    order = {
        edge.target: node_order[edge.source] * 16 + edge.outlet
        for edge in edges if incoming[edge.target] == 1 and outgoing[edge.source] > 1
    }
    spec = PatchSpec.model_construct(
        nodes=[node.model_copy(update={"x": order[node.id]}) if node.id in order else node for node in nodes],
        connections=edges,
    )
    boxes = positions(spec, 20, pd_style=True)
    inlet_counts = {}
    outlet_counts = {}
    for node in spec.nodes:
        inlet_counts[node.id], outlet_counts[node.id] = _box_ports(node)
    for edge in spec.connections:
        inlet_counts[edge.target] = max(inlet_counts[edge.target], edge.inlet + 1)
        outlet_counts[edge.source] = max(outlet_counts[edge.source], edge.outlet + 1)
    inputs = spec.ports("inlet")
    if len(inputs) == 1 and outgoing[inputs[0].id] == 1:
        inlet = inputs[0].id
        edge = next(edge for edge in edges if edge.source == inlet)
        if edge.target != inlet:
            target_x = pd_port_x(boxes[edge.target], edge.inlet, inlet_counts[edge.target])
            source_x = pd_port_x(boxes[inlet], edge.outlet, outlet_counts[inlet])
            boxes[inlet] = replace(boxes[inlet], x=boxes[inlet].x + target_x - source_x)
    xs = [value for box in boxes.values() for value in (box.x, box.right)]
    ys = [value for box in boxes.values() for value in (box.y, box.bottom)]
    x, y = floor(min(xs)) - 10, floor(min(ys)) - 10
    width, height = ceil(max(xs)) - x + 10, ceil(max(ys)) - y + 10
    wires = []
    nodes_by_id = {node.id: node for node in spec.nodes}
    for edge in edges:
        source, target = boxes[edge.source], boxes[edge.target]
        from_x = pd_port_x(source, edge.outlet, outlet_counts[edge.source])
        to_x = pd_port_x(target, edge.inlet, inlet_counts[edge.target])
        stroke = 2 if is_signal_connection(nodes_by_id[edge.source], edge) else 1
        wires.append(
            f'<polyline points="{from_x:g},{source.bottom:g} {to_x:g},{target.y:g}" '
            f'stroke-width="{stroke}"/>'
        )
    nodes = "".join(
        _svg_node(node, boxes[node.id], inlet_counts[node.id], outlet_counts[node.id], pd_style=True)
        for node in spec.nodes
    )
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="{x} {y} {width} {height}" role="img">
<title>{escape(title)}</title>
<style>
.shape {{ fill: #fff; stroke: #000; stroke-width: 1; }}
.port {{ fill: #000; }}
.gui-icon, .gui-ink {{ fill: none; stroke: #000; }}
text {{ fill: #000; font: bold 12px "DejaVu Sans Mono", "Courier New", monospace; }}
polyline {{ fill: none; stroke: #000; }}
</style>
<rect x="{x}" y="{y}" width="{width}" height="{height}" fill="#fff"/>
{''.join(wires)}{nodes}
</svg>"""

    hotspots = []
    for node in spec.nodes:
        box = boxes[node.id]
        label = f"pd {node.label}" if node.kind == "subpatch" else node.label
        name = label.split(maxsplit=1)[0]
        operator = name if name in _DEFAULT_KINDS else _HELP_FOR_KIND.get(node.kind, name)
        hotspots.append(ReferenceBox(
            label=label, operator=operator, x=box.x - x, y=box.y - y,
            width=box.right - box.x, height=box.bottom - box.y,
        ))
    return {"title": title, "svg": svg, "boxes": hotspots}


def lesson_reference(checks: Sequence[LessonCheck]) -> list[ReferencePreview]:
    """Use the same positive checks for the preview and for checking live work."""
    canvases: dict[tuple[str, ...], _ReferenceCanvas] = {}
    for check in checks:
        if check.absent or not check.source.strip():
            continue
        trail = tuple(part for part in check.canvas if part.strip())
        for index, name in enumerate(trail):
            canvases.setdefault(trail[:index], _ReferenceCanvas()).add(name, "subpatch")
        canvas = canvases.setdefault(trail, _ReferenceCanvas())
        source = canvas.add(check.source, check.source_kind)
        if check.target and check.target.strip():
            target = canvas.add(check.target, check.target_kind)
            # Match the renderer's supported patch-port range. The checker
            # can still check native Pd cords beyond this preview range.
            if max(check.outlet, check.inlet) <= 15:
                key = (source.id, check.outlet, target.id, check.inlet)
                canvas.cords[key] = ConnectionSpec(
                    source=source.id, target=target.id, outlet=check.outlet, inlet=check.inlet,
                )
    previews = []
    for trail, canvas in canvases.items():
        title = " / ".join(trail) if trail else "Main canvas"
        previews.append(_preview(canvas, title))
    return previews
