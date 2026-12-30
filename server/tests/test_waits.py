"""Request: a reply reaches the chat that asked, so an agent waiting on a thread is not woken for it;
if the wait is lost it is woken as before. A real uvicorn server, so hanging up is real."""
import asyncio
import json
import logging
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import httpx
import pytest
import uvicorn
from sqlalchemy import event
from sqlmodel import Session, select

from parley import api, db, delivery, dots, main, mcp_http, waits
from parley.agents import create_agent, replace_token
from parley.approval import reject
from parley.delivery import deliver
from parley.mcp_server import Broker, build
from parley.models import Agent, Event, EventSubscription, HeldWake, Message


def until(check, seconds=10):
    deadline = time.monotonic() + seconds
    while not (value := check()):
        assert time.monotonic() < deadline, "did not happen in time"
        time.sleep(0.02)
    return value


@pytest.fixture()
def parley(tmp_path, monkeypatch, request):
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{tmp_path}/t.db")
    monkeypatch.setenv("PARLEY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("PARLEY_INSECURE_HTTP", "1")
    monkeypatch.setenv("PARLEY_WEBHOOK_BACKOFF", "0")
    monkeypatch.delenv("PARLEY_BASE_URL", raising=False)
    db.reset_engine()
    from parley.main import app

    woken = []  # message ids the asking agent's webhook received

    class Hook(BaseHTTPRequestHandler):
        def do_POST(self):
            woken.append(json.loads(self.rfile.read(int(self.headers["content-length"])))["id"])
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    hook = ThreadingHTTPServer(("127.0.0.1", 0), Hook)
    threading.Thread(target=hook.serve_forever, daemon=True).start()
    tokens = {}
    with Session(db.get_engine()) as s:
        for name, url in (("asker", f"http://127.0.0.1:{hook.server_port}/"), ("helper", None)):
            agent, tokens[name] = create_agent(s, name, webhook_url=url)
            agent.approval_mode = "auto"
            s.add(agent)
        s.commit()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning",
                                           root_path=getattr(request, "param", ""),
                                           timeout_graceful_shutdown=1))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    until(lambda: server.started)
    url = f"http://127.0.0.1:{server.servers[0].sockets[0].getsockname()[1]}"

    def client(name, **kw):
        return httpx.Client(base_url=url, headers={"Authorization": f"Bearer {tokens[name]}"}, timeout=20, **kw)

    with client("asker") as asker, client("helper") as helper:
        yield SimpleNamespace(url=url, asker=asker, helper=helper, client=client, tokens=tokens, woken=woken)
    until(lambda: not waits._dispatching)  # a send still running would outlive this test's database
    server.should_exit = True
    thread.join(10)
    hook.shutdown()


def ask(p, **kw):
    r = p.asker.post("/api/agent/messages", json={"to": "helper", "intent": "investigate", **kw})
    assert r.status_code == 201, r.text
    return r.json()


def answer(p, request, **kw):
    r = p.helper.post("/api/agent/messages", json={"to": "asker", "intent": "result", "parent_id": request["id"], **kw})
    assert r.status_code == 201, r.text
    return r.json()


def held(message_id):
    with Session(db.get_engine()) as s:
        return s.get(HeldWake, message_id)


def waiting(request):
    return until(lambda: waits.waiting("asker", request["thread_id"]))


def start_wait(p, pool, request, **params):
    future = pool.submit(p.asker.get, f"/api/agent/threads/{request['thread_id']}/wait", params=params)
    waiting(request)
    return future


def test_a_reply_to_a_waiting_agent_is_returned_and_wakes_nothing(parley):
    p = parley
    request = ask(p)
    with ThreadPoolExecutor() as pool:
        future = start_wait(p, pool, request)
        reply = answer(p, request)
        out = future.result().json()
    assert [m["id"] for m in out["messages"]] == [reply["id"]]
    until(lambda: held(reply["id"]))
    assert p.asker.post(f"/api/agent/messages/{reply['id']}/ack").status_code == 200
    until(lambda: not held(reply["id"]))
    assert p.woken == []


def test_a_returned_reply_left_unacknowledged_wakes_the_agent(parley, monkeypatch):
    monkeypatch.setenv("PARLEY_WAIT_ACK_GRACE", "0.5")
    p = parley
    request = ask(p)
    with ThreadPoolExecutor() as pool:
        future = start_wait(p, pool, request)
        reply = answer(p, request)
        assert future.result().json()["messages"]
    until(lambda: p.woken == [reply["id"]])


