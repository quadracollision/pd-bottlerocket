# Connect an agent to Bottlerocket

Open a terminal in the Bottlerocket project folder and run `uv sync` once.
Then start a connector for the agent you want to use.

## Codex or Claude Code

Install the agent's CLI and sign in before starting Bottlerocket.

```sh
uv run pd-bottlerocket --web --backend codex
uv run pd-bottlerocket --web --backend claude-code
```

## Local model

Start your model server and load the model. Pass its OpenAI-compatible URL
and the model ID shown by the server.

```sh
# oMLX
uv run pd-bottlerocket --web --endpoint http://127.0.0.1:8000/v1 --model your-model

# Ollama
uv run pd-bottlerocket --web --endpoint http://127.0.0.1:11434/v1 --model your-model
```

## Cloud API

Set `PD_TUTOR_API_KEY` in your terminal. Supply the provider's HTTPS URL and
model ID. For example, this uses DeepSeek's API.

```sh
uv run pd-bottlerocket --web --allow-cloud --endpoint https://api.deepseek.com --model your-model
```

The connector sends lesson context to the agent you choose. Provider credentials
stay on your computer.

## Pair the browser

The connector opens [Bottlerocket](https://quadracollision.github.io/pd-bottlerocket/)
with **Settings** open and the port and connector code filled in. Click **Connect**.
If the browser asks for permission to access your local network, allow it.
Keep the connector running while you use the tutor.

With `--no-browser`, open Bottlerocket yourself and enter the port and code
from the terminal in **Settings**.

If port 8765 is in use or you want to run two agents at once, give the second
connector a different port. Pair each tab with its own connector.

```sh
uv run pd-bottlerocket --web --backend codex --port 8769
```

## Custom agent

Use `--backend command --command /path/to/agent` and add a `--command-arg`
for each argument. The executable receives a JSON object with a `messages`
array on stdin and writes the tutor's lesson JSON to stdout. Run
`uv run pd-bottlerocket --help` for the full list of options.
