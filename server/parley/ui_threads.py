"""Dashboard API: threads, attachments, delivery failures, agent management."""
import json
import re
import time
from datetime import timezone

import httpx
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlmodel import Session, func, select
from sqlalchemy.orm import object_session

from . import auth, headers, storage
from .agents import ReservedName, create_agent, delete_agent, replace_token
from .api import msg_out, subject
from .auth_models import User
from .db import get_session
from .delivery import SYSTEM_SENDER, deliver, signed_headers, url_key
from .models import Agent, Attachment, Event, FirstContact, LastSeen, Message, Thread, now

router = APIRouter(prefix="/api/ui", tags=["dashboard"])
write = [Depends(auth.csrf)]


# ---- threads -----------------------------------------------------------------

def thread_row(t: Thread, msgs: list[Message]) -> dict:
    first = msgs[0]
    return {"id": t.id, "status": t.status, "subject": subject(first), "intent": first.intent,
            "from": first.sender, "to": first.recipient, "messages": len(msgs),
            "agents": sorted({m.sender for m in msgs} | {m.recipient for m in msgs}),
            "waiting": any(m.state == "waiting_approval" for m in msgs),
            # an undelivered note is on the Delivery page; the thread's own request did not fail
            "failed": any(m.state == "failed" and m.sender != SYSTEM_SENDER for m in msgs),
            "updated_at": t.updated_at.isoformat(), "created_at": t.created_at.isoformat()}


@router.get("/threads")
def threads(status: str | None = None, agent: str | None = None, _: User = Depends(auth.current_user),
            s: Session = Depends(get_session)):
    q = select(Thread).order_by(Thread.updated_at.desc())
    if status:
        q = q.where(Thread.status == status)
    rows = []
    for t in s.exec(q).all():
        msgs = s.exec(select(Message).where(Message.thread_id == t.id).order_by(Message.created_at)).all()
        if not msgs or (agent and agent not in {m.sender for m in msgs} | {m.recipient for m in msgs}):
            continue
        rows.append(thread_row(t, msgs))
    return rows


@router.get("/threads/{thread_id}")
def thread(thread_id: str, _: User = Depends(auth.current_user), s: Session = Depends(get_session)):
    t = s.get(Thread, thread_id)
    if not t:
        raise HTTPException(404, "Unknown thread")
    msgs = s.exec(select(Message).where(Message.thread_id == t.id).order_by(Message.created_at)).all()
    return {**thread_row(t, msgs), "items": [
        {**msg_out(m, s), "decided_by": m.decided_by, "delivered_at": m.delivered_at.isoformat() if m.delivered_at else None}
        for m in msgs]}


@router.post("/threads/{thread_id}/done", dependencies=write)
def mark_done(thread_id: str, user: User = Depends(auth.current_user), s: Session = Depends(get_session)):
    t = s.get(Thread, thread_id)
    if not t:
        raise HTTPException(404, "Unknown thread")
    if t.status != "done":
        t.status, t.updated_at = "done", now()
        s.add(Event(kind="thread.status", actor=user.email, thread_id=t.id, data_json=json.dumps({"status": "done"})))
        s.commit()
    return {"id": t.id, "status": t.status}


@router.get("/attachments/{attachment_id}")
def attachment(attachment_id: str, _: User = Depends(auth.current_user), s: Session = Depends(get_session)):
    att = s.get(Attachment, attachment_id)
    if not att or not storage.attachment_path(att.id).exists():
        raise HTTPException(404, "Unknown or expired attachment")
    return FileResponse(storage.attachment_path(att.id), media_type=att.content_type, filename=att.filename)


# ---- delivery ----------------------------------------------------------------

@router.get("/deliveries")
def deliveries(_: User = Depends(auth.current_user), s: Session = Depends(get_session)):
    """Delivery work, newest first. kind: failed (gave up), retrying (an attempt failed, more to come),
    queued (approved or auto, webhook not yet answered with a 2xx)."""
    hooks = {a.name for a in s.exec(select(Agent).where(Agent.webhook_url.is_not(None))).all()}
    rows = s.exec(select(Message).where(
        (Message.state == "failed")
        # any other state has left delivery, so its kept last_error is history: nothing retries it
        | ((Message.state == "pending") & (Message.last_error.is_not(None)
           | (Message.delivered_at.is_(None) & (Message.approval != "waiting"))))
    ).order_by(Message.created_at.desc()).limit(200)).all()
    out = []
    for m in rows:
        kind = "failed" if m.state == "failed" else "retrying" if m.last_error else "queued"
        if kind == "queued" and m.recipient not in hooks:
            continue  # pull-only recipient: it reads its inbox, nothing is being delivered
        out.append({"id": m.id, "thread_id": m.thread_id, "from": m.sender, "to": m.recipient, "type": m.intent,
                    "kind": kind, "state": m.state, "attempts": m.attempts, "last_error": m.last_error,
                    "created_at": m.created_at.isoformat()})
    return out


