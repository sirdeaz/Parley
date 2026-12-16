import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from parley import db
from parley.agents import create_agent
from parley.models import Event, Message, Thread

H = {"X-Parley-CSRF": "1"}
PW = "correct horse battery"


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{tmp_path}/t.db")
    monkeypatch.setenv("PARLEY_INSECURE_HTTP", "1")
    db.reset_engine()
    from parley.main import app
    with Session(db.get_engine()) as s:
        _, ta = create_agent(s, "infinitary")
        _, tb = create_agent(s, "hermes")  # strict by default
    a = {"Authorization": f"Bearer {ta}"}
    b = {"Authorization": f"Bearer {tb}"}
    with TestClient(app) as ui:
        import logging  # setup code comes from the log; read it from the DB hash is impossible, so set a known code
        from parley import auth
        from parley.auth_models import SetupCode
        with Session(db.get_engine()) as s:
            s.merge(SetupCode(id=1, code_hash=auth.sha("code123")))
            s.commit()
        assert ui.post("/api/ui/auth/setup", headers=H, json={"code": "code123", "email": "me@x.io", "password": PW}).status_code == 201
        yield ui, TestClient(app), a, b


def send(c, h, intent="deploy.production", to="hermes", **kw):
    r = c.post("/api/agent/messages", headers=h, json={"to": to, "intent": intent, **kw})
    assert r.status_code == 201, r.text
    return r.json()


def test_strict_holds_until_approved(env):
    ui, agent, a, b = env
    m = send(agent, a)
    assert m["state"] == "waiting_approval" and m["approval_rule"] == "baseline strict"
    assert agent.get("/api/agent/inbox", headers=b).json() == []  # recipient not woken or shown it
    assert agent.get(f"/api/agent/threads/{m['thread_id']}", headers=a).json()["status"] == "waiting_approval"
    q = ui.get("/api/ui/approvals").json()
    assert [x["id"] for x in q] == [m["id"]] and q[0]["type"] == "deploy.production"
    r = ui.post(f"/api/ui/approvals/{m['id']}/approve", headers=H)
    assert r.json() == {"id": m["id"], "state": "pending", "decided_by": "me@x.io"}
    assert [x["id"] for x in agent.get("/api/agent/inbox", headers=b).json()] == [m["id"]]
    assert ui.get("/api/ui/approvals").json() == []
    assert ui.post(f"/api/ui/approvals/{m['id']}/approve", headers=H).status_code == 404  # only once
    with Session(db.get_engine()) as s:
        kinds = [e.kind for e in s.exec(select(Event).order_by(Event.id))]
        assert kinds == ["message.sent", "approval.requested", "approval.approved"]
        assert s.get(Thread, m["thread_id"]).status == "in_progress"


def test_reject_posts_into_thread_and_never_delivers(env):
    ui, agent, a, b = env
    m = send(agent, a)
    assert ui.post(f"/api/ui/approvals/{m['id']}/reject", headers=H, json={"reason": "not on a friday"}).status_code == 200
    assert agent.get("/api/agent/inbox", headers=b).json() == []
    note = agent.get("/api/agent/inbox", headers=a).json()
    assert len(note) == 1 and note[0]["intent"] == "approval.rejected" and note[0]["thread_id"] == m["thread_id"]
    assert note[0]["payload"]["reason"] == "not on a friday" and note[0]["payload"]["rejected_by"] == "me@x.io"


def test_overrides_and_baselines(env):
    ui, agent, a, b = env
    put = lambda mode, rules: ui.put("/api/ui/agents/hermes/approval", headers=H,
                                     json={"approval_mode": mode, "approval_rules": rules})
    assert put("strict", {"investigate": "auto"}).status_code == 200
    ok = send(agent, a, intent="investigate")
    assert ok["state"] == "pending" and ok["approval_rule"] == "override investigate: auto"
    assert send(agent, a, intent="deploy.production")["state"] == "waiting_approval"
    assert put("auto", {"deploy.production": "ask"}).status_code == 200
    assert send(agent, a, intent="deploy.production")["approval_rule"] == "override deploy.production: ask"
    assert send(agent, a, intent="anything")["state"] == "pending"
    assert put("bogus", {}).status_code == 422
    assert put("auto", {"x": "maybe"}).status_code == 422


def test_dashboard_routes_need_a_session(env):
    ui, agent, a, b = env
    assert agent.get("/api/ui/approvals").status_code == 401
    assert agent.get("/api/ui/approvals", headers=a).status_code == 401  # agent token is not a login
    m = send(agent, a)
    assert agent.post(f"/api/ui/approvals/{m['id']}/approve", headers=H).status_code == 401


def test_risk_and_decided_list(env):
    ui, agent, a, b = env
    from parley.approval import risk
    assert [risk(x) for x in ("deploy.production", "service.restart", "investigate", "db_drop")] == ["high", "medium", "low", "high"]
    m1 = send(agent, a, intent="deploy.production")
    m2 = send(agent, a, intent="investigate")
    assert [x["risk"] for x in ui.get("/api/ui/approvals").json()] == ["high", "low"]
    ui.post(f"/api/ui/approvals/{m1['id']}/approve", headers=H)
    ui.post(f"/api/ui/approvals/{m2['id']}/reject", headers=H, json={})
    done = ui.get("/api/ui/approvals/decided").json()
    assert [(d["type"], d["verdict"], d["decided_by"]) for d in done] == [
        ("investigate", "rejected", "me@x.io"), ("deploy.production", "approved", "me@x.io")]


def test_glob_overrides_prefer_the_most_specific(env):
    ui, agent, a, b = env
    ui.put("/api/ui/agents/hermes/approval", headers=H, json={
        "approval_mode": "auto", "approval_rules": {"deploy.*": "ask", "deploy.staging": "auto", "investigate.*": "auto"}})
    prod = send(agent, a, intent="deploy.production")
    assert (prod["state"], prod["approval_rule"]) == ("waiting_approval", "override deploy.*: ask")
    stage = send(agent, a, intent="deploy.staging")
    assert (stage["state"], stage["approval_rule"]) == ("pending", "override deploy.staging: auto")
    assert send(agent, a, intent="investigate.slow")["approval_rule"] == "override investigate.*: auto"
    assert send(agent, a, intent="restart")["approval_rule"] == "baseline auto"
