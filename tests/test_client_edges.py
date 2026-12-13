import importlib.util
from pathlib import Path
import unittest
import urllib.error
from unittest.mock import patch

SRC = Path(__file__).resolve().parents[1] / "connector/bin/relay.py"
spec = importlib.util.spec_from_file_location("relay_client", SRC)
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)


class RelayClientEdgeTests(unittest.TestCase):
    def test_http_error_json_is_returned_as_status_and_payload(self):
        error = urllib.error.HTTPError("https://relay.test", 429, "limited", {}, None)
        error.read = lambda: b'{"error":"rate_limited"}'
        with patch.object(relay, "token", return_value="secret"), patch.object(relay.urllib.request, "urlopen", side_effect=error):
            self.assertEqual(relay.call("GET", "/api/rooms"), (429, {"error": "rate_limited"}))

    def test_success_empty_body_maps_to_empty_object(self):
        class Response:
            status = 204
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self): return b""
        with patch.object(relay, "token", return_value="secret"), patch.object(relay.urllib.request, "urlopen", return_value=Response()):
            self.assertEqual(relay.call("GET", "/api/rooms"), (204, {}))
