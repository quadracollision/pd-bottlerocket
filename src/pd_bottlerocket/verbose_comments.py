"""Explain Pd boxes in the optional teaching annotations."""

from __future__ import annotations

import re

from .models import NodeSpec


# Aliases and families share an explanation. Per-instance arguments are handled below.
_OBJECT_FAMILIES = (
    ("inlet", "Receives control messages from the parent subpatch. The horizontal order of inlet boxes determines the parent inlet numbers."),
    ("inlet~", "Receives an audio signal from the parent subpatch. Its left outlet carries the signal; the right outlet forwards non-signal messages."),
    ("outlet", "Sends messages from this canvas to a control outlet on its parent subpatch box."),
    ("outlet~", "Sends an audio signal from this canvas to a signal outlet on its parent subpatch box."),
    ("metro", "Sends repeated bangs. A nonzero number at the left inlet starts it and zero stops it. The right inlet changes the interval."),
    ("delay del", "Outputs a bang after the specified time. The left inlet starts it and the right inlet sets milliseconds. A stop message cancels the pending bang."),
    ("pipe", "Delays values while preserving their order. Unlike delay, several messages can be waiting at once."),
    ("loadbang", "Sends a bang when Pd loads the canvas. Use it to set default values before you play the patch."),
    ("bang b", "Turns an incoming message into a bang. A bang signals that something happened without carrying a numeric value."),
    ("f float i int", "Stores a number. The left inlet stores and outputs a float or outputs the current value on bang. The right inlet stores silently."),
    ("mod %", "Computes the remainder of an integer division. The left inlet calculates and outputs. The right inlet sets the divisor silently."),
    ("+ - * /", "Performs the arithmetic shown in the box. A value at the left inlet outputs a result using the operand stored in the right inlet."),
    ("== != > < >= <=", "Compares the two numbers and outputs 1 for true or 0 for false. A value at the left inlet triggers the comparison."),
    ("& | && || << >>", "Combines integer values using the operator shown. A value at the left inlet produces a result using the stored right value."),
    ("div", "Divides integers and returns the whole-number quotient. The right inlet sets the divisor."),
    ("abs atan cos exp log sin sqrt tan", "Applies the named mathematical function to the incoming number and outputs the result."),
    ("atan2", "Finds the angle in radians from a pair of x and y components. This keeps the direction across all four quadrants."),
    ("min max", "Outputs the smaller or larger of the two values. The left inlet triggers the comparison and the right inlet stores the other value."),
    ("clip", "Constrains a number to a lower and upper bound. Values inside the range pass through unchanged."),
    ("pow", "Raises the left value to the power held in the right inlet."),
    ("wrap", "Wraps a float into the interval from zero up to one by subtracting its integer floor."),
    ("expr expr~ fexpr~", "Evaluates the expression written inside the box. Variables such as $f1 refer to an input float and $v1 to an audio signal."),
    ("sel select", "Compares an input with each argument. A match bangs the corresponding outlet. The last outlet forwards unmatched input."),
    ("route", "Matches the first atom against its arguments. A matching outlet sends the rest of the message. The last outlet sends unmatched input."),
    ("t trigger", "Sends one event per argument, firing from right to left. Use it to set stored values before triggering the object that reads them."),
    ("pack", "Combines values into one list. The left inlet outputs the entire list and the other inlets update their slots silently."),
    ("unpack", "Splits an incoming list into one outlet per argument. It sends the outlets from right to left."),
    ("list", "Manipulates lists. The next word selects a function such as append, prepend, split, trim, length, or store."),
    ("spigot", "Lets messages through when the right inlet is nonzero. A zero closes the gate. Changing the gate does not resend a message."),
    ("moses", "Routes numbers below the threshold to its left outlet. The right outlet receives numbers at or above the threshold."),
    ("change", "Outputs a number only if it differs from the last number received."),
    ("swap", "Exchanges the order of two values. Pd outputs the right outlet first."),
    ("bag", "Stores a collection of numbers with on/off flags and can output the stored values when flushed."),
    ("stripnote", "Filters out MIDI note-off events. A note with zero velocity produces no output."),
    ("random", "Outputs a random integer on bang. The result is at least zero and below the configured range."),
    ("until", "Sends repeated bangs synchronously. A number sets the count and a message to the right inlet stops the loop."),
    ("timer realtime cputime", "Measures time between events. The left inlet starts the measurement and the right inlet reports it. Results are in milliseconds."),
    ("v value", "Reads or stores a number under a shared name. Other value boxes with the same name access the same number."),
    ("send s", "Sends a control message to matching receive boxes with the same name without drawing a visible cord."),
    ("receive r", "Receives control messages from send boxes with the same name without a visible patch cord."),
    ("send~ s~ throw~", "Routes this audio signal by name. Match send~ with receive~ or throw~ with catch~. Several throw~ boxes can feed a catch~."),
    ("receive~ r~ catch~", "Receives audio by name. Use receive~ with send~ or catch~ to sum signals from matching throw~ boxes."),
    ("symbol", "Stores and outputs a Pd symbol. Use the left inlet to output it and the right inlet to set it silently."),
    ("mtof mtof~", "Converts MIDI note numbers into frequency in hertz. MIDI note 69 corresponds to 440 Hz."),
    ("ftom ftom~", "Converts frequency in hertz into a MIDI note number."),
    ("rmstodb rmstodb~", "Converts an RMS amplitude to Pd's decibel scale, where amplitude 1 corresponds to 100."),
    ("dbtorms dbtorms~", "Converts Pd decibels to RMS amplitude. A value of 100 corresponds to an amplitude of 1."),
    ("osc~", "Generates a sinusoidal signal. The left inlet sets its frequency in hertz. The right inlet sets its phase in cycles."),
    ("phasor~", "Generates a repeating ramp from zero up to one. Its frequency is in hertz and the right inlet resets phase."),
    ("noise~", "Generates white noise. A filter or amplitude envelope can shape this into percussion or an effect."),
    ("line", "Ramps between control values. Send a target and a time in milliseconds to start a ramp."),
    ("line~ vline~", "Produces a smooth audio-rate ramp. A list gives the target and time in milliseconds. vline~ also accepts a start delay for each segment."),
    ("sig~", "Turns a control value into an audio-rate signal that stays constant until the next value."),
    ("+~ -~ *~ /~", "Applies arithmetic sample by sample. Multiplication is often used for volume, and addition mixes signals."),
    ("clip~", "Keeps each audio sample between the lower and upper limits."),
    ("min~ max~", "Outputs the smaller or larger of the two input signals at each sample."),
    ("cos~", "Calculates cosine from a phase signal expressed in cycles. A change of one represents a full turn."),
    ("exp~ log~ sqrt~ pow~", "Applies the named mathematical operation to each audio sample."),
    ("wrap~", "Wraps each sample into the range from zero up to one."),
    ("env~", "Measures the RMS level of incoming audio and outputs a control value in Pd decibels."),
    ("snapshot~", "Outputs the current value of an audio signal as one control number when banged."),
    ("samphold~", "Copies the left signal when the right signal decreases, then holds that value until the next trigger."),
    ("threshold~", "Reports when an audio signal crosses its thresholds. Separate high and low thresholds keep small changes from triggering repeatedly."),
    ("samplerate~", "Reports the current audio sample rate as a control number when banged."),
    ("lop~ hip~ bp~", "Filters incoming audio. lop~ keeps low frequencies, hip~ keeps high frequencies, and bp~ keeps a band around its center frequency."),
    ("vcf~", "Filters audio at a center frequency that can be swept by an audio signal on inlet 2. The third inlet controls Q."),
    ("biquad~ cpole~ czero~ czero_rev~ rpole~ rzero~ rzero_rev~", "Applies a low-level digital filter section. Its coefficients determine which frequencies are boosted or attenuated."),
    ("rev3~", "Adds reverberation with a network of delays. Its signal inputs feed the reverb and its outputs provide spatial channels for mixing."),
    ("delwrite~", "Writes audio into a named delay buffer. The time argument is its maximum length in milliseconds."),
    ("delread~ delread4~ vd~", "Reads earlier audio from a named delay buffer. Match the name of a delwrite~. The interpolating versions can vary the delay smoothly."),
    ("adc~ dac~", "Connects audio to the selected hardware channels. adc~ reads input channels and dac~ sends signals to the output channels."),
    ("block~ switch~", "Sets DSP behavior for this canvas. block~ configures block size, overlap, or resampling; switch~ also turns the canvas DSP on or off."),
    ("table", "Creates a named array for numeric data or audio samples."),
    ("tabread tabread4 tabread~ tabread4~", "Reads from a named array using an index. The 4 versions interpolate between points; the tilde versions read at audio rate."),
    ("tabwrite tabwrite~", "Writes into a named array. The control version writes values by index, while the signal version records an audio stream into it."),
    ("soundfiler", "Loads or saves sound files using Pd arrays. A read message normally names the file and the array to fill."),
    ("text", "Stores and edits lines of text. The argument selects a text operation such as define, get, set, search, or sequence."),
    ("notein noteout ctlin ctlout pgmin pgmout bendin bendout polytouchin polytouchout midiin midiout touchin touchout", "Receives or sends MIDI messages. The box's name selects notes, controller changes, programs, pitch bend, pressure, or raw MIDI bytes."),
    ("makenote", "Produces a note-on with a velocity and schedules a matching note-off after the specified duration."),
    ("poly", "Assigns incoming notes to voice numbers so several notes can play at once."),
    ("netreceive netsend", "Receives or sends messages over a network connection. A creation flag can choose TCP or UDP and text or binary messages."),
    ("oscformat oscparse", "Converts between Pd data and OSC packets. oscformat encodes an address and arguments; oscparse decodes a packet."),
    ("fudiformat fudiparse", "Converts between Pd messages and FUDI text represented as bytes."),
    ("file", "Works with file paths or data. Its first argument selects the operation, such as join, list, read, or write."),
    ("openpanel savepanel", "Shows a file picker on bang and outputs the selected path for another box to use."),
    ("makefilename", "Formats a number or symbol into a new filename or other symbol using a percent-format pattern."),
    ("declare", "Sets search paths or libraries for this patch. It configures loading rather than processing messages or audio."),
    ("clone", "Creates multiple copies of an abstraction. Incoming messages can address a particular numbered copy or several copies."),
    ("pd", "Creates an embedded subpatch, with its own objects and connections inside the box."),
    ("print", "Prints the incoming message to the Pd console. An optional argument adds a label for debugging."),
)
OBJECT_NOTES = {name: detail for names, detail in _OBJECT_FAMILIES for name in names.split()}
_ATOM_TYPES = {"f": "float", "s": "symbol", "l": "list", "b": "bang", "a": "message", "p": "pointer"}
_COMPARISONS = {
    ">=": "at least", "<=": "at most", ">": "greater than", "<": "less than",
    "==": "equal to", "!=": "different from",
}
_SIMPLE_COMPARISON = re.compile(r"\$f(\d+)\s*(>=|<=|==|!=|>|<)\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+))")


