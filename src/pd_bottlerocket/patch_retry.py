"""Keep recent rejected graphs in memory so the next call can send only repairs."""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass, replace
import re
from secrets import token_urlsafe
from threading import Lock

from pydantic import BaseModel, Field, ValidationError

from .models import PatchSpec


_EDIT_PATH = re.compile(
    r"spec((?:\.nodes\[\d+\]\.patch)*)"
    r"(?:\.connections\[(\d+)\]\.(source|target|inlet|outlet)|\.nodes\[(\d+)\]\.label)"
)
_SUBPATCH_INDEX = re.compile(r"\.nodes\[(\d+)\]\.patch")


class PatchEdit(BaseModel):
    """Replace one connection field or object label in a rejected graph."""

    path: str = Field(
        min_length=1, max_length=240, pattern="^" + _EDIT_PATH.pattern + "$",
        description="Exact spec path from repair feedback, for example spec.connections[2].inlet",
    )
    value: str | int


@dataclass(frozen=True)
class PatchDraft:
    spec: PatchSpec
    filename: str
    include_svg: bool
    quiet_after_ms: int | None
    stop_after_ms: int | None


_drafts: OrderedDict[str, PatchDraft] = OrderedDict()
_draft_lock = Lock()


def remember_draft(draft: PatchDraft) -> str:
    key = token_urlsafe(12)
    with _draft_lock:
        _drafts[key] = draft
        if len(_drafts) > 16:
            _drafts.popitem(last=False)
    return key


def repair_draft(key: str, edits: list[PatchEdit]) -> PatchDraft:
    with _draft_lock:
        draft = _drafts.get(key)
        if draft is not None:
            _drafts.move_to_end(key)
    if draft is None:
        raise ValueError("This retry_id is unavailable. Submit the full spec to this MCP process.")
    raw = draft.spec.model_dump()
    for edit in edits:
        match = _EDIT_PATH.fullmatch(edit.path)
        if match is None:
            raise ValueError(f"Cannot replace {edit.path}. Edit a cord field or an object's label.")
        subpatches, cord_index, field, node_index = match.groups()
        canvas = raw
        try:
            for index in _SUBPATCH_INDEX.findall(subpatches):
                canvas = canvas["nodes"][int(index)]["patch"]
            if cord_index is not None:
                canvas["connections"][int(cord_index)][field] = edit.value
            else:
                canvas["nodes"][int(node_index)]["label"] = edit.value
        except (IndexError, KeyError, TypeError) as exc:
            raise ValueError(f"Repair path {edit.path} does not exist in this draft.") from exc
    try:
        return replace(draft, spec=PatchSpec.model_validate(raw))
    except ValidationError as exc:
        violations = exc.errors(include_input=False, include_url=False, include_context=False)
        first = violations[0]
        location = ".".join(str(part) for part in first["loc"])
        raise ValueError(f"Repair did not validate at spec{'.' + location if location else ''}: {first['msg']}") from exc


def discard_draft(key: str) -> None:
    with _draft_lock:
        _drafts.pop(key, None)
