"""Validated input models for Pure Data diagrams."""

from __future__ import annotations

import math
import re
from typing import Literal

from pydantic import BaseModel, Field, model_validator


NodeKind = Literal["object", "message", "toggle", "bang", "number", "slider", "comment", "subpatch"]
PORT_NAMES = {"inlet", "inlet~", "outlet", "outlet~"}

# Objects available in Pure Data Vanilla.  GUI atoms such as tgl/bng are
# intentionally absent: callers must use the corresponding structured node
# kind so the SVG and generated .pd patch agree.
VANILLA_OBJECTS = frozenset(
    """
    + - * / % == != > < >= <= & | && || << >> +~ -~ *~ /~
    abs adc~ atan atan2 bang b bag bendin bendout biquad~ block~ bp~ catch~ change
    clip clip~ clone cos cos~ cpole~ cputime ctlin ctlout czero_rev~ czero~
    dac~ dbtorms dbtorms~ declare delay del delread4~ delread~ delwrite~ div
    env~ exp exp~ expr expr~ f fexpr~ file float ftom ftom~ fudiformat
    fudiparse hip~ i inlet inlet~ int line line~ list loadbang log log~ lop~
    makefilename makenote max max~ metro midiout midiin min min~ mod moses
    mtof mtof~ netreceive netsend noise~ notein noteout openpanel oscformat
    oscparse osc~ outlet outlet~ pack pd pgmin pgmout phasor~ pipe poly
    polytouchin polytouchout pow pow~ print r r~ random realtime receive
    receive~ rev3~ route rpole~ rmstodb rmstodb~ rzero_rev~ rzero~ s s~ samphold~
    samplerate~ savepanel sel select send send~ sig~ sin snapshot~ soundfiler
    spigot sqrt sqrt~ stripnote swap switch~ symbol t tabread tabread4
    tabread4~ tabread~ table tabwrite tabwrite~ tan text threshold~ throw~
    timer touchin touchout trigger until unpack v value vcf~ vd~ vline~ wrap
    wrap~
    """.split()
)

VANILLA_REPLACEMENTS = {
    "counter": "Build the counter with [f], [+ 1], and [mod N].",
    "cycle~": "Use [osc~] for a sine oscillator.",
}

NUMERIC_ATOM = re.compile(r"(?:[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|\$\d+)")
NUMERIC_ARGUMENT_OBJECTS = frozenset(
    {
        "+", "-", "*", "/", "%", "==", "!=", ">", "<", ">=", "<=",
        "+~", "-~", "*~", "/~", "abs", "abs~", "clip", "clip~", "cos",
        "cos~", "dac~", "adc~", "delay", "del", "div", "exp", "exp~", "f",
        "float", "hip~", "i", "int", "line", "line~", "log", "log~", "lop~",
        "max", "max~", "metro", "min", "min~", "mod", "noise~", "osc~",
        "phasor~", "pow", "pow~", "random", "sig~", "sin", "sqrt", "sqrt~",
        "vline~", "wrap", "wrap~",
    }
)


def _numeric_ramp_segments(label: str) -> list[tuple[float, float, float]] | None:
    """Parse target/duration/delay segments, or return None for symbolic messages."""
    segments: list[tuple[float, float, float]] = []
    for raw_segment in label.split(","):
        atoms = raw_segment.split()
        if not 1 <= len(atoms) <= 3:
            return None
        try:
            numbers = [float(atom) for atom in atoms]
        except ValueError:
            return None
        target = numbers[0]
        duration = numbers[1] if len(numbers) >= 2 else 0.0
        delay = numbers[2] if len(numbers) == 3 else 0.0
        segments.append((target, duration, delay))
    return segments


