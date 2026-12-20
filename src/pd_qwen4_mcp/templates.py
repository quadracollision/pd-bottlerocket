"""Curated beginner-safe Pure Data lesson templates."""

from __future__ import annotations

from copy import deepcopy


TEMPLATES: dict[str, dict] = {
    "audio_test": {
        "title": "Lesson 1: hear a safe test tone",
        "subtitle": "Signal objects end in ~. Keep the multiplier small to protect your ears.",
        "nodes": [
            {"id": "osc", "kind": "object", "label": "osc~ 220", "x": 260, "y": 190, "note": "220 Hz tone"},
            {"id": "volume", "kind": "object", "label": "*~ 0.05", "x": 260, "y": 330, "note": "quiet volume"},
            {"id": "output", "kind": "object", "label": "dac~", "x": 260, "y": 470, "note": "speakers"},
        ],
        "connections": [
            {"source": "osc", "target": "volume", "signal": True},
            {"source": "volume", "target": "output", "inlet": 0, "signal": True},
            {"source": "volume", "target": "output", "inlet": 1, "signal": True},
        ],
    },
    "kick_drum": {
        "title": "Lesson 2: synthesized kick drum",
        "subtitle": "Purple is a GUI control, orange is a message, and blue boxes are Pd objects.",
        "nodes": [
            {"id": "run", "kind": "toggle", "label": "run", "x": 340, "y": 170, "note": "Put → Toggle"},
            {"id": "clock", "kind": "object", "label": "metro 500", "x": 300, "y": 280, "note": "object (⌘1)"},
            {"id": "envelope_message", "kind": "message", "label": "1 5, 0 180 5", "x": 280, "y": 400, "note": "message (⌘2)"},
            {"id": "envelope", "kind": "object", "label": "vline~", "x": 300, "y": 530, "note": "pitch + volume shape"},
            {"id": "pitch_depth", "kind": "object", "label": "*~ 100", "x": 100, "y": 680},
            {"id": "pitch_floor", "kind": "object", "label": "+~ 45", "x": 100, "y": 810},
            {"id": "tone", "kind": "object", "label": "osc~", "x": 100, "y": 940, "note": "makes the tone"},
            {"id": "amp", "kind": "object", "label": "*~", "x": 380, "y": 1070, "note": "left: tone, right: envelope"},
            {"id": "safe_volume", "kind": "object", "label": "*~ 0.25", "x": 380, "y": 1200, "note": "final safe volume"},
            {"id": "output", "kind": "object", "label": "dac~", "x": 380, "y": 1330, "note": "speakers"},
        ],
        "connections": [
            {"source": "run", "target": "clock"},
            {"source": "clock", "target": "envelope_message"},
            {"source": "envelope_message", "target": "envelope"},
            {"source": "envelope", "target": "pitch_depth", "signal": True},
            {"source": "pitch_depth", "target": "pitch_floor", "signal": True},
            {"source": "pitch_floor", "target": "tone", "signal": True},
            {"source": "tone", "target": "amp", "inlet": 0, "signal": True},
            {"source": "envelope", "target": "amp", "inlet": 1, "signal": True},
            {"source": "amp", "target": "safe_volume", "signal": True},
            {"source": "safe_volume", "target": "output", "inlet": 0, "signal": True},
            {"source": "safe_volume", "target": "output", "inlet": 1, "signal": True},
        ],
    },
    "eight_step_counter": {
        "title": "Lesson 3: an eight-step clock",
        "subtitle": "The number box shows the current step from 0 through 7.",
        "nodes": [
            {"id": "run", "kind": "toggle", "label": "run", "x": 300, "y": 170},
            {"id": "clock", "kind": "object", "label": "metro 250", "x": 280, "y": 290},
            {"id": "memory", "kind": "object", "label": "f 0", "x": 280, "y": 420},
            {"id": "increment", "kind": "object", "label": "+ 1", "x": 480, "y": 540},
            {"id": "wrap", "kind": "object", "label": "mod 8", "x": 280, "y": 660},
            {"id": "display", "kind": "number", "label": "step", "x": 300, "y": 800, "note": "Put → Number"},
        ],
        "connections": [
            {"source": "run", "target": "clock"},
            {"source": "clock", "target": "memory", "inlet": 0},
            {"source": "memory", "target": "increment"},
            {"source": "increment", "target": "wrap"},
            {"source": "wrap", "target": "memory", "inlet": 1},
            {"source": "wrap", "target": "display"},
        ],
    },
}


TEMPLATE_SUMMARIES = {
    "audio_test": "A quiet oscillator connected to both speakers.",
    "kick_drum": "A complete synthesized kick with clearly typed Pd elements.",
    "eight_step_counter": "A reusable 0–7 sequencer clock for drums and melodies.",
}


def get_template(name: str) -> dict:
    """Return a defensive copy of a named template."""
    if name not in TEMPLATES:
        choices = ", ".join(sorted(TEMPLATES))
        raise ValueError(f"Unknown template {name!r}. Choose one of: {choices}")
    return deepcopy(TEMPLATES[name])

