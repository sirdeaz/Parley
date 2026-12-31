"""Tiny webhook receiver: verifies Parley's signature, then wakes an agent by running a command.

The command gets the message JSON on stdin and PARLEY_* variables in its environment. The variables
are cleaned to short plain text; stdin is the message as sent. It is not run through a shell. The
agent then reads its inbox (e.g. via parley-mcp).

  PARLEY_WEBHOOK_SECRET  the agent's whsec_... secret (required)
  PARLEY_WAKE_COMMAND    command to start, e.g. "hermes wake" (required)
  PARLEY_WAKE_WAIT       set to 1 for a command that ends quickly: the receiver waits for it and, if it
                         fails or takes more than 7 seconds, answers with an error so Parley retries
  PARLEY_RECEIVER_PORT   default 9000; PARLEY_RECEIVER_HOST default 127.0.0.1
"""
import json
import os
import re
import shlex
import signal
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .delivery import verify

WAIT_SECONDS = 7  # Parley gives a wake-up 10 seconds, and its test notice 8
_UNSAFE = re.compile(r"[^A-Za-z0-9_.:@ -]")


def clean(value, limit: int = 60) -> str:
    """Sender-controlled fields become plain, short, harmless text."""
    return _UNSAFE.sub("?", str(value))[:limit].strip()


def make_handler(secret: str, command: list[str], wait: float | None = None):
    """Generic receiver: run `command` with the message JSON on stdin. With `wait`, answer only once it
    ends, within that many seconds."""
    def wake(msg: dict, body: bytes) -> tuple[int, str]:
        env = {**os.environ, "PARLEY_MESSAGE_ID": clean(msg.get("id", ""), 100),
               "PARLEY_THREAD_ID": clean(msg.get("thread_id", ""), 100),
               "PARLEY_FROM": clean(msg.get("from", "")), "PARLEY_INTENT": clean(msg.get("intent", ""))}
        try:
            # its own process group, so a timeout also stops what the command started
            p = subprocess.Popen(command, stdin=subprocess.PIPE, env=env, start_new_session=wait is not None)
        except OSError:
            return 502, "the wake command could not start"
        if wait is None:
            p.stdin.write(body)
            p.stdin.close()
            return 202, "started"
        try:
            p.communicate(body, timeout=wait)  # tolerates a command that never reads its input
        except subprocess.TimeoutExpired:
            if hasattr(os, "killpg"):
                os.killpg(p.pid, signal.SIGKILL)
            else:
                p.kill()
            p.wait()
            return 502, "the wake command timed out"
        if p.returncode != 0:
            return 502, f"the wake command failed with code {p.returncode}"
        return 200, "done"

    return make_signed_handler(secret, wake)


def make_signed_handler(secret: str, wake):
    """HTTP handler that checks Parley's signature, then calls wake(msg, body) -> (status, text)."""
    class Handler(BaseHTTPRequestHandler):
        def _reply(self, code: int, text: str = ""):
            self.send_response(code)
            self.end_headers()
            self.wfile.write(text.encode())

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            try:
                ok = verify(secret, self.headers.get("X-Parley-Timestamp", ""), body,
                            self.headers.get("X-Parley-Signature", ""))
            except ValueError:
                ok = False
            if not ok:
                return self._reply(401, "bad signature")
            try:
                msg = json.loads(body)
            except ValueError:
                return self._reply(400, "bad json")
            if not isinstance(msg, dict):
                return self._reply(400, "bad json")
            self._reply(*wake(msg, body))

        def log_message(self, *a):
            pass

    return Handler


def main() -> None:
    secret = os.environ.get("PARLEY_WEBHOOK_SECRET")
    command = shlex.split(os.environ.get("PARLEY_WAKE_COMMAND", ""))
    if not secret or not command:
        raise SystemExit("Set PARLEY_WEBHOOK_SECRET and PARLEY_WAKE_COMMAND")
    waits = os.environ.get("PARLEY_WAKE_WAIT", "")
    if waits not in ("", "0", "1"):
        raise SystemExit("PARLEY_WAKE_WAIT is 1 or 0")
    host, port = os.environ.get("PARLEY_RECEIVER_HOST", "127.0.0.1"), int(os.environ.get("PARLEY_RECEIVER_PORT", "9000"))
    print(f"parley-receiver listening on {host}:{port}", flush=True)
    # threaded: a wake-up queued behind a waited-for command would pass Parley's limit
    handler = make_handler(secret, command, WAIT_SECONDS if waits == "1" else None)
    ThreadingHTTPServer((host, port), handler).serve_forever()
