"""The MCP wrapper served by the broker itself (POST /mcp, streamable HTTP, stateless).

An agent only needs the broker URL and its own token: no package to install next to it. The token
decides which agent is calling. File transfer stays in the stdio wrapper (`parley-mcp`) because it
works on paths on the agent's machine.
"""
import asyncio
import contextlib
import contextvars
import json
import threading

from fastapi import BackgroundTasks, HTTPException, Request
from starlette.responses import JSONResponse
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.transport_security import TransportSecuritySettings
from starlette.concurrency import run_in_threadpool
from sqlmodel import Session, select

from . import api, dots
from .agents import hash_token, mark_seen
from .db import get_engine
from .mcp_server import build
from .models import Agent

# (agent id, token hash) as the request presented them: replacing the token ends what is still running.
CALLER: contextvars.ContextVar[tuple] = contextvars.ContextVar("parley_mcp_caller")
# The HTTP request a tool call arrived on: (its headers, its scheme, set when the client hangs up).
REQUEST: contextvars.ContextVar[tuple] = contextvars.ContextVar("parley_mcp_request")


def caller(s: Session) -> Agent:
    agent_id, token_hash = CALLER.get()
    agent = s.get(Agent, agent_id)
    if not agent or agent.revoked or agent.token_hash != token_hash:
        raise ToolError("Parley says 401: Invalid agent token")
    return agent


class Direct:
    """Same calls as mcp_server.Broker, answered in-process for whoever CALLER names."""

    def _call(self, fn, *args):
        background = BackgroundTasks()
        with Session(get_engine()) as s:
            agent = caller(s)
            try:
                out = fn(*args, agent=agent, s=s, **({"background": background} if fn is api.send else {}))
            except HTTPException as e:
                raise ToolError(f"Parley says {e.status_code}: {e.detail}")
        for t in background.tasks:  # delivery retries sleep: never hold up the tool call
            threading.Thread(target=t.func, args=t.args, kwargs=t.kwargs, daemon=True).start()
        return out

    def send(self, to, intent, payload=None, thread_id=None, parent_id=None, attachments=None):
        return self._call(api.send, api.SendIn(to=to, intent=intent, payload=payload or {}, thread_id=thread_id,
                                               parent_id=parent_id, attachments=attachments or []))

    def agents(self):
        return self._call(api.list_agents)

    def threads(self, waiting_on=None, with_agent=None, search=None, limit=50):
        return self._call(api.list_threads, waiting_on, with_agent, search, limit)

    def inbox(self):
        return self._call(api.inbox)

    def ack(self, message_id):
        return self._call(api.ack, message_id)

    def thread(self, thread_id):
        return self._call(api.read_thread, thread_id)

    async def wait(self, thread_id, timeout_seconds):
        headers, scheme, gone = REQUEST.get()

        def check():
            with Session(get_engine()) as s:
                agent = caller(s)
                try:
                    api.check_thread(agent, thread_id, s)
                except HTTPException as e:
                    raise ToolError(f"Parley says {e.status_code}: {e.detail}")
                return agent.id, agent.name, agent.token_hash

        async def hung_up():
            return gone.is_set()

        who = await run_in_threadpool(check)
        out = await api.wait_for(who, thread_id, timeout_seconds, hung_up)
        return api.with_link(out, headers, scheme)

    def set_status(self, thread_id, status):
        return self._call(api.set_status, thread_id, api.StatusIn(status=status))


def make_server():
    mcp = build(Direct(), files=False)
    app = mcp.streamable_http_app(
        stateless_http=True, json_response=True,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False))
    return mcp, app


