import json
from xml.etree import ElementTree as ET

import pytest

from pd_bottlerocket.lesson_reference import lesson_reference
from pd_bottlerocket.patch_checker import LessonCheck, UnresolvedBox, check_patch_snapshot
from pd_bottlerocket.pd_help import read_pd_help
from pd_bottlerocket.tutor import (
    EndpointTutor, TalkRequest, TutorReply, _lesson_messages, _lesson_problem, _parse_tutor_reply,
)


def test_reference_uses_current_step_and_shows_subpatches_separately():
    previews = lesson_reference([
        LessonCheck(source="pd drumbeat"),
        LessonCheck(canvas=["drumbeat"], source="loadbang"),
        LessonCheck(canvas=["drumbeat"], source="loadbang", target="metro 125"),
        LessonCheck(canvas=["drumbeat"], source="print debug", absent=True),
    ])
    assert [p["title"] for p in previews] == ["Main canvas", "drumbeat"]
    main = ET.fromstring(previews[0]["svg"])
    child = ET.fromstring(previews[1]["svg"])
    assert len(main.findall(".//{*}g[@data-pd-label='pd drumbeat']")) == 1
    assert len(child.findall(".//{*}g[@data-pd-label='loadbang']")) == 1
    assert child.find(".//{*}g[@data-pd-label='metro 125']") is not None
    assert len(child.findall(".//{*}polyline")) == 1
    assert "print debug" not in previews[1]["svg"]


def test_box_kind_is_shared_by_the_reference_and_checker():
    lesson = LessonCheck(source="1", source_kind="message")
    reference = ET.fromstring(lesson_reference([lesson])[0]["svg"])
    assert reference.find(".//{*}g[@data-pd-kind='message']/{*}polygon") is not None

    wrong = check_patch_snapshot("#N canvas 0 0 400 250 12;\n#X obj 30 40 1;\n", "test.pd", [lesson])
    right = check_patch_snapshot("#N canvas 0 0 400 250 12;\n#X msg 30 40 1;\n", "test.pd", [lesson])
    assert not wrong["checks"][0]["passed"]
    assert right["checks"][0]["passed"]


def test_reference_message_has_pd_notch_and_numeric_message_check_keeps_its_kind():
    checks = [
        LessonCheck(source="36", source_kind="message"),
        LessonCheck(source="sel 0 1", target="39", target_kind="message", outlet=1),
        LessonCheck(source="Number", source_kind="number"),
    ]
    [preview] = lesson_reference(checks)
    svg = ET.fromstring(preview["svg"])

    def shape(kind: str, label: str) -> list[tuple[float, float]]:
        polygon = svg.find(f".//{{*}}g[@data-pd-kind='{kind}'][@data-pd-label='{label}']/{{*}}polygon")
        return [tuple(map(float, point.split(","))) for point in polygon.get("points").split()]

    for label in ("36", "39"):
        message = shape("message", label)
        assert message[1][0] == message[4][0] > message[2][0] == message[3][0]
    number = shape("number", "Number")
    assert number[1][0] < number[2][0] == number[3][0]

    patch = "#N canvas 0 0 400 250 12;\n#X obj 30 30 sel 0 1;\n"
    patch += "#X msg 30 90 36;\n#X msg 130 90 39;\n#X floatatom 30 130 5 0 0 0 - - - 0;\n#X connect 0 1 2 0;\n"
    result = check_patch_snapshot(patch, "test.pd", checks)
    assert all(check["passed"] for check in result["checks"])
    assert result["checks"][0]["label"] == "Message “36”"


