from pathlib import Path
from xml.etree import ElementTree as ET

import pytest

from pd_bottlerocket import pd_file
from pd_bottlerocket.pd_validation import find_pd_binary
from pd_bottlerocket.models import PatchSpec
from pd_bottlerocket.pd_file import render_pd, write_pd, write_runtime_validated_pd
from pd_bottlerocket.render import render_svg


def test_nested_subpatch_ports_and_audio_are_validated(tmp_path, monkeypatch) -> None:
    if find_pd_binary() is None:
        pytest.skip("Pure Data is not installed")
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    spec = PatchSpec.model_validate({
        "nodes": [
            {"id": "tone", "kind": "object", "label": "osc~ 220"},
            {"id": "gain", "kind": "number", "label": "Gain", "value": 0.2},
            {"id": "voice", "kind": "subpatch", "label": "voice", "patch": {
                "nodes": [
                    {"id": "tone", "kind": "object", "label": "inlet~", "x": 400},
                    {"id": "gain", "kind": "object", "label": "inlet", "x": 20},
                    {"id": "sink", "kind": "subpatch", "label": "sink", "patch": {
                        "nodes": [
                            {"id": "tone", "kind": "object", "label": "inlet~"},
                            {"id": "gain", "kind": "object", "label": "inlet"},
                            {"id": "scale", "kind": "object", "label": "*~"},
                            {"id": "speaker", "kind": "object", "label": "dac~"},
                        ],
                        "connections": [
                            {"source": "tone", "target": "scale"},
                            {"source": "gain", "target": "scale", "inlet": 1},
                            {"source": "scale", "target": "speaker"},
                        ],
                    }},
                ],
                "connections": [
                    {"source": "tone", "target": "sink"},
                    {"source": "gain", "target": "sink", "inlet": 1},
                ],
            }},
        ],
        "connections": [
            {"source": "tone", "target": "voice"},
            {"source": "gain", "target": "voice", "inlet": 1},
        ],
    })
    destination, result = write_runtime_validated_pd(spec, "nested")
    assert result["audio"]["peak"] == pytest.approx(0.2, abs=0.001)
    patch = destination.read_text()
    assert patch.count("#X restore ") == 2
    assert "catch~" not in patch and "throw~" not in patch
    assert "#X connect 0 0 2 0;" in patch
    assert "#X connect 1 0 2 1;" in patch
    svg = ET.fromstring(render_svg(spec))
    links = svg.findall(".//{*}a")
    assert len(links) == 2
    for link in links:
        assert svg.find(f".//*[@id='{link.attrib['href'][1:]}']") is not None
    assert len({item.attrib["id"] for item in svg.iter() if "id" in item.attrib}) == sum(
        "id" in item.attrib for item in svg.iter()
    )


def test_subpatch_signal_outlet_and_nested_stop_toggle(tmp_path, monkeypatch) -> None:
    if find_pd_binary() is None:
        pytest.skip("Pure Data is not installed")
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    spec = PatchSpec.model_validate({
        "nodes": [
            {"id": "voice", "kind": "subpatch", "label": "voice", "patch": {
                "nodes": [
                    {"id": "run", "kind": "toggle", "label": "Run"},
                    {"id": "control", "kind": "object", "label": "outlet", "x": 400},
                    {"id": "scale", "kind": "object", "label": "*~"},
                    {"id": "tone", "kind": "object", "label": "osc~ 220"},
                    {"id": "audio", "kind": "object", "label": "outlet~", "x": 20},
                    {"id": "gain", "kind": "object", "label": "* 0.2"},
                ],
                "connections": [
                    {"source": "run", "target": "control"},
                    {"source": "run", "target": "gain"},
                    {"source": "gain", "target": "scale", "inlet": 1},
                    {"source": "tone", "target": "scale"},
                    {"source": "scale", "target": "audio"},
                ],
            }},
            {"id": "dac", "kind": "object", "label": "dac~"},
        ],
        "connections": [{"source": "voice", "outlet": 1, "target": "dac"}],
    })
    _, result = write_runtime_validated_pd(spec, "nested-stop", stop_after_ms=300, quiet_after_ms=600)
    assert result["audio"]["peak"] == pytest.approx(0.2, abs=0.001)
    assert result["audio"]["tail_peak"] == 0

    raw = spec.model_dump()
    raw["connections"][0]["outlet"] = 2
    with pytest.raises(ValueError, match="Subpatch 'voice' has no outlet 2"):
        PatchSpec.model_validate(raw)


