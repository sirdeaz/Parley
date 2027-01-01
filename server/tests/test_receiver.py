import json
import os
import shlex
import stat
import threading
import time
from contextlib import contextmanager
from http.server import HTTPServer
from pathlib import Path

import httpx
from sqlmodel import Session, select

from parley import db, delivery
from parley.models import Agent, Message
from parley.receiver import make_handler
from test_delivery import world  # noqa: F401  (a message waiting to be delivered)


def test_receiver_verifies_and_wakes(tmp_path):
    out = tmp_path / "out.json"
    cmd = ["python3", "-c", f"import sys,os;open({str(out)!r},'w').write(os.environ['PARLEY_THREAD_ID']+'|'+sys.stdin.read())"]
    srv = HTTPServer(("127.0.0.1", 0), make_handler("whsec_x", cmd))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_port}/"
    body = json.dumps({"id": "m1", "thread_id": "t1", "from": "a", "intent": "ping"}).encode()
    ts = str(int(time.time()))
    bad = httpx.post(url, content=body, headers={"X-Parley-Timestamp": ts, "X-Parley-Signature": "sha256=nope"})
    assert bad.status_code == 401 and not out.exists()
    old = str(int(time.time()) - 1000)
    assert httpx.post(url, content=body, headers={"X-Parley-Timestamp": old, "X-Parley-Signature": delivery.sign("whsec_x", old, body)}).status_code == 401
    ok = httpx.post(url, content=body, headers={"X-Parley-Timestamp": ts, "X-Parley-Signature": delivery.sign("whsec_x", ts, body)})
    assert ok.status_code == 202
    for _ in range(50):
        if out.exists() and out.read_text().startswith("t1|"):
            break
        time.sleep(0.1)
    assert json.loads(out.read_text().split("|", 1)[1])["id"] == "m1"
    srv.shutdown()


@contextmanager
def receiver(command, wait=None, secret="whsec_x"):
    srv = HTTPServer(("127.0.0.1", 0), make_handler(secret, command, wait))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{srv.server_port}/"
    finally:
        srv.shutdown()


def post(url, msg):
    body = json.dumps(msg).encode()
    return httpx.post(url, content=body, headers=delivery.signed_headers("whsec_x", body))


def python(code):
    return ["python3", "-c", code]


def test_a_waiting_receiver_answers_with_how_the_command_went(tmp_path):
    """Request: parley-receiver can wait for its command and answer non-2xx on failure so Parley retries."""
    for command, status in ((python("pass"), 200), (python("raise SystemExit(3)"), 502), ([str(tmp_path / "missing")], 502)):
        with receiver(command, wait=5) as url:
            # a body the command never reads must not turn success into an error
            assert post(url, {"id": "m1", "payload": "x" * 200_000}).status_code == status, command


def test_a_command_over_the_limit_is_stopped_with_what_it_started(tmp_path):
    """Request: the wait stays within Parley's limit; a command left running would act again on the retry."""
    pid = tmp_path / "pid"
    code = f"import subprocess,time;p=subprocess.Popen(['sleep','30']);open({str(pid)!r},'w').write(str(p.pid));time.sleep(30)"
    with receiver(python(code), wait=1) as url:
        began = time.monotonic()
        assert post(url, {"id": "m1"}).status_code == 502
        assert time.monotonic() - began < 5
    child = Path(f"/proc/{pid.read_text()}/stat")
    for _ in range(50):
        if not child.exists() or child.read_text().split(") ")[1].startswith("Z"):
            break
        time.sleep(0.1)
    else:
        os.kill(int(pid.read_text()), 9)
        raise AssertionError("the command's own child still runs")


def test_the_command_gets_cleaned_sender_values(tmp_path):
    """Request: pass cleaned sender, thread and intent values."""
    out = tmp_path / "env.json"
    code = f"import os,json;json.dump({{k:v for k,v in os.environ.items() if k.startswith('PARLEY_')}},open({str(out)!r},'w'))"
    with receiver(python(code), wait=5) as url:
        post(url, {"id": "m1", "thread_id": "t\n1", "from": "a$(id)", "intent": "x" * 500 + "\x00"})
    got = json.loads(out.read_text())
    assert (got["PARLEY_THREAD_ID"], got["PARLEY_FROM"], got["PARLEY_INTENT"]) == ("t?1", "a??id?", "x" * 60)


def test_parley_retries_a_failed_command_then_tells_the_sender(tmp_path, world):
    """Request: non-2xx on failure so Parley retries."""
    mid, secret = world
    log = tmp_path / "runs"
    with receiver(python(f"open({str(log)!r},'a').write('.');raise SystemExit(1)"), wait=5, secret=secret) as url:
        with Session(db.get_engine()) as s:
            a = s.exec(select(Agent).where(Agent.name == "hermes")).one()
            a.webhook_url = url
            s.commit()
        delivery.deliver(mid)
    assert log.read_text() == "..."  # the first try and two retries
    with Session(db.get_engine()) as s:
        assert s.get(Message, mid).state == "failed"
        assert s.exec(select(Message).where(Message.intent == "delivery.failed")).one().recipient == "infinitary"


def test_the_documented_infinitary_command_notes_the_message_without_its_body(tmp_path):
    """Request: the Infinitary wake-up is a parley-receiver command running
    infinitary-axi note --source parley --request-id <message id>, no body in the note."""
    doc = (Path(__file__).resolve().parents[2] / "docs" / "connect-agents.md").read_text()
    block = next(b for b in doc.split("```") if "PARLEY_WAKE_COMMAND=" in b and "infinitary-axi" in b)
    words = shlex.split(block.removeprefix("sh\n").replace("<security code>", "x").replace("\\\n", " "))
    settings = dict(w.split("=", 1) for w in words[:-1])
    assert words[-1] == "parley-receiver" and settings["PARLEY_WAKE_WAIT"] == "1"
    log = tmp_path / "calls.jsonl"
    stub = tmp_path / "infinitary-axi"  # stands in for Infinitary's own command: records what it is given
    stub.write_text(f"#!/usr/bin/env python3\nimport sys,json\nopen({str(log)!r},'a').write(json.dumps(sys.argv[1:])+'\\n')\n")
    stub.chmod(stub.stat().st_mode | stat.S_IEXEC)
    command = shlex.split(settings["PARLEY_WAKE_COMMAND"])
    command[-1] = f"PATH={shlex.quote(str(tmp_path))}:$PATH; " + command[-1]
    msg = {"id": "msg_1", "thread_id": "thr_1", "from": "scout", "intent": '$(touch pwned) "q"', "payload": {"x": "SECRET BODY"}}
    with receiver(command, wait=5) as url:
        assert post(url, msg).status_code == 200
        assert post(url, msg).status_code == 200
    first, again = [json.loads(line) for line in log.read_text().splitlines()]
    assert first == again == ["note", "Parley message msg_1 from scout in thread thr_1, intent: ??touch pwned? ?q?.",
                              "--source", "parley", "--request-id", "msg_1"]
