from array import array
from pathlib import Path
import re
from types import SimpleNamespace
import wave

import pytest

from pd_bottlerocket import pd_validation
from pd_bottlerocket.models import PatchSpec


def test_quit_harness_preserves_original_connection_indexes() -> None:
    patch = """#N canvas 0 0 640 480 12;
#X obj 10 100 osc~ 60;
#X obj 10 200 dac~;
#X connect 0 0 1 0;
"""

    wrapped = pd_validation._with_quit_harness(patch)

    assert "#X connect 0 0 1 0;" in wrapped
    assert "#X connect 2 0 3 0;" in wrapped
    assert "#X msg 10 40 \\; pd quit;" in wrapped


def test_runtime_validator_accepts_clean_pd_run(tmp_path: Path, monkeypatch) -> None:
    binary = tmp_path / "pd"
    binary.write_text("placeholder", encoding="utf-8")
    monkeypatch.setattr(pd_validation, "find_pd_binary", lambda: binary)
    monkeypatch.setattr(
        pd_validation.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout="", stderr=""),
    )

    result = pd_validation.validate_pd_with_runtime("#N canvas 0 0 640 480 12;\n")

    assert result["status"] == "accepted"
    assert result["validator"] == str(binary)


def test_runtime_validator_rejects_pd_connection_error(tmp_path: Path, monkeypatch) -> None:
    binary = tmp_path / "pd"
    binary.write_text("placeholder", encoding="utf-8")
    monkeypatch.setattr(pd_validation, "find_pd_binary", lambda: binary)
    monkeypatch.setattr(
        pd_validation.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(
            returncode=0,
            stdout="",
            stderr="patch.pd 0 0 1 9 connection failed",
        ),
    )

    with pytest.raises(ValueError, match="(?s)Pure Data rejected.*connection failed"):
        pd_validation.validate_pd_with_runtime("#N canvas 0 0 640 480 12;\n")


def _audio_spec() -> PatchSpec:
    return PatchSpec.model_validate(
        {
            "nodes": [
                {"id": "run", "kind": "toggle", "label": "run"},
                {"id": "tone", "kind": "object", "label": "osc~ 220"},
                {"id": "out", "kind": "object", "label": "dac~"},
            ],
            "connections": [
                {"source": "tone", "target": "out", "signal": True},
                {"source": "tone", "target": "out", "inlet": 1, "signal": True},
            ],
        }
    )


def test_audio_probe_taps_dac_and_starts_toggles(tmp_path: Path) -> None:
    spec = _audio_spec()
    patch = """#N canvas 0 0 640 480 12;
#X obj 10 10 tgl 20 0 empty empty run 0 0 0 10 #fff #000 #000 0 1;
#X obj 10 60 osc~ 220;
#X obj 10 110 dac~;
#X connect 1 0 2 0;
#X connect 1 0 2 1;
"""

    wrapped = pd_validation._audio_probe_patch(patch, spec, tmp_path / "probe.wav", 1500)

    assert "writesf~ 2" in wrapped
    assert "open " in wrapped and "probe.wav \\, start" in wrapped
    assert "#X connect 1 0 3 0;" in wrapped
    assert "#X connect 1 0 3 1;" in wrapped
    assert "#X msg 500 55 1;" in wrapped
    assert "#X connect 11 0 0 0;" in wrapped


def test_audio_probe_indexes_follow_hidden_number_initializers(tmp_path: Path) -> None:
    spec = PatchSpec.model_validate(
        {
            "nodes": [
                {"id": "level", "kind": "number", "label": "0.2", "value": 0.2},
                {"id": "tone", "kind": "object", "label": "osc~ 220"},
                {"id": "gain", "kind": "object", "label": "*~"},
                {"id": "out", "kind": "object", "label": "dac~"},
            ],
            "connections": [
                {"source": "level", "target": "gain", "inlet": 1},
                {"source": "tone", "target": "gain", "signal": True},
                {"source": "gain", "target": "out", "signal": True},
            ],
        }
    )
    patch = """#N canvas 0 0 640 480 12;
#X floatatom 10 10 7 0 0 0 level - - 0;
#X obj 10 60 osc~ 220;
#X obj 10 110 *~;
#X obj 10 160 dac~;
#X obj 100 10 loadbang;
#X msg 100 40 0.2;
#X connect 0 0 2 1;
#X connect 1 0 2 0;
#X connect 2 0 3 0;
#X connect 4 0 5 0;
#X connect 5 0 0 0;
"""

    wrapped = pd_validation._audio_probe_patch(patch, spec, tmp_path / "probe.wav", 1500)

    assert "#X connect 2 0 6 0;" in wrapped
    assert "#X connect 7 0 8 0;" in wrapped


@pytest.mark.parametrize(
    ("sample_value", "expected_status", "error_pattern"),
    [(1200, "audible", None), (0, None, "produced silent audio"), (32767, None, "clipped")],
)
def test_audio_validator_measures_rendered_wav(
    tmp_path: Path, monkeypatch, sample_value: int, expected_status: str | None, error_pattern: str | None
) -> None:
    binary = tmp_path / "pd"
    binary.write_text("placeholder", encoding="utf-8")
    monkeypatch.setattr(pd_validation, "find_pd_binary", lambda: binary)

    def fake_run(command, **_kwargs):
        probe_text = Path(command[-1]).read_text(encoding="utf-8")
        wav_match = re.search(r"open (\S+) \\\, start", probe_text)
        assert wav_match
        wav_path = Path(wav_match.group(1))
        with wave.open(str(wav_path), "wb") as audio:
            audio.setnchannels(2)
            audio.setsampwidth(2)
            audio.setframerate(48000)
            audio.writeframes(array("h", [sample_value, sample_value] * 480).tobytes())
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(pd_validation.subprocess, "run", fake_run)
    patch = """#N canvas 0 0 640 480 12;
#X obj 10 10 tgl 20 0 empty empty run 0 0 0 10 #fff #000 #000 0 1;
#X obj 10 60 osc~ 220;
#X obj 10 110 dac~;
#X connect 1 0 2 0;
#X connect 1 0 2 1;
"""

    if error_pattern:
        with pytest.raises(ValueError, match=error_pattern):
            pd_validation.validate_audio_output_with_runtime(patch, _audio_spec())
    else:
        result = pd_validation.validate_audio_output_with_runtime(patch, _audio_spec())
        assert result["status"] == expected_status
        assert result["peak"] > 0
        assert result["rms"] > 0
