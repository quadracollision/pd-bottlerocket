# pd-bottlerocket

bottlerocket is an MCP server for learning Pure Data by Miller Puckette (www.puredata.info). Originally developed and tested for use with Qwen4 35BA3B, but also usable with cloud models. There are a few different ways to use it. You can connect it directly to your CLI and have an agent (both local and cloud) directly write PD patches and generate PD Diagrams in SVG if you want to wire it up yourself. 

There’s also a PD web editor with a tutor inferface (https://quadracollision.github.io/pd-bottlerocket/) that teaches you to write Pure Data patches step by step and checks your work as you go. You can also use the JS based (https://quadracollision.github.io/pd-js/) PD port to write patches without any help if you're brave or experienced.

To use the tutor with your own agent, download or clone the project and follow the connection guide (https://github.com/quadracollision/pd-bottlerocket/blob/main/connect_agent.md).

## Examples

| Patch | Agent | Files |
| --- | --- | --- |
| 5/4 FM kick with an accented downbeat | Qwen | [Pd](examples/fm-kick-5-4/fm-kick-5-4.pd) · [SVG](examples/fm-kick-5-4/fm-kick-5-4.svg) |
| Eight-step kick, snare, and hat sequencer | Qwen | [Pd](examples/drum-sequencer/drum-sequencer.pd) · [SVG](examples/drum-sequencer/drum-sequencer.svg) |
| Second eight-step drum sequencer | Qwen | [Pd](examples/drumseq2/drumseq2.pd) · [SVG](examples/drumseq2/drumseq2.svg) |
| Polyrhythm drum machine with two sections | Qwen | [Pd](examples/polyrhythm-drums/polyrhythm-drums.pd) · [SVG](examples/polyrhythm-drums/polyrhythm-drums.svg) |
| Codex example #1 | Codex | [Pd](examples/codex-example-1/codex-example-1.pd) · [SVG](examples/codex-example-1/codex-example-1.svg) |
| Codex example #2 | Codex | [Pd](examples/codex-example-2/codex-example-2.pd) · [SVG](examples/codex-example-2/codex-example-2.svg) |

## Run it with Qwen Code

Install Vanilla Pd and `uv`, then run:

```sh
git clone https://github.com/quadracollision/pd-bottlerocket.git
cd pd-bottlerocket
uv sync
```

Add this server to `~/.qwen/settings.json`. Use the full path from
`command -v uv` and the path to your checkout.

```json
{
  "mcpServers": {
    "pd-bottlerocket": {
      "command": "/absolute/path/to/uv",
      "args": ["--directory", "/absolute/path/to/pd-bottlerocket", "run", "--offline", "pd-bottlerocket-mcp"]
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

## Learn by building in Pd

With your local Qwen server running and a built checkout of pd-js, open the tutor:

```sh
uv run --offline pd-bottlerocket --pd-js /path/to/pd-js
```

Ask Qwen for a lesson in **Lesson chat**.  The left panel checks the live canvas 
as you edit. **Ask Qwen to review** sends the current patch. **Reference patch** 
below the checks shows the boxes and
cords for the current step. Use its canvas menu to look inside a subpatch.
Click a reference box to read its original Vanilla Pd help and download the
help patch. The tutor looks for the local pd-js build's documentation or a
Vanilla Pd installation. Set `PD_TUTOR_HELP_DIR` to use a specific help folder.
The lesson keeps the original goal, current instructions, live patch, and
recent messages in Qwen's context as the chat grows.
Qwen also receives whether the patch changed and which checks changed since
its previous successful review.

Use Browser Pd's **File → Open** and **File → Save** to work with `.pd` files.
The tutor opens a blank patch in Edit Mode by default. To start with a
particular file, pass `--patch filename.pd` and, if needed,
`--workspace /path/to/patches`.

The tutor uses the local oMLX endpoint at `http://127.0.0.1:8000/v1` by default. Set
`PD_TUTOR_QWEN_URL`, `PD_TUTOR_MODEL`, or `PD_TUTOR_API_KEY` to use another
local OpenAI-compatible setup.
The local model server sets the tutor's output token limit.


## Settings

- `PD_DIAGRAM_PD_BINARY` points to the Pd executable if it isn't found automatically.
- `PD_DIAGRAM_OUTPUT_DIR` changes where patches and diagrams are saved.
- `PD_DIAGRAM_FAILURE_LOG` changes the log path. Failed patch, render, and explanation
  calls default to `~/.local/state/pd-bottlerocket/failures.jsonl`.

Run the tests with `uv run pytest`.