def validate_pd_object_label(label: str) -> None:
    """Reject object boxes that Pure Data Vanilla cannot create."""
    if any(character in label for character in "[];,"):
        raise ValueError("Pd object labels cannot contain brackets, semicolons, or commas")
    atoms = label.split()
    if not atoms:
        raise ValueError("Pd object label cannot be empty")
    name, arguments = atoms[0], atoms[1:]
    if name == "hsl":
        raise ValueError("Use kind='slider' with minimum, maximum, and value for a horizontal slider")
    if name not in VANILLA_OBJECTS:
        hint = VANILLA_REPLACEMENTS.get(name.rsplit("/", 1)[-1], "")
        raise ValueError(f"Unsupported Pure Data Vanilla object: {name!r}. {hint}".rstrip())
    if name in NUMERIC_ARGUMENT_OBJECTS:
        invalid = [argument for argument in arguments if not NUMERIC_ATOM.fullmatch(argument)]
        if invalid:
            raise ValueError(
                f"{name!r} expects numeric creation arguments; invalid: {', '.join(invalid)}"
            )
    if name in {"send", "s", "receive", "r", "send~", "s~", "receive~", "r~"}:
        if len(arguments) != 1:
            raise ValueError(f"{name!r} requires exactly one send/receive name")
    if name in {"trigger", "t"}:
        allowed = {"b", "f", "s", "l", "a", "p"}
        if not arguments or any(argument not in allowed for argument in arguments):
            raise ValueError("trigger/t arguments must be b, f, s, l, a, or p")


class NodeSpec(BaseModel):
    """One visible item on a Pure Data patch canvas."""

    id: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_-]*$")
    kind: NodeKind
    label: str = Field(min_length=1, max_length=120)
    value: float | None = Field(
        default=None,
        allow_inf_nan=False,
        description="Initial value for a number box or slider",
    )
    minimum: float | None = Field(default=None, allow_inf_nan=False, description="Slider minimum")
    maximum: float | None = Field(default=None, allow_inf_nan=False, description="Slider maximum")
    x: int | None = Field(default=None, ge=0, le=5000)
    y: int | None = Field(default=None, ge=0, le=5000)
    note: str | None = Field(default=None, max_length=160)
    patch: PatchSpec | None = Field(default=None, description="Child graph for kind='subpatch'")

    @property
    def display_label(self) -> str:
        return f"pd {self.label}" if self.kind == "subpatch" else self.label

    @property
    def port_name(self) -> str | None:
        if self.kind == "object":
            name = self.label.split()[0]
            if name in PORT_NAMES:
                return name
        return None

    @model_validator(mode="after")
    def validate_pd_syntax(self) -> "NodeSpec":
        if any(ord(character) < 32 and character not in "\t" for character in self.label):
            raise ValueError("Pd labels cannot contain control characters")
        if self.kind == "subpatch":
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]*", self.label):
                raise ValueError("A subpatch label must be a single name, such as drum-voice")
            if self.patch is None:
                raise ValueError("A subpatch needs a child graph in its patch field")
        elif self.patch is not None:
            raise ValueError("patch is only valid for kind='subpatch'")
        if self.kind == "object":
            label = self.label.strip()
            if label.startswith("[") and label.endswith("]"):
                label = label[1:-1].strip()
            self.label = label
            validate_pd_object_label(self.label)
        if self.kind == "message":
            depth = 0
            for character in self.label:
                if character == "(":
                    depth += 1
                elif character == ")":
                    depth -= 1
                    if depth < 0:
                        break
            if depth != 0:
                raise ValueError(
                    "Pd message has unbalanced parentheses; vline~/line~ ramps use "
                    "comma-separated atoms such as '1 1, 0 240 1'"
                )
        if self.value is not None and self.kind not in {"number", "slider"}:
            raise ValueError("value is only valid for kind='number' or kind='slider'")
        if self.kind == "slider":
            if self.minimum is None or self.maximum is None or self.minimum >= self.maximum:
                raise ValueError("A slider needs minimum < maximum")
            if self.value is None or not self.minimum <= self.value <= self.maximum:
                raise ValueError("A slider needs an initial value within its range")
        elif self.minimum is not None or self.maximum is not None:
            raise ValueError("minimum and maximum are only valid for kind='slider'")
        if self.kind == "number" and self.value is None:
            try:
                value = float(self.label)
                if math.isfinite(value):
                    self.value = value
            except ValueError:
                pass
        return self


