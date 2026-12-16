from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from parley import db, retention, storage
from parley.agents import create_agent
from parley.models import Attachment, Event, Message, Thread, now

H = {"X-Parley-CSRF": "1"}


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{tmp_path}/t.db")
    monkeypatch.setenv("PARLEY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("PARLEY_INSECURE_HTTP", "1")
    db.reset_engine()
    from parley.main import app
    toks = {}
    with Session(db.get_engine()) as s:
        for n in ("infinitary", "hermes", "mallory"):
            a, t = create_agent(s, n)
            a.approval_mode = "auto"
            s.add(a)
            toks[n] = {"Authorization": f"Bearer {t}"}
        s.commit()
    with TestClient(app) as c:
        yield c, toks, tmp_path


def upload(c, h, name="run.log", data=b"line1\nline2\n"):
    r = c.post(f"/api/agent/attachments?filename={name}", headers={**h, "Content-Type": "text/plain"}, content=data)
    assert r.status_code == 201, r.text
    return r.json()


def test_attach_send_download(env):
    c, t, _ = env
    att = upload(c, t["infinitary"])
    assert att["size"] == 12 and att["filename"] == "run.log"
    m = c.post("/api/agent/messages", headers=t["infinitary"], json={"to": "hermes", "intent": "investigate", "attachments": [att["id"]]}).json()
    assert m["attachments"][0]["id"] == att["id"]
    assert c.get("/api/agent/inbox", headers=t["hermes"]).json()[0]["attachments"][0]["filename"] == "run.log"
    assert c.get(f"/api/agent/attachments/{att['id']}", headers=t["hermes"]).content == b"line1\nline2\n"
    assert c.get(f"/api/agent/attachments/{att['id']}", headers=t["infinitary"]).status_code == 200
    assert c.get(f"/api/agent/attachments/{att['id']}", headers=t["mallory"]).status_code == 404
    # cannot reuse, cannot attach someone else's
    again = c.post("/api/agent/messages", headers=t["infinitary"], json={"to": "hermes", "intent": "x", "attachments": [att["id"]]})
    assert again.status_code == 422
    other = upload(c, t["mallory"])
    assert c.post("/api/agent/messages", headers=t["infinitary"], json={"to": "hermes", "intent": "x", "attachments": [other["id"]]}).status_code == 422


def test_size_limit_and_path_safety(env, monkeypatch):
    c, t, tmp = env
    monkeypatch.setenv("PARLEY_MAX_ATTACHMENT_MB", "0.00001")  # ~10 bytes
    r = c.post("/api/agent/attachments?filename=big", headers=t["infinitary"], content=b"x" * 100)
    assert r.status_code == 413
    assert list((tmp / "data" / "attachments").iterdir()) == []
    monkeypatch.delenv("PARLEY_MAX_ATTACHMENT_MB")
    att = upload(c, t["infinitary"], name="..%2F..%2Fetc%2Fpasswd")
    assert "/" not in att["filename"]
    assert [p.name for p in (tmp / "data" / "attachments").iterdir()] == [att["id"]]


def test_held_attachment_hidden_from_recipient_until_approved(env):
    c, t, _ = env
    with Session(db.get_engine()) as s:
        a = s.exec(select(__import__("parley.models", fromlist=["Agent"]).Agent).where(
            __import__("parley.models", fromlist=["Agent"]).Agent.name == "hermes")).one()
        a.approval_mode = "strict"
        s.add(a); s.commit()
    att = upload(c, t["infinitary"])
    c.post("/api/agent/messages", headers=t["infinitary"], json={"to": "hermes", "intent": "deploy", "attachments": [att["id"]]})
    assert c.get(f"/api/agent/attachments/{att['id']}", headers=t["hermes"]).status_code == 404


def test_retention_purges_everything_old(env):
    c, t, tmp = env
    att = upload(c, t["infinitary"])
    m = c.post("/api/agent/messages", headers=t["infinitary"], json={"to": "hermes", "intent": "old", "attachments": [att["id"]]}).json()
    fresh = c.post("/api/agent/messages", headers=t["infinitary"], json={"to": "hermes", "intent": "new"}).json()
    orphan = upload(c, t["infinitary"], name="orphan")
    with Session(db.get_engine()) as s:
        old = now() - timedelta(days=8)
        th = s.get(Thread, m["thread_id"]); th.updated_at = old
        s.get(Attachment, orphan["id"]).created_at = old
        for e in s.exec(select(Event).where(Event.thread_id == m["thread_id"])):
            e.at = old
        s.commit()
        counts = retention.purge(s)  # default 7 days
        assert counts == {"threads": 1, "messages": 1, "attachments": 2}
        assert s.get(Message, m["id"]) is None and s.get(Message, fresh["id"]) is not None
        assert s.exec(select(Event).where(Event.thread_id == m["thread_id"])).all() == []
    assert [p.name for p in (tmp / "data" / "attachments").iterdir()] == []


def test_settings(env):
    c, t, _ = env
    from parley.auth_models import SetupCode
    from parley import auth
    with Session(db.get_engine()) as s:
        s.merge(SetupCode(id=1, code_hash=auth.sha("c0de"))); s.commit()
    c.post("/api/ui/auth/setup", headers=H, json={"code": "c0de", "email": "o@x.io", "password": "correct horse battery"})
    assert c.get("/api/ui/settings").json() == {"retention_days": 7, "webhook_retries": 2}
    assert c.put("/api/ui/settings", headers=H, json={"retention_days": 3}).json()["retention_days"] == 3
    assert c.put("/api/ui/settings", headers=H, json={"retention_days": 0}).status_code == 422
    assert c.put("/api/ui/settings", headers=H, json={"webhook_retries": 5}).json() == {"retention_days": 3, "webhook_retries": 5}