def test_reference_draws_long_selector_with_pd_ports_and_straight_cords():
    selector = "sel " + " ".join(str(step) for step in range(16))
    [preview] = lesson_reference([
        LessonCheck(source="inlet", target=selector),
        LessonCheck(source=selector, outlet=7, target="43", target_kind="message"),
        LessonCheck(source=selector, outlet=0, target="36", target_kind="message"),
        LessonCheck(source=selector, outlet=3, target="39", target_kind="message"),
    ])
    svg = ET.fromstring(preview["svg"])
    assert "stroke-dasharray" not in preview["svg"]
    selection = svg.find(f".//{{*}}g[@data-pd-label='{selector}']")
    assert [label.text for label in selection.findall("{*}text")] == [selector]
    box = selection.find("{*}rect[@class='shape']")
    outlets = selection.findall("{*}rect[@class='port']")[1:]
    assert len(outlets) == 17
    assert float(outlets[0].get("x")) == float(box.get("x"))
    wires = svg.findall("{*}polyline")
    assert all(len(wire.get("points").split()) == 2 for wire in wires)
    assert len({point.split(",")[0] for point in wires[0].get("points").split()}) == 1
    notes = {box["label"]: box["x"] for box in preview["boxes"]}
    assert notes["36"] < notes["39"] < notes["43"]
    for wire, index in zip(wires[1:], (7, 0, 3)):
        start_x = float(wire.get("points").split()[0].split(",")[0])
        assert start_x == float(outlets[index].get("x")) + 3


def test_number_box_reference_shows_put_menu_name_and_checks_real_box():
    checks = [
        LessonCheck(source="floatatom", source_kind="number"),
        LessonCheck(source="f 0", target="Number", target_kind="number"),
    ]
    [preview] = lesson_reference(checks)
    assert [(box["label"], box["operator"]) for box in preview["boxes"]] == [
        ("Number", "floatatom"), ("f 0", "f"),
    ]
    assert "floatatom" not in preview["svg"]
    base = "#N canvas 0 0 400 250 12;\n#X obj 30 40 f 0;\n"
    cord = "#X connect 0 0 1 0;\n"
    bad = check_patch_snapshot(
        base + "#X obj 30 100 floatatom;\n" + cord, "test.pd", checks,
        [UnresolvedBox(canvas=[], index=1)],
    )
    assert all(not check["passed"] for check in bad["checks"])
    assert all("Put → Number" in check["detail"] for check in bad["checks"])
    assert any("Delete this Object box" in error for error in bad["errors"])
    good = check_patch_snapshot(
        base + "#X floatatom 30 100 5 0 0 0 - - - 0;\n" + cord, "test.pd", checks,
    )
    assert all(check["passed"] for check in good["checks"])
    assert good["checks"][1]["label"] == "[f 0] outlet 1 → Number box inlet 1"


def test_tutor_rejects_typing_floatatom_into_an_object():
    request = TalkRequest(messages=[{"role": "user", "content": "Show the current step number."}])
    for reply in (
        TutorReply(reply="Type `floatatom` into an Object box."),
        TutorReply(reply="Add the box.", checks=[LessonCheck(source="floatatom", source_kind="object")]),
    ):
        assert "Put → Number" in _lesson_problem(reply, request, {})


def test_reference_does_not_interpret_model_labels_as_markup():
    svg = lesson_reference([LessonCheck(source="<script>text</script>")])[0]["svg"]
    assert "<script>" not in svg
    assert ET.fromstring(svg).find(".//{*}g[@data-pd-label='<script>text</script>']") is not None


def test_reference_help_targets_use_the_operator_and_drawn_box_bounds():
    [preview] = lesson_reference([
        LessonCheck(source="+ 1"),
        LessonCheck(source="pd acid"),
        LessonCheck(source="1", source_kind="message"),
    ])
    assert [(box["label"], box["operator"]) for box in preview["boxes"]] == [
        ("+ 1", "+"), ("pd acid", "pd"), ("1", "message"),
    ]
    canvas = ET.fromstring(preview["svg"])
    for box in preview["boxes"]:
        assert 0 <= box["x"] < box["x"] + box["width"] <= int(canvas.get("width"))
        assert 0 <= box["y"] < box["y"] + box["height"] <= int(canvas.get("height"))


