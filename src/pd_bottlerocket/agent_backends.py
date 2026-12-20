"""Transports for lesson agents. Only the launcher chooses a command or provider."""

from __future__ import annotations

import json
import shutil
import subprocess
from tempfile import TemporaryDirectory
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class EndpointBackend:
    def __init__(self, base_url: str, model: str | None, api_key: str | None, *, allow_cloud: bool = False):
        parsed = urlsplit(base_url)
        local = parsed.hostname in {"127.0.0.1", "localhost", "::1"}
        allowed = (local and parsed.scheme in {"http", "https"}) or (allow_cloud and parsed.scheme == "https")
        if (not allowed or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment):
            raise ValueError("Use a loopback model URL, or enable cloud access for an HTTPS endpoint.")
        self.label = model or ("Local model" if local else parsed.hostname)
        self.local_endpoint = local
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.api_key = api_key

    def _request(self, path: str, body: dict | None = None) -> dict:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        request = Request(
            f"{self.base_url}/{path}", headers=headers,
            data=json.dumps(body).encode() if body is not None else None,
        )
        try:
            with build_opener(ProxyHandler({}), _NoRedirect()).open(request, timeout=600) as response:
                return json.load(response)
        except HTTPError as exc:
            raise RuntimeError(
                f"The model endpoint rejected the request (HTTP {exc.code}). "
                "Check the loaded model and your API key."
            ) from exc
        except (URLError, TimeoutError) as exc:
            raise RuntimeError(f"Could not reach the model endpoint at {self.base_url}. {exc}") from exc

    def _model_name(self) -> str:
        if self.model:
            return self.model
        available = [str(model["id"]) for model in self._request("models").get("data", [])]
        if available:
            return available[0]
        raise RuntimeError("The endpoint listed no models. Start a model or pass --model.")


class CommandBackend:
    def __init__(self, agent: str, model: str | None, command: str | None = None, arguments: list[str] | None = None):
        executable = command or {"claude-code": "claude", "codex": "codex"}.get(agent)
        self.agent = agent
        self.label = model or {"claude-code": "Claude Code", "codex": "Codex", "command": "Custom agent"}[agent]
        self.model = model
        self.executable = shutil.which(executable) if executable else None
        self.arguments = arguments or []
        if not self.executable:
            raise ValueError(f"Could not find {executable or 'the agent command'}. Install it or pass --command.")

    def _model_name(self) -> str:
        return self.label

    def _request(self, path: str, body: dict) -> dict:
        messages = body["messages"]
        if self.agent == "command":
            args = self.arguments
            prompt = json.dumps({"messages": messages})
        else:
            model_args = ["--model", self.model] if self.model else []
            prompt = "\n\n".join(f"{message['role'].upper()}:\n{message['content']}" for message in messages)
            if self.agent == "claude-code":
                args = [
                    "-p", "--output-format", "json", "--no-session-persistence", "--no-chrome",
                    "--tools", "", "--disallowedTools", "*", "--strict-mcp-config", "--mcp-config",
                    '{"mcpServers":{}}', "--settings", '{"disableAllHooks":true}', *model_args,
                ]
            else:
                args = [
                    "-a", "never", "--disable", "shell_tool", "--disable", "unified_exec",
                    "-c", 'web_search="disabled"', "exec", "--sandbox", "read-only", "--ignore-user-config",
                    "--skip-git-repo-check", "--ephemeral", *model_args, "-",
                ]
        try:
            with TemporaryDirectory(prefix="pd-lesson-") as work:
                result = subprocess.run(
                    [self.executable, *args], input=prompt, text=True, capture_output=True,
                    cwd=work, timeout=600, check=True,
                )
        except subprocess.CalledProcessError as exc:
            raise RuntimeError(f"{self.label} exited with status {exc.returncode}. Check the agent's setup and login.") from exc
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise RuntimeError(f"{self.label} could not finish the request. Check the agent and try again.") from exc
        response = result.stdout
        if self.agent == "claude-code":
            try:
                response = json.loads(response)["result"]
            except (ValueError, KeyError, TypeError) as exc:
                raise RuntimeError("Claude Code did not return a readable result.") from exc
        return {"choices": [{"message": {"content": response}}]}
