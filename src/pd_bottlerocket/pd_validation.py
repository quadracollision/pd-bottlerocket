"""Validate generated patches with an installed Pure Data executable."""

from __future__ import annotations

import os
from array import array
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import wave

from .models import PatchSpec, is_signal_connection


ERROR_PATTERNS = (
    re.compile(r"couldn['’]t create", re.IGNORECASE),
    re.compile(r"connection failed", re.IGNORECASE),
    re.compile(r"^error:", re.IGNORECASE | re.MULTILINE),
)
PD_GRAPHICAL_RECORDS = {"obj", "msg", "text", "floatatom", "symbolatom", "listbox", "array", "scalar"}


@dataclass
class ProbeCanvas:
    """Object indexes and audio taps used by the temporary Pd probe."""

    dac_inputs: list[tuple[int, int, int]] = field(default_factory=list)
    toggles: list[int] = field(default_factory=list)
    bangs: list[int] = field(default_factory=list)
    metro_intervals: list[float] = field(default_factory=list)
    children: list["ProbeCanvas"] = field(default_factory=list)

    def intervals(self) -> Iterator[float]:
        yield from self.metro_intervals
        for child in self.children:
            yield from child.intervals()


def find_pd_binary() -> Path | None:
    """Find the configured or locally installed Pure Data executable."""
    configured = os.environ.get("PD_DIAGRAM_PD_BINARY")
    if configured:
        path = Path(configured).expanduser()
        return path if path.is_file() else None
    on_path = shutil.which("pd")
    if on_path:
        return Path(on_path)
    candidates = [
        Path("/Applications/Pd.app/Contents/Resources/bin/pd"),
        Path("/Applications/Pd.app/Contents/MacOS/Pd"),
        *sorted(
            Path("/Applications").glob("Pd-*.app/Contents/Resources/bin/pd"),
            reverse=True,
        ),
        *sorted(
            Path("/Applications").glob("Pd-*.app/Contents/MacOS/Pd"),
            reverse=True,
        ),
    ]
    return next((path for path in candidates if path.is_file()), None)


def _canvas_sections(lines: list[str]) -> tuple[int, int, list[tuple[int, int]]]:
    """Find the current canvas's connections, object count and child spans."""
    depth = 0
    count = 0
    children = []
    child_start = 0
    for index, line in enumerate(lines[1:], start=1):
        if line.startswith("#N canvas "):
            if depth == 0:
                child_start = index
            depth += 1
        elif line.startswith("#X restore "):
            depth -= 1
            if depth == 0:
                children.append((child_start, index))
                count += 1
        elif depth == 0 and line.startswith("#X "):
            if line.startswith("#X connect "):
                return index, count, children
            if line.split(maxsplit=2)[1] in PD_GRAPHICAL_RECORDS:
                count += 1
    return len(lines), count, children


def _with_quit_harness(patch_text: str) -> str:
    """Add a temporary loadbang that exits Pd after it parses the whole patch."""
    lines = patch_text.splitlines()
    first_connection, object_count, _ = _canvas_sections(lines)
    harness = [
        "#X obj 10 10 loadbang;",
        "#X msg 10 40 \\; pd quit;",
    ]
    connection = f"#X connect {object_count} 0 {object_count + 1} 0;"
    combined = lines[:first_connection] + harness + lines[first_connection:] + [connection]
    return "\n".join(combined) + "\n"


def validate_pd_with_runtime(
    patch_text: str, timeout_seconds: float = 8.0, *, source_path: Path | None = None,
) -> dict[str, str]:
    """Load a temporary patch in Pd and raise if Pd reports creation/wiring errors."""
    binary = find_pd_binary()
    if binary is None:
        raise RuntimeError(
            "Pure Data executable not found; set PD_DIAGRAM_PD_BINARY before creating a .pd patch"
        )
    validation_text = _with_quit_harness(patch_text)
    temporary_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", suffix=".pd", prefix="pd-diagram-validation-", encoding="utf-8", delete=False
        ) as temporary:
            temporary.write(validation_text)
            temporary_path = Path(temporary.name)
        search_path = ["-path", str(source_path.parent)] if source_path else []
        try:
            completed = subprocess.run(
                [str(binary), "-nogui", "-noaudio", "-stderr", *search_path, "-open", str(temporary_path)],
                capture_output=True,
                text=True,
                timeout=timeout_seconds,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise ValueError(f"Pure Data validation timed out after {timeout_seconds:g} seconds") from exc
        diagnostics = "\n".join(part.strip() for part in (completed.stdout, completed.stderr) if part.strip())
        failures = [pattern.pattern for pattern in ERROR_PATTERNS if pattern.search(diagnostics)]
        if completed.returncode not in {0, -2, 130} or failures:
            detail = diagnostics or f"Pure Data exited with status {completed.returncode}"
            raise ValueError(f"Pure Data rejected the generated patch:\n{detail}")
        return {"validator": str(binary), "diagnostics": diagnostics, "status": "accepted"}
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)


