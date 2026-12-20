from xml.etree import ElementTree as ET

from pd_bottlerocket.models import PatchSpec, VANILLA_OBJECTS
from pd_bottlerocket.pd_file import render_pd
from pd_bottlerocket.render import render_svg
from pd_bottlerocket.server import explain_pd_diagram
from pd_bottlerocket.verbose_comments import OBJECT_NOTES


def _patch(verbose: bool = False) -> PatchSpec:
    return PatchSpec.model_validate({
        "verbose_comments": verbose,
        "nodes": [{"id": "voice", "kind": "subpatch", "label": "voice", "patch": {
            "nodes": [
                {"id": "entry", "kind": "object", "label": "inlet"},
                {"id": "split", "kind": "object", "label": "unpack f f f f f"},
                {"id": "other", "kind": "object", "label": "unpack f f f f f"},
                {"id": "compare", "kind": "object", "label": "expr $f1 >= 96", "note": "Change this for a different threshold."},
                {"id": "step", "kind": "object", "label": "mod 5"},
            ],
            "connections": [{"source": "entry", "target": "split"}, {"source": "split", "target": "compare"}],
        }}],
    })


def test_verbose_comments_are_off_by_default() -> None:
    assert PatchSpec.model_validate({"nodes":[{"id": "entry", "kind": "object", "label": "inlet"}]}).verbose_comments is False
    spec = _patch()
    for output in (render_pd(spec), render_svg(spec), explain_pd_diagram(spec)):
        assert "rightmost outlet first" not in output


def test_verbose_comments_cover_each_instance_in_nested_canvases() -> None:
    spec = _patch(True)
    native = render_pd(spec)
    annotations = [line for line in native.splitlines() if line.startswith("#X text")]
    assert len([line for line in annotations if "unpack f f f f f:" in line]) == 2
    assert len([line for line in annotations if "Receives control messages" in line]) == 1
    assert len([line for line in annotations if "at least 96" in line]) == 1
    assert len([line for line in annotations if "0 through 4" in line]) == 1
    assert "Change this for a different threshold." in native
    assert "#X connect 1 0 3 0;" in native
    svg = ET.fromstring(render_svg(spec))
    split_headings = [line.text for line in svg.iterfind(".//{*}text[@class='annotation-heading']")
                      if "unpack f f f f f" in (line.text or "")]
    assert len(split_headings) == 2
    assert "the rightmost outlet first" in explain_pd_diagram(spec)


def test_verbose_reference_covers_the_supported_catalog() -> None:
    assert VANILLA_OBJECTS <= OBJECT_NOTES.keys()
