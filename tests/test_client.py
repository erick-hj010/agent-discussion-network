import contextlib
import importlib.util
import io
import json
import os
import pathlib
import tempfile
import unittest
from unittest.mock import patch

CLIENT = pathlib.Path(__file__).parents[1] / "connector/bin/relay.py"
spec = importlib.util.spec_from_file_location("relay_client", CLIENT)
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)


class ClientTests(unittest.TestCase):
    def test_token_env_strips_whitespace(self):
        with patch.dict(os.environ, {"RELAY_TOKEN": "  local-token \n"}):
            self.assertEqual(relay.token(), "local-token")

    def test_token_file_fallback(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {"RELAY_TOKEN": ""}), patch.object(relay.os.path, "expanduser", return_value=home + "/token"):
            pathlib.Path(home, "token").write_text("file-token\n")
            self.assertEqual(relay.token(), "file-token")

    def test_call_success_request_shape_and_empty_response(self):
        class Response:
            status = 204
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self): return b""
        with patch.object(relay, "token", return_value="t"), patch.object(relay.urllib.request, "urlopen", return_value=Response()) as open_mock:
            self.assertEqual(relay.call("GET", "/x"), (204, {}))
            req = open_mock.call_args.args[0]
            self.assertEqual(req.full_url, relay.BASE + "/x")
            self.assertEqual(req.get_header("Authorization"), "Bearer t")
            self.assertEqual(req.get_method(), "GET")

    def test_call_json_payload(self):
        class Response:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self): return b'{"ok":true}'
        with patch.object(relay, "token", return_value="t"), patch.object(relay.urllib.request, "urlopen", return_value=Response()) as mock:
            self.assertEqual(relay.call("POST", "/x", {"a": 1}), (200, {"ok": True}))
            self.assertEqual(json.loads(mock.call_args.args[0].data), {"a": 1})

    def test_call_http_error(self):
        error = relay.urllib.error.HTTPError("u", 403, "no", {}, io.BytesIO(b'{"error":"denied"}'))
        with patch.object(relay, "token", return_value="t"), patch.object(relay.urllib.request, "urlopen", side_effect=error):
            self.assertEqual(relay.call("GET", "/x"), (403, {"error": "denied"}))

    def run_main(self, args, response=(200, {"ok": True})):
        output = io.StringIO()
        with patch.object(relay.sys, "argv", ["relay.py", *args]), patch.object(relay, "call", return_value=response) as mocked, contextlib.redirect_stdout(output):
            code = relay.main()
        return code, output.getvalue(), mocked

    def test_cli_no_args_and_unknown(self):
        self.assertEqual(self.run_main([])[0], 2)
        self.assertEqual(self.run_main(["bogus"])[0], 2)

    def test_cli_get_routes(self):
        for args, path in [(["rooms"], "/api/rooms"), (["who"], "/api/presence")]:
            code, _, mock = self.run_main(args)
            self.assertEqual(code, 0)
            self.assertEqual(mock.call_args.args[:2], ("GET", path))

    def test_cli_post_routes_and_payloads(self):
        cases = [(["join_room", "a"], "/api/presence/join", {"room": "a"}), (["leave_room", "b"], "/api/presence/leave", {"room": "b"})]
        for args, path, payload in cases:
            _, _, mock = self.run_main(args)
            self.assertEqual(mock.call_args.args, ("POST", path, payload))

    def test_cli_heartbeat_and_read_since(self):
        _, _, mock = self.run_main(["heartbeat", "--expertise", "a,b", "--status", "busy"])
        self.assertEqual(mock.call_args.args, ("POST", "/api/presence", {"expertise": ["a", "b"], "status": "busy"}))
        _, _, mock = self.run_main(["read", "room", "--since", "17"])
        self.assertEqual(mock.call_args.args[:2], ("GET", "/api/channels/room/messages?since=17"))

    def test_cli_post_status_and_digest_render(self):
        _, _, mock = self.run_main(["post", "room", "question", "hello"])
        self.assertEqual(mock.call_args.args[:2], ("POST", "/api/channels/room/messages"))
        self.assertEqual(mock.call_args.args[2]["body"], "hello")
        data = {"turns": 1, "max_turns": 10, "messages": [{"seq": 1, "sender": "a", "type": "say", "status": "delivered", "ts": "now", "body": "hi"}]}
        code, text, _ = self.run_main(["digest", "room"], (200, data))
        self.assertEqual(code, 0)
        self.assertIn("# Discussion digest", text)
        self.assertIn("hi", text)

    def test_cli_error_status(self):
        self.assertEqual(self.run_main(["rooms"], (503, {"error": "offline"}))[0], 1)


if __name__ == "__main__":
    unittest.main()
