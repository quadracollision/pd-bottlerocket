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

With your local Qwen server running and a built checkout of pd-js, open the tutor:

```sh
uv run --offline pd-bottlerocket --pd-js /path/to/pd-js
```

Ask Qwen for a lesson in **Lesson chat**. Drag the chat by its title bar and
resize it from the lower-right corner. Build the step in Browser Pd. The
left panel checks the live canvas as you edit. **Ask Qwen to review** sends
the current patch. **Reference patch** below the checks shows the boxes and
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

## Web tutor

Open [Bottlerocket](https://quadracollision.github.io/pd-bottlerocket/) to use
Browser Pd. To enable lesson chat and patch checks, run a connector on your
computer. It opens **Settings** with the port and connector code filled in.
Click **Connect**. If you start it with `--no-browser`, open **Settings** and
enter the port and code printed in the terminal. Settings also has **Light**
and **Dark** appearance options. Under **Panel layout**, choose **Docked** or
**Floating** for the chat, checker, reference patch, and editor.
If your browser asks for local network access, allow it for Bottlerocket.

From a Bottlerocket checkout, run `uv sync` once. Then choose an agent:

```sh
# Local OpenAI-compatible endpoint, such as oMLX or Ollama
uv run pd-bottlerocket --web --endpoint http://127.0.0.1:11434/v1 --model your-model

# Cloud OpenAI-compatible endpoint, using PD_TUTOR_API_KEY from your environment
uv run pd-bottlerocket --web --allow-cloud --endpoint https://api.deepseek.com --model deepseek-flash

# Use the login from your installed CLI
uv run pd-bottlerocket --web --backend claude-code
uv run pd-bottlerocket --web --backend codex
```

To run two connectors, give the second one a different port, such as
`--port 8769`. Each browser tab connects to one agent.

For another agent, use `--backend command --command /path/to/agent`, adding
`--command-arg` for any arguments. The program receives `{"messages":[…]}`
as JSON on stdin and writes the tutor's lesson JSON to stdout. Run
`uv run pd-bottlerocket --help` for all options.

The hosted page runs the editor in your browser. Your connector runs patch
checks and sends lesson context to the agent you choose. Provider credentials
stay on your computer. A local model can run offline with the local tutor
launcher once you've installed its dependencies.

To publish a web build, check out the pd-js `gh-pages` branch and run
`python3 scripts/build_web.py /path/to/pd-js-pages /path/to/empty-output`.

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
