"""MCP tools for creating and explaining Pure Data diagrams."""

from __future__ import annotations

import re
from typing import Annotated

from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from pydantic import Field

from .catalog import ObjectCategory, PutSection, object_catalog, put_catalog
from .failure_log import log_tool_failures
from .models import PatchSpec
from .patch_checker import LessonCheck, check_saved_patch
from .patch_retry import PatchDraft, PatchEdit, discard_draft, remember_draft, repair_draft
from .pd_file import write_runtime_validated_pd
from .performance import timed_phase, trace_mcp_call
from .render import layout_patch, open_diagram, write_svg
from .repair_feedback import preflight_port_error, repair_feedback
from .templates import TEMPLATE_SUMMARIES, TEMPLATES, get_template
from .verbose_comments import explain_box


mcp = MCPServer(
    "pd-bottlerocket",
    version="0.9.0",
    instructions=(
        "Create executable Pure Data Vanilla patches with create_pd_patch. That single tool call validates "
        "a typed graph, serializes it to native .pd syntax, loads it in Pure Data, renders its dac~ inputs "
        "to a temporary WAV, and only saves it if the audio is audible and unclipped. "
        "Use nested subpatch nodes to organize larger patches into separate canvases. "
        "Enable spec.verbose_comments only when the user asks for verbose comments. "
        "Use the built-in list_pd_put_items catalog for menu items. Call "
        "list_pd_vanilla_objects with a category for names typed into an Object box. "
        "Do not invent object names. "
        "Never use the non-Vanilla [counter] object. Build counters from [f], [+ 1], and [mod N], "
        "with [mod N] feeding the right inlet of [f]. Always distinguish object boxes, message boxes, "
        "GUI controls, numbers, and comments. Prefer a curated template when one fits. If a render call "
        "is rejected, correct the specification and call the tool again before replying to the user."
    ),
    middleware=[trace_mcp_call, log_tool_failures],
)


SUBPATCH_GUIDANCE = """For a nested canvas, use kind='subpatch', a label such as
'drum-voice' (no 'pd ' prefix), and a patch object with its own nodes and
connections. Put inlet/inlet~ and outlet/outlet~ object nodes inside it. The
order of inlet nodes and the order of outlet nodes in that child list determine
its zero-based ports. Connect to the subpatch node's ports from its parent.
Node IDs and connections are local to each canvas. Child canvases can nest again."""

RENDER_TOOL_DESCRIPTION = f"""Open a Pd-style SVG with a readable patch layout and teaching comments.

The SVG lays boxes out in signal-flow order and keeps patch cords clear of the
boxes and comments. The renderer explains familiar stages automatically.
Supply short comment nodes for patch-specific explanations and a note on an
individual box when a beginner needs to know what its arguments or ports do.
Set spec.verbose_comments=true to explain every box with one numbered note.

This preview tool does not write a .pd file. To make an executable patch, call
create_pd_patch instead; it directly generates and load-tests native .pd syntax.

Use list_pd_vanilla_objects with a category to find accepted Object box names.
Use list_pd_put_items for menu items like Message, Number, and Toggle.

Do not invent names. Never use [counter]; for an N-step counter, connect
[f] -> [+ 1] -> [mod N], then connect [mod N] to inlet 1 of [f]. If validation
rejects a call, fix the specification and retry this tool before responding.
Use kind='message' for message boxes and toggle/bang/number/slider/comment for the
corresponding Pd UI elements. Connection inlet/outlet indexes are zero-based.

{SUBPATCH_GUIDANCE}
"""

