"""When an agent counts as set up, what its Connection screen is told, and deleting it.

Source: the request for two screens (templates until the agent first reaches Parley, a Connection screen
afterwards, an owner-only Delete agent that keeps messages and frees the name).
"""
import httpx
import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from parley import auth, db, delivery
from parley.agents import create_agent
from parley.auth_models import SetupCode, User, utcnow
from parley.models import Agent, EventSubscription, FirstContact, LastSeen, Message

H = {"X-Parley-CSRF": "1"}
PW = "correct horse battery"


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{tmp_path}/t.db")
    monkeypatch.setenv("PARLEY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("PARLEY_INSECURE_HTTP", "1")
    monkeypatch.setenv("PARLEY_WEBHOOK_BACKOFF", "0")
    db.reset_engine()
    from parley.main import app
    with TestClient(app) as ui, TestClient(app) as agents:
        with Session(db.get_engine()) as s:
            s.merge(SetupCode(id=1, code_hash=auth.sha("c0de")))
            s.commit()
        assert ui.post("/api/ui/auth/setup", headers=H, json={"code": "c0de", "email": "o@x.io", "password": PW}).status_code == 201
        yield ui, agents


def add(ui, name, url=None):
    r = ui.post("/api/ui/agents", headers=H, json={"name": name, "webhook_url": url})
    assert r.status_code == 201, r.text
    ui.put(f"/api/ui/agents/{name}/approval", headers=H, json={"approval_mode": "auto"})
    return {"Authorization": f"Bearer {r.json()['token']}"}


def view(ui, name):
    return next(a for a in ui.get("/api/ui/agents").json() if a["name"] == name)


def test_set_up_from_the_first_call_and_kept_through_a_new_key(env):
    ui, agents = env
    key = add(ui, "atlas")
    assert view(ui, "atlas")["set_up"] is False
    assert agents.get("/api/agent/inbox", headers=key).status_code == 200
    assert view(ui, "atlas")["set_up"] is True
    assert ui.post("/api/ui/agents/atlas/token", headers=H).status_code == 200
    assert (view(ui, "atlas")["set_up"], view(ui, "atlas")["last_seen_seconds"]) == (True, None)


def test_agents_from_before_the_update_count_as_set_up_by_what_they_did(env):
    ui, agents = env
    seen, sent, unused, reader = (add(ui, n) for n in ("seen", "sent", "unused", "reader"))
    assert agents.get("/api/agent/inbox", headers=seen).status_code == 200
    m = agents.post("/api/agent/messages", headers=sent, json={"to": "reader", "intent": "note"}).json()
    assert agents.post(f"/api/agent/messages/{m['id']}/ack", headers=reader).status_code == 200
    with Session(db.get_engine()) as s:  # as the database was before: no first contact, and no `LastSeen`
        kept = s.exec(select(Agent.id).where(Agent.name == "seen")).one()  # but for the one only ever seen
        for row in s.exec(select(FirstContact)).all():
            s.delete(row)
        for row in s.exec(select(LastSeen).where(LastSeen.agent_id != kept)).all():
            s.delete(row)
        s.commit()
    from parley.main import app
    with TestClient(app):  # a start fills it in
        got = {n: view(ui, n)["set_up"] for n in ("seen", "sent", "unused", "reader")}
    assert got == {"seen": True, "sent": True, "unused": False, "reader": True}


def test_delete_removes_key_and_rules_keeps_messages_and_frees_the_name(env):
    ui, agents = env
    old, other = add(ui, "atlas"), add(ui, "bosun")
    ui.put("/api/ui/agents/atlas/approval", headers=H, json={"approval_mode": "ask_types", "approval_rules": {"deploy.*": "ask"}})
    m = agents.post("/api/agent/messages", headers=other, json={"to": "atlas", "intent": "note"}).json()
    assert agents.get("/api/agent/inbox", headers=old).status_code == 200
    assert view(ui, "atlas")["set_up"] is True

    assert ui.delete("/api/ui/agents/atlas", headers=H).status_code == 200
    assert [a["name"] for a in ui.get("/api/ui/agents").json()] == ["bosun"]
    assert agents.get("/api/agent/inbox", headers=old).status_code == 401
    assert ui.delete("/api/ui/agents/atlas", headers=H).status_code == 404

    new = add(ui, "atlas")
    fresh = view(ui, "atlas")
    assert (fresh["set_up"], fresh["approval_rules"], fresh["last_delivery"]) == (False, {}, None)
    assert [x["id"] for x in agents.get("/api/agent/inbox", headers=new).json()] == [m["id"]]


def test_delete_drops_the_agents_event_subscriptions(env):
    ui, agents = env
    add(ui, "atlas")
    with Session(db.get_engine()) as s:
        agent_id = s.exec(select(Agent.id).where(Agent.name == "atlas")).one()
        s.add(EventSubscription(id="sub_1", agent_id=agent_id, token_hash="h", url="https://x", secret="s", expires=9e9, verified=1))
        s.commit()
    assert ui.delete("/api/ui/agents/atlas", headers=H).status_code == 200
    with Session(db.get_engine()) as s:
        assert s.exec(select(EventSubscription)).all() == []


def test_only_the_owner_deletes(env):
    ui, _ = env
    add(ui, "atlas")
    with Session(db.get_engine()) as s:
        s.add(User(email="m@x.io", password_hash=auth.ph.hash(PW), created_at=utcnow()))
        s.commit()
    from parley.main import app
    with TestClient(app) as member:
        assert member.post("/api/ui/auth/login", headers=H, json={"email": "m@x.io", "password": PW}).status_code == 200
        assert member.delete("/api/ui/agents/atlas", headers=H).status_code == 403
    assert ui.delete("/api/ui/agents/atlas").status_code == 403  # no CSRF header
    assert view(ui, "atlas")["name"] == "atlas"


def test_an_agent_deleted_while_a_wake_up_is_retried_gets_no_more(env, monkeypatch):
    ui, agents = env
    add(ui, "atlas", "http://atlas.test/hook")
    other = add(ui, "bosun")
    monkeypatch.setattr(delivery, "deliver", lambda *a, **k: None)
    from parley import api
    monkeypatch.setattr(api, "deliver", lambda *a, **k: None)
    m = agents.post("/api/agent/messages", headers=other, json={"to": "atlas", "intent": "note"}).json()
    monkeypatch.undo()
    calls = []

    def handler(req):
        calls.append(req)
        assert ui.delete("/api/ui/agents/atlas", headers=H).status_code == 200
        return httpx.Response(500)

    delivery.deliver(m["id"], httpx.Client(transport=httpx.MockTransport(handler)))
    assert len(calls) == 1
    with Session(db.get_engine()) as s:
        assert s.get(Message, m["id"]).state == "pending"  # kept for whoever takes the name


def test_last_delivery_reports_the_newest_attempt_at_the_current_address(env, monkeypatch):
    ui, agents = env
    add(ui, "atlas", "http://atlas.test/hook")
    other = add(ui, "bosun")
    monkeypatch.setenv("PARLEY_WEBHOOK_BACKOFF", "0")
    status = {"code": 500}
    real = httpx.Client

    def client(*a, **k):
        return real(transport=httpx.MockTransport(lambda req: httpx.Response(status["code"])))

    monkeypatch.setattr(delivery.httpx, "Client", client)
    assert view(ui, "atlas")["last_delivery"] is None
    send = lambda: agents.post("/api/agent/messages", headers=other, json={"to": "atlas", "intent": "note"})
    assert send().status_code == 201
    got = view(ui, "atlas")["last_delivery"]
    assert got["ok"] is False and "500" in got["error"]
    status["code"] = 200
    assert send().status_code == 201
    assert view(ui, "atlas")["last_delivery"]["ok"] is True
    status["code"] = 500
    assert send().status_code == 201
    ui.put("/api/ui/agents/atlas/webhook", headers=H, json={"webhook_url": "http://atlas.test/hook"})  # unchanged
    assert view(ui, "atlas")["last_delivery"]["ok"] is False
    ui.put("/api/ui/agents/atlas/webhook", headers=H, json={"webhook_url": "http://atlas.test/new"})
    assert view(ui, "atlas")["last_delivery"] is None
