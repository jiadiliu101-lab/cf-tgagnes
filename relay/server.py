#!/usr/bin/env python3
"""Local Agnes relay. Listens on 127.0.0.1 only. Forwards allowlisted
paths to https://apihub.agnes-ai.com, injecting AGNES_API_KEY from the
environment. Requires X-Relay-Secret. Never logs secrets or bodies."""

from __future__ import annotations

import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

UPSTREAM = "https://apihub.agnes-ai.com"
LISTEN = ("127.0.0.1", int(os.environ.get("RELAY_PORT", "8788")))
ALLOWED = {
    ("POST", "/v1/chat/completions"),
    ("POST", "/v1/images/generations"),
    ("POST", "/v1/videos"),
    ("GET", "/agnesapi"),
}
TIMEOUT = 120


def log(msg: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    print(f"{ts} {msg}", file=sys.stderr, flush=True)


def load_secret() -> str:
    raw = os.environ.get("RELAY_SECRET") or ""
    path = os.environ.get("RELAY_SECRET_FILE") or os.path.join(os.path.dirname(__file__), "RELAY_SECRET")
    if not raw and os.path.isfile(path):
        with open(path, "r", encoding="utf-8") as f:
            raw = f.read()
    return raw.strip()


def load_agnes_key() -> str:
    return (os.environ.get("AGNES_API_KEY") or "").strip()


SECRET = load_secret()
AGNES_KEY = load_agnes_key()
if not SECRET:
    log("missing RELAY_SECRET")
    sys.exit(1)
if not AGNES_KEY:
    log("missing AGNES_API_KEY")
    sys.exit(1)


def allowed_path(method: str, path: str) -> bool:
    path = path.split("?", 1)[0]
    if path.startswith("//") or "/.." in path or "\\" in path:
        return False
    return (method, path) in ALLOWED


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:
        # suppress default client-address logging
        return

    def _send(self, status: int, body: bytes, ctype: str = "application/json") -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _secret_ok(self) -> bool:
        got = self.headers.get("X-Relay-Secret") or ""
        try:
            return hmac.compare_digest(got.encode("utf-8"), SECRET.encode("utf-8"))
        except Exception:
            return False

    def do_GET(self) -> None:
        if self.path.split("?", 1)[0] == "/health":
            self._send(200, b'{"ok":true}')
            return
        self._forward("GET")

    def do_POST(self) -> None:
        self._forward("POST")

    def _forward(self, method: str) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path or "/"
        if not allowed_path(method, path):
            log(f"deny {method} {path}")
            self._send(404, b'{"error":"not-allowed"}')
            return
        if not self._secret_ok():
            log(f"unauthorized {method} {path}")
            self._send(401, b'{"error":"unauthorized"}')
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length > 20_000_000:
            self._send(413, b'{"error":"too-large"}')
            return
        raw = self.rfile.read(length) if length and method != "GET" else b""
        dest = UPSTREAM + path
        if parsed.query:
            dest += "?" + parsed.query
        headers = {
            "Authorization": "Bearer " + AGNES_KEY,
            "Content-Type": self.headers.get("Content-Type") or "application/json",
            "User-Agent": "curl/8.5.0",
            "Accept": "application/json",
        }
        req = urllib.request.Request(dest, data=raw if method != "GET" else None, headers=headers, method=method)
        t0 = time.time()
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
                body = r.read()
                status = r.status
                ctype = r.headers.get("Content-Type") or "application/json"
        except urllib.error.HTTPError as e:
            body = e.read() or b""
            status = e.code
            ctype = e.headers.get("Content-Type") if e.headers else "text/plain"
        except Exception as e:
            elapsed = int((time.time() - t0) * 1000)
            log(f"upstream-error {method} {path} {type(e).__name__} {elapsed}ms")
            self._send(502, b'{"error":"upstream"}')
            return
        elapsed = int((time.time() - t0) * 1000)
        log(f"ok {method} {path} status={status} {elapsed}ms bytes={len(body)}")
        self._send(status, body, ctype or "application/json")


def main() -> None:
    httpd = ThreadingHTTPServer(LISTEN, Handler)
    log(f"listening on {LISTEN[0]}:{LISTEN[1]} (localhost only)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        log("stopped")


if __name__ == "__main__":
    main()