def test_local_pd_help_uses_the_vanilla_reference_for_a_shared_operator(tmp_path):
    original = (
        "#N canvas 0 0 450 300 12;\n"
        "#X text 20 50 Common details \\, with punctuation.;\n"
        "#N canvas 0 0 450 300 reference 0;\n"
        "#X obj 20 40 -;\n#X text 55 40 - subtract two numbers.;\n"
        "#X obj 20 60 +;\n#X text 55 60 - add two numbers.;\n"
        "#X restore 20 80 pd reference;\n"
    )
    (tmp_path / "binops-help.pd").write_text(original)
    help_patch = read_pd_help("+", [tmp_path])
    assert help_patch["filename"] == "binops-help.pd"
    assert help_patch["comments"] == ["- add two numbers.", "Common details, with punctuation."]
    assert help_patch["source"] == original
    assert read_pd_help("../binops", [tmp_path]) is None


def test_help_deduplicates_float_descriptions_with_a_trailing_period(tmp_path):
    original = (
        "#N canvas 0 0 450 300 12;\n"
        "#X obj 20 40 float;\n"
        "#X text 75 40 - store a (floating point) number;\n"
        "#X text 20 65 A bang outputs the stored number.;\n"
        "#N canvas 0 0 450 300 reference 0;\n"
        "#X obj 20 40 float;\n"
        "#X text 75 40 - store a (floating point) number.;\n"
        "#X restore 20 100 pd reference;\n"
    )
    (tmp_path / "float-help.pd").write_text(original)
    help_patch = read_pd_help("f", [tmp_path])
    assert help_patch["comments"] == [
        "- store a (floating point) number.", "A bang outputs the stored number.",
    ]
    assert help_patch["source"] == original


def test_qwen_prose_before_json_keeps_the_reference_checks():
    reply = _parse_tutor_reply(
        'Add the clock.\n\n'
        '{"reply":"Add the clock.","checks":['
        '{"canvas":["drumbeat"],"source":"loadbang","target":"metro 125"}]}',
        [],
    )
    assert reply.reply == "Add the clock."
    previews = lesson_reference(reply.checks)
    assert [p["title"] for p in previews] == ["Main canvas", "drumbeat"]
    assert "<polyline" in previews[1]["svg"]


def test_qwen_acid_lesson_repairs_implicit_box_names():
    reply = _parse_tutor_reply(
        '{"reply":"Build the clock.","checks":['
        '{"source_kind":"subpatch","target":"acidbass"},'
        '{"source_kind":"toggle","canvas":["acidbass"]},'
        '{"source":"metro 125","canvas":["acidbass"]},'
        '{"source_kind":"toggle","target":"metro 125","canvas":["acidbass"],"outlet":0,"inlet":0}]}',
        [],
    )
    assert reply.reply == "Build the clock."
    assert [check.source for check in reply.checks] == ["pd acidbass", "tgl", "metro 125", "tgl"]
    previews = lesson_reference(reply.checks)
    assert [p["title"] for p in previews] == ["Main canvas", "acidbass"]
    assert 'data-pd-label="pd acidbass"' in previews[0]["svg"]
    assert 'data-pd-kind="toggle"' in previews[1]["svg"]
    assert "<polyline" in previews[1]["svg"]

    patch = (
        "#N canvas 0 0 400 250 12;\n#N canvas 0 0 400 250 acidbass 0;\n"
        "#X obj 30 40 tgl;\n#X obj 30 100 metro 125;\n#X connect 0 0 1 0;\n"
        "#X restore 30 40 pd acidbass;\n"
    )
    snapshot = check_patch_snapshot(patch, "acidbass.pd", reply.checks)
    assert all(check["passed"] for check in snapshot["checks"])


def test_qwen_reply_with_unrecoverable_checks_shows_prose():
    previous = [LessonCheck(source="metro 125")]
    reply = _parse_tutor_reply('{"reply":"Check the clock.","checks":[{"target":"unknown"}]}', previous)
    assert reply.reply == "Check the clock."
    assert reply.checks == previous


def test_review_of_a_finished_step_needs_new_checks():
    clock = LessonCheck(source="metro 125")
    request = TalkRequest(messages=[{"role": "user", "content": "Review my patch."}], checks=[clock], review=True)
    evidence = {"valid": True, "checks": [{"passed": True}]}
    reply = TutorReply(reply="Add a step counter.", checks=[clock])
    assert "fresh checks" in _lesson_problem(reply, request, evidence)


