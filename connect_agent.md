# Connect an agent to Bottlerocket

Open a terminal in the Bottlerocket project folder and run `uv sync` once.
Then start a connector for the agent you want to use.

## Run Bottlerocket locally

Use a built [pd-js checkout](https://github.com/quadracollision/pd-js) to run the
tutor on your computer. Replace `/path/to/pd-js` with the checkout directory.

```sh
# Codex CLI
uv run pd-bottlerocket --pd-js /path/to/pd-js --backend codex

# Qwen on a local model server such as oMLX
uv run pd-bottlerocket --pd-js /path/to/pd-js --endpoint http://127.0.0.1:8000/v1 --model your-model
```

These commands open a local address in your browser with the agent already
connected. For Claude Code, a cloud API, or a custom agent, use the same
options shown below and replace `--web` with `--pd-js /path/to/pd-js`.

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

## Pair the browser

The connector opens [Bottlerocket](https://quadracollision.github.io/pd-bottlerocket/)
with **Settings** open and the port and connector code filled in. Click **Connect**.
If the browser asks for permission to access your local network, allow it.

With `--no-browser`, open Bottlerocket yourself and enter the port and code
from the terminal in **Settings**.

```sh
uv run pd-bottlerocket --web --backend codex --port 8769
```

## Custom agent

Use `--backend command --command /path/to/agent` and add a `--command-arg`
for each argument. The executable receives a JSON object with a `messages`
array on stdin and writes the tutor's lesson JSON to stdout. Run
`uv run pd-bottlerocket --help` for the full list of options.
