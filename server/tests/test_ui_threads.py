import sqlite3

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from parley import auth, cli, db
from parley.agents import create_agent
from parley.auth_models import SetupCode
from parley.models import Agent, Event, LastSeen, WakeHeaders
from parley import delivery

H = {"X-Parley-CSRF": "1"}


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{tmp_path}/t.db")
    monkeypatch.setenv("PARLEY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("PARLEY_INSECURE_HTTP", "1")
    monkeypatch.setenv("PARLEY_WEBHOOK_BACKOFF", "0")
    db.reset_engine()
    from parley.main import app
    toks = {}
    with Session(db.get_engine()) as s:
        for n in ("infinitary", "hermes"):
            a, t = create_agent(s, n)
            a.approval_mode = "auto"
            s.add(a)
            toks[n] = {"Authorization": f"Bearer {t}"}
        s.commit()
    with TestClient(app) as ui, TestClient(app) as agent:
        with Session(db.get_engine()) as s:
            s.merge(SetupCode(id=1, code_hash=auth.sha("c0de"))); s.commit()
        assert ui.post("/api/ui/auth/setup", headers=H, json={"code": "c0de", "email": "o@x.io", "password": "correct horse battery"}).status_code == 201
        yield ui, agent, toks


def send(agent, h, **kw):
    r = agent.post("/api/agent/messages", headers=h, json={"to": "hermes", "intent": "investigate", **kw})
    assert r.status_code == 201
    return r.json()


def test_threads_list_and_detail(env):
    ui, agent, t = env
    m = send(agent, t["infinitary"], payload={"summary": "Look at slow login"})
    r = agent.post("/api/agent/messages", headers=t["hermes"], json={"to": "infinitary", "intent": "result", "parent_id": m["id"]})
    other = send(agent, t["infinitary"])
    rows = ui.get("/api/ui/threads").json()
    assert [x["id"] for x in rows] == [other["thread_id"], m["thread_id"]]
    row = next(x for x in rows if x["id"] == m["thread_id"])
    assert (row["subject"], row["messages"], row["agents"]) == ("Look at slow login", 2, ["hermes", "infinitary"])
    assert ui.get("/api/ui/threads?status=done").json() == []
    assert len(ui.get("/api/ui/threads?agent=hermes").json()) == 2
    d = ui.get(f"/api/ui/threads/{m['thread_id']}").json()
    assert [i["intent"] for i in d["items"]] == ["investigate", "result"]
    assert d["items"][1]["parent_id"] == m["id"]
    assert ui.get("/api/ui/threads/thr_nope").status_code == 404
    assert agent.get("/api/ui/threads", headers=t["hermes"]).status_code == 401  # an agent token is no dashboard sign-in


def test_status_and_attachment_download(env, tmp_path):
    ui, agent, t = env
    att = agent.post("/api/agent/attachments?filename=run.log", headers=t["infinitary"], content=b"hello").json()
    m = send(agent, t["infinitary"], attachments=[att["id"]])
    assert agent.post(f"/api/agent/threads/{m['thread_id']}/status", headers=t["hermes"], json={"status": "done"}).json()["status"] == "done"
    assert agent.post(f"/api/agent/threads/{m['thread_id']}/status", headers=t["hermes"], json={"status": "failed"}).status_code == 422
    assert ui.get("/api/ui/threads?status=done").json()[0]["id"] == m["thread_id"]
    assert ui.get(f"/api/ui/attachments/{att['id']}").content == b"hello"


def test_failed_delivery_listed_and_retried(env):
    ui, agent, t = env
    r = ui.put("/api/ui/agents/hermes/webhook", headers=H, json={"webhook_url": "http://hermes.test/hook"})
    assert r.status_code == 200
    m = send(agent, t["infinitary"])
    delivery.deliver(m["id"], httpx.Client(transport=httpx.MockTransport(lambda req: httpx.Response(500))))
    d = ui.get("/api/ui/deliveries").json()
    assert [(x["id"], x["kind"], x["attempts"]) for x in d] == [(m["id"], "failed", 3)]
    assert ui.get(f"/api/ui/threads/{m['thread_id']}").json()["failed"] is True
    ui.put("/api/ui/agents/hermes/webhook", headers=H, json={"webhook_url": ""})  # background retry then has no target
    assert ui.post(f"/api/ui/messages/{m['id']}/retry", headers=H).json()["state"] == "pending"
    assert ui.post(f"/api/ui/messages/{m['id']}/retry", headers=H).status_code == 404  # no longer failed


def test_agent_management(env):
    ui, agent, t = env
    r = ui.post("/api/ui/agents", headers=H, json={"name": "bosun", "webhook_url": "https://b.example/hook"})
    assert r.status_code == 201
    new = r.json()
    assert new["token"].startswith("pty_") and new["webhook_secret"].startswith("whsec_")
    new_h = {"Authorization": f"Bearer {new['token']}"}
    assert agent.get("/api/agent/inbox", headers=new_h).status_code == 200
    assert ui.get("/api/ui/agents").json()[-1].keys() >= {"name", "approval_mode"}
    assert "token" not in str(ui.get("/api/ui/agents").json())
    assert ui.post("/api/ui/agents", headers=H, json={"name": "Bad Name"}).status_code == 422
    assert ui.post("/api/ui/agents", headers=H, json={"name": "bosun"}).status_code == 422
    assert ui.post("/api/ui/agents", headers=H, json={"name": "ok", "webhook_url": "ftp://x"}).status_code == 422
    assert ui.get("/api/ui/agents/bosun/secret").json()["webhook_secret"] == new["webhook_secret"]
    rotated = ui.post("/api/ui/agents/bosun/token", headers=H).json()["token"]
    assert agent.get("/api/agent/inbox", headers=new_h).status_code == 401
    assert agent.get("/api/agent/inbox", headers={"Authorization": f"Bearer {rotated}"}).status_code == 200
    ui.post("/api/ui/agents/bosun/revoke", headers=H)
    assert agent.get("/api/agent/inbox", headers={"Authorization": f"Bearer {rotated}"}).status_code == 401
    assert ui.put("/api/ui/agents/ghost/webhook", headers=H, json={}).status_code == 404


def test_deliveries_kinds_and_pull_only_agents_are_not_queued(env):
    ui, agent, t = env
    quiet = send(agent, t["infinitary"])  # hermes has no webhook: pull only
    assert ui.get("/api/ui/deliveries").json() == []
    ui.put("/api/ui/agents/hermes/webhook", headers=H, json={"webhook_url": "http://hermes.test/hook"})
    # TestClient would deliver in the background; insert the state directly instead
    from parley.models import Message
    with Session(db.get_engine()) as s:
        s.get(Message, quiet["id"]).delivered_at = None
        s.get(Message, quiet["id"]).last_error = "ConnectError: refused"
        s.commit()
    assert [x["kind"] for x in ui.get("/api/ui/deliveries").json()] == ["retrying"]


def test_connection_test_reports_what_happened(env, monkeypatch):
    ui, agent, toks = env
    assert ui.post("/api/ui/agents/hermes/test", headers=H).status_code == 422  # no webhook yet
    ui.put("/api/ui/agents/hermes/webhook", headers=H, json={"webhook_url": "http://h.example:8644/webhooks/parley"})
    seen = {}

    def fake(url, content, timeout, headers):
        seen.update(url=url, headers=headers)
        return httpx.Response(seen.get("code", 202), request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx, "post", fake)
    r = ui.post("/api/ui/agents/hermes/test", headers=H).json()
    assert r["ok"] and r["status"] == 202
    assert seen["headers"]["X-Webhook-Signature-V2"] == seen["headers"]["X-Parley-Signature"][7:]
    # Request: connection errors in everyday words. Hermes answers a bad signature like a missing route.
    seen["code"] = 404
    r = ui.post("/api/ui/agents/hermes/test", headers=H).json()
    assert not r["ok"] and "address" in r["hint"] and "security code" in r["hint"]
    seen["code"] = 401
    r = ui.post("/api/ui/agents/hermes/test", headers=H).json()
    assert not r["ok"] and "security code" in r["hint"]

    def refuse(*a, **k):
        raise httpx.ConnectError("refused")

    monkeypatch.setattr(httpx, "post", refuse)
    r = ui.post("/api/ui/agents/hermes/test", headers=H).json()
    assert not r["ok"] and "Nothing answers" in r["hint"] and "refused" in r["error"]


def test_agent_shows_when_it_was_last_seen(env):
    """Owner's choice: "Seen" survives a restart. A replaced token starts unseen again."""
    ui, agent, toks = env
    def seen():
        return next(a for a in ui.get("/api/ui/agents").json() if a["name"] == "hermes")["last_seen_seconds"]

    assert seen() is None
    assert agent.get("/api/agent/inbox", headers=toks["hermes"]).status_code == 200
    with Session(db.get_engine()) as s:  # the agent goes quiet for an hour, then calls again
        s.exec(select(LastSeen)).one().at -= 3600
        s.commit()
    assert seen() >= 3600
    assert agent.get("/api/agent/inbox", headers=toks["hermes"]).status_code == 200
    db.reset_engine()  # a restarted broker keeps only what is in the database
    assert seen() < 5
    assert ui.post("/api/ui/agents/hermes/token", headers=H).status_code == 200
    assert seen() is None


def test_agent_call_succeeds_while_seen_cannot_be_written(env):
    """Review of the remembered "Seen": a locked database must not fail an agent's call."""
    ui, agent, toks = env
    lock = sqlite3.connect(db.get_engine().url.database)
    lock.execute("BEGIN IMMEDIATE")  # another writer holds the database
    try:
        assert agent.get("/api/agent/inbox", headers=toks["hermes"]).status_code == 200
    finally:
        lock.close()


def test_no_agent_can_take_the_brokers_own_sender_name(env):
    """PARL-8 follow-up: notices are sent as `parley`, so an agent of that name would read other agents' notices."""
    ui, _, _ = env
    r = ui.post("/api/ui/agents", headers=H, json={"name": "parley"})
    assert (r.status_code, "reserved" in r.json()["detail"]) == (422, True)
    with pytest.raises(SystemExit) as e:
        cli.main(["create-agent", "parley"])
    assert "reserved" in str(e.value)
    assert [a["name"] for a in ui.get("/api/ui/agents").json()] == ["hermes", "infinitary"]


# Approved plan: a person can mark a thread done, and the event says who did it.
def test_a_person_marks_a_thread_done(env):
    ui, agent, t = env
    m = send(agent, t["infinitary"])
    url = f"/api/ui/threads/{m['thread_id']}/done"
    assert ui.post(url).status_code == 403  # no CSRF header
    assert agent.post(url, headers={**t["hermes"], **H}).status_code == 401
    assert ui.post(url, headers=H).json() == {"id": m["thread_id"], "status": "done"}
    assert ui.post(url, headers=H).status_code == 200  # pressed twice, recorded once
    with Session(db.get_engine()) as s:
        events = s.exec(select(Event).where(Event.kind == "thread.status")).all()
    assert [(e.actor, e.thread_id, e.data_json) for e in events] == [("o@x.io", m["thread_id"], '{"status": "done"}')]
    assert agent.get(f"/api/agent/threads/{m['thread_id']}", headers=t["hermes"]).json()["status"] == "done"
    assert ui.post("/api/ui/threads/thr_nope/done", headers=H).status_code == 404


def another_user(ui, app):
    """Signed in, not the owner."""
    link = ui.post("/api/ui/users", headers=H, json={"email": "p@x.io"}).json()["invite_token"]
    other = TestClient(app)
    assert other.post("/api/ui/auth/redeem", headers=H, json={"token": link, "password": "correct horse battery"}).status_code == 200
    return other


def test_owner_headers_go_with_every_wakeup_and_their_values_stay_secret(env, monkeypatch):
    """Request: the owner can give an agent's wake-up extra headers, stored and masked like the signing secret."""
    ui, agent, t = env
    sent = []
    monkeypatch.setattr(httpx, "post", lambda url, **kw: sent.append(kw) or httpx.Response(200))
    m = send(agent, t["infinitary"])  # before there is an address, so the delivery under test is the one below
    ui.put("/api/ui/agents/hermes/webhook", headers=H, json={"webhook_url": "http://hermes.test/hook"})
    put = lambda name, value: ui.put("/api/ui/agents/hermes/headers", headers=H, json={"name": name, "value": value})
    assert put("Authorization", "Bearer old").status_code == 200
    assert put("authorization", "Bearer k3y").json()["wake_headers"] == ["authorization"]  # names ignore case
    assert "k3y" not in ui.get("/api/ui/agents").text
    assert ui.get("/api/ui/agents/hermes/secret").json()["wake_headers"] == {"authorization": "Bearer k3y"}

    other = another_user(ui, ui.app)
    assert other.put("/api/ui/agents/hermes/headers", headers=H, json={"name": "X-A", "value": "1"}).status_code == 403
    assert other.get("/api/ui/agents/hermes/secret").status_code == 403
    assert agent.get("/api/ui/agents/hermes/secret", headers=t["hermes"]).status_code == 401
    assert "k3y" not in other.get("/api/ui/agents").text

    assert ui.post("/api/ui/agents/hermes/test", headers=H).json()["ok"]
    db.reset_engine()  # a restarted broker keeps only what is in the database
    wakes = []
    delivery.deliver(m["id"], httpx.Client(transport=httpx.MockTransport(lambda r: wakes.append(r) or httpx.Response(200))))
    secret = ui.get("/api/ui/agents/hermes/secret").json()["webhook_secret"]
    req = wakes[-1]
    assert req.headers["authorization"] == sent[0]["headers"]["authorization"] == "Bearer k3y"
    assert delivery.verify(secret, req.headers["x-parley-timestamp"], req.content, req.headers["x-parley-signature"])

    assert put("Authorization", None).json()["wake_headers"] == []
    ui.post("/api/ui/agents/hermes/test", headers=H)
    assert "authorization" not in {k.lower() for k in sent[-1]["headers"]}


@pytest.mark.parametrize("name,value", [
    ("X-Parley-Signature", "s3cret"), ("x-webhook-timestamp", "s3cret"), ("Content-Length", "s3cret"), ("Host", "s3cret"),
    ("Two words", "s3cret"), ("X-Key", "s3cret\nX-Evil: 1"), ("X-Key", " s3cret"), ("X-Key", "s3crét"), ("X-Key", ""),
])
def test_a_header_that_parley_cannot_send_as_typed_is_refused_without_repeating_it(env, name, value):
    """Request: extra headers are secrets; a refused value must not come back, and Parley's signature is not replaceable."""
    ui, _, _ = env
    r = ui.put("/api/ui/agents/hermes/headers", headers=H, json={"name": name, "value": value})
    assert r.status_code == 422 and "s3cr" not in r.text
    assert ui.get("/api/ui/agents/hermes/secret").json()["wake_headers"] == {}


@pytest.mark.parametrize("new,kept", [
    ("http://hermes.test/other?x=1", True), ("http://Hermes.TEST:80/hook", True),
    ("https://hermes.test/hook", False), ("http://other.test/hook", False), ("http://hermes.test:8644/hook", False),
    (None, False),
])
def test_saved_headers_do_not_follow_an_agent_to_another_server(env, new, kept):
    """Owner's choice: delete the key when the address moves to another server, or is removed."""
    ui, _, _ = env
    move = lambda url: ui.put("/api/ui/agents/hermes/webhook", headers=H, json={"webhook_url": url}).json()
    ui.put("/api/ui/agents/hermes/headers", headers=H, json={"name": "Authorization", "value": "Bearer k3y"})
    assert move("http://hermes.test/hook")["removed_headers"] == []  # the first address keeps what was saved for it
    assert move(new)["removed_headers"] == ([] if kept else ["Authorization"])
    left = ui.get("/api/ui/agents/hermes/secret").json()["wake_headers"]
    assert left == ({"Authorization": "Bearer k3y"} if kept else {})


def test_a_deleted_agents_headers_do_not_pass_to_its_namesake(env):
    """Request: header values are stored like the signing secret, which goes with its agent."""
    ui, _, _ = env
    ui.put("/api/ui/agents/hermes/headers", headers=H, json={"name": "Authorization", "value": "Bearer k3y"})
    with Session(db.get_engine()) as s:
        old = s.exec(select(Agent).where(Agent.name == "hermes")).one().id
    assert ui.delete("/api/ui/agents/hermes", headers=H).status_code == 200
    with Session(db.get_engine()) as s:
        assert s.get(WakeHeaders, old) is None