def test_live_checker_fails_boxes_that_browser_pd_could_not_create():
    patch = (
        "#N canvas 0 0 400 250 12;\n#N canvas 0 0 400 250 acid 0;\n"
        "#X obj 30 40 mtof;\n#X obj 30 100 cycle~;\n"
        "#X restore 30 40 pd acid;\n"
    )
    checks = [
        LessonCheck(canvas=["acid"], source="mtof"),
        LessonCheck(canvas=["acid"], source="cycle~"),
        LessonCheck(canvas=["acid"], source="mtof", target="cycle~"),
    ]
    result = check_patch_snapshot(patch, "acid.pd", checks, [UnresolvedBox(canvas=[0], index=1)])
    assert [check["passed"] for check in result["checks"]] == [True, False, False]
    assert result["checks"][1]["detail"] == "Box could not be created"
    assert not result["valid"]
    assert "[osc~]" in result["errors"][0]


def test_tutor_rejects_external_objects_and_false_pass_claims():
    request = TalkRequest(messages=[{"role": "user", "content": "Check my patch."}])
    evidence = {"valid": False, "checks": [{"passed": True}, {"passed": False}]}
    external = TutorReply(reply="Add cycle~.", checks=[LessonCheck(source="cycle~")])
    assert "Use [osc~]" in _lesson_problem(external, request, evidence)
    false_pass = TutorReply(reply="Your patch actually passes all 2 checks.")
    assert "passed 1 of 2" in _lesson_problem(false_pass, request, evidence)
    new_step = TutorReply(reply="New step: connect the output.", checks=[LessonCheck(source="dac~")])
    assert "Repair the current step" in _lesson_problem(new_step, request, evidence)


def test_tutor_retries_a_step_that_uses_an_external_counter(monkeypatch):
    tutor = EndpointTutor("http://127.0.0.1:8000/v1", "qwen-test", None)
    request = TalkRequest(
        path="acid.pd",
        patch_text="#N canvas 0 0 400 250 12;\n#X obj 30 100 metro 125;\n",
        checks=[LessonCheck(source="metro 125")],
        messages=[{"role": "user", "content": "The clock is done. What's next?"}],
        review=True,
    )
    responses = iter([
        {"reply": "Next step: type `counter 15`.", "checks": [{"source": "counter 15"}]},
        {
            "reply": "Next step: use f 0 with a + 1 and mod 16 feedback loop.",
            "advance": True,
            "checks": [
                {"source": "metro 125", "target": "f 0"},
                {"source": "f 0", "target": "+ 1"},
                {"source": "+ 1", "target": "mod 16"},
                {"source": "mod 16", "target": "f 0", "inlet": 1},
            ],
        },
    ])
    prompts = []

    def model_response(path, body):
        prompts.append(body["messages"][-1]["content"])
        return {"choices": [{"message": {"content": json.dumps(next(responses))}}]}

    monkeypatch.setattr(tutor, "_request", model_response)
    reply = tutor.teach(request)
    assert "Replace the external counter" in prompts[-1]
    assert reply.checks[-1].target == "f 0"
    assert reply.checks[-1].inlet == 1
    assert "<polyline" in lesson_reference(reply.checks)[0]["svg"]


@pytest.mark.parametrize(("finish_reason", "content"), [("length", None), ("length", '{"reply":'), ("stop", "  ")])
def test_tutor_retries_missing_or_truncated_qwen_output(monkeypatch, finish_reason, content):
    tutor = EndpointTutor("http://127.0.0.1:8000/v1", "qwen-test", None)
    request = TalkRequest(
        path="acid.pd",
        patch_text="#N canvas 0 0 400 250 12;\n#X obj 30 100 metro 125;\n",
        messages=[{"role": "user", "content": "check"}],
    )
    request_options = []

    def model_response(path, body):
        assert "max_tokens" not in body
        request_options.append(body.get("chat_template_kwargs"))
        if len(request_options) == 1:
            return {"choices": [{"finish_reason": finish_reason, "message": {"content": content}}]}
        return {"choices": [{
            "finish_reason": "stop",
            "message": {"content": '{"reply":"The clock box is there.","checks":[{"source":"metro 125"}]}'},
        }]}

    monkeypatch.setattr(tutor, "_request", model_response)
    reply = tutor.teach(request)
    assert request_options == [None, {"enable_thinking": False}]
    assert reply.reply == "The clock box is there."
    assert reply.checks[0].source == "metro 125"


