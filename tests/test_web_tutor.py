import json
import subprocess
from types import SimpleNamespace

import pytest

from pd_bottlerocket.agent_backends import CommandBackend, EndpointBackend
from pd_bottlerocket.tutor import TutorHandler


def test_cloud_endpoint_requires_explicit_opt_in_and_https():
    with pytest.raises(ValueError):
        EndpointBackend("https://example.com/v1", "model", None)
    with pytest.raises(ValueError):
        EndpointBackend("http://example.com/v1", "model", None, allow_cloud=True)
    assert EndpointBackend("https://example.com/v1", "model", None, allow_cloud=True)._model_name() == "model"


def test_allows_a_local_model_without_qwen_in_its_name(monkeypatch):
    endpoint = EndpointBackend("http://127.0.0.1:11434/v1", None, None)
    monkeypatch.setattr(endpoint, "_request", lambda path: {"data": [{"id": "local-model"}]})
    assert endpoint._model_name() == "local-model"


def test_custom_agent_receives_lesson_messages_on_stdin(monkeypatch):
    monkeypatch.setattr("shutil.which", lambda name: name)
    agent = CommandBackend("command", None, "/local/agent", ["--lessons"])

    def run(args, **options):
        assert args == ["/local/agent", "--lessons"]
        assert json.loads(options["input"]) == {"messages": [{"role": "user", "content": "Read this Pd patch"}]}
        return subprocess.CompletedProcess(args, 0, stdout='{"reply":"Here is the next step."}')

    monkeypatch.setattr(subprocess, "run", run)
    reply = agent._request("chat/completions", {"messages": [{"role": "user", "content": "Read this Pd patch"}]})
    assert reply["choices"][0]["message"]["content"] == '{"reply":"Here is the next step."}'


@pytest.mark.parametrize(("origin", "path", "token", "allowed"), [
    ("https://quadracollision.github.io", "/api/talk", "test-code", True),
    ("https://quadracollision.github.io", "/api/talk", "other-code", False),
    ("https://other.example", "/api/talk", "test-code", False),
    ("https://quadracollision.github.io", "/api/editor-open", "test-code", False),
    ("http://127.0.0.1:8765", "/api/editor-open", "test-code", True),
])
def test_hosted_connector_limits_origins_routes_and_tokens(origin, path, token, allowed):
    handler = TutorHandler.__new__(TutorHandler)
    handler.server = SimpleNamespace(host="127.0.0.1:8765", web_origin="https://quadracollision.github.io", token="test-code")
    handler.headers = {"Host": handler.server.host, "Origin": origin, "X-Tutor-Token": token}
    handler.path = path
    handler._json = lambda *args: None
    assert handler._trusted_request() is allowed
