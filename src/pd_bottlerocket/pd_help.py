"""Read the documentation comments from locally installed Vanilla Pd help patches."""

from __future__ import annotations

from collections.abc import Sequence
import os
from pathlib import Path
import re

from .models import VANILLA_OBJECTS
from .patch_checker import RECORD, _box_label
from .pd_validation import find_pd_binary


# Several classes share an upstream help patch, even when their box text differs.
_TOPICS = {
    "acoustics": "dbtorms ftom mtof rmstodb",
    "acoustics-tilde": "dbtorms~ ftom~ mtof~ rmstodb~",
    "adc~_dac~": "adc~ dac~",
    "binops": "+ - * / max min log pow",
    "binops-other": "!= % & && < << <= == > >= >> div mod | ||",
    "binops-tilde": "+~ -~ *~ /~ max~ min~ log~ pow~",
    "block~": "switch~",
    "canvas": "pd",
    "delay": "del",
    "delay-tilde-objects": "delread4~ delread~ delwrite~ vd~",
    "expr": "expr~ fexpr~",
    "float": "f",
    "fudi-format-parse": "fudiformat fudiparse",
    "gui-boxes": "floatatom",
    "inlet-outlet": "inlet inlet~ outlet outlet~",
    "int": "i",
    "midi": "bendin bendout ctlin ctlout midiin midiout notein noteout pgmin pgmout polytouchin polytouchout touchin touchout",
    "netsend-receive": "netreceive netsend",
    "osc-format-parse": "oscformat oscparse",
    "select": "sel",
    "send-receive": "r receive s send",
    "send-receive-tilde": "r~ receive~ s~ send~",
    "sliders": "hsl vsl",
    "symbol": "symbolatom",
    "text-object": "text",
    "throw~-catch~": "catch~ throw~",
    "toggle": "tgl",
    "trigger": "t",
    "trigonometric": "atan atan2 cos sin tan",
    "unops": "abs exp sqrt wrap",
    "unops-tilde": "exp~ sqrt~ wrap~",
    "value": "v",
}
_ALIASES = {name: topic for topic, names in _TOPICS.items() for name in names.split()}
_ALIASES.update({"b": "bang", "table": "canvas"})
_OPERATORS = VANILLA_OBJECTS | _ALIASES.keys() | {"message", "bng", "nbx", "gui-boxes"}
_HELP_MAX_BYTES = 250_000


def help_directories(editor: Path | None) -> tuple[Path, ...]:
    directories = []
    if configured := os.environ.get("PD_TUTOR_HELP_DIR"):
        directories.append(Path(configured).expanduser())
    pd_roots = []
    if editor:
        pd_roots.extend(sorted((editor.parent / ".build").glob("pure-data-*"), reverse=True))
    if binary := find_pd_binary():
        pd_roots.extend((binary.resolve().parent.parent, binary.parent.parent))
    pd_roots.extend((Path("/usr/share/puredata"), Path("/usr/lib/puredata")))
    for root in pd_roots:
        directories.extend((root / "doc" / "5.reference", root / "extra"))
    return tuple(dict.fromkeys(path.resolve() for path in directories if path.is_dir()))


def _help_comments(source: str, operator: str) -> list[str]:
    depth = 0
    in_reference = False
    comments = {False: [], True: []}
    boxes = {False: [], True: []}
    for match in RECORD.finditer(source):
        fields = match.group().strip().split(maxsplit=4)
        if fields[:2] == ["#N", "canvas"]:
            depth += 1
            if depth == 2:
                in_reference = fields[-1].split()[-2:-1] == ["reference"]
        elif fields[:2] == ["#X", "restore"]:
            if depth == 2:
                in_reference = False
            depth -= 1
        elif (depth == 1 or depth == 2 and in_reference) and len(fields) == 5 and fields[0] == "#X":
            _, kind, x, y, text = fields
            if kind not in {"obj", "text"} or not x.lstrip("-").isdigit() or not y.lstrip("-").isdigit():
                continue
            label = re.sub(r"\s+([,;])", r"\1", _box_label(text))
            if kind == "text" and label and not label.lower().startswith(
                ("see also:", "<= click", "click =>", "updated for pd", "- abbreviation")
            ):
                comments[in_reference].append((int(y), int(x), label))
            elif kind == "obj" and label:
                boxes[in_reference].append((int(y), int(x), label.split(maxsplit=1)[0]))

    # Shared help files place an operator's description to the right of its box.
    topics = {operator, _ALIASES.get(operator, operator)}
    descriptions = []
    for reference in (True, False):
        for y, x, text in sorted(comments[reference]):
            if not text.startswith("- "):
                continue
            nearest_box = max(
                ((box_x, name) for box_y, box_x, name in boxes[reference]
                 if abs(y - box_y) <= 5 and 0 < x - box_x <= 150),
                default=(0, ""),
            )
            if nearest_box[1] in topics:
                descriptions.append(text)
    unique = {}
    for text in (*descriptions, *(text for _, _, text in sorted(comments[False]))):
        # Some help patches repeat a reference description with different punctuation.
        unique.setdefault(text.removesuffix("."), text)
    return list(unique.values())


def read_pd_help(operator: str, directories: Sequence[Path]) -> dict | None:
    if operator not in _OPERATORS:
        return None
    filename = f"{_ALIASES.get(operator, operator)}-help.pd"
    for directory in directories:
        for path in (directory / filename, directory / _ALIASES.get(operator, operator) / filename):
            try:
                resolved = path.resolve()
                if not resolved.is_relative_to(directory) or not resolved.is_file():
                    continue
                with resolved.open("rb") as stream:
                    content = stream.read(_HELP_MAX_BYTES + 1)
                if len(content) > _HELP_MAX_BYTES:
                    continue
                source = content.decode("utf-8-sig")
            except (OSError, UnicodeError, ValueError):
                continue
            return {"filename": filename, "comments": _help_comments(source, operator), "source": source}
    return None
