from pathlib import Path

import pytest

from pd_bottlerocket.patch_checker import LessonCheck, check_patch_snapshot, check_saved_patch, parse_saved_patch
from pd_bottlerocket.pd_validation import find_pd_binary


def test_checks_the_saved_cord_and_local_indexes(tmp_path: Path) -> None:
    patch = tmp_path / "lesson.pd"
    patch.write_text(
        "#N canvas 0 0 400 300 12;\n"
        "#X text 8 8 This comment counts as a box\\; the escaped delimiter stays inside it.;\n"
        "#N canvas 0 0 250 200 clock 0;\n"
        "#X obj 20 20 f 0;\n"
        "#X obj 20 55 mod 5;\n"
        "#X connect 1 0 0 0;\n"
        "#X restore 10 40 pd clock;\n"
    )
    step = LessonCheck(canvas=["clock"], source="mod 5", target="f 0", inlet=1)
    old_cord = LessonCheck(canvas=["clock"], source="mod 5", target="f 0", inlet=0, absent=True)

    before = check_saved_patch(patch.name, [step, old_cord], workspace=tmp_path)
    assert before["valid"]
    assert before["checks"][0]["passed"] is False
    assert before["checks"][1]["passed"] is False
    assert before["canvases"][0]["boxes"][0]["index"] == 1
    assert before["runtime"]["status"] == "skipped"

    edited = patch.read_text().replace("connect 1 0 0 0", "connect 1 0 0 1")
    patch.write_text(edited)
    after = check_saved_patch(patch.name, [step, old_cord], workspace=tmp_path)
    assert after["checks"][0]["passed"] is True
    assert after["checks"][1]["passed"] is True
    assert patch.read_text() == edited


def test_reports_invalid_cord_and_rejects_outside_paths(tmp_path: Path) -> None:
    workspace = tmp_path / "lessons"
    workspace.mkdir()
    (tmp_path / "other.pd").write_text("#N canvas 0 0 400 300 12;")
    with pytest.raises(ValueError, match="inside"):
        check_saved_patch("../other.pd", workspace=workspace)
    file = workspace / "student.pd"
    file.write_text("#N canvas 0 0 400 300 12;\n#X obj 20 20 f 0;\n#X connect 0 0 0 2;\n")
    result = check_saved_patch(file.name, workspace=workspace)
    assert result["valid"] is False
    assert "has no inlet 3" in result["errors"][0]


def test_parse_reports_an_unterminated_record() -> None:
    _, errors = parse_saved_patch("#N canvas 0 0 400 300 12;\n#X obj 20 20 f 0")
    assert errors == ["Line 2: missing record terminator."]


def test_browser_snapshot_checks_committed_edits_without_a_saved_file(tmp_path: Path) -> None:
    original = "#N canvas 0 0 400 300 12;\n#X obj 20 20 f 0;\n"
    connected = original + "#X obj 20 55 mod 5;\n#X connect 1 0 0 1;\n"
    name = str(tmp_path / "browser.pd")
    check = LessonCheck(source="mod 5", target="f 0", inlet=1)
    before = check_patch_snapshot(original, name, [check])
    after = check_patch_snapshot(connected, name, [check])
    assert before["revision"] != after["revision"]
    assert not before["checks"][0]["passed"]
    assert after["checks"][0]["passed"]
    assert after["runtime"]["status"] == "skipped"
    assert not Path(name).exists()


@pytest.mark.parametrize(("gain", "status"), [(0.1, "audible"), (1.2, "failed")])
def test_saved_patch_audio_probe_is_read_only(tmp_path: Path, gain: float, status: str) -> None:
    if find_pd_binary() is None:
        pytest.skip("Pure Data is not installed")
    patch = tmp_path / "student.pd"
    native = (
        "#N canvas 0 0 410 300 12;\n"
        "#N canvas 0 0 310 210 tone 0;\n"
        "#X obj 30 30 osc~ 220;\n"
        f"#X obj 30 70 *~ {gain};\n"
        "#X obj 30 110 outlet~;\n"
        "#X connect 0 0 1 0;\n"
        "#X connect 1 0 2 0;\n"
        "#X restore 20 20 pd tone;\n"
        "#X obj 20 80 dac~;\n"
        "#X connect 0 0 1 0;\n"
    )
    patch.write_text(native)
    checked = check_saved_patch(patch.name, audio=True, workspace=tmp_path)
    assert checked["runtime"]["status"] == "accepted"
    assert checked["audio"]["status"] == status
    if status == "failed":
        assert "clipped" in checked["audio"]["diagnostics"]
    else:
        assert checked["audio"]["peak"] == pytest.approx(0.1, abs=0.001)
    assert patch.read_text() == native