@router.post("/messages/{message_id}/retry", dependencies=write)
def retry(message_id: str, background: BackgroundTasks, _: User = Depends(auth.current_user),
          s: Session = Depends(get_session)):
    m = s.get(Message, message_id)
    if not m or m.state != "failed":
        raise HTTPException(404, "Nothing to retry")
    m.state, m.attempts, m.last_error = "pending", 0, None
    t = s.get(Thread, m.thread_id)
    if m.sender != SYSTEM_SENDER:  # resending a notice restarts no work
        t.status = "in_progress"
    t.updated_at = now()
    kind = "delivery.note_retry" if m.sender == SYSTEM_SENDER else "delivery.retry"
    s.add(Event(kind=kind, actor="dashboard", thread_id=m.thread_id, message_id=m.id, data_json="{}"))
    s.commit()
    background.add_task(deliver, m.id)
    return {"id": m.id, "state": m.state}


# ---- agents ------------------------------------------------------------------

NAME = re.compile(r"^[a-z][a-z0-9_-]{1,31}$")


def last_delivery(s: Session, a: Agent) -> dict | None:
    """How the newest webhook attempt to this agent at its current address went, from the event log, so it
    goes with retention."""
    if not a.webhook_url:
        return None
    row = s.exec(select(Event).join(Message, Message.id == Event.message_id)
                 .where(Event.kind.in_(["delivery.ok", "delivery.error"]), Message.recipient == a.name,
                        func.json_extract(Event.data_json, "$.agent") == a.id,
                        func.json_extract(Event.data_json, "$.url") == url_key(a.webhook_url))
                 .order_by(Event.id.desc()).limit(1)).first()
    if not row:
        return None
    at = row.at.replace(tzinfo=timezone.utc)  # SQLite drops the zone
    return {"id": row.id, "ok": row.kind == "delivery.ok", "error": json.loads(row.data_json).get("error"),
            "seconds_ago": max(0, int((now() - at).total_seconds()))}


def agent_view(a: Agent) -> dict:
    s = object_session(a)
    seen = s.get(LastSeen, a.id)
    return {"id": a.id, "name": a.name, "webhook_url": a.webhook_url, "revoked": a.revoked,
            "approval_mode": a.approval_mode, "approval_rules": a.approval_rules,
            "last_seen_seconds": None if seen is None else max(0, int(time.time() - seen.at)),
            "set_up": s.get(FirstContact, a.id) is not None, "last_delivery": last_delivery(s, a),
            "wake_headers": sorted(headers.get(s, a.id))}  # names only: the values are secrets


def clean_url(url: str | None) -> str | None:
    url = (url or "").strip() or None
    if url and not re.match(r"^https?://[^\s]+$", url):
        raise HTTPException(422, "The address must start with http:// or https://")
    return url


class NewAgentIn(BaseModel):
    name: str
    webhook_url: str | None = None


@router.post("/agents", status_code=201, dependencies=write)
def new_agent(body: NewAgentIn, _: User = Depends(auth.owner_only), s: Session = Depends(get_session)):
    if not NAME.match(body.name):
        raise HTTPException(422, "Name: 2 to 32 characters, lowercase letters, digits, - or _, starting with a letter")
    if s.exec(select(Agent).where(Agent.name == body.name)).first():
        raise HTTPException(422, "An agent with that name already exists")
    try:
        agent, token = create_agent(s, body.name, clean_url(body.webhook_url))
    except ReservedName as e:
        raise HTTPException(422, str(e))
    return {**agent_view(agent), "token": token, "webhook_secret": agent.webhook_secret}  # token shown once


def _agent(s: Session, name: str, opened: str | None = None) -> Agent:
    """`opened` is the ID of the agent the person opened: a deleted agent's name can be taken again, and a
    screen left open must not act on the newcomer."""
    a = s.exec(select(Agent).where(Agent.name == name)).first()
    if not a:
        raise HTTPException(404, "Unknown agent")
    if opened and opened != a.id:
        raise HTTPException(404, "That agent was deleted. Go back to Agents and open it again.")
    return a


class WebhookIn(BaseModel):
    webhook_url: str | None = None