@pytest.mark.parametrize("acted", ["replied", "closed the thread"])
def test_an_agent_that_acted_on_a_returned_reply_is_not_woken(parley, acted):
    p = parley
    request = ask(p)
    with ThreadPoolExecutor() as pool:
        future = start_wait(p, pool, request)
        reply = answer(p, request)
        future.result()
    if acted == "replied":
        p.asker.post("/api/agent/messages", json={"to": "helper", "intent": "thanks", "parent_id": reply["id"]})
    else:
        p.asker.post(f"/api/agent/threads/{request['thread_id']}/status", json={"status": "done"})
    until(lambda: not held(reply["id"]))  # dropped long before the acknowledgement is overdue
    assert p.woken == []


def test_a_wait_the_client_drops_wakes_as_usual(parley):
    p = parley
    request = ask(p)
    with p.client("asker") as dropped:
        with pytest.raises(httpx.ReadTimeout):
            dropped.get(f"/api/agent/threads/{request['thread_id']}/wait", timeout=0.5)
    until(lambda: not waits.waiting("asker", request["thread_id"]))
    reply = answer(p, request)
    until(lambda: p.woken == [reply["id"]])


def mcp(client, thread_id, seconds, **kw):
    return client.post("/mcp", headers={"Accept": "application/json, text/event-stream"}, json={
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "wait_for_reply", "arguments": {"thread_id": thread_id, "timeout_seconds": seconds}}}, **kw)


def tool_result(response):
    result = response.json()["result"]
    assert not result.get("isError"), result
    return json.loads(result["content"][0]["text"])


def test_a_dropped_mcp_tool_call_wakes_as_usual(parley):
    p = parley
    request = ask(p)
    with p.client("asker") as dropped:
        with pytest.raises(httpx.ReadTimeout):
            mcp(dropped, request["thread_id"], 280, timeout=0.5)
    until(lambda: not waits.waiting("asker", request["thread_id"]))
    reply = answer(p, request)
    until(lambda: p.woken == [reply["id"]])


def test_rejection_and_failed_delivery_notes_come_back_through_the_wait(parley):
    p = parley
    with Session(db.get_engine()) as s:
        helper = s.exec(select(Agent).where(Agent.name == "helper")).one()
        helper.approval_mode = "strict"
        s.commit()
    request = ask(p)
    with ThreadPoolExecutor() as pool:
        future = start_wait(p, pool, request)
        with Session(db.get_engine()) as s:
            note = reject(s, s.get(Message, request["id"]), "owner@example.test", "not now")
            s.commit()
            note_id = note.id
        deliver(note_id)
        assert [m["intent"] for m in future.result().json()["messages"]] == ["approval.rejected"]

    with Session(db.get_engine()) as s:
        helper = s.exec(select(Agent).where(Agent.name == "helper")).one()
        helper.approval_mode, helper.webhook_url = "auto", "http://127.0.0.1:9/"  # nothing listens there
        s.commit()
    request = ask(p)
    out = p.asker.get(f"/api/agent/threads/{request['thread_id']}/wait").json()
    assert [m["intent"] for m in out["messages"]] == ["delivery.failed"]
    assert p.woken == []


def test_an_empty_tool_call_offers_a_link_that_carries_the_reply_without_the_token(parley):
    p = parley
    request = ask(p)
    out = tool_result(mcp(p.asker, request["thread_id"], 0))
    assert out["messages"] == []
    assert out["wait_url"].startswith(p.url + "/api/wait/")
    assert out["background_command"] == f"curl -sS --max-time 3660 {out['wait_url']}"
    assert p.tokens["asker"] not in json.dumps(out)
    with ThreadPoolExecutor() as pool:
        future = pool.submit(httpx.get, out["wait_url"], timeout=20)
        waiting(request)
        reply = answer(p, request)
        response = future.result()
    assert [m["id"] for m in response.json()["messages"]] == [reply["id"]]
    until(lambda: held(reply["id"]))
    assert p.woken == []


def pass_time(monkeypatch, seconds):
    """Move Parley's clock on, so a window ends when the test says and not when a busy machine gets there."""
    real = time.time
    monkeypatch.setattr(waits.time, "time", lambda: real() + seconds)


def test_a_link_nobody_picks_up_ends_in_a_wake_up(parley, monkeypatch):
    monkeypatch.setenv("PARLEY_WAIT_LINK_GRACE", "600")
    p = parley
    request = ask(p)
    tool_result(mcp(p.asker, request["thread_id"], 0))
    reply = answer(p, request)
    until(lambda: held(reply["id"]))  # held while the link may still be opened
    assert p.woken == []
    pass_time(monkeypatch, 601)
    until(lambda: p.woken == [reply["id"]])


