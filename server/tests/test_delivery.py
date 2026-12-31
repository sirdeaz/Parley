import json
import time

import httpx
import pytest
from sqlmodel import Session, select

from parley import db
from parley.agents import create_agent
from parley.delivery import deliver, sign, verify
from parley.models import Message, Thread


@pytest.fixture()
def world(tmp_path, monkeypatch):
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{tmp_path}/t.db")
    monkeypatch.setenv("PARLEY_WEBHOOK_BACKOFF", "0")
    db.reset_engine()
    with Session(db.get_engine()) as s:
        create_agent(s, "infinitary")
        a, _ = create_agent(s, "hermes", webhook_url="http://hermes.test/hook")
        m = Message(thread_id=Thread().id, sender="infinitary", recipient="hermes", intent="deploy")
        t = Thread(id=m.thread_id)
        s.add(t); s.flush(); s.add(m); s.commit()
        return m.id, a.webhook_secret


def test_signature_roundtrip():
    ts = str(int(time.time()))
    assert verify("k", ts, b"{}", sign("k", ts, b"{}"))
    assert not verify("k", ts, b"{}", sign("other", ts, b"{}"))
    old = str(int(time.time()) - 1000)
    assert not verify("k", old, b"{}", sign("k", old, b"{}"))


def test_delivers_signed_and_stays_pending(world):
    mid, secret = world
    seen = []

    def handler(req: httpx.Request):
        seen.append(req)
        return httpx.Response(200)

    deliver(mid, httpx.Client(transport=httpx.MockTransport(handler)))
    req = seen[0]
    assert verify(secret, req.headers["x-parley-timestamp"], req.content, req.headers["x-parley-signature"])
    assert req.headers["x-webhook-signature-v2"] == req.headers["x-parley-signature"][7:] and req.headers["x-webhook-timestamp"] == req.headers["x-parley-timestamp"]
    assert json.loads(req.content)["intent"] == "deploy"
    with Session(db.get_engine()) as s:
        m = s.get(Message, mid)
        assert (m.state, m.attempts, m.delivered_at is not None) == ("pending", 1, True)


def test_retries_then_fails_with_message_to_sender(world):
    mid, _ = world
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(500)

    deliver(mid, httpx.Client(transport=httpx.MockTransport(handler)))
    assert len(calls) == 3  # first try + two retries
    with Session(db.get_engine()) as s:
        m = s.get(Message, mid)
        assert m.state == "failed" and m.attempts == 3 and "500" in m.last_error
        fail = s.exec(select(Message).where(Message.intent == "delivery.failed")).one()
        assert (fail.recipient, fail.thread_id, fail.parent_id) == ("infinitary", m.thread_id, mid)
        assert s.get(Thread, m.thread_id).status == "failed"


def test_recovers_on_retry(world):
    mid, _ = world
    codes = iter([503, 200])
    deliver(mid, httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(next(codes)))))
    with Session(db.get_engine()) as s:
        m = s.get(Message, mid)
        assert (m.state, m.attempts, m.last_error) == ("pending", 2, None)


def test_the_wakeup_says_one_line_and_none_of_what_was_sent(world):
    """Request: one plain line, as both message and text: sender, thread, read your inbox; never the payload."""
    mid, _ = world
    with Session(db.get_engine()) as s:
        m = s.get(Message, mid)
        m.payload_json = json.dumps({"summary": "rotate the\nSECRET-BODY"})
        thread_id = m.thread_id
        s.commit()
    seen = []
    deliver(mid, httpx.Client(transport=httpx.MockTransport(lambda r: seen.append(r) or httpx.Response(200))))
    body = json.loads(seen[0].content)
    assert body["message"] == body["text"] == f"New Parley message from infinitary in thread {thread_id}. Read your Parley inbox."