def _typed_arguments(args: list[str]) -> str:
    types = [_ATOM_TYPES.get(atom, "value") for atom in args]
    if types and len(set(types)) == 1:
        return f"{len(types)} {types[0]}{'s' if len(types) != 1 else ''}"
    return ", ".join(types)


def _object_note(label: str) -> str:
    name, *args = label.split()
    note = OBJECT_NOTES[name]
    if name in {"unpack", "pack"} and args:
        values = _typed_arguments(args)
        if name == "unpack":
            return f"Splits an incoming list into {values}, one per outlet from left to right. Pd fires the rightmost outlet first."
        return f"Builds a list of {values}. Update the right inlets first. The left inlet outputs the whole list."
    if name in {"t", "trigger"} and args:
        return f"Creates outlets for {', '.join(_ATOM_TYPES.get(atom, atom) for atom in args)}, read from left to right. Pd fires them in reverse order."
    if name in {"mod", "%"} and args:
        divisor = args[0]
        if divisor.isascii() and divisor.isdigit() and int(divisor) > 1:
            return note + f" With divisor {divisor}, a rising count repeats the values 0 through {int(divisor) - 1}."
        return note + f" The initial divisor is {divisor}."
    if name in {"f", "float", "int", "i"} and args:
        return note + f" This box starts at {args[0]}."
    if name in {"metro", "delay", "del", "osc~", "phasor~"} and args:
        unit = "Hz" if name in {"osc~", "phasor~"} else "ms"
        return note + f" Its initial setting is {args[0]} {unit}."
    if name in {"line", "line~"} and args:
        return note + f" Its initial output is {args[0]}."
    if name in {"lop~", "hip~", "bp~"} and args:
        setting = f" Its initial {'center' if name == 'bp~' else 'cutoff'} frequency is {args[0]} Hz."
        if name == "bp~" and len(args) >= 2:
            setting += f" The initial Q is {args[1]}."
        return note + setting
    if name in {"expr", "expr~", "fexpr~"} and args:
        expression = " ".join(args)
        match = _SIMPLE_COMPARISON.fullmatch(expression)
        if match:
            inlet, operator, threshold = match.groups()
            return f"Compares the number from inlet {int(inlet)} with {threshold}. The test outputs 1 when the number is {_COMPARISONS[operator]} {threshold}, otherwise 0."
        return note + f" Here the formula is {expression}."
    if name in {"+", "-", "*", "/", "+~", "-~", "*~", "/~"} and args:
        return note + f" The initial right operand is {args[0]}."
    if name in {"sel", "select", "route"} and args:
        return note + f" The match values are {', '.join(args)} in outlet order."
    return note


