import pytest
from pydantic import ValidationError

from pd_bottlerocket.models import PatchSpec


def _object(label: str) -> dict:
    return {"nodes": [{"id": "node", "kind": "object", "label": label}]}


def test_accepts_patches_above_the_previous_node_and_connection_limits() -> None:
    ids = [f"value_{index}" for index in range(162)]
    spec = PatchSpec.model_validate({
        "nodes": [{"id": node_id, "kind": "object", "label": "f"} for node_id in ids],
        "connections": [
            {"source": source, "target": target} for source, target in zip(ids, ids[1:])
        ],
    })
    assert len(spec.nodes) == 162
    assert len(spec.connections) == 161


def test_rejects_non_vanilla_counter_object() -> None:
    with pytest.raises(ValidationError, match="Unsupported Pure Data Vanilla object: 'counter'"):
        PatchSpec.model_validate(_object("counter 0 4"))


def test_rejects_malformed_numeric_creation_argument() -> None:
    with pytest.raises(ValidationError, match="expects numeric creation arguments"):
        PatchSpec.model_validate(_object("metro fast"))


@pytest.mark.parametrize(
    "label",
    ["f 0", "+ 1", "mod 5", "sel 0 1 2 3 4", "osc~ 60", "*~ 0.5", "dac~"],
)
def test_accepts_common_vanilla_objects(label: str) -> None:
    PatchSpec.model_validate(_object(label))


def test_rejects_unbalanced_message_parentheses() -> None:
    with pytest.raises(ValidationError, match="unbalanced parentheses"):
        PatchSpec.model_validate(
            {"nodes": [{"id": "shape", "kind": "message", "label": "1 1, 0 240("}]}
        )


def test_value_is_reserved_for_number_boxes() -> None:
    with pytest.raises(ValidationError, match="only valid for kind='number'"):
        PatchSpec.model_validate(
            {"nodes": [{"id": "tone", "kind": "object", "label": "osc~ 220", "value": 1}]}
        )


def test_normalizes_documentation_brackets_without_admitting_externals() -> None:
    assert PatchSpec.model_validate(_object("[osc~ 220]")).nodes[0].label == "osc~ 220"
    with pytest.raises(ValidationError, match="Unsupported Pure Data Vanilla object"):
        PatchSpec.model_validate(_object("[counter 0 4]"))


def test_rejects_audio_modulation_into_a_control_only_filter_inlet() -> None:
    with pytest.raises(ValidationError, match="Use vcf~ inlet 1"):
        PatchSpec.model_validate(
            {
                "nodes": [
                    {"id": "lfo", "kind": "object", "label": "osc~ 0.5"},
                    {"id": "filter", "kind": "object", "label": "bp~ 6000 4"},
                ],
                "connections": [{"source": "lfo", "target": "filter", "inlet": 1}],
            }
        )


def test_rejects_out_of_range_slider_initial_value() -> None:
    with pytest.raises(ValidationError, match="initial value within its range"):
        PatchSpec.model_validate(
            {"nodes": [{"id": "pitch", "kind": "slider", "label": "Pitch",
                        "minimum": 25, "maximum": 100, "value": 200}]}
        )


@pytest.mark.parametrize("label", ["vcf~", "vcf~ 0"])
def test_rejects_zero_q_that_bypasses_a_swept_filter(label: str) -> None:
    with pytest.raises(ValidationError, match="bypasses filtering"):
        PatchSpec.model_validate({
            "nodes": [
                {"id": "sweep", "kind": "object", "label": "osc~ 0.3"},
                {"id": "filter", "kind": "object", "label": label},
            ],
            "connections": [{"source": "sweep", "target": "filter", "inlet": 1}],
        })


@pytest.mark.parametrize("oscillator", ["osc~ 50", "phasor~ 50"])
def test_rejects_signal_connection_to_oscillator_phase_inlet(oscillator: str) -> None:
    with pytest.raises(ValidationError, match="frequency signal only at inlet 0"):
        PatchSpec.model_validate(
            {
                "nodes": [
                    {"id": "fm", "kind": "object", "label": "+~"},
                    {"id": "carrier", "kind": "object", "label": oscillator},
                ],
                "connections": [
                    {"source": "fm", "target": "carrier", "inlet": 1, "signal": True}
                ],
            }
        )


