"""Validate generated patches with an installed Pure Data executable."""

from __future__ import annotations

import os
from array import array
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


def _with_quit_harness(patch_text: str) -> str:
    """Add a temporary loadbang that exits Pd after it parses the whole patch."""
    lines = patch_text.splitlines()
    first_connection = next(
        (index for index, line in enumerate(lines) if line.startswith("#X connect ")),
        len(lines),
    )
    object_count = sum(
        line.startswith("#X ") and not line.startswith("#X connect ")
        for line in lines[:first_connection]
    )
    harness = [
        "#X obj 10 10 loadbang;",
        "#X msg 10 40 \\; pd quit;",
    ]
    connection = f"#X connect {object_count} 0 {object_count + 1} 0;"
    combined = lines[:first_connection] + harness + lines[first_connection:] + [connection]
    return "\n".join(combined) + "\n"


def validate_pd_with_runtime(patch_text: str, timeout_seconds: float = 8.0) -> dict[str, str]:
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
        try:
            completed = subprocess.run(
                [str(binary), "-nogui", "-noaudio", "-stderr", "-open", str(temporary_path)],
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


def _audio_probe_patch(
    patch_text: str, spec: PatchSpec, wav_path: Path, duration_ms: int,
    *, stop_after_ms: int | None = None,
) -> str:
    """Add a temporary writesf~ harness fed from the patch's dac~ inputs."""
    lines = patch_text.splitlines()
    first_connection = next(
        (index for index, line in enumerate(lines) if line.startswith("#X connect ")),
        len(lines),
    )
    object_lines = lines[:first_connection]
    original_connections = lines[first_connection:]
    by_id = {node.id: index for index, node in enumerate(spec.nodes)}
    dac_ids = {
        node.id
        for node in spec.nodes
        if node.kind == "object" and node.label.split()[0] == "dac~"
    }
    dac_inputs = [
        edge
        for edge in spec.connections
        if edge.target in dac_ids and is_signal_connection(spec.nodes[by_id[edge.source]], edge)
    ]
    if not dac_inputs:
        raise ValueError("Audio validation requires an audio-rate signal connected to dac~")

    next_index = sum(
        line.startswith("#X ") and not line.startswith("#X connect ")
        for line in object_lines[1:]
    )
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
    for edge in dac_inputs:
        channel = min(edge.inlet, 1)
        harness_connections.append(
            f"#X connect {by_id[edge.source]} {edge.outlet} {writesf_index} {channel};"
        )

    toggles = [index for index, node in enumerate(spec.nodes) if node.kind == "toggle"]
    if stop_after_ms is not None and len(toggles) != 1:
        raise ValueError("stop_after_ms requires exactly one toggle to operate")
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
            f"#X connect {delay_index + 1} 0 {toggles[0]} 0;",
        ])
    harness_connections.extend(
        f"#X connect {loadbang_index} 0 {index} 0;"
        for index, node in enumerate(spec.nodes)
        if node.kind == "bang"
    )
    return "\n".join(object_lines + harness + original_connections + harness_connections) + "\n"


def _probe_duration_ms(spec: PatchSpec) -> int:
    intervals: list[float] = []
    for node in spec.nodes:
        if node.kind == "object" and node.label.split()[0] == "metro":
            atoms = node.label.split()
            if len(atoms) > 1:
                try:
                    intervals.append(float(atoms[1]))
                except ValueError:
                    pass
    slowest = max(intervals, default=500.0)
    return int(max(1500, min(5000, slowest * 2 + 500)))


def validate_audio_output_with_runtime(
    patch_text: str,
    spec: PatchSpec,
    timeout_seconds: float = 10.0,
    *,
    quiet_after_ms: int | None = None,
    stop_after_ms: int | None = None,
) -> dict[str, str | int | float]:
    """Render dac~ inputs offline and reject missing, silent, or clipped audio."""
    binary = find_pd_binary()
    if binary is None:
        raise RuntimeError(
            "Pure Data executable not found; set PD_DIAGRAM_PD_BINARY before audio validation"
        )
    duration_ms = _probe_duration_ms(spec)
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
            _audio_probe_patch(patch_text, spec, wav_path, duration_ms, stop_after_ms=stop_after_ms),
            encoding="utf-8",
        )
        try:
            completed = subprocess.run(
                [str(binary), "-nogui", "-noaudio", "-stderr", "-open", str(patch_path)],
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
            raise ValueError(
                f"Pure Data patch clipped during audio validation (peak={peak:.6f})"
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