def explain_box(node: NodeSpec) -> str:
    """Return one readable note for this instance, including its explicit author note."""
    if node.kind == "object":
        explanation = _object_note(node.label)
    elif node.kind == "subpatch":
        inputs, outputs = len(node.patch.ports("inlet")), len(node.patch.ports("outlet"))
        explanation = f"Opens a separate Pd canvas. This box has {inputs} inlets and {outputs} outlets. Open it to see the objects inside."
    elif node.kind == "message":
        explanation = "Sends the text in the box when clicked or triggered. Commas separate consecutive messages, and dollar placeholders substitute values from the incoming message."
    elif node.kind == "number":
        explanation = "Displays the last number it received. Drag or type a value to send a number to the next object."
        if node.value is not None:
            explanation += f" It starts at {node.value:g}."
    elif node.kind == "slider":
        explanation = f"Sends a number from {node.minimum:g} to {node.maximum:g} as you drag it. The starting value is {node.value:g}."
    elif node.kind == "toggle":
        explanation = "Alternates between 0 and 1. Patch it into an on/off inlet such as a metro's left inlet."
    elif node.kind == "bang":
        explanation = "Sends a single bang when clicked or triggered. Use it to start a one-off action."
    else:
        explanation = "This is patch text for the reader."
    if node.note and node.note.strip() and node.note.strip().rstrip(".") not in explanation:
        explanation = f"{explanation} {node.note.strip()}"
    return explanation
