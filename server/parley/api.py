import json
from typing import Any, Optional

from fastapi import APIRouter, BackgroundTasks, Request, Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlmodel import Session, select

from .agents import current_agent
from . import approval
from .db import get_session
from .delivery import deliver
from . import storage
from .models import Agent, Attachment, Event, Message, Thread, now

router = APIRouter(prefix="/api/agent", tags=["agent"])


class SendIn(BaseModel):
    to: str
    intent: str
    payload: dict[str, Any] = {}
    thread_id: Optional[str] = None
    parent_id: Optional[str] = None
    attachments: list[str] = []  # ids from POST /attachments


def log(session: Session, kind: str, actor: str, thread_id=None, message_id=None, **data) -> None:
    session.add(Event(kind=kind, actor=actor, thread_id=thread_id, message_id=message_id,
                      data_json=json.dumps(data)))


def att_out(a: Attachment) -> dict:
    return {"id": a.id, "filename": a.filename, "content_type": a.content_type, "size": a.size}


def msg_out(m: Message, s: Session | None = None) -> dict:
    atts = [att_out(a) for a in s.exec(select(Attachment).where(Attachment.message_id == m.id)).all()] if s else []
    return {"attachments": atts, "id": m.id, "thread_id": m.thread_id, "parent_id": m.parent_id, "from": m.sender,
            "to": m.recipient, "intent": m.intent, "payload": m.payload, "state": m.state,
            "attempts": m.attempts, "last_error": m.last_error,
            "approval": m.approval, "approval_rule": m.approval_rule,
            "created_at": m.created_at.isoformat()}


@router.post("/messages", status_code=201)
def send(body: SendIn, background: BackgroundTasks, agent: Agent = Depends(current_agent), s: Session = Depends(get_session)):
    recipient = s.exec(select(Agent).where(Agent.name == body.to, Agent.revoked == False)).first()  # noqa: E712
    if not recipient:
        raise HTTPException(404, f"Unknown recipient '{body.to}'")
    parent = s.get(Message, body.parent_id) if body.parent_id else None
    if body.parent_id and not parent:
        raise HTTPException(404, "Unknown parent_id")
    thread_id = body.thread_id or (parent.thread_id if parent else None)
    if thread_id:
        thread = s.get(Thread, thread_id)
        if not thread:
            raise HTTPException(404, "Unknown thread_id")
        if parent and parent.thread_id != thread_id:
            raise HTTPException(422, "parent_id belongs to another thread")
    else:
        thread = Thread()
        s.add(thread)
        s.flush()
    thread.updated_at = now()
    m = Message(thread_id=thread.id, parent_id=body.parent_id, sender=agent.name, recipient=body.to,
                intent=body.intent, payload_json=json.dumps(body.payload))
    s.add(m)
    s.flush()
    for att_id in body.attachments:
        att = s.get(Attachment, att_id)
        if not att or att.uploader != agent.name or att.message_id:
            raise HTTPException(422, f"Attachment {att_id} is unknown, not yours, or already used")
        att.message_id = m.id
    log(s, "message.sent", agent.name, thread.id, m.id, to=body.to, intent=body.intent)
    needs_human, rule = approval.decide(recipient, body.intent)
    m.approval_rule = rule
    if needs_human:
        approval.hold(s, m, thread, rule)  # not delivered until a human approves
    else:
        log(s, "approval.auto", approval.SYSTEM, thread.id, m.id, rule=rule)
    s.commit()
    s.refresh(m)
    if not needs_human:
        background.add_task(deliver, m.id)
    return msg_out(m, s)


@router.get("/inbox")
def inbox(agent: Agent = Depends(current_agent), s: Session = Depends(get_session)):
    rows = s.exec(select(Message).where(Message.recipient == agent.name, Message.state == "pending")
                  .order_by(Message.created_at)).all()
    return [msg_out(m, s) for m in rows]


@router.post("/messages/{message_id}/ack")
def ack(message_id: str, agent: Agent = Depends(current_agent), s: Session = Depends(get_session)):
    m = s.get(Message, message_id)
    if not m or m.recipient != agent.name:
        raise HTTPException(404, "Unknown message")
    if m.state != "acknowledged":
        m.state, m.acked_at = "acknowledged", now()
        log(s, "message.acked", agent.name, m.thread_id, m.id)
        s.commit()
        s.refresh(m)
    return msg_out(m, s)


@router.get("/threads/{thread_id}")
def read_thread(thread_id: str, agent: Agent = Depends(current_agent),
                s: Session = Depends(get_session)):
    t = s.get(Thread, thread_id)
    msgs = s.exec(select(Message).where(Message.thread_id == thread_id)
                  .order_by(Message.created_at)).all() if t else []
    if not t or not any(agent.name in (m.sender, m.recipient) for m in msgs):
        raise HTTPException(404, "Unknown thread")
    return {"id": t.id, "status": t.status, "messages": [msg_out(m, s) for m in msgs]}


@router.post("/attachments", status_code=201)
async def upload(request: Request, filename: str, agent: Agent = Depends(current_agent),
                 s: Session = Depends(get_session)):
    """Raw body upload: POST /attachments?filename=run.log with the file as the request body."""
    limit = storage.max_bytes()
    att = Attachment(uploader=agent.name, filename=filename.replace("/", "_").replace("\\", "_")[:200] or "file",
                     content_type=request.headers.get("content-type", "application/octet-stream"))
    size = 0
    path = storage.attachment_path(att.id)
    with open(path, "wb") as f:
        async for chunk in request.stream():
            size += len(chunk)
            if size > limit:
                f.close()
                path.unlink(missing_ok=True)
                raise HTTPException(413, f"Attachment larger than {limit} bytes")
            f.write(chunk)
    att.size = size
    s.add(att)
    s.commit()
    return att_out(att)


@router.get("/attachments/{attachment_id}")
def download(attachment_id: str, agent: Agent = Depends(current_agent), s: Session = Depends(get_session)):
    att = s.get(Attachment, attachment_id)
    m = s.get(Message, att.message_id) if att and att.message_id else None
    allowed = att and (att.uploader == agent.name or (m and m.recipient == agent.name and m.state != "waiting_approval"))
    if not allowed or not storage.attachment_path(att.id).exists():
        raise HTTPException(404, "Unknown attachment")
    return FileResponse(storage.attachment_path(att.id), media_type=att.content_type, filename=att.filename)


class StatusIn(BaseModel):
    status: str


@router.post("/threads/{thread_id}/status")
def set_status(thread_id: str, body: StatusIn, agent: Agent = Depends(current_agent),
               s: Session = Depends(get_session)):
    """A participant can mark a thread done, or reopen it. The broker sets the other statuses itself."""
    if body.status not in ("done", "open"):
        raise HTTPException(422, "status must be 'done' or 'open'")
    t = s.get(Thread, thread_id)
    msgs = s.exec(select(Message).where(Message.thread_id == thread_id)).all() if t else []
    if not t or not any(agent.name in (m.sender, m.recipient) for m in msgs):
        raise HTTPException(404, "Unknown thread")
    t.status, t.updated_at = body.status, now()
    log(s, "thread.status", agent.name, thread_id, status=body.status)
    s.commit()
    return {"id": t.id, "status": t.status}
