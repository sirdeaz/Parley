import asyncio
import json

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from parley import db
from parley.agents import create_agent
from parley.mcp_server import Broker, build


@pytest.fixture()
def tools(tmp_path, monkeypatch):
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
        mk = lambda n: build(Broker(TestClient(app, headers={"Authorization": f"Bearer {toks[n]}"})))
        yield mk("infinitary"), mk("hermes"), tmp_path


def call(server, name, **args):
    """Tool result as plain data (a list result arrives as one JSON text block per item)."""
    out = asyncio.run(server.call_tool(name, args))
    items = [json.loads(c.text) for c in out.content]
    if name == "read_inbox":
        return items[0] if len(items) == 1 and isinstance(items[0], list) else items
    return items[0]


def test_lists_agent_tools_only(tools):
    """Request: agents can list agents and threads; no approve tool."""
    a, _, _ = tools
    names = {t.name for t in asyncio.run(a.list_tools())}
    assert names == {"list_agents", "list_threads", "send_message", "read_inbox", "ack_message", "read_thread", "set_thread_status", "wait_for_reply", "upload_attachment", "download_attachment"}


def test_roundtrip_through_mcp(tools):
    a, h, tmp = tools
    sent = call(a, "send_message", to="hermes", intent="investigate", payload={"why": "slow"})
    inbox = call(h, "read_inbox")
    assert [m["intent"] for m in inbox] == ["investigate"] and inbox[0]["payload"] == {"why": "slow"}
    assert call(h, "ack_message", message_id=sent["id"])["state"] == "acknowledged"
    assert call(h, "read_inbox") == []
    thread = call(a, "read_thread", thread_id=sent["thread_id"])
    assert [m["intent"] for m in thread["messages"]] == ["investigate"]
    assert call(a, "set_thread_status", thread_id=sent["thread_id"], status="done")["status"] == "done"
    f = tmp / "run.log"
    f.write_text("hello")
    att = call(a, "upload_attachment", path=str(f))
    assert att["filename"] == "run.log" and att["size"] == 5
    m2 = call(a, "send_message", to="hermes", intent="read.this", attachments=[att["id"]])
    out = tmp / "got.log"
    assert call(h, "download_attachment", attachment_id=att["id"], save_to=str(out))["size"] == 5
    assert out.read_text() == "hello"


def test_errors_are_reported(tools):
    """Request: a refusal's reason reaches the model."""
    a, _, _ = tools
    with pytest.raises(Exception) as e:
        call(a, "send_message", to="ghost", intent="x")
    assert "Unknown recipient" in str(e.value)  # the outer text is what the model reads
