import asyncio
import json
import re

import pytest
from mcp.server.mcpserver.exceptions import ToolError

from pd_bottlerocket.models import PatchSpec
from pd_bottlerocket.pd_validation import find_pd_binary
from pd_bottlerocket.repair_feedback import repair_feedback
from pd_bottlerocket.server import mcp


def _voice_with_bad_port() -> dict:
    return {
        "nodes": [
            {"id": "voice", "kind": "subpatch", "label": "voice", "patch": {
                "nodes": [
                    {"id": "tone", "kind": "object", "label": "osc~ 440"},
                    {"id": "volume", "kind": "slider", "label": "Volume", "minimum": 0, "maximum": 1, "value": 0.25},
                    {"id": "gain", "kind": "object", "label": "*~"},
                    {"id": "out", "kind": "object", "label": "outlet~"},
                ],
                "connections": [
                    {"source": "tone", "target": "gain"},
                    {"source": "volume", "target": "gain", "inlet": 2},
                    {"source": "gain", "target": "out"},
                ],
            }},
            {"id": "out", "kind": "object", "label": "dac~"},
        ],
        "connections": [{"source": "voice", "target": "out"}],
    }


def test_one_inlet_repair_reuses_nested_draft_and_keeps_output_options(tmp_path, monkeypatch):
    if find_pd_binary() is None:
        pytest.skip("Vanilla Pd is not installed")
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))

    async def exercise():
        with pytest.raises(ToolError) as failure:
            await mcp.call_tool("create_pd_patch", {
                "spec": _voice_with_bad_port(), "filename": "repaired", "include_svg": False,
            })
        error = str(failure.value)
        assert "spec.nodes[0].patch.connections[1].inlet" in error
        assert "'volume' [Volume]" in error and "'gain' [*~]" in error
        assert "Use inlet 1 for gain" in error
        assert not (tmp_path / "repaired.pd").exists()
        retry_id = re.search(r"retry_id='([^']+)'", error).group(1)
        with pytest.raises(ToolError, match="does not exist in this draft"):
            await mcp.call_tool("create_pd_patch", {
                "retry_id": retry_id,
                "edits": [{"path": "spec.nodes[0].patch.connections[99].inlet", "value": 1}],
            })
        result = await mcp.call_tool("create_pd_patch", {
            "retry_id": retry_id,
            "edits": [{"path": "spec.nodes[0].patch.connections[1].inlet", "value": 1}],
        })
        payload = result.structured_content or json.loads(result.content[0].text)
        assert payload["runtime_validation"]["audio"]["peak"] == pytest.approx(0.25, abs=0.001)
        assert (tmp_path / "repaired.pd").is_file()
        assert not (tmp_path / "repaired.svg").exists()

    asyncio.run(exercise())


def test_runtime_cord_diagnostic_points_at_nested_source_and_destination():
    spec = PatchSpec.model_validate({
        "nodes": [{"id": "voice", "kind": "subpatch", "label": "voice", "patch": {
            "nodes": [{"id": "source", "kind": "object", "label": "f"},
                      {"id": "bundle", "kind": "object", "label": "pack f f"}],
            "connections": [{"source": "source", "target": "bundle", "inlet": 4}],
        }}],
    })
    feedback = repair_feedback(spec, "Pure Data rejected the generated patch:\nvoice 0 0 1 4 (float->pack) connection failed")
    assert "spec.nodes[0].patch.connections[0]" in feedback
    assert "'source' [f] outlet 0 → 'bundle' [pack f f] inlet 4" in feedback


def test_silence_feedback_identifies_cold_inlet_and_hot_trigger():
    spec = PatchSpec.model_validate({
        "nodes": [
            {"id": "play", "kind": "toggle", "label": "Play"},
            {"id": "volume", "kind": "number", "label": "Volume", "value": 0.5},
            {"id": "gate", "kind": "object", "label": "*"},
            {"id": "tone", "kind": "object", "label": "osc~ 440"},
            {"id": "gain", "kind": "object", "label": "*~"},
            {"id": "out", "kind": "object", "label": "dac~"},
        ],
        "connections": [
            {"source": "volume", "target": "gate"},
            {"source": "play", "target": "gate", "inlet": 1},
            {"source": "gate", "target": "gain", "inlet": 1},
            {"source": "tone", "target": "gain"},
            {"source": "gain", "target": "out"},
        ],
    })
    feedback = repair_feedback(spec, "Pure Data patch produced silent audio (peak=0.000000, rms=0.000000)")
    assert "gate [*]" in feedback
    assert "spec.connections[1] feeds cold inlet 1" in feedback
    assert "spec.connections[0] feeds hot inlet 0" in feedback


def test_clipping_feedback_points_at_fixed_gain_inside_subpatch():
    raw = _voice_with_bad_port()
    child = raw["nodes"][0]["patch"]
    child["nodes"][2]["label"] = "*~ 1.2"
    child["connections"].pop(1)
    spec = PatchSpec.model_validate(raw)
    feedback = repair_feedback(spec, "Pure Data patch clipped during audio validation (peak=0.999969)")
    assert "Reduce the fixed gain of voice/gain [*~ 1.2] before out [dac~]." in feedback
    assert "spec.nodes[0].patch.nodes[2].label to '*~ 0.6'" in feedback
