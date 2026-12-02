#!/usr/bin/env python3
"""Pull pending Agnes jobs from the Worker and execute them from this box.
No inbound tunnel required. Logs path/status only, never secrets."""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

UPSTREAM = "https://apihub.agnes-ai.com"
ALLOWED = {
    ("POST", "/v1/chat/completions"),
    ("POST", "/v1/images/generations"),
    ("POST", "/v1/videos"),
    ("GET", "/agnesapi"),
}
TIMEOUT = 120
WORKER = (os.environ.get("WORKER_URL") or "https://cf-tgagnes.jiadiliu101.workers.dev").rstrip("/")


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


def worker_call(path: str, payload: dict, timeout: int = 30) -> dict:
    req = urllib.request.Request(
        WORKER + path,
        data=json.dumps(payload).encode(),
        headers={
            "Content-Type": "application/json",
            "User-Agent": "curl/8.5.0",
            "X-Relay-Secret": SECRET,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return json.loads(raw.decode("utf-8", "replace") or "{}")
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")[:200]
        log(f"worker {path} http {e.code}")
        raise
    except Exception as e:
        log(f"worker {path} {type(e).__name__}")
        raise


def allowed(method: str, path: str) -> bool:
    path = (path or "").split("?", 1)[0]
    if path.startswith("//") or "/.." in path or "\\" in path:
        return False
    return (method, path) in ALLOWED


def run_job(job: dict) -> tuple[int, str, str]:
    method = str(job.get("method") or "POST").upper()
    path = str(job.get("path") or "")
    query = str(job.get("query") or "")
    if not allowed(method, path):
        return 404, "application/json", '{"error":"not-allowed"}'
    dest = UPSTREAM + path + query
    body = job.get("body")
    raw = None if method == "GET" or body is None else json.dumps(body).encode()
    headers = {
        "Authorization": "Bearer " + AGNES_KEY,
        "Content-Type": "application/json",
        "User-Agent": "curl/8.5.0",
        "Accept": "application/json",
    }
    req = urllib.request.Request(dest, data=raw, headers=headers, method=method)
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            data = r.read()
            status = r.status
            ctype = r.headers.get("Content-Type") or "application/json"
    except urllib.error.HTTPError as e:
        data = e.read() or b""
        status = e.code
        ctype = (e.headers.get("Content-Type") if e.headers else None) or "text/plain"
    elapsed = int((time.time() - t0) * 1000)
    log(f"job {job.get('id','?')[:8]} {method} {path} status={status} {elapsed}ms bytes={len(data)}")
    return status, ctype, data.decode("utf-8", "replace")


# Adaptive idle: 0.4s after work, grows to 5s when quiet. Combined with Worker
# long-poll (`wait` ms) so an empty pull can sit on the server until a job
# arrives. If the Worker ignores `wait` (old version), the remaining interval
# is slept on the client instead. FAQ/Agnes jobs reset to 0.4s immediately.
IDLE_MIN = 0.4
IDLE_MAX = 5.0
IDLE_GROW = 1.5


def main() -> None:
    log(f"poller starting worker={WORKER} idle={IDLE_MIN}-{IDLE_MAX}s adaptive")
    idle = IDLE_MIN
    while True:
        try:
            wait_ms = int(idle * 1000)
            t0 = time.time()
            res = worker_call("/relay/pull", {"max": 2, "wait": wait_ms}, timeout=max(20, int(idle) + 15))
            jobs = res.get("jobs") or []
            if not jobs:
                elapsed = time.time() - t0
                remain = idle - elapsed
                if remain > 0.05:
                    time.sleep(remain)
                idle = min(IDLE_MAX, max(idle * IDLE_GROW, idle + 0.4))
                continue
            idle = IDLE_MIN
            for job in jobs:
                jid = job.get("id")
                try:
                    status, ctype, text = run_job(job)
                    worker_call("/relay/result", {
                        "id": jid,
                        "status": status,
                        "ctype": ctype,
                        "text": text,
                    }, timeout=30)
                except Exception as e:
                    log(f"job fail {type(e).__name__}")
                    try:
                        worker_call("/relay/result", {
                            "id": jid,
                            "status": 502,
                            "ctype": "application/json",
                            "text": '{"error":"upstream"}',
                        }, timeout=15)
                    except Exception:
                        pass
        except Exception:
            time.sleep(1.5)


if __name__ == "__main__":
    main()
