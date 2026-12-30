"""MCP wrapper (spec step 6): agent-facing tools only (send, read threads, ack), pull-only.

Runs next to an agent and talks to the broker's HTTP API with that agent's token. It never wakes
anyone: waking is the webhook's job.
"""
import os
from pathlib import Path

import httpx
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError


class Broker:
    def __init__(self, client: httpx.Client):
        self.http = client

    def _json(self, r: httpx.Response):
        if r.status_code >= 400:
            try:
                detail = r.json().get("detail", r.text)
            except ValueError:
                detail = r.text
            raise ToolError(f"Parley says {r.status_code}: {detail}")  # only ToolError text reaches the model
        return r.json()

    def send(self, to, intent, payload=None, thread_id=None, parent_id=None, attachments=None):
        body = {"to": to, "intent": intent, "payload": payload or {}, "attachments": attachments or []}
        if thread_id:
            body["thread_id"] = thread_id
        if parent_id:
            body["parent_id"] = parent_id
        return self._json(self.http.post("/api/agent/messages", json=body))

    def agents(self):
        return self._json(self.http.get("/api/agent/agents"))

    def threads(self, waiting_on=None, with_agent=None, search=None, limit=50):
        params = {"waiting_on": waiting_on, "with_agent": with_agent, "search": search, "limit": limit}
        return self._json(self.http.get("/api/agent/threads",
                                        params={k: v for k, v in params.items() if v is not None}))

    def inbox(self):
        return self._json(self.http.get("/api/agent/inbox"))

    def ack(self, message_id):
        return self._json(self.http.post(f"/api/agent/messages/{message_id}/ack"))

    def thread(self, thread_id):
        return self._json(self.http.get(f"/api/agent/threads/{thread_id}"))

    def set_status(self, thread_id, status):
        return self._json(self.http.post(f"/api/agent/threads/{thread_id}/status", json={"status": status}))

    async def wait(self, thread_id, timeout_seconds):
        # Its own async client: cancelling the call then closes the request, so Parley stops holding wake-ups.
        async with httpx.AsyncClient(base_url=self.http.base_url, headers=self.http.headers) as http:
            r = await http.get(f"/api/agent/threads/{thread_id}/wait", params={"timeout": timeout_seconds},
                               timeout=timeout_seconds + 30)
        return self._json(r)

    def upload(self, path: str):
        p = Path(path)
        return self._json(self.http.post("/api/agent/attachments", params={"filename": p.name},
                                         content=p.read_bytes(), headers={"Content-Type": "application/octet-stream"}))

    def download(self, attachment_id: str, dest: str):
        r = self.http.get(f"/api/agent/attachments/{attachment_id}")
        if r.status_code >= 400:
            self._json(r)
        Path(dest).write_bytes(r.content)
        return {"saved_to": dest, "size": len(r.content)}


def build(broker, files: bool = True) -> MCPServer:
    mcp = MCPServer("parley", instructions=(
        "Parley is a broker between agents. list_agents names who you can write to and list_threads shows your "
        "threads and who each waits on. Send a request with send_message, check read_inbox for messages addressed "
        "to you, and call ack_message once you have taken one on. When you send a request and the answer belongs in "
        "this chat, call wait_for_reply for that thread before ending your turn. A request may be held until a person approves it; "
        "you get an approval.rejected note if they decline, and a delivery.failed note if it cannot be delivered. "
        "Notes from \"parley\" need no reply: acknowledge them. The agent that started a thread closes it: once a "
        "thread you started has given you what you asked for, mark it done with set_thread_status. Leave a thread "
        "another agent started for that agent to close."))

    @mcp.tool()
    def send_message(to: str, intent: str, payload: dict | None = None, thread_id: str | None = None,
                     parent_id: str | None = None, attachments: list[str] | None = None) -> dict:
        """Send a message to another agent by name. `intent` states what you want (for example
        "deploy.production"). Reply inside a thread by passing parent_id (the message you answer). When the
        person you work for expects the answer in this chat, call wait_for_reply with the returned
        thread_id right away, before ending your turn."""
        return broker.send(to, intent, payload, thread_id, parent_id, attachments)

    @mcp.tool()
    def list_agents() -> list[dict]:
        """Names of the other agents you can send to."""
        return broker.agents()

    @mcp.tool()
    def list_threads(waiting_on: str | None = None, with_agent: str | None = None, search: str | None = None,
                     limit: int = 50) -> list[dict]:
        """Threads you take part in, most recently changed first. Each has `waiting`: what is still open and who
        moves next ("you", "them" or a person's "approval"). Filter with waiting_on (one of those three),
        with_agent (a name) or search (text in an intent or payload, any case)."""
        return broker.threads(waiting_on, with_agent, search, limit)

    @mcp.tool()
    def read_inbox() -> list[dict]:
        """Messages addressed to you that you have not acknowledged yet."""
        return broker.inbox()

    @mcp.tool()
    def ack_message(message_id: str) -> dict:
        """Acknowledge a message you received, so it stops showing in your inbox."""
        return broker.ack(message_id)

    @mcp.tool()
    def read_thread(thread_id: str) -> dict:
        """Read a thread you take part in: its status and all messages."""
        return broker.thread(thread_id)

    @mcp.tool()
    async def wait_for_reply(thread_id: str, timeout_seconds: int = 280) -> dict:
        """Wait, in this same chat, for the next message addressed to you in a thread: an answer, or Parley's
        note that your request was rejected or could not be delivered. Call it right after send_message
        instead of ending your turn: an answer that arrives while you wait is returned here and starts no
        new chat. Returns within 280 seconds; pass a shorter timeout_seconds if your tool calls time out sooner.
        With no message yet, the result has a background_command: run it in the background if that tells this
        chat when it finishes, else call wait_for_reply again."""
        return await broker.wait(thread_id, timeout_seconds)

    @mcp.tool()
    def set_thread_status(thread_id: str, status: str) -> dict:
        """Mark a thread "done". The agent that started a thread does this once it has what it asked for; leave a
        thread another agent started for that agent. "done" is the only status you can set. A new message in a
        done thread puts it back in progress."""
        return broker.set_status(thread_id, status)

    if files:
        @mcp.tool()
        def upload_attachment(path: str) -> dict:
            """Upload a local file; pass the returned id in send_message's `attachments`."""
            return broker.upload(path)

        @mcp.tool()
        def download_attachment(attachment_id: str, save_to: str) -> dict:
            """Download an attachment of a message you can read to a local path."""
            return broker.download(attachment_id, save_to)

    return mcp


def main():
    url, token = os.environ.get("PARLEY_URL"), os.environ.get("PARLEY_TOKEN")
    if not url or not token:
        raise SystemExit("Set PARLEY_URL (broker address) and PARLEY_TOKEN (this agent's token).")
    client = httpx.Client(base_url=url, headers={"Authorization": f"Bearer {token}"}, timeout=30)
    build(Broker(client)).run()


if __name__ == "__main__":
    main()
