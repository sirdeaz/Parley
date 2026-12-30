import asyncio
import json
import os
import shlex
import time
from typing import Any, Optional

from fastapi import APIRouter, BackgroundTasks, Header, Request, Depends, HTTPException, Response
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel
from sqlalchemy import and_, or_
from sqlmodel import Session, select
from starlette.concurrency import run_in_threadpool

from .agents import current_agent
from . import approval, waits
from .db import get_engine, get_session
from .delivery import deliver
from . import storage
from .visibility import (RELEASED, SYSTEM, public_error, public_payload, thread_messages, thread_state,
                         UNREAD, unread, visible)
from .models import Agent, Attachment, Event, Message, Thread, now

router = APIRouter(prefix="/api/agent", tags=["agent"])
public = APIRouter(tags=["wait links"])  # no token: the link itself is the permission

HELD_NEXT = ("Held until a person approves it; do not send it again. A rejection or a failed delivery puts a note "
             "in your inbox, returned by a wait on the thread, else sent to your webhook if you have one. "
             "Approval does not notify you: "
             "list_threads shows it.")
CLOSE_NEXT = "If this settles your request, mark the thread done with set_thread_status."
WAITING_ON = ("you", "them", "approval")
WAIT_NEXT = ("If the answer belongs in this chat, wait for it now, before ending your turn: wait_for_reply with "
             "this thread_id (HTTP: GET /api/agent/threads/{thread_id}/wait).")
TAKE_NEXT = ("Call ack_message for each of these now, then handle them here. If you were not already woken for "
             "one, leaving it unacknowledged wakes you for it.")
LATER_NEXT = ("No reply yet. To still get it in this chat, start background_command now as a background command "
              "that notifies this chat when it finishes (not in the foreground), then say that you are waiting. "
              "If you cannot run one, call wait_for_reply again. When nobody waits, Parley wakes you as usual.")
OVER_NEXT = ("No reply before this wait ended. Wait again with wait_for_reply only if the answer is still wanted "
             "in this chat; otherwise it wakes you as usual.")
NO_STORE = {"Cache-Control": "no-store"}  # on every answer that carries or redeems a wait link
KEEPALIVE_SECONDS = 15  # a space this often keeps a proxy from closing a quiet link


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


def agent_msg(m: Message, s: Session) -> dict:
    """msg_out for agents; the dashboard keeps the full error text."""
    return {**msg_out(m, s), "payload": public_payload(m), "last_error": public_error(m.last_error)}


def subject(first: Message) -> str:
    s = first.payload.get("summary") or first.payload.get("title")
    return s if isinstance(s, str) and s else first.intent


@router.post("/messages", status_code=201)
def send(body: SendIn, background: BackgroundTasks, agent: Agent = Depends(current_agent), s: Session = Depends(get_session)):
    recipient = s.exec(select(Agent).where(Agent.name == body.to, Agent.revoked == False)).first()  # noqa: E712
    if not recipient:
        raise HTTPException(404, f"Unknown recipient '{body.to}'")
    parent = s.get(Message, body.parent_id) if body.parent_id else None
    if body.parent_id and not (parent and visible(parent, agent.name)):
        raise HTTPException(404, "Unknown parent_id")
    thread_id = body.thread_id or (parent.thread_id if parent else None)
    if thread_id:
        thread = s.get(Thread, thread_id)
        if not thread or not thread_messages(s, thread_id, agent.name)[1]:
            raise HTTPException(404, "Unknown thread_id")
        if parent and parent.thread_id != thread_id:
            raise HTTPException(422, "parent_id belongs to another thread")
    else:
        thread = Thread()
        s.add(thread)
        s.flush()
    m = Message(thread_id=thread.id, parent_id=body.parent_id, sender=agent.name, recipient=body.to,
                intent=body.intent, payload_json=json.dumps(body.payload))
    thread.updated_at = m.created_at  # exactly, so a view that skips hidden messages lands on the same time
    if thread.status == "done":  # before the approval check, which may turn it into waiting_approval
        thread.status = "in_progress"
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
    hint = [] if body.parent_id else [WAIT_NEXT]  # an answer to someone else expects none back
    if not needs_human:
        background.add_task(deliver, m.id)
    else:
        hint = [HELD_NEXT, *hint]
    return {**agent_msg(m, s), **({"next": " ".join(hint)} if hint else {})}


@router.get("/inbox")
def inbox(agent: Agent = Depends(current_agent), s: Session = Depends(get_session)):
    rows = s.exec(select(Message).where(
        Message.recipient == agent.name, Message.approval.in_(RELEASED), UNREAD)
        .order_by(Message.created_at)).all()
    return [agent_msg(m, s) for m in rows]