class ConnectionSpec(BaseModel):
    """A Pd patch cord between an outlet and an inlet."""

    source: str
    target: str
    outlet: int = Field(default=0, ge=0, le=15)
    inlet: int = Field(default=0, ge=0, le=15)
    signal: bool | None = None


def is_signal_connection(source: NodeSpec, edge: ConnectionSpec) -> bool:
    """Infer signal cords for the common objects with audio-rate outlets."""
    if source.patch is not None:
        return source.patch.ports("outlet")[edge.outlet].port_name == "outlet~"
    if source.kind != "object":
        return False
    name = source.label.split()[0]
    if name in {"env~", "snapshot~", "threshold~", "samplerate~"}:
        return False
    return name.endswith("~") or edge.signal is True


class PatchSpec(BaseModel):
    """A complete diagram description."""

    title: str = Field(default="Pure Data patch", min_length=1, max_length=100)
    subtitle: str | None = Field(default=None, max_length=180)
    nodes: list[NodeSpec] = Field(min_length=1)
    connections: list[ConnectionSpec] = Field(default_factory=list)
    verbose_comments: bool = Field(default=False, description="Explain each box with one numbered note")

    def ports(self, direction: Literal["inlet", "outlet"]) -> list[NodeSpec]:
        return [node for node in self.nodes if node.port_name in {direction, f"{direction}~"}]

    @model_validator(mode="after")
    def validate_graph(self) -> "PatchSpec":
        ids = [node.id for node in self.nodes]
        if len(ids) != len(set(ids)):
            raise ValueError("Every node id must be unique")
        known = set(ids)
        by_id = {node.id: node for node in self.nodes}
        inputs = {node.id: node.patch.ports("inlet") for node in self.nodes if node.patch is not None}
        outputs = {node.id: node.patch.ports("outlet") for node in self.nodes if node.patch is not None}
        incoming: dict[str, list[ConnectionSpec]] = {node_id: [] for node_id in known}
        for connection in self.connections:
            if connection.source not in known:
                raise ValueError(f"Unknown connection source: {connection.source}")
            if connection.target not in known:
                raise ValueError(f"Unknown connection target: {connection.target}")
            incoming[connection.target].append(connection)
            target = by_id[connection.target]
            source = by_id[connection.source]
            if source.id in outputs and connection.outlet >= len(outputs[source.id]):
                raise ValueError(f"Subpatch {source.id!r} has no outlet {connection.outlet}")
            if target.id in inputs and connection.inlet >= len(inputs[target.id]):
                raise ValueError(f"Subpatch {target.id!r} has no inlet {connection.inlet}")
            signal = is_signal_connection(source, connection)
            if signal and target.id in inputs and inputs[target.id][connection.inlet].port_name == "inlet":
                raise ValueError(f"Subpatch {target.id!r} inlet {connection.inlet} requires control messages")
            if (
                signal
                and target.kind == "object"
                and target.label.split()[0] in {"osc~", "phasor~"}
                and connection.inlet != 0
            ):
                raise ValueError(
                    f"{target.label.split()[0]} accepts an audio-rate frequency signal only at inlet 0; "
                    "its other inlet is for phase reset"
                )
            if target.kind == "object" and signal:
                name = target.label.split()[0]
                if name in {"bp~", "hip~", "lop~"} and connection.inlet != 0:
                    raise ValueError(
                        f"{source.id!r} sends audio to {target.id!r} ({name}) inlet "
                        f"{connection.inlet}, which takes control floats. Use vcf~ inlet 1 "
                        "for audio-rate filter frequency and a float on its inlet 2 for Q."
                    )
                if name == "vcf~" and connection.inlet == 2:
                    raise ValueError(f"vcf~ inlet 2 on {target.id!r} takes float Q values")
                if name == "sig~":
                    raise ValueError(
                        f"{target.id!r} (sig~) converts control floats to a signal. "
                        f"{source.id!r} already produces a signal, so connect it directly."
                    )
            if (
                source.kind == "message"
                and target.kind == "object"
                and target.label.split()[0] in {"line~", "vline~"}
                and connection.inlet != 0
            ):
                raise ValueError(
                    f"{target.label.split()[0]} ramp messages must connect to inlet 0; "
                    "the other inlet accepts only a float control parameter"
                )
            if (
                source.kind == "message"
                and target.kind == "object"
                and target.label.split()[0] == "line~"
                and any(len(segment.split()) == 3 for segment in source.label.split(","))
            ):
                raise ValueError(
                    f"{target.id!r} (line~) takes target and duration only. "
                    f"Use vline~ for the target/duration/delay message on {source.id!r}."
                )
            if (
                source.kind == "message"
                and target.kind == "object"
                and target.label.split()[0] in {"line~", "vline~"}
                and "," not in source.label
                and len(source.label.split()) > 3
            ):
                raise ValueError(
                    f"{target.label.split()[0]} multi-stage ramps require comma-separated segments; "
                    "for example '220 0, 40 160' or '1 5, 0 250 5'"
                )
            if (
                source.kind == "message"
                and target.kind == "object"
                and target.label.split()[0] in {"line~", "vline~"}
            ):
                segments = _numeric_ramp_segments(source.label)
                if segments and len(segments) > 1:
                    scheduled_end = 0.0
                    for _value, duration, delay in segments:
                        if duration < 0 or delay < 0:
                            raise ValueError("line~/vline~ durations and delays cannot be negative")
                        if delay < scheduled_end:
                            raise ValueError(
                                f"{target.label.split()[0]} ramp segments overlap: {source.label!r}. "
                                "Delay each later segment until the prior ramp ends; for an attack/decay "
                                "use '1 4, 0 240 4'."
                            )
                        scheduled_end = max(scheduled_end, delay + duration)

        for node in self.nodes:
            if node.kind != "object":
                continue
            object_name, *arguments = node.label.split()
            if object_name == "metro" and not any(
                connection.inlet == 0 for connection in incoming[node.id]
            ):
                raise ValueError(
                    f"metro node {node.id!r} has no connection to inlet 0, so it can never start. "
                    "Connect a toggle/start message to metro inlet 0; tempo values belong on inlet 1."
                )
            if object_name in {"osc~", "phasor~"}:
                for connection in incoming[node.id]:
                    if connection.inlet != 0 or not is_signal_connection(by_id[connection.source], connection):
                        continue
                    source = by_id[connection.source]
                    if source.kind != "object" or source.label.split()[0] not in {"line~", "vline~"}:
                        continue
                    envelope_inputs = [by_id[edge.source] for edge in incoming[source.id]]
                    hints = " ".join(
                        filter(
                            None,
                            [source.id, source.note]
                            + [item.id for item in envelope_inputs]
                            + [item.note for item in envelope_inputs],
                        )
                    ).lower()
                    if re.search(r"\b(depth|index|deviation)\b", hints):
                        raise ValueError(
                            f"Envelope {source.id!r} is identified as FM depth/index but feeds "
                            f"{object_name} frequency inlet 0. Route depth through the right inlet "
                            "of a *~ multiplier in the modulation path instead."
                        )
            if object_name == "vcf~":
                frequency_modulated = any(
                    edge.inlet == 1 and is_signal_connection(by_id[edge.source], edge)
                    for edge in incoming[node.id]
                )
                q_connected = any(edge.inlet == 2 for edge in incoming[node.id])
                q = arguments[0] if arguments else "0"
                known_float = NUMERIC_ATOM.fullmatch(q) and not q.startswith("$")
                if frequency_modulated and not q_connected and known_float and float(q) <= 0:
                    raise ValueError(
                        f"{node.id!r} (vcf~) has audio-rate frequency modulation but zero Q. "
                        "At zero Q the bandpass output bypasses filtering. Give vcf~ a positive "
                        "initial Q (for example 'vcf~ 4') or feed a float value to inlet 2."
                    )
        return self

