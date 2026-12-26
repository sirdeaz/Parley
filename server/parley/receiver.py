"""Tiny webhook receiver: verifies Parley's signature, then wakes an agent by running a command.

The command gets the message JSON on stdin and PARLEY_* variables in its environment.
It is not run through a shell. The agent then reads its inbox (e.g. via parley-mcp).

  PARLEY_WEBHOOK_SECRET  the agent's whsec_... secret (required)
  PARLEY_WAKE_COMMAND    command to start, e.g. "hermes wake" (required)
  PARLEY_RECEIVER_PORT   default 9000; PARLEY_RECEIVER_HOST default 127.0.0.1
"""
import json
import os
import shlex
import subprocess
from http.server import BaseHTTPRequestHandler, HTTPServer

from .delivery import verify


def make_handler(secret: str, command: list[str]):
    """Generic receiver: start `command` with the message JSON on stdin."""
    def wake(msg: dict, body: bytes) -> tuple[int, str]:
        env = {**os.environ, "PARLEY_MESSAGE_ID": str(msg.get("id", "")),
               "PARLEY_THREAD_ID": str(msg.get("thread_id", "")),
               "PARLEY_FROM": str(msg.get("from", "")), "PARLEY_INTENT": str(msg.get("intent", ""))}
        p = subprocess.Popen(command, stdin=subprocess.PIPE, env=env)
        p.stdin.write(body)
        p.stdin.close()
        return 202, "started"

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
    host, port = os.environ.get("PARLEY_RECEIVER_HOST", "127.0.0.1"), int(os.environ.get("PARLEY_RECEIVER_PORT", "9000"))
    print(f"parley-receiver listening on {host}:{port}")
    HTTPServer((host, port), make_handler(secret, command)).serve_forever()