def _dac_inputs(spec: PatchSpec) -> list[tuple[int, int, int]]:
    by_id = {node.id: index for index, node in enumerate(spec.nodes)}
    dac_ids = {
        node.id
        for node in spec.nodes
        if node.kind == "object" and node.label.split()[0] == "dac~"
    }
    return [
        (by_id[edge.source], edge.outlet, min(edge.inlet, 1))
        for edge in spec.connections
        if edge.target in dac_ids and is_signal_connection(spec.nodes[by_id[edge.source]], edge)
    ]


def metro_interval(label: str) -> float | None:
    atoms = label.split()
    if len(atoms) > 1 and atoms[0] == "metro":
        try:
            return float(atoms[1])
        except ValueError:
            pass
    return None


def _probe_canvas(spec: PatchSpec) -> ProbeCanvas:
    return ProbeCanvas(
        dac_inputs=_dac_inputs(spec),
        toggles=[i for i, node in enumerate(spec.nodes) if node.kind == "toggle"],
        bangs=[i for i, node in enumerate(spec.nodes) if node.kind == "bang"],
        metro_intervals=[value for node in spec.nodes if node.kind == "object"
                         and (value := metro_interval(node.label)) is not None],
        children=[_probe_canvas(node.patch) for node in spec.nodes if node.patch is not None],
    )


def _probe_children(
    lines: list[str], canvas: ProbeCanvas, prefix: str, *, capture: bool = False,
) -> tuple[list[str], bool, int, bool]:
    """Instrument child canvases through temporary audio and start/stop buses."""
    first_connection, next_index, spans = _canvas_sections(lines)
    objects, connections = [], []
    has_audio = False
    toggle_count = 0
    has_controls = False
    for (start, end), child in reversed(list(zip(spans, canvas.children, strict=True))):
        wrapped, child_audio, child_toggles, child_controls = _probe_children(
            lines[start:end], child, prefix, capture=True,
        )
        first_connection += len(wrapped) - (end - start)
        lines[start:end] = wrapped
        has_audio |= child_audio
        toggle_count += child_toggles
        has_controls |= child_controls
    if capture:
        inputs = canvas.dac_inputs
        has_audio |= bool(inputs)
        for channel in sorted({channel for _, _, channel in inputs}):
            tap = next_index + len(objects)
            objects.append(f"#X obj 20 20 throw~ {prefix}-{channel};")
            connections.extend(
                f"#X connect {source} {outlet} {tap} 0;"
                for source, outlet, input_channel in inputs if input_channel == channel
            )
        toggles, bangs = canvas.toggles, canvas.bangs
        toggle_count += len(toggles)
        has_controls |= bool(toggles or bangs)
        if toggles or bangs:
            receiver = next_index + len(objects)
            objects.append(f"#X obj 20 55 r {prefix}-run;")
            connections.extend(f"#X connect {receiver} 0 {index} 0;" for index in toggles)
            if bangs:
                objects.append("#X obj 20 90 sel 1;")
                connections.append(f"#X connect {receiver} 0 {receiver + 1} 0;")
                connections.extend(f"#X connect {receiver + 1} 0 {index} 0;" for index in bangs)
    return (
        lines[:first_connection] + objects + lines[first_connection:] + connections,
        has_audio, toggle_count, has_controls,
    )


