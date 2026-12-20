from xml.etree import ElementTree as ET

from pd_bottlerocket.lesson_reference import lesson_reference
from pd_bottlerocket.patch_checker import LessonCheck, check_patch_snapshot
from pd_bottlerocket.tutor import _parse_tutor_reply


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


def test_reference_does_not_interpret_model_labels_as_markup():
    svg = lesson_reference([LessonCheck(source="<script>text</script>")])[0]["svg"]
    assert "<script>" not in svg
    assert ET.fromstring(svg).find(".//{*}g[@data-pd-label='<script>text</script>']") is not None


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
