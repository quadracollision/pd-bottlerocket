"""Small lookup groups for Pd's Put menu and typed object names."""

from __future__ import annotations

from typing import Literal

from .models import VANILLA_OBJECTS


PutSection = Literal["boxes", "controls", "data"]
ObjectCategory = Literal[
    "index", "all", "timing", "control", "arithmetic", "routing", "oscillators", "effects",
    "signal_math", "arrays", "io", "utilities",
]

# These are the Put menu labels, with the macOS shortcuts shown by Pd.
PUT_ITEMS = {
    "boxes": (
        ("Object", "⌘1", "object"),
        ("Message", "⌘2", "message"),
        ("Number", "⌘3", "number"),
        ("List", "⌘4", None),
        ("Symbol", None, None),
        ("Comment", "⌘5", "comment"),
    ),
    "controls": (
        ("Bang", "⇧⌘B", "bang"),
        ("Toggle", "⇧⌘T", "toggle"),
        ("Number2", "⇧⌘N", None),
        ("Vslider", "⇧⌘V", None),
        ("Hslider", "⇧⌘J", "slider"),
        ("Vradio", "⇧⌘D", None),
        ("Hradio", "⇧⌘I", None),
        ("VU Meter", "⇧⌘U", None),
        ("Canvas", "⇧⌘C", None),
    ),
    "data": (
        ("Array", "⇧⌘A", None),
        ("Scalar", None, None),
    ),
}

OBJECT_GROUPS = {
    "timing": ("Clock, counters, and scheduled messages", "delay del f float loadbang metro mod pipe realtime timer until"),
    "control": ("Comparisons, numeric storage, and random values",
                "== != > < >= <= & | && || << >> bag change clip i int random stripnote swap v value"),
    "arithmetic": ("Control-rate math and unit conversions",
                   "+ - * / % abs atan atan2 cos div exp ftom log max min mtof pow rmstodb sin sqrt tan wrap"),
    "routing": ("Route and pack control messages or connect canvases",
                "b bang inlet inlet~ list moses outlet outlet~ pack pd r r~ receive receive~ route s s~ sel select send send~ spigot symbol t trigger unpack"),
    "oscillators": ("Sound sources, pitch, and envelopes",
                    "line line~ mtof~ noise~ osc~ phasor~ vline~"),
    "effects": ("Filters, delay, and reverb",
                "biquad~ bp~ cpole~ czero_rev~ czero~ delread4~ delread~ delwrite~ hip~ lop~ rev3~ rpole~ rzero_rev~ rzero~ vcf~ vd~"),
    "signal_math": ("Signal math, gates, and level measurements",
                    "+~ -~ *~ /~ catch~ clip~ cos~ env~ exp~ expr~ fexpr~ log~ max~ min~ pow~ samphold~ samplerate~ sig~ snapshot~ sqrt~ threshold~ throw~ wrap~"),
    "arrays": ("Sample tables and stored text",
               "soundfiler tabread tabread4 tabread4~ tabread~ table tabwrite tabwrite~ text"),
    "io": ("Audio devices, MIDI, files, and networking",
           "adc~ bendin bendout ctlin ctlout dac~ file fudiformat fudiparse makenote midiout midiin netreceive netsend notein noteout openpanel oscformat oscparse pgmin pgmout poly polytouchin polytouchout savepanel touchin touchout"),
}
categorized = set().union(*(names.split() for _, names in OBJECT_GROUPS.values()))
OBJECT_GROUPS["utilities"] = ("Patch utilities and miscellaneous objects", " ".join(sorted(VANILLA_OBJECTS - categorized)))

RECIPES = {
    "n_step_counter": ("timing", ["f", "+ 1", "mod N"]),
    "kick_voice": ("oscillators", ["vline~", "osc~", "*~", "dac~"]),
    "frequency_modulation": ("oscillators", ["osc~", "*~", "+~", "osc~"]),
}


def put_catalog(section: PutSection | None = None) -> dict:
    groups = {section: PUT_ITEMS[section]} if section is not None else PUT_ITEMS
    return {
        "sections": {
            name: [
                {"menu_label": label, "mac_shortcut": shortcut, "kind": kind,
                 "can_generate": kind is not None}
                for label, shortcut, kind in items
            ]
            for name, items in groups.items()
        },
        "tip": "Use list_pd_vanilla_objects for names typed into a Put → Object box. "
               "Items with can_generate=false can be placed manually in Pd. "
               "Put → Canvas adds a GUI panel. Use a subpatch node for a nested Pd canvas.",
    }


def object_catalog(category: ObjectCategory) -> dict:
    if category == "index":
        return {
            "categories": [{"name": name, "description": desc, "object_count": len(names.split())}
                           for name, (desc, names) in OBJECT_GROUPS.items()],
            "tip": "Request one category for a short list or all for the full supported object list.",
        }
    objects = sorted(VANILLA_OBJECTS) if category == "all" else sorted(OBJECT_GROUPS[category][1].split())
    return {
        "category": category,
        "objects": objects,
        "recipes": {name: recipe for name, (group, recipe) in RECIPES.items() if category in {"all", group}},
        "rule": "These are supported kind='object' names. Use list_pd_put_items for other box types.",
    }
