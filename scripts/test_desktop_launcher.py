#!/usr/bin/env python3
"""Layer 4 smoke test for desktop/backend_launcher.py.

Verifies:
1. Launcher serves Django via Waitress (never Django runserver) with DEBUG=False.
2. GET /api/books/ returns 200.
3. GET /no-such-path returns 404 without Django debug tracebacks ("URLconf").
4. DATA_DIR/secret_key is created automatically and persists across restarts.
5. Second launch on the same port succeeds cleanly.
"""

from __future__ import annotations

import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
LAUNCHER = ROOT / "desktop" / "backend_launcher.py"


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_for_http(url: str, proc: subprocess.Popen, timeout: float = 15.0):
    deadline = time.monotonic() + timeout
    last_error = None
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            stdout, stderr = proc.communicate(timeout=2)
            raise RuntimeError(f"Launcher exited early ({proc.returncode}): {stderr or stdout}")
        try:
            with urllib.request.urlopen(url, timeout=2) as resp:
                return resp.status, dict(resp.headers), resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as err:
            return err.code, dict(err.headers), err.read().decode("utf-8", errors="replace")
        except Exception as err:
            last_error = err
            time.sleep(0.2)
    raise RuntimeError(f"Timed out waiting for {url}: {last_error}")


def run_once(port: int, data_dir: Path) -> tuple[str, str]:
    proc = subprocess.Popen(
        [
            sys.executable,
            str(LAUNCHER),
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--data-dir",
            str(data_dir),
        ],
        cwd=str(ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        base = f"http://127.0.0.1:{port}"
        status, headers, body = wait_for_http(f"{base}/api/books/", proc)
        if status != 200:
            raise AssertionError(f"Expected 200 from /api/books/, got {status}: {body}")

        server_header = headers.get("Server", "") or headers.get("server", "")
        if "waitress" not in server_header.lower():
            raise AssertionError(f"Expected Waitress Server header, got: {server_header!r}")

        # Verify no wildcard CORS
        if headers.get("Access-Control-Allow-Origin") == "*":
            raise AssertionError("Unexpected wildcard Access-Control-Allow-Origin header")

        # Verify 404 has DEBUG=False (no URLconf dump)
        try:
            urllib.request.urlopen(f"{base}/no-such-path", timeout=2)
            raise AssertionError("Expected 404 for /no-such-path")
        except urllib.error.HTTPError as err:
            err_body = err.read().decode("utf-8", errors="replace")
            if err.code != 404:
                raise AssertionError(f"Expected 404, got {err.code}")
            if "URLconf" in err_body or "DEBUG = True" in err_body:
                raise AssertionError("404 response leaked Django DEBUG information")

        secret_file = data_dir / "secret_key"
        if not secret_file.exists():
            raise AssertionError("Expected DATA_DIR/secret_key to be generated")
        secret_val = secret_file.read_text(encoding="utf-8").strip()
        if len(secret_val) < 32:
            raise AssertionError(f"Generated secret_key too short ({len(secret_val)} chars)")

        return server_header, secret_val
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def main() -> int:
    launcher_source = LAUNCHER.read_text(encoding="utf-8")
    if '"runserver"' in launcher_source or "'runserver'" in launcher_source:
        print("FAIL: desktop/backend_launcher.py must not invoke Django runserver", file=sys.stderr)
        return 1

    port = find_free_port()
    with tempfile.TemporaryDirectory(prefix="quotebook-launcher-smoke-") as tmp:
        data_dir = Path(tmp)
        server_1, secret_1 = run_once(port, data_dir)
        server_2, secret_2 = run_once(port, data_dir)
        if secret_1 != secret_2:
            print("FAIL: secret_key changed across restarts", file=sys.stderr)
            return 1

    print(f"Desktop launcher smoke OK: Server={server_1}, port={port} reused across restarts, DEBUG=False, secret_key persisted.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