def _audio_probe_patch(
    patch_text: str, spec: PatchSpec | ProbeCanvas, wav_path: Path, duration_ms: int,
    *, stop_after_ms: int | None = None,
) -> str:
    """Add a temporary writesf~ harness fed from the patch's dac~ inputs."""
    canvas = _probe_canvas(spec) if isinstance(spec, PatchSpec) else spec
    prefix = f"pd-qwen4-{wav_path.parent.name}"
    lines, child_audio, child_toggles, child_controls = _probe_children(
        patch_text.splitlines(), canvas, prefix,
    )
    first_connection, next_index, _ = _canvas_sections(lines)
    dac_inputs = canvas.dac_inputs
    if not dac_inputs and not child_audio:
        raise ValueError("Audio validation requires an audio-rate signal connected to dac~")
    writesf_index = next_index
    loadbang_index = next_index + 1
    open_index = next_index + 2
    dsp_index = next_index + 3
    stop_delay_index = next_index + 4
    stop_index = next_index + 5
    quit_delay_index = next_index + 6
    quit_index = next_index + 7
    harness = [
        "#X obj 20 20 writesf~ 2;",
        "#X obj 220 20 loadbang;",
        f"#X msg 220 55 open {wav_path} \\, start;",
        "#X msg 220 90 \\; pd dsp 1;",
        f"#X obj 220 125 del {duration_ms};",
        "#X msg 220 160 stop;",
        f"#X obj 360 125 del {duration_ms + 100};",
        "#X msg 360 160 \\; pd quit;",
    ]
    harness_connections = [
        f"#X connect {loadbang_index} 0 {open_index} 0;",
        f"#X connect {open_index} 0 {writesf_index} 0;",
        f"#X connect {loadbang_index} 0 {dsp_index} 0;",
        f"#X connect {loadbang_index} 0 {stop_delay_index} 0;",
        f"#X connect {stop_delay_index} 0 {stop_index} 0;",
        f"#X connect {stop_index} 0 {writesf_index} 0;",
        f"#X connect {loadbang_index} 0 {quit_delay_index} 0;",
        f"#X connect {quit_delay_index} 0 {quit_index} 0;",
    ]
    for source, outlet, channel in dac_inputs:
        harness_connections.append(
            f"#X connect {source} {outlet} {writesf_index} {channel};"
        )
    if child_audio:
        for channel in range(2):
            tap = next_index + len(harness)
            harness.append(f"#X obj 20 55 catch~ {prefix}-{channel};")
            harness_connections.append(f"#X connect {tap} 0 {writesf_index} {channel};")

    toggles = list(canvas.toggles)
    if stop_after_ms is not None and len(toggles) + child_toggles != 1:
        raise ValueError("stop_after_ms requires exactly one toggle to operate")
    if child_controls:
        toggles.append(next_index + len(harness))
        harness.append(f"#X obj 500 20 s {prefix}-run;")
    if toggles:
        toggle_message_index = next_index + len(harness)
        harness.append("#X msg 500 55 1;")
        harness_connections.append(
            f"#X connect {loadbang_index} 0 {toggle_message_index} 0;"
        )
        harness_connections.extend(
            f"#X connect {toggle_message_index} 0 {index} 0;" for index in toggles
        )
    if stop_after_ms is not None:
        delay_index = next_index + len(harness)
        harness.extend([f"#X obj 500 90 del {stop_after_ms};", "#X msg 500 125 0;"])
        harness_connections.extend([
            f"#X connect {loadbang_index} 0 {delay_index} 0;",
            f"#X connect {delay_index} 0 {delay_index + 1} 0;",
        ])
        harness_connections.extend(
            f"#X connect {delay_index + 1} 0 {index} 0;" for index in toggles
        )
    harness_connections.extend(
        f"#X connect {loadbang_index} 0 {index} 0;"
        for index in canvas.bangs
    )
    return "\n".join(lines[:first_connection] + harness + lines[first_connection:] + harness_connections) + "\n"


def _probe_duration_ms(canvas: ProbeCanvas) -> int:
    slowest = max(canvas.intervals(), default=500.0)
    return int(max(1500, min(5000, slowest * 2 + 500)))


