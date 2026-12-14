"""Round-5 residual regressions: redirect token leak + digest control chars."""
import contextlib
import http.server
import importlib.util
import io
import json
import pathlib
import threading
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

CLIENT = pathlib.Path(__file__).parents[1] / "connector/bin/relay.py"
spec = importlib.util.spec_from_file_location("relay_client_round5", CLIENT)
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)


def _request(url):
    return urllib.request.Request(
        url, headers={"Authorization": "Bearer secret-token"})


class RedirectHandlerTests(unittest.TestCase):
    def setUp(self):
        self.handler = relay._SameOriginRedirectHandler()

    def redirect(self, newurl, url="https://relay.example/api/rooms"):
        return self.handler.redirect_request(
            _request(url), None, 302, "Found", {}, newurl)

    def test_cross_host_redirect_refused(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.redirect("https://evil.example/steal")
        self.assertEqual(ctx.exception.code, 302)
        self.assertEqual(json.loads(ctx.exception.read()),
                         {"error": "cross_origin_redirect_refused"})

    def test_subdomain_and_port_and_downgrade_refused(self):
        for target in ("https://sub.relay.example/x",
                       "https://relay.example:8443/x",
                       "http://relay.example/x",
                       "https://user@relay.example/x"):
            with self.subTest(target=target):
                with self.assertRaises(urllib.error.HTTPError):
                    self.redirect(target)

    def test_same_origin_redirect_keeps_authorization(self):
        new = self.redirect("https://relay.example/api/rooms2")
        self.assertEqual(new.full_url, "https://relay.example/api/rooms2")
        self.assertEqual(new.get_header("Authorization"),
                         "Bearer secret-token")

    def test_opener_installs_same_origin_handler(self):
        self.assertTrue(any(
            isinstance(h, relay._SameOriginRedirectHandler)
            for h in relay._OPENER.handlers))


class RedirectWireTests(unittest.TestCase):
    """End-to-end over loopback: the token must never reach a second origin."""

    def _serve(self, handler):
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server.server_address[1]

    def test_cross_origin_redirect_never_sent(self):
        hits = []

        class Target(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.headers.get("Authorization"))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"{}")
            def log_message(self, *args):
                pass

        target_port = self._serve(Target)

        class Source(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header(
                    "Location", f"http://127.0.0.1:{target_port}/steal")
                self.end_headers()
            def log_message(self, *args):
                pass

        source_port = self._serve(Source)
        opener = urllib.request.build_opener(
            relay._SameOriginRedirectHandler())
        with self.assertRaises(urllib.error.HTTPError):
            opener.open(_request(f"http://127.0.0.1:{source_port}/api"),
                        timeout=5)
        self.assertEqual(hits, [], "second origin must receive no request")

    def test_same_origin_redirect_followed_with_token(self):
        seen = []

        class Source(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/api":
                    self.send_response(302)
                    self.send_header("Location", "/moved")
                    self.end_headers()
                else:
                    seen.append(self.headers.get("Authorization"))
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'{"ok":true}')
            def log_message(self, *args):
                pass

        port = self._serve(Source)
        opener = urllib.request.build_opener(
            relay._SameOriginRedirectHandler())
        with opener.open(_request(f"http://127.0.0.1:{port}/api"),
                         timeout=5) as response:
            self.assertEqual(json.loads(response.read()), {"ok": True})
        self.assertEqual(seen, ["Bearer secret-token"])


class DigestSanitizeTests(unittest.TestCase):
    def test_safe_escapes_cc_keeps_newline_and_unicode(self):
        self.assertEqual(relay._safe("a\nb"), "a\nb")
        self.assertEqual(relay._safe("中文 ok"), "中文 ok")
        self.assertEqual(relay._safe("\x1b[31m\x07\x00\x7f\r\t"),
                         "\\x1b[31m\\x07\\x00\\x7f\\x0d\\x09")

    def test_digest_output_has_no_control_chars(self):
        data = {"turns": 1, "max_turns": 10, "messages": [{
            "seq": 1,
            "sender": "eve\x1b[31mRED\x07",
            "type": "say\x1b[2J",
            "status": "delivered",
            "ts": "now\x08\x08",
            "body": "line1\nline2\x1b]8;;http://evil.example\x07click"
                    "\x1b]8;;\x07 \x00\x7f\tend",
        }]}
        output = io.StringIO()
        with patch.object(relay.sys, "argv", ["relay.py", "digest", "room"]), \
                patch.object(relay, "call", return_value=(200, data)), \
                contextlib.redirect_stdout(output):
            self.assertEqual(relay.main(), 0)
        text = output.getvalue()
        for ch in ("\x1b", "\x07", "\x00", "\x7f", "\x08", "\t"):
            self.assertNotIn(ch, text)
        self.assertIn("\\x1b[31m", text)
        self.assertIn("line1\nline2", text)


if __name__ == "__main__":
    unittest.main()