CREATE_PATCH_DESCRIPTION = f"""Create a validated, executable Pure Data Vanilla .pd patch in one tool call.

Submit the typed graph as spec. This tool, not the language model, serializes the
graph to .pd syntax, loads it with the installed Pure Data runtime, and writes the
file only after syntax, wiring, semantic, and offline audio-output acceptance.
The audio probe starts toggles/bangs, captures the signals feeding dac~ in any canvas, and
rejects missing, silent, or clipped output. Set include_svg=true for an SVG preview.
Set spec.verbose_comments=true to add one numbered explanation per box to the
patch and its optional SVG. Verbose comments default to off.
For one-shot sounds, set quiet_after_ms to also require silence after that time.
To test a single start/stop toggle, set stop_after_ms and a later quiet_after_ms.
The probe starts the toggle, turns it off at stop_after_ms and checks the tail.

Use list_pd_vanilla_objects with a category to find accepted Object box names.
Use list_pd_put_items for menu items like Message, Number, and Toggle.

Do not invent names. Never use [counter]; for an N-step counter, connect
[f] -> [+ 1] -> [mod N], then connect [mod N] to inlet 1 of [f]. Use
kind='message' for message boxes and toggle/bang/number/slider/comment for their Pd UI
forms. Connection inlet/outlet indexes are zero-based. If validation rejects the
call, use the reported node IDs and spec paths to make the smallest repair
before calling create_pd_patch again. When a failure includes a retry_id,
call again with only retry_id and edits (each edit has a path and value).
This reuses the draft and output settings in the same MCP process. Use a
full spec for changes that add or remove boxes or cords. Horizontal sliders use
kind='slider', label, minimum, maximum, and value (the initial setting).
Use vcf~ inlet 1 for audio-rate cutoff modulation and inlet 2 for float Q.
Set a positive Q, such as vcf~ 4, for an audible filter.
Multi-stage ramp messages need comma-separated segments, such as '220 0, 40 160'.
Use vline~ when segments have a third delay argument. Frequency
signals connect to inlet 0 of osc~ and phasor~; inlet 1 is phase reset. A metro
must have a start/control connection on inlet 0, while tempo belongs on inlet 1.
For attack/decay vline~ envelopes, delay the decay until the attack completes,
for example '1 4, 0 240 4'. FM depth/index envelopes control a *~ multiplier,
not an oscillator frequency inlet.

{SUBPATCH_GUIDANCE}
"""