def validate_audio_output_with_runtime(
    patch_text: str,
    spec: PatchSpec | ProbeCanvas,
    timeout_seconds: float = 10.0,
    *,
    quiet_after_ms: int | None = None,
    stop_after_ms: int | None = None,
    source_path: Path | None = None,
) -> dict[str, str | int | float]:
    """Render dac~ inputs offline and reject missing, silent, or clipped audio."""
    binary = find_pd_binary()
    if binary is None:
        raise RuntimeError(
            "Pure Data executable not found; set PD_DIAGRAM_PD_BINARY before audio validation"
        )
    canvas = _probe_canvas(spec) if isinstance(spec, PatchSpec) else spec
    duration_ms = _probe_duration_ms(canvas)
    if quiet_after_ms is not None:
        if not 50 <= quiet_after_ms <= 4500:
            raise ValueError("quiet_after_ms must be between 50 and 4500")
        duration_ms = max(duration_ms, quiet_after_ms + 500)
    if stop_after_ms is not None and (
        quiet_after_ms is None or not 50 <= stop_after_ms < quiet_after_ms
    ):
        raise ValueError("stop_after_ms requires a later quiet_after_ms")
    with tempfile.TemporaryDirectory(prefix="pd-diagram-audio-") as temporary_dir:
        temp_dir = Path(temporary_dir)
        wav_path = temp_dir / "probe.wav"
        patch_path = temp_dir / "probe.pd"
        patch_path.write_text(
            _audio_probe_patch(patch_text, canvas, wav_path, duration_ms, stop_after_ms=stop_after_ms),
            encoding="utf-8",
        )
        search_path = ["-path", str(source_path.parent)] if source_path else []
        try:
            completed = subprocess.run(
                [str(binary), "-nogui", "-noaudio", "-stderr", *search_path, "-open", str(patch_path)],
                capture_output=True,
                text=True,
                timeout=timeout_seconds,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise ValueError(
                f"Pure Data audio validation timed out after {timeout_seconds:g} seconds"
            ) from exc
        diagnostics = "\n".join(
            part.strip() for part in (completed.stdout, completed.stderr) if part.strip()
        )
        failures = [pattern.pattern for pattern in ERROR_PATTERNS if pattern.search(diagnostics)]
        if completed.returncode not in {0, -2, 130} or failures:
            detail = diagnostics or f"Pure Data exited with status {completed.returncode}"
            raise ValueError(f"Pure Data rejected the audio probe:\n{detail}")
        if not wav_path.is_file():
            raise ValueError("Pure Data audio probe produced no WAV file")
        with wave.open(str(wav_path), "rb") as audio:
            channels = audio.getnchannels()
            sample_rate = audio.getframerate()
            frames = audio.getnframes()
            sample_width = audio.getsampwidth()
            samples = array("h", audio.readframes(frames))
        if sample_width != 2:
            raise ValueError(f"Unexpected audio probe sample width: {sample_width} bytes")
        if sys.byteorder == "big":
            samples.byteswap()
        if not samples:
            raise ValueError("Pure Data audio probe produced an empty WAV file")
        peak_sample = max(abs(sample) for sample in samples)
        rms_sample = (sum(sample * sample for sample in samples) / len(samples)) ** 0.5
        peak = peak_sample / 32768.0
        rms = rms_sample / 32768.0
        if peak <= 1e-4 or rms <= 1e-5:
            raise ValueError(
                f"Pure Data patch produced silent audio (peak={peak:.6f}, rms={rms:.6f})"
            )
        if peak_sample >= 32767:
            full_scale = ", ".join(
                str(channel + 1) for channel in range(channels)
                if max((abs(samples[i]) for i in range(channel, len(samples), channels)), default=0) >= 32767
            )
            raise ValueError(
                f"Pure Data patch clipped during audio validation (peak={peak:.6f}, channels {full_scale})"
            )
        result = {
            "validator": str(binary),
            "status": "audible",
            "duration_ms": duration_ms,
            "channels": channels,
            "sample_rate": sample_rate,
            "frames": frames,
            "peak": round(peak, 6),
            "rms": round(rms, 6),
        }
        if quiet_after_ms is not None:
            tail = samples[round(quiet_after_ms * sample_rate / 1000) * channels:]
            if not tail:
                raise ValueError("Audio probe ended before the requested quiet tail")
            tail_peak = max(map(abs, tail)) / 32768.0
            if tail_peak > 1e-4:
                reason = (
                    "Check that the toggle stops the clock and closes or releases the output."
                    if stop_after_ms is not None
                    else "For a one-shot, use a vline~ envelope that returns to zero."
                )
                raise ValueError(
                    f"Audio is still playing after {quiet_after_ms} ms (tail peak={tail_peak:.6f}). "
                    f"{reason}"
                )
            result["quiet_after_ms"] = quiet_after_ms
            result["tail_peak"] = round(tail_peak, 6)
        if stop_after_ms is not None:
            result["stop_after_ms"] = stop_after_ms
        return result