class Gate:
    """ASGI: only a valid, unrevoked agent token gets through to the MCP app."""

    inner = None  # set while the app runs: the session manager can only start once per server instance

    @contextlib.asynccontextmanager
    async def running(self):
        mcp, self.inner = make_server()
        async with mcp.session_manager.run():
            yield
        self.inner = None

    async def __call__(self, scope, receive, send):
        if self.inner is None or scope["type"] != "http":
            return await self.inner(scope, receive, send)
        auth = dict(scope["headers"]).get(b"authorization", b"").decode()
        scheme, _, token = auth.partition(" ")
        agent_id = token_hash = None
        if scheme.lower() == "bearer" and token:
            with Session(get_engine()) as s:
                a = s.exec(select(Agent).where(Agent.token_hash == hash_token(token))).first()
                if a and not a.revoked:
                    agent_id, token_hash = a.id, a.token_hash
        if not agent_id:
            body = json.dumps({"detail": "Missing or invalid agent token"}).encode()
            await send({"type": "http.response.start", "status": 401, "headers": [
                (b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
            return await send({"type": "http.response.body", "body": body})
        await run_in_threadpool(mark_seen, agent_id, token_hash)  # it can wait on the database lock
        CALLER.set((agent_id, token_hash))
        if scope["method"] != "POST":
            return await self.inner(scope, receive, send)

        # The SDK handles tools and protocol negotiation but lacks MCP Events.
        request = Request(scope, receive)
        body = await request.body()
        try:
            packet = json.loads(body)
        except (ValueError, RecursionError):
            packet = None
        method = packet.get("method") if isinstance(packet, dict) else None
        if method in ("events/list", "events/subscribe", "events/unsubscribe"):
            if packet.get("jsonrpc") != "2.0" or type(packet.get("id")) not in (str, int):
                return await JSONResponse({"jsonrpc": "2.0", "id": None, "error": {
                    "code": -32600, "message": "Invalid request"}}, 400)(scope, receive, send)
            result = await run_in_threadpool(dots.rpc, agent_id, hash_token(token), method, packet.get("params", {}))
            response = JSONResponse({"jsonrpc": "2.0", "id": packet["id"], **result})
            return await response(scope, receive, send)

        gone = asyncio.Event()
        REQUEST.set((request.headers, scope.get("scheme", "http"), gone))

        async def replay():
            nonlocal body
            if body is None:
                await gone.wait()  # the body is read: all that can still arrive is the disconnect
                return {"type": "http.disconnect"}
            chunk, body = body, None
            return {"type": "http.request", "body": chunk}

        async def watch():
            while (await receive())["type"] != "http.disconnect":
                pass
            gone.set()

        if method not in ("initialize", "server/discover"):
            params = packet.get("params") if isinstance(packet, dict) else None
            waited = isinstance(params, dict) and params.get("name") == "wait_for_reply"
            outgoing = uncached(send) if waited else send
        else:
            outgoing = advertising(send)
        watcher = asyncio.create_task(watch())
        try:
            await self.inner(scope, replay, outgoing)
        finally:
            watcher.cancel()


def uncached(send):
    """A wait_for_reply answer can carry a wait link."""
    async def forward(message):
        if message["type"] == "http.response.start":
            message = {**message, "headers": [*message["headers"], (b"cache-control", b"no-store")]}
        await send(message)

    return forward


def advertising(send):
    """Adds the MCP Events capability to an initialize or discover answer."""
    # Preserve the SDK's negotiated version, response headers and errors.
    chunks = []
    start = {}

    async def advertise(message):
        if message["type"] == "http.response.start":
            start.update(message)
            return
        chunks.append(message.get("body", b""))
        if message.get("more_body"):
            return
        data = b"".join(chunks)
        if start["status"] == 200:
            reply = json.loads(data)
            if "capabilities" in reply.get("result", {}):
                reply["result"]["capabilities"]["events"] = {}
                data = json.dumps(reply).encode()
                start["headers"] = [(k, v) for k, v in start["headers"] if k != b"content-length"]
                start["headers"].append((b"content-length", str(len(data)).encode()))
        await send(start)
        await send({"type": "http.response.body", "body": data})

    return advertise


gate = Gate()