@router.put("/agents/{name}/webhook", dependencies=write)
def set_webhook(name: str, body: WebhookIn, id: str | None = None, _: User = Depends(auth.owner_only), s: Session = Depends(get_session)):
    a = _agent(s, name, id)
    url = clean_url(body.webhook_url)
    removed = []
    if a.webhook_url and not (url and headers.same_server(a.webhook_url, url)):
        removed = headers.clear(s, a.id)
    a.webhook_url = url
    s.commit()
    return {**agent_view(a), "removed_headers": removed}


class HeaderIn(BaseModel):
    name: str
    value: str | None = None  # None removes the header


@router.put("/agents/{name}/headers", dependencies=write)
def set_header(name: str, body: HeaderIn, id: str | None = None, _: User = Depends(auth.owner_only), s: Session = Depends(get_session)):
    a = _agent(s, name, id)
    try:
        headers.put(s, a.id, body.name.strip(), body.value)
    except ValueError as e:
        raise HTTPException(422, str(e))
    s.commit()
    return agent_view(a)


@router.post("/agents/{name}/token", dependencies=write)
def rotate_token(name: str, id: str | None = None, _: User = Depends(auth.owner_only), s: Session = Depends(get_session)):
    """Replace the agent's token (the old one stops working). The new one is shown once."""
    a = _agent(s, name, id)
    token = replace_token(s, a)
    s.commit()
    return {**agent_view(a), "token": token, "webhook_secret": a.webhook_secret}


@router.post("/agents/{name}/revoke", dependencies=write)
def revoke(name: str, id: str | None = None, _: User = Depends(auth.owner_only), s: Session = Depends(get_session)):
    a = _agent(s, name, id)
    a.revoked = True
    s.commit()
    return agent_view(a)


@router.delete("/agents/{name}", dependencies=write)
def remove(name: str, id: str | None = None, _: User = Depends(auth.owner_only), s: Session = Depends(get_session)):
    delete_agent(s, _agent(s, name, id))
    s.commit()
    return {"deleted": name}


@router.get("/agents/{name}/secret")
def webhook_secret(name: str, id: str | None = None, _: User = Depends(auth.owner_only), s: Session = Depends(get_session)):
    """The signing secret the receiver needs to verify webhooks, and the extra header values."""
    a = _agent(s, name, id)
    return {"webhook_secret": a.webhook_secret, "wake_headers": headers.get(s, a.id)}


# Read by people who may not know what a port or a signature is; the raw error is shown apart, folded.
HINTS = {
    "refused": "Nothing answers at that address. Check that the agent's app is running, then check the address.",
    "timeout": "The agent did not answer in time. Check that it is running and that the address is right.",
    "401": "The agent refused the notice. Check its security code, and any extra header it asks for.",
    "403": "The agent refused the notice. Check its security code, and any extra header it asks for.",
    # some agents, Hermes among them, answer 404 to a wrong signature too
    "404": "Nothing at that address takes the notice. Check the address and the security code.",
}


@router.post("/agents/{name}/test", dependencies=write)
def test_webhook(name: str, id: str | None = None, _: User = Depends(auth.owner_only), s: Session = Depends(get_session)):
    """Send one signed ping to the agent's webhook now and say plainly what happened."""
    a = _agent(s, name, id)
    if not a.webhook_url:
        raise HTTPException(422, "Enter the agent's address first.")
    result = _ping(a, headers.get(s, a.id))
    # `url` is what was tried; message notices up to `after` are older than this test
    return {**result, "url": a.webhook_url, "after": (last_delivery(s, a) or {}).get("id", 0)}


def _ping(a: Agent, extra: dict[str, str]) -> dict:
    line = "Parley test notice. Nothing to do."
    body = json.dumps({"message": line, "text": line, "id": "msg_test", "thread_id": "thr_test", "parent_id": None, "from": "parley", "to": a.name,
                       "intent": "parley.test", "payload": {"note": "Test call from Parley. Nothing to do."}}).encode()
    try:
        r = httpx.post(a.webhook_url, content=body, timeout=8, headers=signed_headers(a.webhook_secret, body, extra=extra))
    except httpx.ConnectError as e:
        return {"ok": False, "status": None, "error": f"Could not connect: {e}"[:300], "hint": HINTS["refused"]}
    except httpx.TimeoutException:
        return {"ok": False, "status": None, "error": "Timed out", "hint": HINTS["timeout"]}
    except httpx.HTTPError as e:
        return {"ok": False, "status": None, "error": f"{type(e).__name__}: {e}"[:300], "hint": None}
    if r.is_success:
        return {"ok": True, "status": r.status_code, "error": None, "hint": None}
    return {"ok": False, "status": r.status_code, "error": f"HTTP {r.status_code}",
            "hint": HINTS.get(str(r.status_code))}