@router.post("/messages/{message_id}/ack")
def ack(message_id: str, agent: Agent = Depends(current_agent), s: Session = Depends(get_session)):
    m = s.get(Message, message_id)
    if not m or m.recipient != agent.name or m.approval not in RELEASED:
        raise HTTPException(404, "Unknown message")
    if m.state != "acknowledged":
        m.state, m.acked_at = "acknowledged", now()
        log(s, "message.acked", agent.name, m.thread_id, m.id)
        s.commit()
        s.refresh(m)
    if m.sender not in (agent.name, SYSTEM):
        every, mine = thread_messages(s, m.thread_id, agent.name)
        if every[0].sender == agent.name and thread_state(s, s.get(Thread, m.thread_id), every, mine)[0] != "done":
            return {**agent_msg(m, s), "next": CLOSE_NEXT}
    return agent_msg(m, s)


@router.get("/agents")
def list_agents(agent: Agent = Depends(current_agent), s: Session = Depends(get_session)):
    """Who the caller can write to. Names only: rules, tokens and webhooks stay with the dashboard."""
    names = s.exec(select(Agent.name).where(Agent.revoked == False, Agent.name != agent.name)  # noqa: E712
                   .order_by(Agent.name)).all()
    return [{"name": n} for n in names]


def waiting(mine: list[Message], me: str, status: str) -> list[dict]:
    """What is still open in a thread and who moves next, read from the messages the agent can see."""
    if status == "done":
        return []
    talk = [m for m in mine if m.sender != SYSTEM]
    out = []
    for m in mine:
        if m.state == "waiting_approval":
            nxt, why, since = "approval", "held for a person's approval", m.created_at
        elif m.recipient == me and unread(m):
            nxt, why, since = "you", "not acknowledged", m.decided_at or m.created_at
        elif m.sender == me and m.state == "pending":
            nxt, why, since = "them", "not picked up", m.decided_at or m.created_at
        elif m.sender == me and m.state == "failed":
            nxt, why, since = "you", "delivery failed", m.created_at
        elif m.state == "acknowledged" and talk and m is talk[-1]:
            nxt, why, since = "them" if m.sender == me else "you", "no reply yet", m.acked_at
        else:
            continue
        out.append({"message_id": m.id, "next": nxt, "why": why, "since": since.isoformat()})
    return out


@router.get("/threads")
def list_threads(waiting_on: Optional[str] = None, with_agent: Optional[str] = None, search: Optional[str] = None,
                 limit: int = 50, agent: Agent = Depends(current_agent), s: Session = Depends(get_session)):
    # checked here, not by FastAPI: /mcp calls this function directly
    if waiting_on is not None and waiting_on not in WAITING_ON:
        raise HTTPException(422, f"waiting_on must be one of {', '.join(WAITING_ON)}")
    if not 1 <= limit <= 200:
        raise HTTPException(422, "limit must be between 1 and 200")
    needle = (search or "").casefold()
    ids = s.exec(select(Message.thread_id).where(
        or_(Message.sender == agent.name, Message.recipient == agent.name)).distinct()).all()
    rows = []
    for t in s.exec(select(Thread).where(Thread.id.in_(ids))).all():
        every, mine = thread_messages(s, t.id, agent.name)
        if not mine:
            continue
        others = sorted({n for m in mine for n in (m.sender, m.recipient)} - {agent.name, SYSTEM})
        if with_agent and with_agent not in others:
            continue
        if needle and not any(needle in m.intent.casefold()
                              or needle in json.dumps(public_payload(m), ensure_ascii=False).casefold() for m in mine):
            continue
        status, updated = thread_state(s, t, every, mine)
        open_items = waiting(mine, agent.name, status)
        if waiting_on and not any(w["next"] == waiting_on for w in open_items):
            continue
        last = mine[-1]
        rows.append((updated, {"thread_id": t.id, "status": status, "subject": subject(mine[0]), "agents": others,
                               "last_message": {"from": last.sender, "intent": last.intent,
                                                "at": last.created_at.isoformat()},
                               "updated_at": updated.isoformat(), "waiting": open_items}))
    rows.sort(key=lambda r: r[0], reverse=True)
    return [row for _, row in rows[:limit]]


@router.get("/threads/{thread_id}")
def read_thread(thread_id: str, agent: Agent = Depends(current_agent),
                s: Session = Depends(get_session)):
    t = s.get(Thread, thread_id)
    every, mine = thread_messages(s, thread_id, agent.name)
    if not t or not mine:
        raise HTTPException(404, "Unknown thread")
    return {"id": t.id, "status": thread_state(s, t, every, mine)[0], "messages": [agent_msg(m, s) for m in mine]}


def check_thread(agent: Agent, thread_id: str, s: Session) -> None:
    if not thread_messages(s, thread_id, agent.name)[1]:
        raise HTTPException(404, "Unknown thread")


