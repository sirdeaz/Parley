import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from parley import db
from parley.agents import create_agent
from parley.models import Event


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{tmp_path}/t.db")
    db.reset_engine()
    from parley.main import app
    with Session(db.get_engine()) as s:
        a, ta = create_agent(s, "infinitary")
        a.approval_mode = "auto"
        s.add(a)
        b, tb = create_agent(s, "hermes")
        b.approval_mode = "auto"
        s.add(b); s.commit()
    h = lambda t: {"Authorization": f"Bearer {t}"}
    return TestClient(app), h(ta), h(tb)


def test_auth_required(env):
    c, _, _ = env
    assert c.get("/api/agent/inbox").status_code == 401
    assert c.get("/api/agent/inbox", headers={"Authorization": "Bearer nope"}).status_code == 401


def test_send_inbox_ack_thread(env):
    c, a, b = env
    r = c.post("/api/agent/messages", headers=a, json={"to": "hermes", "intent": "deploy", "payload": {"x": 1}})
    assert r.status_code == 201
    m = r.json()
    inbox = c.get("/api/agent/inbox", headers=b).json()
    assert [x["id"] for x in inbox] == [m["id"]]
    assert c.get("/api/agent/inbox", headers=a).json() == []
    assert c.post(f"/api/agent/messages/{m['id']}/ack", headers=a).status_code == 404
    assert c.post(f"/api/agent/messages/{m['id']}/ack", headers=b).json()["state"] == "acknowledged"
    assert c.get("/api/agent/inbox", headers=b).json() == []
    # reply branches inside the same thread
    r2 = c.post("/api/agent/messages", headers=b, json={"to": "infinitary", "intent": "result", "parent_id": m["id"]})
    assert r2.json()["thread_id"] == m["thread_id"]
    t = c.get(f"/api/agent/threads/{m['thread_id']}", headers=a).json()
    assert [x["intent"] for x in t["messages"]] == ["deploy", "result"]
    with Session(db.get_engine()) as s:
        assert [e.kind for e in s.exec(select(Event).order_by(Event.id))] == ["message.sent", "approval.auto", "message.acked", "message.sent", "approval.auto"]


def test_validation(env):
    c, a, _ = env
    assert c.post("/api/agent/messages", headers=a, json={"to": "ghost", "intent": "x"}).status_code == 404
    assert c.post("/api/agent/messages", headers=a, json={"to": "hermes", "intent": "x", "thread_id": "thr_none"}).status_code == 404
    assert c.get("/api/agent/threads/thr_none", headers=a).status_code == 404


def test_web_serves_spa_and_keeps_api_404(tmp_path, monkeypatch, env):
    client = env[0]
    (tmp_path / "index.html").write_text("<html>parley</html>")
    (tmp_path / "sw.js").write_text("//sw")
    monkeypatch.setenv("PARLEY_WEB_DIR", str(tmp_path))
    assert "parley" in client.get("/threads/abc").text
    assert client.get("/sw.js").text == "//sw"
    assert client.get("/api/nope").status_code == 404
    assert "parley" in client.get("/../../etc/passwd").text
