# pd-qwen4-mcp

I wanted to make music offline with Qwen and learn enough Pure Data to change
the patches myself. Ask Qwen for a patch and this server writes an editable
`.pd` file. It loads the patch in Vanilla Pd, then
checks the audio reaching `dac~` for silence and clipping before saving.

Ask for an SVG too if you want a diagram to keep beside the patch while you edit.
The diagram uses the same box positions as the patch and adds comments about
what each part does.

## Examples

Open a `.pd` file in Vanilla Pd, turn on DSP, and click **start** or **play**.

| Patch | Files |
| --- | --- |
| 5/4 FM kick with an accented downbeat | [Pd](examples/fm-kick-5-4/fm-kick-5-4.pd) · [SVG](examples/fm-kick-5-4/fm-kick-5-4.svg) |
| Eight-step kick, snare, and hat sequencer | [Pd](examples/drum-sequencer/drum-sequencer.pd) · [SVG](examples/drum-sequencer/drum-sequencer.svg) |
| Second eight-step drum sequencer | [Pd](examples/drumseq2/drumseq2.pd) · [SVG](examples/drumseq2/drumseq2.svg) |
| Polyrhythm drum machine with two sections | [Pd](examples/polyrhythm-drums/polyrhythm-drums.pd) · [SVG](examples/polyrhythm-drums/polyrhythm-drums.svg) |

## Run it with Qwen Code

Install Vanilla Pd and `uv`, then run:

```sh
git clone https://github.com/quadracollision/pd-qwen4-mcp.git
cd pd-qwen4-mcp
uv sync
```

Add this server to `~/.qwen/settings.json`. Use the full path from
`command -v uv` and the path to your checkout.

```json
{
  "mcpServers": {
    "pd-qwen4-mcp": {
      "command": "/absolute/path/to/uv",
      "args": ["--directory", "/absolute/path/to/pd-qwen4-mcp", "run", "--offline", "pd-qwen4-mcp"]
    }
  }
}
```

Restart Qwen Code and run `qwen mcp list` to check the connection. Try asking:

> Make a 5/4 kick with a pitch slider. Save the patch and show me the SVG.

Files go to `~/Documents/Pure Data Diagrams`. The SVG opens in your default
viewer. For an offline session, have your local Qwen model ready before you
disconnect.

For a bigger patch, ask Qwen to put the clock, voices, or effects in separate
subpatches. Open a `[pd name]` box in Pd to see what's inside, or click the box
in the SVG to jump to that canvas.

If you're calling the tool directly, use `kind: "subpatch"` with a name in
`label` and a child graph in `patch`. Inside the child graph, list the inlet
and outlet objects in port order. Each list starts at port 0.

## Settings

- `PD_DIAGRAM_PD_BINARY` points to the Pd executable if it isn't found automatically.
- `PD_DIAGRAM_OUTPUT_DIR` changes where patches and diagrams are saved.
- `PD_DIAGRAM_FAILURE_LOG` changes the log path. Failed patch, render, and explanation
  calls default to `~/.local/state/pd-diagram-mcp/failures.jsonl`.

Run the tests with `uv run pytest`.