def test_a_link_reads_one_thread_only_and_dies_with_the_token_or_its_time(parley, monkeypatch):
    p = parley
    request, other = ask(p), ask(p)
    answer(p, other)
    url = p.asker.get(f"/api/agent/threads/{request['thread_id']}/wait", params={"timeout": 0}).json()["wait_url"]
    agent_id, _, expires, signature = url.rsplit("/", 1)[1].split(".")
    moved = f"{p.url}/api/wait/{agent_id}.{other['thread_id']}.{expires}.{signature}"
    assert httpx.get(moved).status_code == 404
    assert httpx.get(url + "0").status_code == 404
    reply = answer(p, request)
    assert [m["id"] for m in httpx.get(url).json()["messages"]] == [reply["id"]]

    real = time.time
    monkeypatch.setattr(waits.time, "time", lambda: real() + waits.LINK_SECONDS + 1)
    assert httpx.get(url).status_code == 404
    monkeypatch.setattr(waits.time, "time", real)

    with Session(db.get_engine()) as s:
        replace_token(s, s.exec(select(Agent).where(Agent.name == "asker")).one())
        s.commit()
    assert httpx.get(url).status_code == 404


def test_waiting_on_a_thread_that_is_not_yours_is_refused(parley):
    p = parley
    assert p.asker.get("/api/agent/threads/thr_missing/wait").status_code == 404


def test_a_wake_up_held_when_parley_restarts_is_still_sent(parley):
    p = parley
    request = ask(p)
    with Session(db.get_engine()) as s:
        m = Message(thread_id=request["thread_id"], parent_id=request["id"], sender="helper", recipient="asker",
                    intent="result")
        s.add(m)
        s.commit()
        message_id = m.id
    # What a restart leaves behind: the row, and nobody waiting.
    with waits.registered("asker", request["thread_id"]):
        deliver(message_id)
        assert held(message_id) and p.woken == []
    until(lambda: p.woken == [message_id])


def test_many_open_waits_leave_parley_answering(parley):
    """Each wait must let go of its database connection, or the pool (15) runs out."""
    p = parley
    request = ask(p)
    with ThreadPoolExecutor(30) as pool, p.client("asker", limits=httpx.Limits(max_connections=40)) as many:
        futures = [pool.submit(many.get, f"/api/agent/threads/{request['thread_id']}/wait", params={"timeout": 25})
                   for _ in range(30)]
        until(lambda: waits._waiting["asker", request["thread_id"]] == 30)
        assert p.helper.get("/api/agent/inbox", timeout=12).status_code == 200  # before any wait ends
        reply = answer(p, request)
        assert all(f.result().json()["messages"][0]["id"] == reply["id"] for f in futures)


def test_sending_a_request_says_to_wait_and_answering_one_does_not(parley):
    p = parley
    request = ask(p)
    assert "wait_for_reply" in request["next"]
    assert "next" not in answer(p, request)


def agent_row(s, name):
    return s.exec(select(Agent).where(Agent.name == name)).one()


def test_a_wake_up_whose_dispatch_was_cut_off_is_sent_after_a_restart(parley, monkeypatch):
    p = parley
    cut_off, never = [], threading.Event()
    monkeypatch.setattr(main, "deliver", lambda message_id: (cut_off.append(message_id), never.wait()))
    request = ask(p)
    with Session(db.get_engine()) as s:
        m = Message(thread_id=request["thread_id"], parent_id=request["id"], sender="helper", recipient="asker",
                    intent="result")
        s.add(m)
        s.commit()
        message_id = m.id
    with waits.registered("asker", request["thread_id"]):
        deliver(message_id)
    until(lambda: cut_off == [message_id])
    assert held(message_id) and p.woken == []
    monkeypatch.setattr(main, "deliver", deliver)
    waits.start()  # what a new process starts with
    until(lambda: p.woken == [message_id])
    until(lambda: not held(message_id))
    never.set()


def test_reading_an_already_delivered_reply_through_a_wait_does_not_wake_again(parley, monkeypatch):
    monkeypatch.setenv("PARLEY_WAIT_ACK_GRACE", "0")
    p = parley
    request = ask(p)
    reply = answer(p, request)
    until(lambda: p.woken == [reply["id"]])
    out = p.asker.get(f"/api/agent/threads/{request['thread_id']}/wait").json()
    assert [m["id"] for m in out["messages"]] == [reply["id"]]
    time.sleep(1.2)  # two rounds of the release loop, which wakes on its own clock
    assert p.woken == [reply["id"]]


def test_a_notice_in_a_thread_closed_earlier_still_wakes_if_left_unacknowledged(parley, monkeypatch):
    monkeypatch.setenv("PARLEY_WAIT_ACK_GRACE", "0.5")
    p = parley
    with Session(db.get_engine()) as s:
        agent_row(s, "helper").approval_mode = "strict"
        s.commit()
    request = ask(p)
    p.asker.post(f"/api/agent/threads/{request['thread_id']}/status", json={"status": "done"})
    with ThreadPoolExecutor() as pool:
        future = start_wait(p, pool, request)
        with Session(db.get_engine()) as s:
            note = reject(s, s.get(Message, request["id"]), "owner@example.test", "not now")
            s.commit()
            note_id = note.id
        deliver(note_id)
        assert future.result().json()["messages"]
    until(lambda: p.woken == [note_id])