def test_serializes_executable_pd_patch_syntax() -> None:
    spec = PatchSpec.model_validate(
        {
            "nodes": [
                {"id": "run", "kind": "toggle", "label": "Run", "x": 40, "y": 180},
                {"id": "clock", "kind": "object", "label": "metro 500", "x": 40, "y": 280},
                {"id": "shape", "kind": "message", "label": "1 1, 0 180 1", "x": 40, "y": 380},
                {"id": "note", "kind": "comment", "label": "Kick voice", "x": 240, "y": 180},
            ],
            "connections": [
                {"source": "run", "target": "clock"},
                {"source": "clock", "target": "shape"},
            ],
        }
    )

    patch = render_pd(spec)

    assert patch.startswith("#N canvas ")
    entries = patch.splitlines()
    assert entries[1].split()[4:6] == ["tgl", "20"]
    assert entries[2].endswith(" metro 500;")
    assert entries[3].endswith(" 1 1 \\, 0 180 1;")
    assert any(line.startswith("#X text ") and line.endswith(" Kick voice, f 41;") for line in entries)
    assert "#X connect 0 0 1 0;" in patch
    assert "#X connect 1 0 2 0;" in patch

    svg = ET.fromstring(render_svg(spec))
    for native, group in zip(entries[1:4], svg.findall(".//{*}g[@data-pd-id]"), strict=True):
        shape = next(el for el in group if el.attrib.get("class") == "shape")
        svg_anchor = shape.attrib["points"].split()[0].split(",") if "points" in shape.attrib else (
            shape.attrib["x"], shape.attrib["y"]
        )
        assert tuple(map(int, native.split()[2:4])) == tuple(map(float, svg_anchor))
    note = next(el for el in svg.iterfind(".//{*}text") if el.text == "Kick voice")
    assert f'#X text {note.attrib["x"]} {int(note.attrib["y"]) - 14} Kick voice, f 41;' in patch
    for group in svg.findall(".//{*}g[@data-pd-id]"):
        badge = group.find("{*}text[@class='note-badge-label']")
        if badge is not None:
            shape = group.find("{*}rect[@class='shape']")
            assert shape is not None
            x = int(shape.attrib["x"]) + int(shape.attrib["width"]) - 19
            y = int(shape.attrib["y"]) - 16
            assert f"#X text {x} {y} [{badge.text}];" in patch


def test_number_value_gets_a_loadbang_initializer() -> None:
    spec = PatchSpec.model_validate(
        {
            "nodes": [
                {"id": "tempo", "kind": "number", "label": "tempo_ms", "value": 500},
                {"id": "clock", "kind": "object", "label": "f"},
            ],
            "connections": [{"source": "tempo", "target": "clock", "inlet": 1}],
        }
    )

    patch = render_pd(spec)

    assert "loadbang;" in patch
    assert "#X msg" in patch and " 500;" in patch
    assert "#X connect 2 0 3 0;" in patch
    assert "#X connect 3 0 0 0;" in patch


def test_numeric_number_label_is_a_backward_compatible_initial_value() -> None:
    spec = PatchSpec.model_validate(
        {"nodes": [{"id": "tempo", "kind": "number", "label": "500"}]}
    )

    assert spec.nodes[0].value == 500
    assert " 500;" in render_pd(spec)


def test_slider_initializes_and_audio_probe_infers_signal_edge(tmp_path, monkeypatch) -> None:
    if find_pd_binary() is None:
        pytest.skip("Pure Data is not installed")
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    spec = PatchSpec.model_validate({
        "nodes": [
            {"id": "level", "kind": "slider", "label": "Level", "minimum": 0,
             "maximum": 0.5, "value": 0.2},
            {"id": "tone", "kind": "object", "label": "osc~ 220"},
            {"id": "gain", "kind": "object", "label": "*~"},
            {"id": "out", "kind": "object", "label": "dac~"},
        ],
        "connections": [
            {"source": "level", "target": "gain", "inlet": 1},
            {"source": "tone", "target": "gain"},
            {"source": "gain", "target": "out"},
        ],
    })
    path, result = write_runtime_validated_pd(spec, "slider.pd")
    assert "hsl 160 18 0 0.5" in path.read_text()
    assert result["audio"]["peak"] == pytest.approx(0.2, abs=0.001)


