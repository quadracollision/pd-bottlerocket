"""Turn Pd validation errors into small, graph-specific repair instructions."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass
from math import isfinite
import re

from .models import ConnectionSpec, NodeSpec, PatchSpec, is_signal_connection


# Check fixed signatures only. Pd remains authoritative for other classes.
_FIXED_PORTS = {
    "*": (2, 1), "+": (2, 1), "-": (2, 1), "/": (2, 1),
    "*~": (2, 1), "+~": (2, 1), "-~": (2, 1), "/~": (2, 1),
    "metro": (2, 1), "f": (2, 1), "float": (2, 1), "mod": (2, 1),
    "osc~": (2, 1), "phasor~": (2, 1), "sig~": (1, 1),
}
_PD_CORD_ERROR = re.compile(
    r"^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\(([^()]+)->([^()]+)\)\s+connection failed\b",
    re.MULTILINE,
)
_NATIVE_NAMES = {"slider": "hsl", "number": "floatatom", "toggle": "tgl", "bang": "bng", "message": "message"}


@dataclass(frozen=True)
class CanvasGraph:
    spec: PatchSpec
    field: str = "spec"
    ids: tuple[str, ...] = ()
    name: str | None = None

    def node_key(self, node: NodeSpec) -> tuple[str, ...]:
        return (*self.ids, node.id)

    def walk(self) -> Iterator[CanvasGraph]:
        yield self
        for index, node in enumerate(self.spec.nodes):
            if node.patch is not None:
                yield from self.child(index, node).walk()

    def child(self, index: int, node: NodeSpec) -> CanvasGraph:
        return CanvasGraph(node.patch, f"{self.field}.nodes[{index}].patch", self.node_key(node), node.label)

    def cord(self, index: int) -> str:
        return f"{self.field}.connections[{index}]"


def _name(node: NodeSpec) -> str:
    return node.label.split()[0] if node.kind in {"object", "subpatch"} else _NATIVE_NAMES.get(node.kind, node.kind)


def _fixed_ports(node: NodeSpec) -> tuple[int, int] | None:
    if node.kind == "comment":
        return 0, 0
    if node.kind in _NATIVE_NAMES:
        return 1, 1
    if node.kind == "object":
        name, *args = node.label.split()
        if name == "dac~":
            return len(args) or 2, 0
        return _FIXED_PORTS.get(name)
    return None


def _describe(node: NodeSpec) -> str:
    return f"{node.id!r} [{node.display_label}]"


def _inlet_hint(target: NodeSpec, edge: ConnectionSpec, source: NodeSpec) -> str:
    if _name(target) == "*~":
        if is_signal_connection(source, edge):
            return "Use inlet 0 for the audio input, or inlet 1 for an audio-rate gain envelope."
        return "Use inlet 1 for gain. If volume and Play both affect gain, put two *~ boxes in series."
    return ""


def preflight_port_error(spec: PatchSpec) -> str | None:
    """Catch wrong port numbers for fixed signatures before rendering or running Pd."""
    for canvas in CanvasGraph(spec).walk():
        nodes = {node.id: node for node in canvas.spec.nodes}
        for index, edge in enumerate(canvas.spec.connections):
            source, target = nodes[edge.source], nodes[edge.target]
            source_ports, target_ports = _fixed_ports(source), _fixed_ports(target)
            field = canvas.cord(index)
            if source_ports is not None and edge.outlet >= source_ports[1]:
                return (f"Invalid cord at {field}.outlet. {_describe(source)} has {source_ports[1]} "
                        f"outlet(s), so outlet {edge.outlet} does not exist. Port indices are zero-based.")
            if target_ports is not None and edge.inlet >= target_ports[0]:
                hint = _inlet_hint(target, edge, source)
                detail = (f"Invalid cord at {field}.inlet. {_describe(source)} outlet {edge.outlet} → "
                          f"{_describe(target)} inlet {edge.inlet}. The destination has "
                          f"{target_ports[0]} inlet(s). Port indices are zero-based.")
                return f"{detail} {hint}".rstrip()
    return None


def _runtime_cords(root: CanvasGraph, diagnostic: str) -> Iterator[str]:
    for match in _PD_CORD_ERROR.finditer(diagnostic):
        name, source_idx, outlet, target_idx, inlet, source_name, target_name = match.groups()
        source_index, target_index = int(source_idx), int(target_idx)
        matches = []
        fallback = []
        for canvas in root.walk():
            if canvas.name is not None and name != canvas.name:
                continue
            if canvas.name is None and not name.endswith(".pd"):
                continue
            nodes = canvas.spec.nodes
            if max(source_index, target_index) >= len(nodes):
                continue
            source, target = nodes[source_index], nodes[target_index]
            for index, edge in enumerate(canvas.spec.connections):
                if (edge.source, edge.outlet, edge.target, edge.inlet) != (
                    source.id, int(outlet), target.id, int(inlet),
                ):
                    continue
                detail = (f"Check {canvas.cord(index)}: {_describe(source)} outlet {outlet} → "
                          f"{_describe(target)} inlet {inlet} (zero-based). "
                          f"{_inlet_hint(target, edge, source)}").rstrip()
                # Pd reports internal class names, for example float for [f].
                group = matches if (_name(source), _name(target)) == (source_name, target_name) else fallback
                group.append(detail)
        yield from matches or fallback


@dataclass(frozen=True)
class Wiring:
    source: tuple[str, ...]
    inlet: int
    field: str
    signal: bool


def _wiring(root: CanvasGraph) -> tuple[dict[tuple[str, ...], NodeSpec], dict[tuple[str, ...], list[Wiring]]]:
    """Connect parent ports to the corresponding inlet/outlet objects inside each canvas."""
    boxes: dict[tuple[str, ...], NodeSpec] = {}
    incoming: dict[tuple[str, ...], list[Wiring]] = defaultdict(list)
    for canvas in root.walk():
        nodes = {node.id: node for node in canvas.spec.nodes}
        boxes.update({canvas.node_key(node): node for node in canvas.spec.nodes})
        for index, edge in enumerate(canvas.spec.connections):
            source, target = nodes[edge.source], nodes[edge.target]
            source_key, target_key = canvas.node_key(source), canvas.node_key(target)
            if source.patch is not None:
                source_key += (source.patch.ports("outlet")[edge.outlet].id,)
            if target.patch is not None:
                target_key += (target.patch.ports("inlet")[edge.inlet].id,)
            incoming[target_key].append(
                Wiring(source_key, edge.inlet, canvas.cord(index), is_signal_connection(source, edge))
            )
    return boxes, incoming


def _path(key: tuple[str, ...], boxes: dict[tuple[str, ...], NodeSpec]) -> str:
    return "/".join(key) + f" [{boxes[key].display_label}]"


def _ancestors(
    outputs: list[tuple[str, ...]], incoming: dict[tuple[str, ...], list[Wiring]],
) -> set[tuple[str, ...]]:
    remaining = list(outputs)
    visited = set()
    while remaining:
        key = remaining.pop()
        if key not in visited:
            visited.add(key)
            remaining.extend(edge.source for edge in incoming.get(key, []))
    return visited


def _silence_hints(
    boxes: dict[tuple[str, ...], NodeSpec], incoming: dict[tuple[str, ...], list[Wiring]],
    outputs: list[tuple[str, ...]],
) -> Iterator[str]:
    for key in sorted(_ancestors(outputs, incoming)):
        node = boxes[key]
        name = _name(node)
        wires = incoming.get(key, [])
        ports = {wire.inlet for wire in wires}
        arguments = node.label.split()[1:]
        if name == "*~" and (ports == {1} or (ports == {0} and (not arguments or arguments[0] in {"0", "0.0"}))):
            missing = 0 if ports == {1} else 1
            detail = "Connect an audio source to inlet 0." if missing == 0 else "Feed a nonzero gain into inlet 1, or give the box an initial gain such as *~ 0.25."
            yield f"{_path(key, boxes)} has a zero input at inlet {missing}. {detail}"
        elif name in {"vline~", "line~"} and not wires:
            yield f"{_path(key, boxes)} has no trigger or ramp input. Connect the control or envelope message to inlet 0."
        elif name == "*" and ports == {0, 1}:
            cold = next(wire for wire in wires if wire.inlet == 1)
            hot = next(wire for wire in wires if wire.inlet == 0)
            yield (
                f"At {_path(key, boxes)}, {cold.field} feeds cold inlet 1. It stores the value silently. "
                f"{hot.field} feeds hot inlet 0 and must fire after the update. "
                "When controlling both volume and Play, use two *~ stages in series so either control can change the sound."
            )


def _clipping_hint(
    root: CanvasGraph, boxes: dict[tuple[str, ...], NodeSpec],
    incoming: dict[tuple[str, ...], list[Wiring]],
    outputs: list[tuple[str, ...]], channels: set[int],
) -> str:
    feeds = [
        (output, wire)
        for output in outputs
        for wire in incoming.get(output, [])
        if wire.signal and (not channels or min(wire.inlet, 1) in channels)
    ]
    for output, wire in feeds:
        if sum(
            other.signal and min(other.inlet, 1) == min(wire.inlet, 1)
            for destination, other in feeds if destination == output
        ) > 1:
            return (
                f"Several signals feed the same channel at {_path(output, boxes)}. "
                "Sum them before dac~ and add a fixed *~ 0.25 after the mix."
            )
    if feeds:
        output, wire = feeds[0]
        source = wire.source
        seen = set()
        while source not in seen and boxes[source].port_name == "outlet~" and len(incoming.get(source, [])) == 1:
            seen.add(source)
            source = incoming[source][0].source
        node = boxes[source]
        if _name(node) == "*~" and not any(edge.inlet == 1 for edge in incoming.get(source, [])):
            hint = f"Reduce the fixed gain of {_path(source, boxes)} before {_path(output, boxes)}."
            try:
                gain = float(node.label.split()[1])
            except (ValueError, IndexError):
                return hint
            if isfinite(gain) and gain:
                for canvas in root.walk():
                    if canvas.ids == source[:-1]:
                        index = next(i for i, item in enumerate(canvas.spec.nodes) if item.id == source[-1])
                        return f"{hint} Try setting {canvas.field}.nodes[{index}].label to '*~ {gain / 2:g}'."
            return hint
        return (
            f"At {wire.field}, attenuate {_path(source, boxes)} before it reaches {_path(output, boxes)}. "
            "Add a fixed *~ 0.25 after the mix so a Play or volume control cannot overwrite the attenuation."
        )
    return "Add fixed attenuation after the mix, before dac~."


def repair_feedback(spec: PatchSpec, error: str) -> str:
    """Preserve the runtime result and append up to three actionable locations."""
    root = CanvasGraph(spec)
    hints = list(dict.fromkeys(_runtime_cords(root, error)))
    if "produced silent audio" in error or "clipped during audio" in error:
        boxes, incoming = _wiring(root)
        outputs = [key for key, node in boxes.items() if _name(node) == "dac~" and incoming.get(key)]
        if "produced silent audio" in error:
            hints = list(_silence_hints(boxes, incoming, outputs))
            if not hints:
                targets = ", ".join(_path(key, boxes) for key in outputs[:3]) or "dac~"
                hints = [f"Trace backward from {targets}. Check that the start trigger opens the envelope or gain before it sends a signal."]
        else:
            channel_text = re.search(r"channels ([0-9, ]+)\)", error)
            channels = {int(number) - 1 for number in channel_text[1].split(",")} if channel_text else set()
            hints = [_clipping_hint(root, boxes, incoming, outputs, channels)]
    if hints:
        return error + "\nRepair targets:\n" + "\n".join(f"- {hint}" for hint in hints[:3])
    return error