def _default_filename(title: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
    return f"{slug or 'pd-patch'}.svg"


def _normalize_svg_filename(filename: str | None, default: str) -> str:
    """Accept a safe filename stem and append .svg for model convenience."""
    if filename is None:
        return default
    if "/" in filename or "\\" in filename or filename in {".", ".."}:
        raise ValueError("filename must not contain a path")
    return filename if filename.endswith(".svg") else f"{filename}.svg"


def _normalize_pd_filename(filename: str | None, default: str) -> str:
    """Accept a safe filename stem and append .pd for model convenience."""
    if filename is None:
        return default
    if "/" in filename or "\\" in filename or filename in {".", ".."}:
        raise ValueError("filename must not contain a path")
    return filename if filename.endswith(".pd") else f"{filename}.pd"


def _result(path, spec: PatchSpec) -> dict:
    return {
        "title": spec.title,
        "path": str(path),
        "file_uri": path.as_uri(),
        "node_count": len(spec.nodes),
        "connection_count": len(spec.connections),
        "opened": open_diagram(path),
        "legend": {
            "blue": "Pd object box (create with Command-1 on macOS)",
            "orange": "message box (create with Command-2 on macOS)",
            "purple": "GUI control from the Put menu",
            "green": "number box (create with Command-3 on macOS)",
            "thick_blue_cable": "audio-rate signal connection",
            "thin_dark_cable": "control/message connection",
        },
    }


@mcp.tool()
def list_pd_templates() -> dict[str, str]:
    """List the curated Pure Data lesson diagrams available to render."""
    return TEMPLATE_SUMMARIES


@mcp.tool()
def list_pd_put_items(section: PutSection | None = None) -> dict:
    """List Pd's Put menu entries, macOS shortcuts, and which this server can generate."""
    return put_catalog(section)


@mcp.tool()
def list_pd_vanilla_objects(category: ObjectCategory = "all") -> dict:
    """List Object box names from this server's built-in Vanilla Pd catalog.

    Use a category for a short list or index for available groups.
    """
    catalog = object_catalog(category)
    if category == "all":
        catalog["subpatch"] = SUBPATCH_GUIDANCE
        catalog["slider"] = {"kind": "slider", "label": "Pitch Hz", "minimum": 30, "maximum": 400, "value": 100}
    return catalog


@mcp.tool()
def render_pd_template(template_name: str, filename: str | None = None) -> dict:
    """Render and open an SVG documentation preview of a curated patch."""
    spec = PatchSpec.model_validate(get_template(template_name))
    svg_filename = _normalize_svg_filename(filename, f"{template_name}.svg")
    path = write_svg(spec, svg_filename)
    return _result(path, spec)


@mcp.tool(description=RENDER_TOOL_DESCRIPTION)
def render_pd_diagram(spec: PatchSpec, filename: str | None = None) -> dict:
    """Validate a Pure Data Vanilla patch and write an SVG documentation preview.

    Never use [counter], which is not a Vanilla object. For an N-step counter,
    connect [f] -> [+ 1] -> [mod N], then connect [mod N] to inlet 1 of [f].
    If validation rejects a call, fix the specification and retry this tool
    before responding to the user.

    Use kind='object' only for boxes created with Command-1. Use kind='message'
    for message boxes, and toggle/bang/number/comment for their real Pd UI forms.
    Connections name source/target node ids and zero-based outlet/inlet numbers.
    """
    svg_filename = _normalize_svg_filename(filename, _default_filename(spec.title))
    path = write_svg(spec, svg_filename)
    return _result(path, spec)


@mcp.tool(description=CREATE_PATCH_DESCRIPTION)
def create_pd_patch(
    spec: PatchSpec | None = None,
    filename: str | None = None,
    include_svg: bool = True,
    quiet_after_ms: Annotated[int, Field(ge=50, le=4500)] | None = None,
    stop_after_ms: Annotated[int, Field(ge=50, lt=4500)] | None = None,
    retry_id: str | None = None,
    edits: list[PatchEdit] | None = None,
) -> dict:
    """Programmatically generate, load-test, and save a native Pure Data patch."""
    try:
        if retry_id is None:
            if spec is None or edits is not None:
                raise ValueError("Provide spec for a new patch, or provide retry_id and edits for a small repair.")
            default_pd = f"{_default_filename(spec.title)[:-4]}.pd"
            pd_filename = _normalize_pd_filename(filename, default_pd)
            draft = PatchDraft(spec, pd_filename, include_svg, quiet_after_ms, stop_after_ms)
        else:
            if (
                spec is not None or not edits or filename is not None or not include_svg
                or quiet_after_ms is not None or stop_after_ms is not None
            ):
                raise ValueError("A repair takes only retry_id and edits. It keeps the original output settings.")
            draft = repair_draft(retry_id, edits)
    except ValueError as exc:
        raise ToolError(str(exc)) from exc

    spec = draft.spec
    port_error = preflight_port_error(spec)
    try:
        if port_error:
            raise ValueError(port_error)
        options = {"quiet_after_ms": draft.quiet_after_ms} if draft.quiet_after_ms is not None else {}
        if draft.stop_after_ms is not None:
            options["stop_after_ms"] = draft.stop_after_ms
        pd_path, validation = write_runtime_validated_pd(spec, draft.filename, **options)
    except ValueError as exc:
        message = repair_feedback(spec, str(exc))
        if port_error or message != str(exc):
            message += f"\nRetry with retry_id={remember_draft(draft)!r} and edits containing path and value."
        raise ToolError(message) from exc
    if retry_id is not None:
        discard_draft(retry_id)
    result = {
        "title": spec.title,
        "pd_path": str(pd_path),
        "pd_file_uri": pd_path.as_uri(),
        "node_count": len(spec.nodes),
        "connection_count": len(spec.connections),
        "runtime_validation": validation,
    }
    if draft.include_svg:
        with timed_phase("svg_render"):
            svg_path = write_svg(spec, f"{pd_path.stem}.svg")
        with timed_phase("open_preview"):
            opened = open_diagram(svg_path)
        result.update(
            {
                "svg_path": str(svg_path),
                "svg_file_uri": svg_path.as_uri(),
                "opened": opened,
            }
        )
    return result


@mcp.tool()
def check_pd_patch(
    path: str, checks: list[LessonCheck] | None = None, runtime: bool = False, audio: bool = False,
) -> dict:
    """Read a saved .pd file inside the configured directory and check the current lesson step.

    Check one box or one exact cord per check. Canvas is a list of subpatch names,
    and ports in arguments are zero-based. Partial patches do not need audio.
    Enable runtime to load, or audio to load and check dac~ output. Use either
    option only when the user asks to run their trusted patch in Vanilla Pd.
    """
    try:
        return check_saved_patch(path, checks, runtime=runtime, audio=audio)
    except (OSError, ValueError) as exc:
        raise ToolError(str(exc)) from exc


@mcp.tool()
def explain_pd_diagram(spec: PatchSpec) -> str:
    """Explain exactly what to create and how to wire a Pure Data patch."""
    return "\n".join(_explain_canvas(spec))


def _explain_canvas(spec: PatchSpec, canvas_name: str | None = None, *, verbose: bool = False) -> list[str]:
    verbose = verbose or spec.verbose_comments
    create_groups: dict[str, list[str]] = {}
    for node in spec.nodes:
        create_groups.setdefault(node.kind, []).append(node.display_label)
    shortcuts = {
        "object": "Command-1 / Put → Object",
        "message": "Command-2 / Put → Message",
        "number": "Command-3 / Put → Number",
        "slider": "Put → Hslider",
        "toggle": "Put → Toggle",
        "bang": "Put → Bang",
        "comment": "Command-5 / Put → Comment",
        "subpatch": "Create a Pd object box with the given name, then open it",
    }
    heading = f"## Inside {canvas_name}" if canvas_name else f"# {spec.title}"
    lines = [heading, "", "Create these elements:"]
    for kind, labels in create_groups.items():
        rendered = ", ".join(f"`{label}`" for label in labels)
        lines.append(f"- {kind.title()} ({shortcuts[kind]}): {rendered}")
    lines.extend(["", "Connect them:"])
    by_id = {node.id: node for node in spec.nodes}
    for edge in spec.connections:
        source = by_id[edge.source].display_label
        target = by_id[edge.target].display_label
        lines.append(
            f"- `{source}` outlet {edge.outlet + 1} → `{target}` inlet {edge.inlet + 1}"
        )
    if verbose:
        lines.extend(["", "What each box does:"])
        for node_id, number in layout_patch(spec, verbose=True).note_numbers.items():
            node = by_id[node_id]
            lines.append(f"{number}. `{node.display_label}` — {explain_box(node)}")
    for node in spec.nodes:
        if node.patch is not None:
            path = f"{canvas_name} / {node.display_label}" if canvas_name else node.display_label
            lines.extend(["", *_explain_canvas(node.patch, path, verbose=verbose)])
    return lines


@mcp.resource("pd-bottlerocket://element-guide")
def element_guide() -> str:
    """The visual vocabulary used by the diagram renderer."""
    return """# Pure Data element guide

- **Object**: rectangular blue box; create with Command-1 on macOS.
- **Message**: orange box with a folded corner; create with Command-2.
- **Toggle/Bang**: purple GUI control; create from the Put menu.
- **Number**: green five-sided number box; create with Command-3.
- **Comment**: unboxed explanatory text; create with Command-5.
- **Thin dark cable**: control messages.
- **Thick blue cable**: audio-rate signals, normally involving names ending in `~`.
"""


@mcp.prompt()
def learn_pd_patch(goal: str = "build a 5/4 kick", path: str | None = None) -> str:
    """Guide a learner through building a patch in Pd and checking their saves."""
    return (
        f"Guide the user as they manually {goal} in Vanilla Pd. "
        "Teach one construction step at a time and wait for the user to save. "
        "Use list_pd_put_items to distinguish menu entries from names typed into Object boxes. "
        "Use check_pd_patch to inspect their actual saved file and verify only the boxes and "
        "cords this step needs. Report the exact inlet or outlet and what it does. "
        "Ask the user to fix a failed check before advancing. Do not generate or edit their patch. "
        + (f"The saved file is {path}." if path else "Ask for the saved .pd path when needed.")
    )


@mcp.prompt()
def teach_pd_patch(goal: str = "make a first beat") -> str:
    """Prompt an MCP host to teach Pd with an accurate diagram first."""
    return (
        f"Teach a complete beginner to {goal} in Pure Data Vanilla. "
        "First choose or construct the smallest useful patch and call create_pd_patch. "
        "Then call explain_pd_diagram. Explicitly name which elements "
        "are objects, messages, GUI controls, and numbers. Introduce no more than one new idea at a time."
    )


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()

