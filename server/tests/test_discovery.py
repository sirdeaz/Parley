"""What an agent can find out, and what it is kept from.

Source of every intent here: the approved request to let agents list agents and threads, keep held and rejected
requests with their sender, close the four gaps (held read and acknowledge, joining a thread, rejected files,
webhook address in errors), pass refusal reasons to the model and wake the sender on rejection and failure.
The captain's choices: an agent sees only the messages it sent or received; approval wakes nobody.
"""
import asyncio
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from parley import auth, db
from parley.agents import create_agent
from parley.auth_models import SetupCode
from parley.delivery import deliver, verify
from parley.mcp_server import Broker, build
from parley.models import Agent, Message

CSRF = {"X-Parley-CSRF": "1"}
LISTS = ("list_agents", "list_threads", "read_inbox")


class World:
    def __init__(self, ui, app, tokens, connection):
        self.ui, self.app, self.tokens, self.connection = ui, app, tokens, connection

    def http(self, name):
        return TestClient(self.app, headers={"Authorization": f"Bearer {self.tokens[name]}"})

    def _call(self, name, tool, args):
        """(is_error, texts of the result's content blocks) over the connection under test."""
        if self.connection == "parley-mcp":
            try:
                out = asyncio.run(build(Broker(self.http(name))).call_tool(tool, args))
            except Exception as e:  # the SDK turns this text into the model's error result
                return True, [str(e)]
            return False, [c.text for c in out.content]
        r = self.ui.post("/mcp", headers={"Accept": "application/json, text/event-stream",
                                          "Authorization": f"Bearer {self.tokens[name]}"},
                         json={"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                               "params": {"name": tool, "arguments": args}})
        result = r.json()["result"]
        return result.get("isError", False), [c["text"] for c in result["content"]]

    def tool(self, name, tool, **args):
        is_error, texts = self._call(name, tool, args)
        assert not is_error, texts
        items = [json.loads(t) for t in texts]
        if tool in LISTS:
            return items[0] if len(items) == 1 and isinstance(items[0], list) else items
        return items[0]

    def refusal(self, name, tool, **args):
        is_error, texts = self._call(name, tool, args)
        assert is_error, texts
        return texts[0]

    def threads(self, name, **args):
        return {t["thread_id"]: t for t in self.tool(name, "list_threads", **args)}

    def waits(self, name, thread_id):
        return [(w["next"], w["why"]) for w in self.threads(name)[thread_id]["waiting"]]

    def decide(self, message, verdict, **body):
        r = self.ui.post(f"/api/ui/approvals/{message['id']}/{verdict}", headers=CSRF, json=body)
        assert r.status_code == 200, r.text

    def queue(self):
        return [m["id"] for m in self.ui.get("/api/ui/approvals").json()]

    def upload(self, name, data=b"trace\n"):
        return self.http(name).post("/api/agent/attachments?filename=build.log", content=data).json()["id"]

    def set_agent(self, name, **fields):
        with Session(db.get_engine()) as s:
            a = s.exec(select(Agent).where(Agent.name == name)).one()
            for k, v in fields.items():
                setattr(a, k, v)
            s.add(a)
            s.commit()
            return a.webhook_secret


class Hook:
    """A real local webhook listener."""

    def __init__(self, status=200):
        self.calls = calls = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                calls.append((dict(self.headers), self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(status)
                self.end_headers()

            def log_message(self, *a):
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}/private-hook-path"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def intents(self):
        return [json.loads(body)["intent"] for _, body in self.calls]


@pytest.fixture()
def hook():
    made = []

    def make(status=200):
        made.append(Hook(status))
        return made[-1]

    yield make
    for h in made:
        h.server.shutdown()  # safe to repeat for one a test already closed
        h.server.server_close()


@pytest.fixture(params=["/mcp", "parley-mcp"])
def world(request, tmp_path, monkeypatch):
    """infinitary asks before anything reaches it; hermes and forge take everything."""
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{tmp_path}/t.db")
    monkeypatch.setenv("PARLEY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("PARLEY_INSECURE_HTTP", "1")
    monkeypatch.setenv("PARLEY_WEBHOOK_BACKOFF", "0")
    db.reset_engine()
    from parley.main import app
    tokens = {}
    with Session(db.get_engine()) as s:
        for name, mode in (("infinitary", "strict"), ("hermes", "auto"), ("forge", "auto")):
            agent, tokens[name] = create_agent(s, name)
            agent.approval_mode = mode
            s.add(agent)
        s.merge(SetupCode(id=1, code_hash=auth.sha("code123")))
        s.commit()
    with TestClient(app) as ui:
        with Session(db.get_engine()) as s:  # startup replaces the setup code
            s.merge(SetupCode(id=1, code_hash=auth.sha("code123")))
            s.commit()
        assert ui.post("/api/ui/auth/setup", headers=CSRF, json={
            "code": "code123", "email": "me@x.io", "password": "correct horse battery"}).status_code == 201
        yield World(ui, app, tokens, request.param)


def test_list_agents_names_the_others_and_nothing_else(world):
    world.set_agent("hermes", webhook_url="http://hermes.internal/hook")
    world.set_agent("forge", revoked=True)
    assert world.tool("infinitary", "list_agents") == [{"name": "hermes"}]


def test_list_threads_says_who_moves_next(world):
    sent = world.tool("hermes", "send_message", to="infinitary", intent="build.feature",
                      payload={"summary": "Build the café screen"})
    tid = sent["thread_id"]
    assert "approves" in sent["next"]
    assert world.waits("hermes", tid) == [("approval", "held for a person's approval")]
    assert world.threads("infinitary") == {}

    world.decide(sent, "approve")
    assert world.waits("hermes", tid) == [("them", "not picked up")]
    assert world.waits("infinitary", tid) == [("you", "not acknowledged")]

    world.tool("infinitary", "ack_message", message_id=sent["id"])
    assert world.waits("hermes", tid) == [("them", "no reply yet")]
    assert world.waits("infinitary", tid) == [("you", "no reply yet")]

    world.tool("infinitary", "send_message", to="hermes", intent="result", parent_id=sent["id"])
    assert world.waits("hermes", tid) == [("you", "not acknowledged")]
    assert world.waits("infinitary", tid) == [("them", "not picked up")]

    row = world.threads("hermes")[tid]
    assert (row["subject"], row["agents"], row["last_message"]["from"], row["last_message"]["intent"]) == (
        "Build the café screen", ["infinitary"], "infinitary", "result")

    world.tool("hermes", "set_thread_status", thread_id=tid, status="done")
    assert (world.threads("hermes")[tid]["status"], world.waits("hermes", tid)) == ("done", [])


def test_list_threads_filters_and_puts_the_latest_change_first(world):
    old = world.tool("hermes", "send_message", to="forge", intent="investigate",
                     payload={"why": "Über slow"})["thread_id"]
    new = world.tool("forge", "send_message", to="infinitary", intent="deploy.production")["thread_id"]
    newest = world.tool("forge", "send_message", to="hermes", intent="ping")["thread_id"]

    assert list(world.threads("forge")) == [newest, new, old]
    assert list(world.threads("forge", limit=1)) == [newest]
    assert list(world.threads("forge", with_agent="infinitary")) == [new]
    assert list(world.threads("forge", waiting_on="approval")) == [new]
    assert list(world.threads("forge", waiting_on="you")) == [old]
    assert list(world.threads("forge", waiting_on="them")) == [newest]
    assert list(world.threads("forge", search="ÜBER")) == [old]
    assert list(world.threads("forge", search="DEPLOY.prod")) == [new]
    assert "waiting_on must be one of you, them, approval" in world.refusal("forge", "list_threads", waiting_on="me")


def test_a_held_reply_changes_nothing_its_recipient_can_see(world):
    first = world.tool("infinitary", "send_message", to="hermes", intent="investigate")
    tid = first["thread_id"]
    before = world.threads("infinitary")[tid]
    log = world.upload("hermes")
    held = world.tool("hermes", "send_message", to="infinitary", intent="deploy.production",
                      payload={"plan": "secret rollout"}, parent_id=first["id"], attachments=[log])

    assert world.threads("infinitary")[tid] == before
    assert world.threads("infinitary", search="secret rollout") == {}
    thread = world.tool("infinitary", "read_thread", thread_id=tid)
    assert (thread["status"], [m["id"] for m in thread["messages"]]) == ("open", [first["id"]])
    assert world.tool("infinitary", "read_inbox") == []
    assert world.http("infinitary").get(f"/api/agent/attachments/{log}").status_code == 404
    assert world.tool("hermes", "read_thread", thread_id=tid)["status"] == "waiting_approval"

    world.decide(held, "reject", reason="not on a friday")
    assert world.tool("infinitary", "read_thread", thread_id=tid)["messages"] == thread["messages"]
    assert world.http("infinitary").get(f"/api/agent/attachments/{log}").status_code == 404
    assert world.http("hermes").get(f"/api/agent/attachments/{log}").content == b"trace\n"


def test_an_agent_sees_only_the_messages_it_sent_or_received(world):
    first = world.tool("hermes", "send_message", to="forge", intent="investigate", payload={"note": "between us"})
    tid = first["thread_id"]
    second = world.tool("forge", "send_message", to="infinitary", intent="deploy.production", parent_id=first["id"])
    world.decide(second, "approve")

    assert [m["id"] for m in world.tool("infinitary", "read_thread", thread_id=tid)["messages"]] == [second["id"]]
    assert world.threads("infinitary")[tid]["agents"] == ["forge"]
    assert world.threads("infinitary", search="between us") == {}
    # hermes is no party to the second message, so its approval does not move the status hermes reads
    assert [m["id"] for m in world.tool("hermes", "read_thread", thread_id=tid)["messages"]] == [first["id"]]
    assert world.tool("hermes", "read_thread", thread_id=tid)["status"] == "open"
    assert world.tool("forge", "read_thread", thread_id=tid)["status"] == "in_progress"


def test_a_held_request_cannot_be_acknowledged(world):
    held = world.tool("hermes", "send_message", to="infinitary", intent="deploy.production")
    assert "Unknown message" in world.refusal("infinitary", "ack_message", message_id=held["id"])
    assert world.queue() == [held["id"]]

    own = world.tool("infinitary", "send_message", to="infinitary", intent="deploy.production")
    assert "Unknown message" in world.refusal("infinitary", "ack_message", message_id=own["id"])
    assert world.queue() == [held["id"], own["id"]]


def test_only_a_participant_can_post_into_a_thread(world):
    held = world.tool("hermes", "send_message", to="infinitary", intent="deploy.production")
    tid = held["thread_id"]
    # the recipient of a held request is not a participant yet, and neither is a third agent
    for outsider in ("forge", "infinitary"):
        join = dict(to="forge", intent="join")
        assert "Unknown thread_id" in world.refusal(outsider, "send_message", thread_id=tid, **join)
        assert "Unknown parent_id" in world.refusal(outsider, "send_message", parent_id=held["id"], **join)
        assert "Unknown thread" in world.refusal(outsider, "set_thread_status", thread_id=tid, status="done")
        assert "Unknown thread" in world.refusal(outsider, "read_thread", thread_id=tid)
    assert len(world.tool("hermes", "read_thread", thread_id=tid)["messages"]) == 1


def test_a_refusal_tells_the_model_why(world):
    assert "Unknown recipient 'ghost'" in world.refusal("hermes", "send_message", to="ghost", intent="x")


def test_rejection_wakes_the_sender_and_approval_wakes_nobody(world, hook):
    woken = hook()
    secret = world.set_agent("hermes", webhook_url=woken.url)
    approved = world.tool("hermes", "send_message", to="infinitary", intent="deploy.staging")
    world.decide(approved, "approve")
    assert woken.calls == []

    rejected = world.tool("hermes", "send_message", to="infinitary", intent="deploy.production")
    world.decide(rejected, "reject", reason="not on a friday")

    assert woken.intents() == ["approval.rejected"]
    headers, body = woken.calls[0]
    assert verify(secret, headers["X-Parley-Timestamp"], body, headers["X-Parley-Signature"])
    payload = json.loads(body)["payload"]
    assert payload["reason"] == "not on a friday" and payload["note"].startswith("No reply needed")


def test_a_failed_delivery_wakes_the_sender_without_the_webhook_address(world, hook):
    broken, woken = hook(500), hook()
    world.set_agent("forge", webhook_url=broken.url)
    world.set_agent("hermes", webhook_url=woken.url)
    r = world.http("hermes").post("/api/agent/messages", json={"to": "forge", "intent": "investigate"})

    assert woken.intents() == ["delivery.failed"]
    assert json.loads(woken.calls[0][1])["payload"]["error"] == "HTTPStatusError: HTTP 500"
    seen = world.tool("hermes", "read_thread", thread_id=r.json()["thread_id"])
    assert seen["messages"][0]["last_error"] == "HTTPStatusError: HTTP 500"
    assert "private-hook-path" not in json.dumps(seen)

    # a note stored before this kept the library's whole text
    with Session(db.get_engine()) as s:
        raw = s.get(Message, r.json()["id"]).last_error
        note = s.exec(select(Message).where(Message.intent == "delivery.failed")).one()
        note.payload_json = json.dumps({**note.payload, "error": raw})
        s.add(note)
        s.commit()
    assert "private-hook-path" in raw
    assert "private-hook-path" not in json.dumps(world.tool("hermes", "read_inbox"))
    assert "private-hook-path" not in json.dumps(world.threads("hermes"))
    assert world.threads("hermes", search="private-hook-path") == {}


def test_a_refused_connection_keeps_its_reason(world, hook):
    gone = hook()
    gone.server.shutdown()
    gone.server.server_close()  # nothing listens on that port now
    world.set_agent("forge", webhook_url=gone.url)
    r = world.http("hermes").post("/api/agent/messages", json={"to": "forge", "intent": "investigate"})

    [note] = world.tool("hermes", "read_inbox")
    assert note["payload"]["error"].startswith("ConnectError: [Errno ")
    assert note["payload"]["error"].endswith("] Connection refused")
    assert note["thread_id"] == r.json()["thread_id"]


def test_a_note_that_cannot_be_delivered_stays_in_the_inbox_and_makes_no_other(world, hook):
    broken = hook(500)
    world.set_agent("hermes", webhook_url=broken.url)
    held = world.tool("hermes", "send_message", to="infinitary", intent="deploy.production")
    world.decide(held, "reject")

    assert broken.intents() == ["approval.rejected"] * 3  # the first try and two retries
    [note] = world.tool("hermes", "read_inbox")
    assert note["intent"] == "approval.rejected"
    with Session(db.get_engine()) as s:
        assert len(s.exec(select(Message).where(Message.sender == "parley")).all()) == 1
    assert world.waits("hermes", held["thread_id"]) == [("you", "not acknowledged")]
    [row] = world.ui.get("/api/ui/threads").json()
    assert (row["status"], row["failed"]) == ("open", False)

    [delivery] = world.ui.get("/api/ui/deliveries").json()
    assert (delivery["id"], delivery["kind"]) == (note["id"], "failed")

    world.tool("hermes", "ack_message", message_id=note["id"])
    assert world.tool("hermes", "read_inbox") == []
    assert world.ui.get("/api/ui/deliveries").json() == []  # nothing retries a note that was read


# The captain's approved rule: the agent that started a thread closes it once it has what it asked for.
def test_the_asker_is_reminded_to_close_when_it_takes_an_answer(world):
    asked = world.tool("hermes", "send_message", to="forge", intent="investigate")
    tid = asked["thread_id"]
    # the other agent gets no reminder for the request
    assert "next" not in world.tool("forge", "ack_message", message_id=asked["id"])
    answer = world.tool("forge", "send_message", to="hermes", intent="result", parent_id=asked["id"])
    assert world.tool("hermes", "ack_message", message_id=answer["id"])["next"] == (
        "If this settles your request, mark the thread done with set_thread_status.")

    late = world.tool("forge", "send_message", to="hermes", intent="more", parent_id=asked["id"])
    world.tool("hermes", "set_thread_status", thread_id=tid, status="done")
    assert "next" not in world.tool("hermes", "ack_message", message_id=late["id"])


def test_no_reminder_for_parleys_own_notice(world):
    held = world.tool("hermes", "send_message", to="infinitary", intent="deploy.production")
    world.decide(held, "reject")
    note = world.tool("hermes", "read_inbox")[0]
    assert note["from"] == "parley"
    assert "next" not in world.tool("hermes", "ack_message", message_id=note["id"])


# Approved plan: agents can only set done, and a refused status says why.
def test_an_agent_cannot_reopen_a_thread(world):
    tid = world.tool("hermes", "send_message", to="forge", intent="ping")["thread_id"]
    world.tool("hermes", "set_thread_status", thread_id=tid, status="done")
    said = world.refusal("hermes", "set_thread_status", thread_id=tid, status="open")
    assert "can only be 'done'" in said and "a new message in it puts it back in progress" in said
    assert world.tool("hermes", "read_thread", thread_id=tid)["status"] == "done"


# Approved plan: a new message in a done thread puts it back in progress; one needing approval shows waiting.
def test_a_new_message_brings_a_done_thread_back(world, hook):
    listener = hook()
    world.set_agent("forge", webhook_url=listener.url)
    asked = world.tool("hermes", "send_message", to="forge", intent="investigate")
    tid = asked["thread_id"]
    world.tool("hermes", "set_thread_status", thread_id=tid, status="done")
    world.tool("hermes", "send_message", to="forge", intent="again", parent_id=asked["id"])
    assert world.tool("forge", "read_thread", thread_id=tid)["status"] == "in_progress"
    deadline = time.monotonic() + 5  # /mcp delivers on its own thread
    while listener.intents() != ["investigate", "again"] and time.monotonic() < deadline:
        time.sleep(0.01)
    assert listener.intents() == ["investigate", "again"]

    world.tool("hermes", "set_thread_status", thread_id=tid, status="done")
    world.tool("hermes", "send_message", to="infinitary", intent="deploy.production", parent_id=asked["id"])
    assert world.tool("hermes", "read_thread", thread_id=tid)["status"] == "waiting_approval"
    # forge is no party to the held message, so the thread it reads stays done
    assert world.tool("forge", "read_thread", thread_id=tid)["status"] == "done"
    # and a later message to forge brings that filtered view back too
    world.tool("hermes", "set_thread_status", thread_id=tid, status="done")
    world.tool("hermes", "send_message", to="forge", intent="third", parent_id=asked["id"])
    assert world.tool("forge", "read_thread", thread_id=tid)["status"] == "in_progress"
    deadline = time.monotonic() + 5  # let the delivery finish before the listener goes away
    while len(listener.calls) < 3 and time.monotonic() < deadline:
        time.sleep(0.01)
    assert listener.intents()[-1] == "third"


# Approved plan: Parley's own notices do not reopen a done thread, in either the full or a filtered view.
@pytest.mark.parametrize("outcome", ["rejected", "not delivered"])
def test_parleys_notices_leave_a_done_thread_done(world, hook, outcome):
    first = world.tool("hermes", "send_message", to="forge", intent="investigate")
    tid = first["thread_id"]
    to = "infinitary" if outcome == "rejected" else "forge"  # infinitary holds it; forge has no webhook yet
    message = world.tool("hermes", "send_message", to=to, intent="deploy.production", parent_id=first["id"])
    # a message hermes is no party to makes Parley rebuild hermes' view from the events
    world.tool("forge", "send_message", to="infinitary", intent="side", parent_id=first["id"])
    world.tool("hermes", "set_thread_status", thread_id=tid, status="done")
    if outcome == "rejected":
        world.decide(message, "reject")
    else:
        world.set_agent("forge", webhook_url=hook(500).url)
        deliver(message["id"])
    assert world.tool("hermes", "read_inbox")[0]["from"] == "parley"
    assert world.tool("hermes", "read_thread", thread_id=tid)["status"] == "done"


# The captain's rule reaches every agent through the tools, on both MCP connections.
def test_both_connections_state_who_closes_a_thread(world):
    if world.connection == "parley-mcp":
        server = build(Broker(world.http("hermes")))
        said, tools = server.instructions, {t.name: t.description for t in asyncio.run(server.list_tools())}
    else:
        def rpc(method, params):
            return world.ui.post("/mcp", headers={"Accept": "application/json, text/event-stream",
                                                  "Authorization": f"Bearer {world.tokens['hermes']}"},
                                 json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).json()["result"]
        said = rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                  "clientInfo": {"name": "t", "version": "1"}})["instructions"]
        tools = {t["name"]: t["description"] for t in rpc("tools/list", {})["tools"]}
    assert "The agent that started a thread closes it" in said
    assert "The agent that started a thread does this once it has what it asked for" in " ".join(
        tools["set_thread_status"].split())
