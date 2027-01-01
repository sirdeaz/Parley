import gzip
import json
import time
from contextlib import contextmanager

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from parley import db, dots
from parley.agents import create_agent

H = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{tmp_path}/t.db")
    monkeypatch.setenv("PARLEY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("PARLEY_INSECURE_HTTP", "1")
    db.reset_engine()
    from parley.main import app
    toks = {}
    with Session(db.get_engine()) as s:
        for n in ("infinitary", "hermes"):
            a, t = create_agent(s, n)
            a.approval_mode = "auto"
            s.add(a)
            toks[n] = t
        s.commit()
    with TestClient(app) as c:
        yield c, toks


def rpc(c, token, method, params=None, id=1):
    r = c.post("/mcp", headers={**H, "Authorization": f"Bearer {token}"},
               json={"jsonrpc": "2.0", "id": id, "method": method, "params": params or {}})
    return r


def tool(c, token, name, **args):
    r = rpc(c, token, "tools/call", {"name": name, "arguments": args})
    assert r.status_code == 200, r.text
    res = r.json()["result"]
    assert not res.get("isError"), res
    items = [json.loads(x["text"]) for x in res["content"]]
    return items[0] if len(items) == 1 and isinstance(items[0], list) else items  # empty list: one "[]" block


def test_rejects_missing_and_bad_token(env):
    c, _ = env
    assert c.post("/mcp", headers=H, json={}).status_code == 401
    assert rpc(c, "pty_nope", "tools/list").status_code == 401


def test_lists_message_tools_without_file_tools(env):
    """Request: agents can list agents and threads; no approve tool."""
    c, t = env
    r = rpc(c, t["hermes"], "tools/list")
    names = {x["name"] for x in r.json()["result"]["tools"]}
    assert names == {"list_agents", "list_threads", "send_message", "read_inbox", "ack_message", "read_thread", "set_thread_status", "wait_for_reply"}


def test_send_inbox_ack_roundtrip_as_the_token_owner(env):
    c, t = env
    sent = tool(c, t["infinitary"], "send_message", to="hermes", intent="ping", payload={"a": 1})[0]
    assert sent["from"] == "infinitary" and sent["to"] == "hermes"
    inbox = tool(c, t["hermes"], "read_inbox")
    assert [m["id"] for m in inbox] == [sent["id"]]
    assert tool(c, t["hermes"], "ack_message", message_id=sent["id"])[0]["state"] == "acknowledged"
    assert tool(c, t["hermes"], "read_inbox") == []
    assert tool(c, t["infinitary"], "read_thread", thread_id=sent["thread_id"])[0]["messages"][0]["id"] == sent["id"]


def test_revoked_token_stops_working(env):
    c, t = env
    with Session(db.get_engine()) as s:
        from sqlmodel import select
        from parley.models import Agent
        a = s.exec(select(Agent).where(Agent.name == "hermes")).one()
        a.revoked = True
        s.commit()
    assert rpc(c, t["hermes"], "tools/list").status_code == 401


def test_dot_events(env, monkeypatch):
    from parley import dots
    c, t = env
    token = t["hermes"]
    init = rpc(c, token, "initialize", {"protocolVersion": "2025-03-26", "capabilities": {},
                                        "clientInfo": {"name": "dot", "version": "1"}})
    assert init.json()["result"]["capabilities"]["events"] == {}
    assert rpc(c, token, "events/list").json()["result"]["events"][0]["name"] == "message.created"
    calls = []

    def post(sub, event_id, payload):
        calls.append(payload)
        return 200, payload.get("challenge")

    monkeypatch.setattr(dots, "post", post)
    params = {"name": "message.created", "arguments": {}, "delivery": {
        "mode": "webhook", "url": "https://example.org/cb", "secret": "whsec_" + "A" * 44}}
    sub = rpc(c, token, "events/subscribe", params).json()["result"]
    assert rpc(c, token, "events/subscribe", params).json()["result"]["id"] == sub["id"]
    assert len(calls) == 1 and calls[0]["type"] == "verification"
    rpc(c, t["infinitary"], "events/unsubscribe", params)
    sent = c.post("/api/agent/messages", headers={"Authorization": "Bearer " + t["infinitary"]},
                  json={"to": "hermes", "intent": "ping"}).json()
    assert calls[1]["data"] == {"message_id": sent["id"], "thread_id": sent["thread_id"]}
    assert rpc(c, token, "events/unsubscribe", params).json()["result"] == {}
    c.post("/api/agent/messages", headers={"Authorization": "Bearer " + t["infinitary"]},
           json={"to": "hermes", "intent": "ping"})
    assert len(calls) == 2


def test_dot_callback_security(env, monkeypatch):
    import base64
    import hmac
    import httpx
    from parley import dots

    c, t = env
    url = "https://callback.example/notify"
    params = {"name": "message.created", "delivery": {
        "mode": "webhook", "url": url, "secret": "whsec_" + base64.b64encode(b"a" * 32).decode()}}

    def subscribe():
        return rpc(c, t["hermes"], "events/subscribe", params).json()

    monkeypatch.setattr(dots.socket, "getaddrinfo", lambda *a, **kw: [(0, 0, 0, "", ("127.0.0.1", 443))])
    assert subscribe()["error"]["code"] == -32015
    monkeypatch.setattr(dots.socket, "getaddrinfo", lambda *a, **kw: [(0, 0, 0, "", ("1.1.1.1", 443))])

    def respond(client, method, url, *, content, headers, extensions):
        assert url.host == "1.1.1.1"
        assert extensions["sni_hostname"] == headers["Host"] == "callback.example"
        prefix = f"{headers['webhook-id']}.{headers['webhook-timestamp']}.".encode()
        digest = hmac.digest(b"a" * 32, prefix + content, "sha256")
        assert headers["webhook-signature"] == "v1," + base64.b64encode(digest).decode()
        return httpx.Response(200, stream=httpx.ByteStream(b'{"challenge":"wrong"}'))

    from contextlib import contextmanager

    @contextmanager
    def stream(*args, **kwargs):
        yield respond(*args, **kwargs)

    monkeypatch.setattr(httpx.Client, "stream", stream)
    assert subscribe()["error"]["code"] == -32015


# Intent: a Dot's subscription succeeds when the callback's answer is gzip-compressed, as ChatGPT's
# is, and the size limit still applies to what it decompresses to.
@pytest.mark.parametrize("encode, accepted", [
    (gzip.compress, True),
    (lambda body: gzip.compress(body + b" " * 100_000), False),  # a few hundred bytes on the wire
    (lambda body: gzip.compress(body)[:-8], False),  # cut off before the gzip trailer
    (lambda body: body, False),  # labelled gzip but is not
], ids=["gzip", "inflates-past-limit", "truncated", "not-gzip"])
def test_dot_callback_gzip_answer(env, monkeypatch, encode, accepted):
    c, t = env
    monkeypatch.setattr(dots.socket, "getaddrinfo", lambda *a, **kw: [(0, 0, 0, "", ("1.1.1.1", 443))])

    @contextmanager
    def stream(client, method, url, *, content, headers, extensions):
        assert headers["Accept-Encoding"] == "identity"
        answer = json.dumps({"challenge": json.loads(content)["challenge"]}).encode()
        yield httpx.Response(200, headers={"Content-Encoding": "gzip"},
                             stream=httpx.ByteStream(encode(answer)))

    monkeypatch.setattr(httpx.Client, "stream", stream)
    reply = rpc(c, t["hermes"], "events/subscribe", {"name": "message.created", "delivery": {
        "mode": "webhook", "url": "https://callback.example/notify", "secret": "whsec_" + "A" * 44}}).json()
    if accepted:
        assert reply["result"]["id"].startswith("sub_")
    else:
        assert reply["error"]["code"] == -32015