@pytest.mark.parametrize("envelope, quiet", [
    ("0.2 3, 0 180 3", True),
    ("0.2 3", False),
])
def test_audio_probe_requires_quiet_tail_for_one_shot(
    tmp_path, monkeypatch, envelope, quiet
) -> None:
    if find_pd_binary() is None:
        pytest.skip("Pure Data is not installed")
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    spec = PatchSpec.model_validate({
        "nodes": [
            {"id": "hit", "kind": "bang", "label": "Hit"},
            {"id": "shape", "kind": "message", "label": envelope},
            {"id": "env", "kind": "object", "label": "vline~"},
            {"id": "tone", "kind": "object", "label": "osc~ 220"},
            {"id": "gain", "kind": "object", "label": "*~"},
            {"id": "out", "kind": "object", "label": "dac~"},
        ],
        "connections": [
            {"source": "hit", "target": "shape"},
            {"source": "shape", "target": "env"},
            {"source": "env", "target": "gain", "inlet": 1},
            {"source": "tone", "target": "gain"},
            {"source": "gain", "target": "out"},
        ],
    })
    if quiet:
        _, result = write_runtime_validated_pd(spec, "hit.pd", quiet_after_ms=350)
        assert result["audio"]["tail_peak"] <= 1e-4
    else:
        with pytest.raises(ValueError, match="still playing after 350 ms"):
            write_runtime_validated_pd(spec, "hit.pd", quiet_after_ms=350)
        assert not (tmp_path / "hit.pd").exists()


@pytest.mark.parametrize("control, stops", [("t f", True), ("max 1", False)])
def test_audio_probe_tests_run_toggle_stop(tmp_path, monkeypatch, control, stops) -> None:
    if find_pd_binary() is None:
        pytest.skip("Pure Data is not installed")
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    spec = PatchSpec.model_validate({
        "nodes": [
            {"id": "run", "kind": "toggle", "label": "Run"},
            {"id": "control", "kind": "object", "label": control},
            {"id": "tone", "kind": "object", "label": "osc~ 220"},
            {"id": "gain", "kind": "object", "label": "*~ 0.2"},
            {"id": "gate", "kind": "object", "label": "*~"},
            {"id": "out", "kind": "object", "label": "dac~"},
        ],
        "connections": [
            {"source": "run", "target": "control"},
            {"source": "control", "target": "gate", "inlet": 1},
            {"source": "tone", "target": "gain"},
            {"source": "gain", "target": "gate"},
            {"source": "gate", "target": "out"},
        ],
    })
    options = {"stop_after_ms": 300, "quiet_after_ms": 550}
    if stops:
        _, result = write_runtime_validated_pd(spec, "stops.pd", **options)
        assert result["audio"]["tail_peak"] <= 1e-4
    else:
        with pytest.raises(ValueError, match="toggle stops the clock"):
            write_runtime_validated_pd(spec, "stops.pd", **options)


def test_writes_pd_only_inside_configured_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    spec = PatchSpec.model_validate(
        {"nodes": [{"id": "tone", "kind": "object", "label": "osc~ 220"}]}
    )

    result = write_pd(spec, "tone.pd")

    assert result == tmp_path / "tone.pd"
    assert result.read_text(encoding="utf-8").startswith("#N canvas")
    with pytest.raises(ValueError, match="simple safe name"):
        write_pd(spec, "../escape.pd")


def test_runtime_validates_before_writing_pd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    spec = PatchSpec.model_validate(
        {
            "title": "Direct patch",
            "nodes": [
                {"id": "tone", "kind": "object", "label": "osc~ 220"},
                {"id": "out", "kind": "object", "label": "dac~"},
            ],
            "connections": [{"source": "tone", "target": "out", "signal": True}],
        }
    )
    calls: list[str] = []
    monkeypatch.setattr(
        pd_file,
        "validate_pd_with_runtime",
        lambda text: calls.append(text) or {"validator": "test-pd", "diagnostics": "", "status": "accepted"},
    )
    monkeypatch.setattr(
        pd_file,
        "validate_audio_output_with_runtime",
        lambda text, patch_spec: {"validator": "test-pd", "status": "audible", "peak": 0.2, "rms": 0.1},
    )

    pd_path, validation = write_runtime_validated_pd(spec, "direct.pd")

    assert len(calls) == 1
    assert validation["status"] == "accepted"
    assert validation["audio"]["status"] == "audible"
    assert pd_path == tmp_path / "direct.pd"
    assert "#X obj" in pd_path.read_text(encoding="utf-8")


def test_runtime_rejection_writes_no_pd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    spec = PatchSpec.model_validate(
        {"nodes": [{"id": "tone", "kind": "object", "label": "osc~ 220"}]}
    )
    monkeypatch.setattr(
        pd_file,
        "validate_pd_with_runtime",
        lambda _text: (_ for _ in ()).throw(ValueError("Pure Data rejected patch")),
    )

    with pytest.raises(ValueError, match="Pure Data rejected patch"):
        write_runtime_validated_pd(spec, "rejected.pd")
    assert not (tmp_path / "rejected.pd").exists()
