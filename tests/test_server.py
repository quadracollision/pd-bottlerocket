import asyncio
from pathlib import Path

import pytest

from pd_bottlerocket import server
from pd_bottlerocket.server import mcp


def test_server_registers_expected_tools() -> None:
    tools = asyncio.run(mcp.list_tools())
    names = {tool.name for tool in tools}
    assert names == {
        "check_pd_patch",
        "create_pd_patch",
        "explain_pd_diagram",
        "list_pd_put_items",
        "list_pd_vanilla_objects",
        "list_pd_templates",
        "render_pd_diagram",
        "render_pd_template",
    }
    render_tool = next(tool for tool in tools if tool.name == "render_pd_diagram")
    assert "Never use [counter]" in (render_tool.description or "")
    assert "fix the specification and retry" in (render_tool.description or "")
    assert "list_pd_vanilla_objects with a category" in (render_tool.description or "")
    assert "list_pd_put_items" in (render_tool.description or "")
    assert "does not write a .pd file" in (render_tool.description or "")
    create_tool = next(tool for tool in tools if tool.name == "create_pd_patch")
    assert "in one tool call" in (create_tool.description or "")
    assert "not the language model" in (create_tool.description or "")


def test_vanilla_catalog_exposes_counter_recipe_without_counter_object() -> None:
    catalog = server.list_pd_vanilla_objects()

    assert "counter" not in catalog["objects"]
    assert {"f", "mod", "osc~", "vline~"}.issubset(catalog["objects"])
    assert catalog["recipes"]["n_step_counter"] == ["f", "+ 1", "mod N"]


def test_object_categories_partition_supported_names() -> None:
    index = server.list_pd_vanilla_objects("index")
    names = [name for group in index["categories"]
             for name in server.list_pd_vanilla_objects(group["name"])["objects"]]
    assert len(names) == len(set(names))
    assert set(names) == set(server.list_pd_vanilla_objects()["objects"])
    timing = server.list_pd_vanilla_objects("timing")["objects"]
    assert "metro" in timing
    assert "osc~" not in timing


def test_put_menu_distinguishes_a_number_box_from_an_object() -> None:
    menu = server.list_pd_put_items("boxes")["sections"]
    assert list(menu) == ["boxes"]
    items = {item["menu_label"]: item for item in menu["boxes"]}
    assert items["Number"]["kind"] == "number"
    assert items["Number"]["mac_shortcut"] == "⌘3"
    assert items["List"]["can_generate"] is False
    assert "metro" not in items


def test_render_template_opens_svg_without_writing_pd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    opened: list[Path] = []
    monkeypatch.setattr(server, "open_diagram", lambda path: not opened.append(path))

    result = server.render_pd_template("audio_test", "audio-test.svg")

    assert opened == [tmp_path / "audio-test.svg"]
    assert result["opened"] is True
    assert not (tmp_path / "audio-test.pd").exists()


def test_render_template_accepts_filename_stem(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    monkeypatch.setattr(server, "open_diagram", lambda _path: True)

    result = server.render_pd_template("audio_test", "_test_kick_template")

    assert result["path"] == str(tmp_path / "_test_kick_template.svg")
    assert not (tmp_path / "_test_kick_template.pd").exists()


def test_create_pd_patch_is_direct_programmatic_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    monkeypatch.setattr(server, "open_diagram", lambda _path: True)
    monkeypatch.setattr(
        server,
        "write_runtime_validated_pd",
        lambda spec, pd: (
            tmp_path / pd,
            {"validator": "test-pd", "diagnostics": "", "status": "accepted"},
        ),
    )
    (tmp_path / "preview.pd").write_text("#N canvas 0 0 640 480 12;\n", encoding="utf-8")
    spec = server.PatchSpec.model_validate(server.get_template("audio_test"))

    result = server.create_pd_patch(spec, "preview", include_svg=True)

    assert result["pd_path"] == str(tmp_path / "preview.pd")
    assert result["svg_path"] == str(tmp_path / "preview.svg")
    assert result["opened"] is True
    assert result["runtime_validation"]["status"] == "accepted"
    assert (tmp_path / "preview.pd").exists()


def test_create_pd_patch_can_skip_svg(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PD_DIAGRAM_OUTPUT_DIR", str(tmp_path))
    monkeypatch.setattr(
        server,
        "write_runtime_validated_pd",
        lambda spec, pd: (tmp_path / pd, {"status": "accepted"}),
    )
    spec = server.PatchSpec.model_validate(server.get_template("audio_test"))

    result = server.create_pd_patch(spec, "native-only.pd", include_svg=False)

    assert result["pd_path"] == str(tmp_path / "native-only.pd")
    assert "svg_path" not in result


def test_create_pd_patch_surfaces_runtime_diagnostics(monkeypatch) -> None:
    from mcp.server.mcpserver.exceptions import ToolError

    def reject(*_args):
        raise ValueError("Pure Data audio probe found a bad inlet")

    monkeypatch.setattr(server, "write_runtime_validated_pd", reject)
    with pytest.raises(ToolError, match="audio probe found a bad inlet"):
        asyncio.run(mcp.call_tool("create_pd_patch", {
            "spec": server.get_template("audio_test"), "include_svg": False,
        }))