async def wait_for(who: tuple[str, str, str], thread_id: str, seconds: float, gone=None) -> dict:
    """One wait of at most MAX_SECONDS for `who` (id, name, token hash), answered with what to do next."""
    seconds = max(0, min(seconds, waits.MAX_SECONDS))
    messages = await waits.wait(*who, thread_id, seconds, agent_msg, gone, offers_link=True)
    if messages:
        return {"thread_id": thread_id, "next": TAKE_NEXT, "messages": messages}
    if messages is None:  # nobody is reading this answer
        return {"thread_id": thread_id, "messages": []}
    return {"thread_id": thread_id, "next": LATER_NEXT, "messages": [],
            "wait_path": waits.make_link(who[0], who[2], thread_id)}


def with_link(result: dict, headers, scheme: str) -> dict:
    """Turns `wait_path` into the full link and the command that waits on it. The address is the configured
    public one; only a setup without it, a local trial over HTTP, gets the one the caller reached."""
    path = result.pop("wait_path", None)
    if path:
        base = os.environ.get("PARLEY_BASE_URL", "") or f"{scheme}://{headers.get('host', '')}"
        url = base.rstrip("/") + path
        result["wait_url"] = url
        result["background_command"] = f"curl -sS --max-time {waits.LINK_SECONDS + 60} {shlex.quote(url)}"
    return result


@router.get("/threads/{thread_id}/wait")
async def wait_thread(thread_id: str, request: Request, response: Response, timeout: int = waits.MAX_SECONDS,
                      authorization: str = Header(default="")):
    """Long poll: answers when a message for the caller is in the thread, or after `timeout` seconds."""
    def check():  # its own session, closed before the wait: waits must not use up the database pool
        with Session(get_engine()) as s:
            agent = current_agent(authorization, s)
            check_thread(agent, thread_id, s)
            return agent.id, agent.name, agent.token_hash

    who = await run_in_threadpool(check)
    response.headers.update(NO_STORE)
    out = await wait_for(who, thread_id, timeout, request.is_disconnected)
    return with_link(out, request.headers, request.url.scheme)


@public.get("/api/wait/{link}")
async def wait_link(link: str):
    opened = await run_in_threadpool(waits.open_link, link)
    if not opened:
        raise HTTPException(404, "Unknown or expired link", headers=NO_STORE)
    agent, thread_id, expires = opened

    async def body():
        waiter = asyncio.create_task(
            waits.wait(agent.id, agent.name, agent.token_hash, thread_id, expires - time.time(), agent_msg,
                       expires=expires))
        try:
            while not (await asyncio.wait({waiter}, timeout=KEEPALIVE_SECONDS))[0]:
                yield b" "
            messages = (waiter.result() or []) if time.time() < expires else []
            yield json.dumps({"thread_id": thread_id, "next": TAKE_NEXT if messages else OVER_NEXT,
                              "messages": messages}).encode()
        finally:
            waiter.cancel()  # the reader hung up: the wait is lost

    return StreamingResponse(body(), media_type="application/json", headers={"X-Accel-Buffering": "no", **NO_STORE})


@router.post("/attachments", status_code=201)
async def upload(request: Request, filename: str, agent: Agent = Depends(current_agent),
                 s: Session = Depends(get_session)):
    """Raw body upload: POST /attachments?filename=run.log with the file as the request body."""
    limit = storage.max_bytes()
    att = Attachment(uploader=agent.name, filename=filename.replace("/", "_").replace("\\", "_")[:200] or "file",
                     content_type=request.headers.get("content-type", "application/octet-stream"))
    size = 0
    path = storage.attachment_path(att.id)
    with storage.create_private_file(path) as f:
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
    allowed = att and (att.uploader == agent.name or (m and visible(m, agent.name)))
    if not allowed or not storage.attachment_path(att.id).exists():
        raise HTTPException(404, "Unknown attachment")
    return FileResponse(storage.attachment_path(att.id), media_type=att.content_type, filename=att.filename)


class StatusIn(BaseModel):
    status: str


@router.post("/threads/{thread_id}/status")
def set_status(thread_id: str, body: StatusIn, agent: Agent = Depends(current_agent),
               s: Session = Depends(get_session)):
    """A participant can mark a thread done. The broker sets the other statuses itself."""
    if body.status != "done":
        raise HTTPException(422, "status can only be 'done': a thread is not reopened by hand, "
                                 "a new message in it puts it back in progress")
    t = s.get(Thread, thread_id)
    if not t or not thread_messages(s, thread_id, agent.name)[1]:
        raise HTTPException(404, "Unknown thread")
    t.status, t.updated_at = body.status, now()
    log(s, "thread.status", agent.name, thread_id, status=body.status)
    s.commit()
    return {"id": t.id, "status": t.status}
