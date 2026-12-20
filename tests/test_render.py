from pathlib import Path
from unittest.mock import Mock
from xml.etree import ElementTree as ET

import pytest
from pydantic import ValidationError

from pd_bottlerocket.models import PatchSpec
from pd_bottlerocket import render
from pd_bottlerocket.diagram_layout import Box, patch_cords, positions
from pd_bottlerocket.render import open_diagram, render_svg, write_svg
from pd_bottlerocket.templates import get_template


def test_kick_template_visually_distinguishes_element_types() -> None:
    spec = PatchSpec.model_validate(get_template("kick_drum"))
    svg = render_svg(spec)

    assert 'class="node node-toggle"' in svg
    assert 'class="node node-message"' in svg
    assert 'class="node node-object"' in svg
    assert "1 5, 0 180 5" in svg
    assert "Object (⌘1)" in svg
    assert "Message (⌘2)" in svg
    assert svg.count('class="wire control-wire"') == 4
    assert svg.count('class="wire signal-wire"') == 9


def test_svg_contains_semantic_documentation_attributes() -> None:
    spec = PatchSpec.model_validate(get_template("audio_test"))

    svg = render_svg(spec)
    assert 'data-pd-id="osc"' in svg
    assert 'data-pd-kind="object"' in svg
    assert 'data-pd-source="osc"' in svg
    assert 'data-pd-target="volume"' in svg


def test_dangling_connection_is_rejected() -> None:
    with pytest.raises(ValidationError, match="Unknown connection target"):
        PatchSpec.model_validate(
            {
                "nodes": [{"id": "tone", "kind": "object", "label": "osc~ 220"}],
                "connections": [{"source": "tone", "target": "missing"}],
            }
        )