def test_a_wait_begun_between_event_retries_holds_the_rest_until_it_is_lost(parley, monkeypatch):
    p = parley
    events = []
    with Session(db.get_engine()) as s:
        a = agent_row(s, "asker")
        s.add(EventSubscription(id="sub_1", agent_id=a.id, token_hash=a.token_hash, url="https://dot.example/cb",
                                secret="whsec_x", expires=time.time() + 60, verified=time.time()))
        s.commit()
    request = ask(p)
    wait = waits.registered("asker", request["thread_id"])

    def unavailable_then_ok(sub, event_id, payload):
        events.append(event_id)
        if len(events) > 1:
            return 200, None
        wait.__enter__()  # the agent starts waiting while the retry backs off
        return 503, None

    monkeypatch.setattr(dots, "post", unavailable_then_ok)
    with Session(db.get_engine()) as s:
        m = Message(thread_id=request["thread_id"], parent_id=request["id"], sender="helper", recipient="asker",
                    intent="result")
        s.add(m)
        s.commit()
        message_id = m.id
    deliver(message_id)
    assert events == [message_id] and p.woken == []
    wait.__exit__(None, None, None)
    until(lambda: p.woken == [message_id])
    assert events == [message_id, message_id]


def test_a_cancelled_stdio_wait_stops_waiting_at_the_server(parley):
    p = parley
    request = ask(p)

    async def cancel(server):
        call = asyncio.create_task(server.call_tool("wait_for_reply", {"thread_id": request["thread_id"]}))

        async def waiting_is(expected, problem):
            deadline = time.monotonic() + 5
            while waits.waiting("asker", request["thread_id"]) != expected:
                assert time.monotonic() < deadline, problem
                await asyncio.sleep(0.02)

        await waiting_is(True, "the wait never started")
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(call, 5)
        await waiting_is(False, "Parley still thinks the agent waits")

    with p.client("asker") as http:
        asyncio.run(cancel(build(Broker(http))))


def test_an_mcp_call_cannot_move_to_the_token_that_replaced_its_own(parley):
    with Session(db.get_engine()) as s:
        a = agent_row(s, "asker")
        mcp_http.CALLER.set((a.id, a.token_hash))
        replace_token(s, a)
        s.commit()
    with pytest.raises(mcp_http.ToolError, match="401"):
        mcp_http.Direct().inbox()


def test_the_link_uses_the_public_address_when_a_proxy_rewrites_the_host(parley, monkeypatch):
    p = parley
    monkeypatch.setenv("PARLEY_BASE_URL", "https://parley.example")
    request = ask(p)
    out = tool_result(mcp(p.asker, request["thread_id"], 0))
    assert out["wait_url"].startswith("https://parley.example/api/wait/")


@pytest.mark.parametrize("parley", ["", "/parley"], indirect=True, ids=["at the root", "under a prefix"])
def test_a_wait_link_is_neither_cached_nor_written_to_the_access_log(parley):
    p = parley
    lines = []

    class Keep(logging.Handler):
        def emit(self, record):
            lines.append(record.getMessage())

    access, keep = logging.getLogger("uvicorn.access"), Keep()
    level = access.level
    access.addHandler(keep)
    access.setLevel(logging.INFO)
    try:
        request = ask(p)
        answer(p, request)
        offered = p.asker.get(f"/api/agent/threads/{request['thread_id']}/wait", params={"timeout": 0})
        assert offered.headers["cache-control"] == "no-store"
        assert mcp(p.asker, request["thread_id"], 0).headers["cache-control"] == "no-store"
        thread = ask(p)["thread_id"]
        url = p.asker.get(f"/api/agent/threads/{thread}/wait", params={"timeout": 0}).json()["wait_url"]
        with httpx.stream("GET", url) as used:  # the headers are enough: the body waits for a reply
            assert used.headers["cache-control"] == "no-store"
        until(lambda: any("/api/wait/[hidden]" in line for line in lines))
        assert not any(url.rsplit("/", 1)[1] in line for line in lines)
    finally:
        access.removeHandler(keep)
        access.setLevel(level)


def test_a_link_left_open_past_its_hour_hands_nothing_over(parley, monkeypatch):
    p = parley
    request = ask(p)
    url = p.asker.get(f"/api/agent/threads/{request['thread_id']}/wait", params={"timeout": 0}).json()["wait_url"]
    real = time.time
    with ThreadPoolExecutor() as pool:
        future = pool.submit(httpx.get, url, timeout=20)
        until(lambda: waits._waiting["asker", request["thread_id"]])  # opened, not merely offered
        monkeypatch.setattr(waits.time, "time", lambda: real() + waits.LINK_SECONDS + 1)
        reply = answer(p, request)
        assert future.result().json()["messages"] == []
    with Session(db.get_engine()) as s:  # nor is it noted as handed over
        assert not s.exec(select(Event).where(Event.kind == "delivery.waited", Event.message_id == reply["id"])).all()