def test_tutor_reports_the_token_limit_if_retry_is_also_truncated(monkeypatch):
    tutor = EndpointTutor("http://127.0.0.1:8000/v1", "qwen-test", None)
    request = TalkRequest(messages=[{"role": "user", "content": "check"}])
    calls = []

    def model_response(path, body):
        calls.append(body)
        return {"choices": [{"finish_reason": "length", "message": {"content": None}}]}

    monkeypatch.setattr(tutor, "_request", model_response)
    with pytest.raises(RuntimeError, match="response token limit"):
        tutor.teach(request)
    assert len(calls) == 2


def test_compacted_conversation_keeps_the_goal_instructions_and_exact_checks():
    request = TalkRequest(
        goal="Build a 16-step acid bass with accents and slides.",
        instructions="Wire mod 16 to the right inlet of f 0.",
        checks=[LessonCheck(canvas=["acid"], source="mod 16", target="f 0", inlet=1)],
        messages=[
            {"role": "assistant" if index % 2 else "user", "content": f"Turn {index}"}
            for index in range(23)
        ] + [{"role": "user", "content": "Check the cord now."}],
    )
    evidence = {"valid": True, "checks": [{"passed": False, "detail": "Cord not found"}]}
    prompt = _lesson_messages(request, evidence)
    context = json.loads(prompt[1]["content"].partition(": ")[2])
    assert context["goal"] == request.goal
    assert context["current_instructions"] == request.instructions
    assert context["checklist"] == [{"canvas": ["acid"], "source": "mod 16", "target": "f 0", "inlet": 1}]
    assert context["latest_patch"] == evidence
    assert [message["content"] for message in prompt[2:]] == [
        "Turn 19", "Turn 20", "Turn 21", "Turn 22", "Check the cord now.",
    ]


def test_qwen_gets_patch_changes_since_its_previous_review(monkeypatch):
    tutor = EndpointTutor("http://127.0.0.1:8000/v1", "qwen-test", None)
    blank_clock = "#N canvas 0 0 400 250 12;\n#X obj 30 40 tgl;\n#X obj 30 100 metro 125;\n"
    wired_clock = blank_clock + "#X connect 0 0 1 0;\n"
    request = TalkRequest(
        path="acid.pd",
        patch_text=blank_clock,
        checks=[LessonCheck(source="tgl", target="metro 125")],
        messages=[{"role": "user", "content": "Did I fix the wire?"}],
    )
    seen = []

    def model_response(path, body):
        context = json.loads(body["messages"][1]["content"].partition(": ")[2])
        seen.append(context["latest_patch"].get("patch_changes"))
        return {"choices": [{"message": {"content": '{"reply":"I checked the clock."}'}}]}

    monkeypatch.setattr(tutor, "_request", model_response)
    initial = tutor.teach(request)
    assert initial.reviewed_patch.checks[0].passed is False
    edited_request = request.model_copy(update={
        "patch_text": wired_clock, "previous_review": initial.reviewed_patch,
    })
    edited = tutor.teach(edited_request)
    unchanged_request = edited_request.model_copy(update={"previous_review": edited.reviewed_patch})
    tutor.teach(unchanged_request)
    tutor.teach(request.model_copy(update={"previous_review": edited.reviewed_patch}))

    cord = "[tgl] outlet 1 → [metro 125] inlet 1"
    assert seen == [
        None,
        {"revision_changed": True, "now_passing": [cord], "now_failing": []},
        {"revision_changed": False, "now_passing": [], "now_failing": []},
        {"revision_changed": True, "now_passing": [], "now_failing": [cord]},
    ]
