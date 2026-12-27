"""The MCP wrapper served by the broker itself (POST /mcp, streamable HTTP, stateless).

An agent only needs the broker URL and its own token: no package to install next to it. The token
decides which agent is calling. File transfer stays in the stdio wrapper (`parley-mcp`) because it
works on paths on the agent's machine.
"""
import contextlib
import contextvars
import json
import threading

from fastapi import BackgroundTasks, HTTPException
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.transport_security import TransportSecuritySettings
from starlette.concurrency import run_in_threadpool
from sqlmodel import Session, select

from . import api
from .agents import hash_token, mark_seen
from .db import get_engine
from .mcp_server import build
from .models import Agent

CALLER: contextvars.ContextVar[str] = contextvars.ContextVar("parley_mcp_caller")


class Direct:
    """Same calls as mcp_server.Broker, answered in-process for whoever CALLER names."""

    def _call(self, fn, *args):
        background = BackgroundTasks()
        with Session(get_engine()) as s:
            agent = s.exec(select(Agent).where(Agent.name == CALLER.get(), Agent.revoked == False)).first()  # noqa: E712
            if not agent:
                raise ToolError("Parley says 401: Invalid agent token")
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
        name = agent_id = None
        if scheme.lower() == "bearer" and token:
            with Session(get_engine()) as s:
                a = s.exec(select(Agent).where(Agent.token_hash == hash_token(token))).first()
                if a and not a.revoked:
                    name, agent_id = a.name, a.id
        if not name:
            body = json.dumps({"detail": "Missing or invalid agent token"}).encode()
            await send({"type": "http.response.start", "status": 401, "headers": [
                (b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
            return await send({"type": "http.response.body", "body": body})
        await run_in_threadpool(mark_seen, agent_id)  # it can wait on the database lock
        CALLER.set(name)
        await self.inner(scope, receive, send)


gate = Gate()