# Parley as `uvicorn parley.main:app` runs it, telling on stdout when a wait has begun.
TELLS_WHEN_WAITING = """
import contextlib, sys, uvicorn
from parley import waits
real = waits.registered

@contextlib.contextmanager
def told(*key):
    with real(*key):
        print("waiting", flush=True)
        yield

waits.registered = told
uvicorn.run("parley.main:app", port=int(sys.argv[1]), log_level="warning")
"""


def test_stopping_parley_ends_open_waits(parley):
    """A stop must not sit out a wait of minutes. A process of its own, so the signal is real."""
    p = parley
    request = ask(p)
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    server = subprocess.Popen([sys.executable, "-c", TELLS_WHEN_WAITING, str(port)], env=os.environ.copy(),
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    try:
        url = f"http://127.0.0.1:{port}"

        def up():
            assert server.poll() is None, "Parley ended while starting"
            try:
                return httpx.get(url + "/api/wait/none").status_code == 404
            except httpx.TransportError:
                return False

        until(up, 90)  # a second Parley can take half a minute to start on a busy machine
        headers = {"Authorization": f"Bearer {p.tokens['asker']}"}
        with ThreadPoolExecutor() as pool:
            future = pool.submit(httpx.get, f"{url}/api/agent/threads/{request['thread_id']}/wait",
                                 headers=headers, timeout=20)
            try:
                assert pool.submit(server.stdout.readline).result(timeout=20) == "waiting\n"
                server.send_signal(signal.SIGTERM)
                assert future.result().status_code == 200
                server.wait(10)
            finally:
                server.kill()  # also ends a read that would hold the pool open
    finally:
        server.kill()


def held_reply(p, request):
    """A reply stored while the asker waits, so that only a later dispatch sends it."""
    with Session(db.get_engine()) as s:
        m = Message(thread_id=request["thread_id"], parent_id=request["id"], sender="helper", recipient="asker",
                    intent="result")
        s.add(m)
        s.commit()
        message_id = m.id
    with waits.registered("asker", request["thread_id"]):
        deliver(message_id)
    return message_id


def test_a_held_wake_up_whose_dispatch_raised_is_tried_again(parley, monkeypatch):
    p = parley
    monkeypatch.setattr(waits, "RETRY_SECONDS", 0.5)
    tries = []

    def locked_once(message_id):
        tries.append(message_id)
        if len(tries) == 1:
            raise RuntimeError("database is locked")
        deliver(message_id)

    monkeypatch.setattr(main, "deliver", locked_once)
    monkeypatch.setattr(threading, "excepthook", lambda args: None)  # the failure above is the point
    message_id = held_reply(p, ask(p))
    until(lambda: p.woken == [message_id])
    assert tries == [message_id, message_id]


def test_a_held_wake_up_is_not_sent_to_an_agent_revoked_meanwhile(parley):
    p = parley
    request = ask(p)
    with Session(db.get_engine()) as s:
        m = Message(thread_id=request["thread_id"], parent_id=request["id"], sender="helper", recipient="asker",
                    intent="result")
        s.add(m)
        s.commit()
        message_id = m.id
    with waits.registered("asker", request["thread_id"]):
        deliver(message_id)
        with Session(db.get_engine()) as s:
            agent_row(s, "asker").revoked = True
            s.commit()
    until(lambda: not held(message_id))
    assert p.woken == []


def test_an_event_already_taken_is_not_sent_again_after_a_hold(parley, monkeypatch):
    p = parley
    with Session(db.get_engine()) as s:
        a = agent_row(s, "asker")
        for sid in ("sub_1", "sub_2"):
            s.add(EventSubscription(id=sid, agent_id=a.id, token_hash=a.token_hash, url="https://dot.example/cb",
                                    secret="whsec_x", expires=time.time() + 60, verified=time.time()))
        s.commit()
    request = ask(p)
    wait = waits.registered("asker", request["thread_id"])
    took = []

    def take_and_start_waiting(sub, event_id, payload):
        took.append(sub.id)
        if len(took) == 1:
            wait.__enter__()  # before the second subscription is served
        return 200, None

    monkeypatch.setattr(dots, "post", take_and_start_waiting)
    with Session(db.get_engine()) as s:
        m = Message(thread_id=request["thread_id"], parent_id=request["id"], sender="helper", recipient="asker",
                    intent="result")
        s.add(m)
        s.commit()
        message_id = m.id
    deliver(message_id)
    assert len(took) == 1 and p.woken == []
    wait.__exit__(None, None, None)
    until(lambda: p.woken == [message_id])
    assert sorted(took) == ["sub_1", "sub_2"]


def test_a_read_still_running_when_the_link_expires_hands_nothing_over(parley, monkeypatch):
    p = parley
    request = ask(p)
    url = p.asker.get(f"/api/agent/threads/{request['thread_id']}/wait", params={"timeout": 0}).json()["wait_url"]
    real_time, real_now = time.time, waits.now

    def expire_during_the_read():
        monkeypatch.setattr(waits.time, "time", lambda: real_time() + waits.LINK_SECONDS + 1)
        return real_now()

    with ThreadPoolExecutor() as pool:
        future = pool.submit(httpx.get, url, timeout=20)
        until(lambda: waits._waiting["asker", request["thread_id"]])
        monkeypatch.setattr(waits, "now", expire_during_the_read)
        reply = answer(p, request)
        assert future.result().json()["messages"] == []
    with Session(db.get_engine()) as s:  # nor is it noted as handed over
        assert not s.exec(select(Event).where(Event.kind == "delivery.waited", Event.message_id == reply["id"])).all()
    until(lambda: p.woken == [reply["id"]])


def test_a_webhook_retry_is_not_sent_to_an_agent_revoked_meanwhile(parley):
    p = parley
    request = ask(p)
    with Session(db.get_engine()) as s:
        m = Message(thread_id=request["thread_id"], parent_id=request["id"], sender="helper", recipient="asker",
                    intent="result")
        s.add(m)
        s.commit()
        message_id = m.id
    attempts = []

    def fail_and_revoke(sent):
        attempts.append(sent)
        with Session(db.get_engine()) as s:
            agent_row(s, "asker").revoked = True
            s.commit()
        return httpx.Response(500)

    deliver(message_id, client=httpx.Client(transport=httpx.MockTransport(fail_and_revoke)))
    assert len(attempts) == 1


def test_a_link_that_expires_after_the_read_sends_nothing(parley, monkeypatch):
    p = parley
    request = ask(p)
    url = p.asker.get(f"/api/agent/threads/{request['thread_id']}/wait", params={"timeout": 0}).json()["wait_url"]
    real_time, real_present = time.time, api.agent_msg

    def expire_after_the_read(m, s):
        monkeypatch.setattr(waits.time, "time", lambda: real_time() + waits.LINK_SECONDS + 1)
        return real_present(m, s)

    monkeypatch.setattr(api, "agent_msg", expire_after_the_read)  # before the link is opened, which takes it
    with ThreadPoolExecutor() as pool:
        future = pool.submit(httpx.get, url, timeout=20)
        until(lambda: waits._waiting["asker", request["thread_id"]])
        with Session(db.get_engine()) as s:  # stored directly: only the wait may present it
            s.add(Message(thread_id=request["thread_id"], parent_id=request["id"], sender="helper", recipient="asker",
                          intent="result"))
            s.commit()
        assert future.result().json()["messages"] == []
    until(lambda: len(p.woken) == 1)  # what the link did not send still wakes, before this test's database goes


def stored_reply(request):
    with Session(db.get_engine()) as s:
        m = Message(thread_id=request["thread_id"], parent_id=request["id"], sender="helper", recipient="asker",
                    intent="result")
        s.add(m)
        s.commit()
        return m.id


def failing_hook(during):
    """A webhook that answers 500 to every try, running `during(try number)` while the try is open."""
    tries = []

    def answer_500(sent):
        tries.append(sent)
        during(len(tries))
        return httpx.Response(500)

    return httpx.Client(transport=httpx.MockTransport(answer_500)), tries


def failure_notes(request):
    with Session(db.get_engine()) as s:
        return s.exec(select(Message).where(Message.thread_id == request["thread_id"],
                                            Message.intent == "delivery.failed")).all()


def subscribe(*ids):
    with Session(db.get_engine()) as s:
        a = agent_row(s, "asker")
        for sid in ids:
            s.add(EventSubscription(id=sid, agent_id=a.id, token_hash=a.token_hash, url="https://dot.example/cb",
                                    secret="whsec_x", expires=time.time() + 60, verified=time.time()))
        s.commit()


@pytest.mark.parametrize("on_try", [1, 3], ids=["during a backoff", "during the last try"])
@pytest.mark.parametrize("handled_by", ["waiting and acknowledging", "answering"])
def test_a_reply_handled_while_its_webhook_is_retried_is_not_sent_again(parley, handled_by, on_try):
    p = parley
    request = ask(p)
    message_id = stored_reply(request)

    def handle(number):
        if number != on_try:
            return
        if handled_by == "answering":
            r = p.asker.post("/api/agent/messages", json={"to": "helper", "intent": "thanks",
                                                          "parent_id": message_id})
            assert r.status_code == 201, r.text
            return
        out = p.asker.get(f"/api/agent/threads/{request['thread_id']}/wait", params={"timeout": 0}).json()
        assert [m["id"] for m in out["messages"]] == [message_id]
        assert p.asker.post(f"/api/agent/messages/{message_id}/ack").status_code == 200
        until(lambda: not held(message_id))  # the release loop has dropped the row

    client, tries = failing_hook(handle)
    deliver(message_id, client=client)
    assert len(tries) == on_try
    assert failure_notes(request) == []


def test_an_event_callback_is_not_retried_once_the_reply_is_acknowledged(parley, monkeypatch):
    p = parley
    subscribe("sub_1")
    request = ask(p)
    message_id = stored_reply(request)
    posts = []

    def busy_while_the_chat_takes_it(sub, event_id, payload):
        posts.append(sub.id)
        assert p.asker.post(f"/api/agent/messages/{message_id}/ack").status_code == 200
        return 503, None

    monkeypatch.setattr(dots, "post", busy_while_the_chat_takes_it)
    deliver(message_id)
    assert posts == ["sub_1"] and p.woken == []


def test_a_webhook_removed_between_tries_leaves_the_reply_in_the_inbox(parley):
    p = parley
    request = ask(p)
    message_id = stored_reply(request)

    def remove(number):
        with Session(db.get_engine()) as s:
            agent_row(s, "asker").webhook_url = None
            s.commit()

    client, tries = failing_hook(remove)
    deliver(message_id, client=client)
    assert len(tries) == 1
    assert failure_notes(request) == []
    assert [m["id"] for m in p.asker.get("/api/agent/inbox").json()] == [message_id]


def test_an_accepted_event_is_not_repeated_when_the_dispatch_then_raises(parley, monkeypatch):
    p = parley
    monkeypatch.setattr(waits, "RETRY_SECONDS", 0.5)
    monkeypatch.setattr(threading, "excepthook", lambda args: None)  # the failure below is the point
    subscribe("sub_1")
    events, preparing = [], []
    monkeypatch.setattr(dots, "post", lambda sub, event_id, payload: (events.append(sub.id), (200, None))[1])
    real = delivery.signed_headers

    def fail_once(*args):
        preparing.append(1)
        if len(preparing) == 1:
            raise RuntimeError("database is locked")
        return real(*args)

    monkeypatch.setattr(delivery, "signed_headers", fail_once)
    message_id = held_reply(p, ask(p))
    until(lambda: p.woken == [message_id])
    assert events == ["sub_1"]


def test_ended_retries_and_link_windows_are_forgotten(parley, monkeypatch):
    monkeypatch.setenv("PARLEY_WAIT_LINK_GRACE", "600")
    p = parley
    monkeypatch.setattr(threading, "excepthook", lambda args: None)

    def locked(message_id):
        raise RuntimeError("database is locked")

    monkeypatch.setattr(main, "deliver", locked)
    request = ask(p)
    message_id = held_reply(p, request)
    until(lambda: message_id in waits._retry_at)
    assert p.asker.post(f"/api/agent/messages/{message_id}/ack").status_code == 200
    until(lambda: message_id not in waits._retry_at)

    other = ask(p)
    assert p.asker.get(f"/api/agent/threads/{other['thread_id']}/wait", params={"timeout": 0}).json()["wait_url"]
    assert ("asker", other["thread_id"]) in waits._link_grace
    pass_time(monkeypatch, 601)
    until(lambda: ("asker", other["thread_id"]) not in waits._link_grace)


def test_waits_taking_one_reply_at_once_all_get_it_and_note_it_once(parley):
    """SQLite has one writer: waits queueing on it gave up with "database is locked" on a busy machine."""
    p = parley
    request = ask(p)
    message_id = stored_reply(request)
    with Session(db.get_engine()) as s:
        agent = agent_row(s, "asker")

    def busy_machine(connection):
        time.sleep(0.25)  # how long each write holds the database: 30 of them outlast SQLite's 5 s

    event.listen(db.get_engine(), "commit", busy_machine)

    async def thirty_waits():
        return await asyncio.gather(*(waits.wait(agent.id, agent.name, agent.token_hash, request["thread_id"], 60,
                                                 lambda m, s: m.id) for _ in range(30)))

    assert asyncio.run(thirty_waits()) == [[message_id]] * 30
    with Session(db.get_engine()) as s:
        noted = s.exec(select(Event).where(Event.kind == "delivery.waited", Event.message_id == message_id)).all()
    assert len(noted) == 1


def test_queued_waits_leave_the_shared_workers_to_other_requests(parley, monkeypatch):
    """Parley's endpoints share 40 worker threads: waits queued for the database must not hold them."""
    p = parley
    request = ask(p)
    real, gate = waits._take, threading.Event()

    def slow_database(*args):
        gate.wait(20)
        return real(*args)

    monkeypatch.setattr(waits, "_take", slow_database)
    with ThreadPoolExecutor(45) as pool, p.client("asker", limits=httpx.Limits(max_connections=50)) as many:
        futures = [pool.submit(many.get, f"/api/agent/threads/{request['thread_id']}/wait", params={"timeout": 60})
                   for _ in range(45)]
        try:
            until(lambda: waits._waiting["asker", request["thread_id"]] == 45)
            assert p.helper.get("/api/agent/inbox", timeout=8).status_code == 200
            answer(p, request)  # ends the waits, which are long enough to all be open at once on a busy machine
        finally:
            gate.set()
        assert all(f.result().status_code == 200 for f in futures)


def test_an_ordinary_send_writes_nothing_about_held_wake_ups(parley, monkeypatch):
    """A write that fails there would stop the webhook after an event, with nothing to send it again."""
    p = parley
    subscribe("sub_1")
    monkeypatch.setattr(dots, "post", lambda sub, event_id, payload: (200, None))
    message_id = stored_reply(ask(p))

    def no_such_write(conn, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("UPDATE HELDWAKE"):
            raise RuntimeError("database is locked")

    event.listen(db.get_engine(), "before_cursor_execute", no_such_write)
    deliver(message_id)
    assert p.woken == [message_id]


def held_reads(monkeypatch, thread_id):
    """Reads of one thread stop at a gate just after they start; `active` lists the threads being read."""
    real, gate, active, overlaps = waits._take, threading.Event(), [], []

    def read(agent_id, token_hash, thread, present, over):
        active.append(thread)
        overlaps.append(len(active))
        asked = []

        def started():
            answer = over()
            if thread == thread_id and not asked:
                asked.append(True)
                gate.wait(20)
            return answer

        try:
            return real(agent_id, token_hash, thread, present, started)
        finally:
            active.remove(thread)

    monkeypatch.setattr(waits, "_take", read)
    return gate, active, overlaps


def test_a_queued_wait_still_ends_on_time_and_lets_go_of_a_caller_who_left(parley, monkeypatch):
    p = parley
    slow, request = ask(p), ask(p)
    gate, active, _ = held_reads(monkeypatch, slow["thread_id"])
    path = f"/api/agent/threads/{request['thread_id']}/wait"
    with ThreadPoolExecutor() as pool:
        blocker = pool.submit(p.asker.get, f"/api/agent/threads/{slow['thread_id']}/wait", params={"timeout": 0})
        try:
            until(lambda: active)
            assert p.asker.get(path, params={"timeout": 1}, timeout=8).json()["wait_url"]
            with p.client("asker") as leaving, pytest.raises(httpx.ReadTimeout):
                leaving.get(path, params={"timeout": 280}, timeout=1)
            until(lambda: not waits._waiting["asker", request["thread_id"]], 8)
        finally:
            gate.set()
        assert blocker.result().status_code == 200


def test_a_dropped_link_keeps_its_turn_until_its_read_ends(parley, monkeypatch):
    monkeypatch.setattr(api, "KEEPALIVE_SECONDS", 0.2)
    p = parley
    slow, request = ask(p), ask(p)
    url = p.asker.get(f"/api/agent/threads/{slow['thread_id']}/wait", params={"timeout": 0}).json()["wait_url"]
    gate, active, overlaps = held_reads(monkeypatch, slow["thread_id"])
    with ThreadPoolExecutor() as pool:
        try:
            with httpx.stream("GET", url, timeout=20) as link:
                until(lambda: active)
                next(link.iter_raw())
            until(lambda: not waits._waiting["asker", slow["thread_id"]])  # gone, though its read is not
            second = pool.submit(p.asker.get, f"/api/agent/threads/{request['thread_id']}/wait", params={"timeout": 0})
            time.sleep(1)  # long enough for a second read to start, were the turn free
            assert max(overlaps) == 1
        finally:
            gate.set()
        assert second.result().status_code == 200


@pytest.mark.parametrize("ends", ["its time is up", "its caller left"])
def test_a_read_already_running_does_not_stretch_a_wait(parley, monkeypatch, ends):
    """The wait on a thread ends on time and a lost one wakes as usual, even while the database is slow."""
    p = parley
    request = ask(p)
    gate, active, _ = held_reads(monkeypatch, request["thread_id"])
    path = f"/api/agent/threads/{request['thread_id']}/wait"
    with ThreadPoolExecutor() as pool, p.client("asker") as caller:
        try:
            seconds, patience = (3, 10) if ends == "its time is up" else (280, 3)
            wait = pool.submit(caller.get, path, params={"timeout": seconds}, timeout=patience)
            until(lambda: active)
            reply = answer(p, request)
            if ends == "its time is up":
                assert wait.result().json()["wait_url"]
            else:
                with pytest.raises(httpx.ReadTimeout):
                    wait.result()
                until(lambda: p.woken == [reply["id"]], 8)
            assert active  # the read itself is still going
        finally:
            gate.set()
        until(lambda: not active)
    if ends == "its time is up":  # the link's window still holds it: the late read took nothing
        with Session(db.get_engine()) as s:
            assert s.get(Message, reply["id"]).delivered_at is None

