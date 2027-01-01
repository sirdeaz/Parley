"""Receiver for Infinitary: verifies Parley's signed webhook, then drops a note in the Infinitary Inbox.

Run it as the same user, on the same computer, as the Infinitary first mate (`infinitary-axi` only
talks to a local door). It runs one command per message:

  infinitary-axi note "<short text>" --source parley --request-id <message id>

The request id is Parley's message id, so a retried delivery records once. The note carries only
the message id, thread id, sender and intent, never the message body: the first mate reads the
thread through Parley's own tools. It arrives in Infinitary as data from outside, so the Inbox rule
prompt (the dashboard's Infinitary setup gives it) must say what to do with it. This receiver never uses `say`.

  PARLEY_WEBHOOK_SECRET  the agent's whsec_... secret (required)
  PARLEY_INFINITARY_AXI  the infinitary-axi command, default "infinitary-axi"
  PARLEY_RECEIVER_PORT   default 9000; PARLEY_RECEIVER_HOST default 127.0.0.1
"""
import os
import re
import shlex
import subprocess
from http.server import HTTPServer

from .receiver import make_signed_handler

TIMEOUT = 8  # Parley gives a webhook 10 seconds
_UNSAFE = re.compile(r"[^A-Za-z0-9_.:@ -]")


def clean(value, limit: int = 60) -> str:
    """Sender-controlled fields become plain, short, harmless text."""
    return _UNSAFE.sub("?", str(value))[:limit].strip()


def note_text(msg: dict) -> str:
    return (f"Parley message {clean(msg.get('id'))} from {clean(msg.get('from'))} "
            f"in thread {clean(msg.get('thread_id'))}, intent: {clean(msg.get('intent'))}.")


def make_wake(axi: list[str]):
    def wake(msg: dict, body: bytes) -> tuple[int, str]:
        mid = clean(msg.get("id"), 100)
        if not mid:
            return 400, "no message id"
        cmd = [*axi, "note", note_text(msg), "--source", "parley", "--request-id", mid]
        try:
            r = subprocess.run(cmd, capture_output=True, timeout=TIMEOUT, text=True)
        except FileNotFoundError:
            return 502, f"{axi[0]} not found"
        except subprocess.TimeoutExpired:
            return 502, "infinitary-axi timed out"
        if r.returncode != 0:
            # Non-2xx makes Parley retry; the same request id keeps that safe.
            return 502, ("infinitary-axi failed: " + (r.stderr or r.stdout))[:300]
        return 200, "noted"
    return wake


def main() -> None:
    secret = os.environ.get("PARLEY_WEBHOOK_SECRET")
    axi = shlex.split(os.environ.get("PARLEY_INFINITARY_AXI", "infinitary-axi"))
    if not secret or not axi:
        raise SystemExit("Set PARLEY_WEBHOOK_SECRET")
    host, port = os.environ.get("PARLEY_RECEIVER_HOST", "127.0.0.1"), int(os.environ.get("PARLEY_RECEIVER_PORT", "9000"))
    print(f"parley-infinitary-receiver listening on {host}:{port}")
    HTTPServer((host, port), make_signed_handler(secret, make_wake(axi))).serve_forever()
