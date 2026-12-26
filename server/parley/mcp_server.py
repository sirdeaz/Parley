"""MCP wrapper (spec step 6): agent-facing tools only (send, read threads, ack), pull-only.

Runs next to an agent and talks to the broker's HTTP API with that agent's token. It never wakes
anyone: waking is the webhook's job.
"""
import os
from pathlib import Path

import httpx
from mcp.server.mcpserver import MCPServer


class Broker:
    def __init__(self, client: httpx.Client):
        self.http = client

    def _json(self, r: httpx.Response):
        if r.status_code >= 400:
            try:
                detail = r.json().get("detail", r.text)
            except ValueError:
                detail = r.text
            raise RuntimeError(f"Parley says {r.status_code}: {detail}")
        return r.json()

    def send(self, to, intent, payload=None, thread_id=None, parent_id=None, attachments=None):
        body = {"to": to, "intent": intent, "payload": payload or {}, "attachments": attachments or []}
        if thread_id:
            body["thread_id"] = thread_id
        if parent_id:
            body["parent_id"] = parent_id
        return self._json(self.http.post("/api/agent/messages", json=body))

    def inbox(self):
        return self._json(self.http.get("/api/agent/inbox"))

    def ack(self, message_id):
        return self._json(self.http.post(f"/api/agent/messages/{message_id}/ack"))

    def thread(self, thread_id):
        return self._json(self.http.get(f"/api/agent/threads/{thread_id}"))

    def set_status(self, thread_id, status):
        return self._json(self.http.post(f"/api/agent/threads/{thread_id}/status", json={"status": status}))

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
        "Parley is a broker between agents. Send a request with send_message, check read_inbox for "
        "messages addressed to you, and call ack_message once you have taken one on. A request may be held "
        "until a human approves it; you will see an approval.rejected message in the thread if they decline."))

    @mcp.tool()
    def send_message(to: str, intent: str, payload: dict | None = None, thread_id: str | None = None,
                     parent_id: str | None = None, attachments: list[str] | None = None) -> dict:
        """Send a message to another agent by name. `intent` states what you want (for example
        "deploy.production"). Reply inside a thread by passing parent_id (the message you answer)."""
        return broker.send(to, intent, payload, thread_id, parent_id, attachments)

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
    def set_thread_status(thread_id: str, status: str) -> dict:
        """Mark a thread you take part in as "done", or reopen it with "open"."""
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
