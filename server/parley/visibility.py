"""What one agent may see. Every agent-facing read, write and download goes through here."""
import json
import re
from datetime import datetime

from sqlalchemy import and_, or_
from sqlmodel import Session, select

from .models import Event, Message, Thread

SYSTEM = "parley"
# Judged by `approval`, never `state`: a request acknowledged while still held was never released.
RELEASED = ("auto", "approved")
_STATUS_AFTER = {"approval.requested": "waiting_approval", "approval.approved": "in_progress",
                 "approval.rejected": "open", "delivery.failed": "failed", "delivery.retry": "in_progress"}
_LEAVES_DONE = ("approval.rejected", "delivery.failed")  # outcomes Parley reports: a done thread stays done


def visible(m: Message, agent: str) -> bool:
    return m.sender == agent or (m.recipient == agent and m.approval in RELEASED)


# A note whose webhook gave up is "failed" but was never read: it stays in the inbox.
UNREAD = or_(Message.state == "pending", and_(Message.sender == SYSTEM, Message.state == "failed"))


def unread(m: Message) -> bool:
    """`UNREAD`, for a row already loaded."""
    return m.state == "pending" or (m.sender == SYSTEM and m.state == "failed")


def thread_messages(s: Session, thread_id: str, agent: str) -> tuple[list[Message], list[Message]]:
    """(all, visible to the agent), oldest first. None visible means the thread does not exist for it."""
    every = list(s.exec(select(Message).where(Message.thread_id == thread_id).order_by(Message.created_at)).all())
    return every, [m for m in every if visible(m, agent)]


def thread_state(s: Session, t: Thread, every: list[Message], mine: list[Message]) -> tuple[str, datetime]:
    """Status and last change as this agent may know them: hidden messages move neither."""
    if len(mine) == len(every):
        return t.status, t.updated_at
    ids = {m.id for m in mine}
    status, updated = "open", max(m.created_at for m in mine)
    for e in s.exec(select(Event).where(Event.thread_id == t.id).order_by(Event.id)).all():
        if e.kind == "thread.status":
            status = json.loads(e.data_json)["status"]
        elif e.message_id in ids and e.kind == "message.sent":
            if status == "done" and e.actor != SYSTEM:
                status = "in_progress"
            continue  # the message's own time is already counted
        elif e.message_id in ids and e.kind in _STATUS_AFTER:
            if not (status == "done" and e.kind in _LEAVES_DONE):
                status = _STATUS_AFTER[e.kind]
        else:
            continue
        updated = max(updated, e.at)
    return status, updated


def public_error(error: str | None) -> str | None:
    """A delivery error for agents: its kind, plus the HTTP status or the system's own error. The HTTP
    library's text can carry the webhook address, so only these recognised parts are passed on."""
    if not error:
        return error
    kind = error.split(":", 1)[0]
    code = re.search(r"'(\d{3}) ", error)
    if code:
        return f"{kind}: HTTP {code[1]}"
    system = re.search(r"\[Errno -?\d+\] [A-Za-z ]+", error)
    return f"{kind}: {system[0].strip()}" if system else kind


def public_payload(m: Message) -> dict:
    payload = m.payload
    if m.sender == SYSTEM and payload.get("error"):  # notes stored before errors were stripped at the source
        payload["error"] = public_error(payload["error"])
    return payload