def test_output_is_confined_to_configured_directory(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    spec = PatchSpec.model_validate(get_template("audio_test"))

    result = write_svg(spec, "audio-test.svg")

    assert result == tmp_path / "audio-test.svg"
    assert result.read_text(encoding="utf-8").startswith("<svg")
    with pytest.raises(ValueError, match="simple safe name"):
        write_svg(spec, "../escape.svg")


def test_every_connection_has_a_rendered_wire() -> None:
    spec = PatchSpec.model_validate(get_template("eight_step_counter"))
    svg = render_svg(spec)
    assert svg.count('class="wire control-wire"') == len(spec.connections) + 1


def test_explicit_coordinates_cannot_overlap_header() -> None:
    spec = PatchSpec.model_validate(
        {"nodes": [{"id": "tone", "kind": "object", "label": "osc~ 220", "x": 20, "y": 0}]}
    )

    svg = render_svg(spec)

    rect = ET.fromstring(svg).find(".//*[@id='pd-tone']/{*}rect")
    assert float(rect.attrib["y"]) > 130


def test_reverse_connection_uses_orthogonal_outside_route() -> None:
    spec = PatchSpec.model_validate(
        {
            "nodes": [
                {"id": "source", "kind": "object", "label": "+ 1", "x": 100, "y": 400},
                {"id": "target", "kind": "object", "label": "f 0", "x": 100, "y": 220},
            ],
            "connections": [{"source": "source", "target": "target", "inlet": 1}],
        }
    )

    boxes = {"source": Box(30, 380, 100, 35), "target": Box(30, 220, 100, 35)}
    route, = patch_cords(spec, boxes, {"target": 2}, {"source": 1})
    assert route[0][1] == boxes["source"].bottom
    assert route[-1][1] == boxes["target"].y
    assert any(x < 30 or x > boxes["source"].right for x, _ in route)
    assert every_segment_clears_boxes(route, boxes.values())


def test_same_row_forward_connection_uses_local_route() -> None:
    spec = PatchSpec.model_validate(
        {
            "nodes": [
                {"id": "source", "kind": "object", "label": "del 500", "x": 100, "y": 220},
                {"id": "target", "kind": "object", "label": "f 0", "x": 400, "y": 220},
            ],
            "connections": [{"source": "source", "target": "target"}],
        }
    )

    boxes = {"source": Box(30, 230, 100, 35), "target": Box(400, 230, 100, 35)}
    route, = patch_cords(spec, boxes, {"target": 1}, {"source": 1})
    assert min(x for x, _ in route) >= boxes["source"].x
    assert max(x for x, _ in route) <= boxes["target"].right
    assert every_segment_clears_boxes(route, boxes.values())


def every_segment_clears_boxes(route, boxes) -> bool:
    for (x1, y1), (x2, y2) in zip(route, route[1:]):
        assert x1 == x2 or y1 == y2
        for box in boxes:
            if x1 == x2 and box.x < x1 < box.right:
                if max(min(y1, y2), box.y) < min(max(y1, y2), box.bottom):
                    return False
            if y1 == y2 and box.y < y1 < box.bottom:
                if max(min(x1, x2), box.x) < min(max(x1, x2), box.right):
                    return False
    return True


def test_collision_resolution_and_cords_avoid_unrelated_boxes() -> None:
    spec = PatchSpec.model_validate(
        {
            "nodes": [
                {"id": "source", "kind": "object", "label": "osc~ 220", "x": 20, "y": 0},
                {"id": "note", "kind": "comment", "label": "This label must have its own space", "x": 20, "y": 0},
                {"id": "slider", "kind": "slider", "label": "Tone gain",
                 "minimum": 0, "maximum": 1, "value": 0.2, "x": 20, "y": 180},
                {"id": "target", "kind": "object", "label": "*~", "x": 20, "y": 370},
            ],
            "connections": [
                {"source": "source", "target": "target"},
                {"source": "slider", "target": "target", "inlet": 1},
            ],
        }
    )
    boxes = positions(spec, 180)
    values = list(boxes.values())
    for i, box in enumerate(values):
        for other in values[i+1:]:
            assert box.right <= other.x or other.right <= box.x or box.bottom <= other.y or other.bottom <= box.y
    routes = patch_cords(spec, boxes, {"target": 2}, {"source": 1, "slider": 1})
    assert all(every_segment_clears_boxes(path, values) for path in routes)
    svg = render_svg(spec)
    assert "Audio: osc~ 220 outlet 1 → *~ inlet 1" in svg
    assert "Control: Tone gain outlet 1 → *~ inlet 2" in svg


def test_feedback_cycle_does_not_force_a_tall_unordered_auto_layout() -> None:
    data = get_template("eight_step_counter")
    for node in data["nodes"]:
        node.pop("x")
        node.pop("y")
    spec = PatchSpec.model_validate(data)
    boxes = positions(spec, 180)
    assert boxes["clock"].y < boxes["memory"].y < boxes["increment"].y < boxes["wrap"].y
    assert boxes["wrap"].y - boxes["memory"].y < 200


def test_notes_render_in_separate_annotation_area() -> None:
    spec = PatchSpec.model_validate(
        {
            "nodes": [
                {
                    "id": "tone",
                    "kind": "object",
                    "label": "osc~ 220",
                    "note": "The oscillator frequency.",
                }
            ]
        }
    )

    svg = render_svg(spec)

    assert 'class="note-badge"' in svg
    assert 'class="annotation-heading">1. osc~ 220</text>' in svg
    assert "The oscillator frequency." in svg


def test_reuses_author_explanation_as_a_plain_comment_beside_its_stage() -> None:
    data = get_template("eight_step_counter")
    data["nodes"].append({
        "id": "clock_comment", "kind": "comment",
        "label": "CLOCK: The toggle starts one bang per quarter note.",
    })
    svg = ET.fromstring(render_svg(PatchSpec.model_validate(data)))
    clock = svg.find(".//*[@id='pd-clock']/{*}rect")
    note = next(t for t in svg.iterfind(".//{*}text")
                if "toggle starts one bang" in (t.text or ""))
    assert float(note.attrib["x"]) > float(clock.attrib["x"]) + float(clock.attrib["width"])
    assert not any("Sends one bang per interval" in (t.text or "") for t in svg.iterfind(".//{*}text"))


def test_pd_teaching_comment_explains_the_real_envelope_values() -> None:
    spec = PatchSpec.model_validate({
        "nodes": [
            {"id": "message", "kind": "message", "label": "160 0, 45 140"},
            {"id": "pitch", "kind": "object", "label": "vline~"},
            {"id": "tone", "kind": "object", "label": "osc~"},
        ],
        "connections": [{"source": "message", "target": "pitch"},
                        {"source": "pitch", "target": "tone"}],
    })
    svg = ET.fromstring(render_svg(spec))
    comments = " ".join(t.text for t in svg.iterfind(".//{*}text[@class='annotation']"))
    assert "Pitch: sets 160 Hz immediately; then ramps to 45 Hz over 140 ms." in comments


def test_long_box_labels_wrap_without_squeezing_glyphs() -> None:
    spec = PatchSpec.model_validate(
        {"nodes": [{"id": "defaults", "kind": "message", "label": "x" * 100}]}
    )

    svg = render_svg(spec)

    box = ET.fromstring(svg).find(".//*[@id='pd-defaults']")
    labels = box.findall("{*}text")
    assert len(labels) == 3
    assert "".join(label.text for label in labels) == "x" * 100
    assert "lengthAdjust" not in svg


def test_open_diagram_launches_default_macos_viewer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    diagram = tmp_path / "diagram.svg"
    popen = Mock()
    monkeypatch.setattr(render.sys, "platform", "darwin")
    monkeypatch.setattr(render.subprocess, "Popen", popen)

    assert open_diagram(diagram) is True
    popen.assert_called_once_with(
        ["open", str(diagram)],
        stdout=render.subprocess.DEVNULL,
        stderr=render.subprocess.DEVNULL,
        start_new_session=True,
    )


def test_open_diagram_reports_launch_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(render.sys, "platform", "darwin")
    monkeypatch.setattr(render.subprocess, "Popen", Mock(side_effect=OSError))

    assert open_diagram(tmp_path / "diagram.svg") is False