@pytest.mark.parametrize("target", ["line~", "vline~"])
def test_rejects_ramp_message_to_non_list_inlet(target: str) -> None:
    with pytest.raises(ValidationError, match="ramp messages must connect to inlet 0"):
        PatchSpec.model_validate(
            {
                "nodes": [
                    {"id": "ramp", "kind": "message", "label": "1 2, 0 240"},
                    {"id": "envelope", "kind": "object", "label": target},
                ],
                "connections": [
                    {"source": "ramp", "target": "envelope", "inlet": 1}
                ],
            }
        )


@pytest.mark.parametrize("target", ["line~", "vline~"])
def test_rejects_unseparated_multistage_ramp(target: str) -> None:
    with pytest.raises(ValidationError, match="comma-separated segments"):
        PatchSpec.model_validate(
            {
                "nodes": [
                    {"id": "ramp", "kind": "message", "label": "1 0 250 2"},
                    {"id": "envelope", "kind": "object", "label": target},
                ],
                "connections": [{"source": "ramp", "target": "envelope"}],
            }
        )


@pytest.mark.parametrize("target", ["line~", "vline~"])
def test_rejects_overlapping_attack_decay_segments(target: str) -> None:
    with pytest.raises(ValidationError, match="ramp segments overlap"):
        PatchSpec.model_validate(
            {
                "nodes": [
                    {"id": "ramp", "kind": "message", "label": "0 0, 1 4, 0 240"},
                    {"id": "envelope", "kind": "object", "label": target},
                ],
                "connections": [{"source": "ramp", "target": "envelope"}],
            }
        )


@pytest.mark.parametrize("label", ["1 4, 0 240 4", "1 4 50"])
def test_accepts_vline_delay_and_non_overlapping_segments(label: str) -> None:
    PatchSpec.model_validate(
        {
            "nodes": [
                {"id": "ramp", "kind": "message", "label": label},
                {"id": "envelope", "kind": "object", "label": "vline~"},
            ],
            "connections": [{"source": "ramp", "target": "envelope"}],
        }
    )


def test_line_tilde_rejects_delay_argument() -> None:
    with pytest.raises(ValidationError, match="Use vline~"):
        PatchSpec.model_validate(
            {
                "nodes": [
                    {"id": "ramp", "kind": "message", "label": "0.22 3, 0 180 3"},
                    {"id": "envelope", "kind": "object", "label": "line~"},
                ],
                "connections": [{"source": "ramp", "target": "envelope"}],
            }
        )


def test_rejects_metro_without_start_connection() -> None:
    with pytest.raises(ValidationError, match="can never start"):
        PatchSpec.model_validate(
            {
                "nodes": [
                    {"id": "tempo", "kind": "number", "label": "500", "value": 500},
                    {"id": "clock", "kind": "object", "label": "metro 500"},
                ],
                "connections": [{"source": "tempo", "target": "clock", "inlet": 1}],
            }
        )


def test_accepts_metro_with_start_and_tempo_connections() -> None:
    PatchSpec.model_validate(
        {
            "nodes": [
                {"id": "run", "kind": "toggle", "label": "run"},
                {"id": "tempo", "kind": "number", "label": "500", "value": 500},
                {"id": "clock", "kind": "object", "label": "metro 500"},
            ],
            "connections": [
                {"source": "run", "target": "clock"},
                {"source": "tempo", "target": "clock", "inlet": 1},
            ],
        }
    )


def test_rejects_depth_envelope_used_as_oscillator_frequency() -> None:
    with pytest.raises(ValidationError, match="identified as FM depth/index"):
        PatchSpec.model_validate(
            {
                "nodes": [
                    {
                        "id": "depth_message",
                        "kind": "message",
                        "label": "600 0, 0 180",
                        "note": "FM depth envelope",
                    },
                    {"id": "depth_env", "kind": "object", "label": "vline~"},
                    {"id": "modulator", "kind": "object", "label": "osc~ 200"},
                ],
                "connections": [
                    {"source": "depth_message", "target": "depth_env"},
                    {"source": "depth_env", "target": "modulator", "signal": True},
                ],
            }
        )
