# pd-bottlerocket

I wanted to make music offline with Qwen and learn enough Pure Data to change
the patches myself. Ask Qwen for a patch and this server writes an editable
`.pd` file. It loads the patch in Vanilla Pd, then
checks the audio reaching `dac~` for silence and clipping before saving.

Ask for an SVG too if you want a diagram to keep beside the patch while you edit.
The diagram uses the same box positions as the patch and adds comments about
what each part does. A numbered comment has a matching label beside its box
in both views.

Verbose comments are off by default. To get one explanation per box, ask
Qwen for verbose comments or set `spec.verbose_comments` to `true` in the
MCP call. This covers nested subpatches and keeps authored notes with the
box they describe.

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

With your local Qwen server running, open the tutor:

```sh
uv run --offline pd-bottlerocket
```

Ask Qwen for a lesson in the browser. Build the step in Pd, save the file, and
select it in **Patch check**. The tutor checks the saved file again when you
save. **Ask Qwen to review** sends the current results back to the tutor.
Use **Run in Pd** to try loading your patch and **Check audio** when you have
an output. Those two buttons run the patch in a separate Pd process. Automatic
checks only read the file.

Open **Reference patch** under a lesson reply to see the boxes and cords for
that step. For a step inside a subpatch, choose its canvas in the reference.
The preview stays separate from the patch you build.

Use `--workspace /path/to/patches` for a different save directory. The tutor uses
the local oMLX endpoint at `http://127.0.0.1:8000/v1` by default. Set
`PD_TUTOR_QWEN_URL`, `PD_TUTOR_MODEL`, or `PD_TUTOR_API_KEY` to use another
local OpenAI-compatible setup.

To open the tutor alongside a built checkout of pd-js, run:

```sh
uv run --offline pd-bottlerocket --pd-js /path/to/pd-js
```

Open a saved patch in the browser pane or start a patch there. **Check browser
patch** follows edits as you make them. **Follow saves** reloads the selected
file when desktop Pd or the MCP writes a new version. Turn it off before
editing that copy. The browser's Save command exports a `.pd` file for desktop
Pd. The MCP and saved-file checker also work without pd-js.

In Qwen Code, use the `learn_pd_patch` prompt and have Qwen call
`check_pd_patch` on each save. Paths are relative to `PD_DIAGRAM_OUTPUT_DIR`,
or can be absolute paths inside that directory.

`list_pd_put_items` covers Pd's Put menu, including shortcuts and which items
the server can generate. For names typed into an Object box, use
`list_pd_vanilla_objects` with a category such as `timing`, `oscillators`, or
`effects`. Use `index` to see the available categories.

When `create_pd_patch` rejects a bad cord, it reports the node IDs and the
field to repair. For a small change, keep the MCP session open and call
`create_pd_patch` again with the returned `retry_id` and the edit:

```json
{
  "retry_id": "from-the-error",
  "edits": [{"path": "spec.connections[2].inlet", "value": 1}]
}
```

A retry keeps the original filename and validation settings. Submit the full
graph if you need to add or remove boxes or cords.

## Trace a Qwen session

If you use Qwen Code with `--openai-logging`, the trace command can read the
reasoning Qwen returned and show its tool calls alongside MCP timings.
The default Qwen log directory is `~/.local/share/qwen-coder/logs/openai`.
Use `--qwen-dir` if your Qwen wrapper writes somewhere else.

```sh
uv run --offline pd-bottlerocket-trace --watch --reasoning --minutes 5
```

The reasoning appears after each reply finishes. Omit `--reasoning` for counts
only, or use `--session` to select one Qwen Code session. MCP timings cover all
recorded tool calls in the time window.

Set `PD_BOTTLEROCKET_TRACE=1` in the MCP server's environment to record timings,
including how long patch rendering, Pd loading, and the audio probe take.
The log defaults to `~/.local/state/pd-bottlerocket/trace.jsonl` and does not
copy tool arguments. To log raw reasoning from the tutor GUI, start the GUI
with both `PD_BOTTLEROCKET_TRACE=1` and `PD_BOTTLEROCKET_LOG_REASONING=1`.

## Settings

- `PD_DIAGRAM_PD_BINARY` points to the Pd executable if it isn't found automatically.
- `PD_DIAGRAM_OUTPUT_DIR` changes where patches and diagrams are saved.
- `PD_DIAGRAM_FAILURE_LOG` changes the log path. Failed patch, render, and explanation
  calls default to `~/.local/state/pd-bottlerocket/failures.jsonl`.

Run the tests with `uv run pytest`.
