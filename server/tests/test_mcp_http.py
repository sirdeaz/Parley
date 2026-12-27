import json
import time

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from parley import db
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
    assert names == {"list_agents", "list_threads", "send_message", "read_inbox", "ack_message", "read_thread", "set_thread_status"}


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
