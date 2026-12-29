"""Waiting on a thread: a reply reaches the chat that asked, so nothing else wakes that agent for it.

Who is waiting lives in memory. A wake-up held back for it is a row (`HeldWake`), so a lost wait, a
dropped connection and a restart of Parley included, still ends in the usual wake-up. All of this
assumes one server process.
"""
import asyncio
import hashlib
import hmac
import os
import threading
import time
from collections import Counter
from contextlib import contextmanager

from sqlalchemy.dialects.sqlite import insert
from sqlmodel import Session, select
from starlette.concurrency import run_in_threadpool

from .db import get_engine
from .models import Agent, Event, HeldWake, Message, Thread, now
from .visibility import RELEASED, unread

MAX_SECONDS = 280  # one call: under the 300 s that agents commonly allow a tool
LINK_SECONDS = 3600
POLL_SECONDS = 0.3

_lock = threading.Lock()
_waiting: Counter = Counter()  # (agent name, thread id) -> open waits
_link_grace: dict = {}  # (agent name, thread id) -> until when the offered link may still be picked up


def link_grace() -> float:
    return float(os.environ.get("PARLEY_WAIT_LINK_GRACE", "60"))  # seconds


def ack_grace() -> float:
    """How long a returned message may stay unacknowledged before the wait counts as lost."""
    return float(os.environ.get("PARLEY_WAIT_ACK_GRACE", "120"))  # seconds


def waiting(agent: str, thread_id: str) -> bool:
    with _lock:
        return _waiting[agent, thread_id] > 0 or _link_grace.get((agent, thread_id), 0) > time.time()


@contextmanager
def registered(agent: str, thread_id: str):
    with _lock:
        _waiting[agent, thread_id] += 1
        _link_grace.pop((agent, thread_id), None)
    try:
        yield
    finally:
        with _lock:
            _waiting[agent, thread_id] -= 1
            if not _waiting[agent, thread_id]:
                del _waiting[agent, thread_id]


def hold(s: Session, m: Message) -> bool:
    """For delivery: True when this wake-up must not be sent now; `release` sends it if that changes."""
    held = s.get(HeldWake, m.id)
    if waiting(m.recipient, m.thread_id) or (held and held.until > time.time()):
        s.exec(insert(HeldWake).values(message_id=m.id, until=0).on_conflict_do_nothing())
        s.commit()
        return True
    if held:
        s.delete(held)
        s.commit()
    return False


def _answered(s: Session, m: Message) -> bool:
    """An agent that got a message and acted on it has it, acknowledged or not."""
    if s.exec(select(Message.id).where(Message.parent_id == m.id, Message.sender == m.recipient)).first():
        return True
    return s.get(Thread, m.thread_id).status == "done"


def release() -> list[str]:
    """Message ids whose held wake-up is now due. Rows nothing will ever need again are dropped."""
    due = []
    with Session(get_engine()) as s:
        for held in s.exec(select(HeldWake)).all():
            m = s.get(Message, held.message_id)
            if not m or not unread(m) or (held.until and _answered(s, m)):
                s.delete(held)
            elif not waiting(m.recipient, m.thread_id) and held.until <= time.time():
                s.delete(held)
                due.append(m.id)
        s.commit()
    return due


def _take(agent_id: str, token_hash: str, thread_id: str, present) -> list[dict] | None:
    """The unread messages to the caller in the thread, noted as handed over. None: its token is gone."""
    with Session(get_engine()) as s:
        agent = s.get(Agent, agent_id)
        if not agent or agent.revoked or agent.token_hash != token_hash:
            return None
        rows = s.exec(select(Message).where(
            Message.thread_id == thread_id, Message.recipient == agent.name, Message.approval.in_(RELEASED))
            .order_by(Message.created_at)).all()
        rows = [m for m in rows if unread(m)]
        for m in rows:
            row = insert(HeldWake).values(message_id=m.id, until=time.time() + ack_grace())
            s.exec(row.on_conflict_do_update(index_elements=["message_id"], set_={"until": row.excluded.until}))
            if m.delivered_at is None:
                m.delivered_at, m.last_error = now(), None
                s.add(Event(kind="delivery.waited", actor=agent.name, thread_id=thread_id, message_id=m.id))
        s.commit()
        return [present(m, s) for m in rows]


async def wait(agent_id: str, agent: str, token_hash: str, thread_id: str, seconds: float, present, gone=None,
               offers_link: bool = False) -> list[dict] | None:
    """Messages for the caller as soon as there are any; [] after `seconds`; None if the caller is gone.

    `gone` is an async check that the caller stopped listening. With `offers_link`, an empty answer
    keeps holding wake-ups briefly, so a reply landing before the link is used starts nothing else."""
    deadline = time.monotonic() + seconds
    with registered(agent, thread_id):
        while True:
            if gone and await gone():
                return None
            out = await run_in_threadpool(_take, agent_id, token_hash, thread_id, present)
            if out is None or out:
                return out
            left = deadline - time.monotonic()
            if left <= 0:
                if offers_link:
                    with _lock:
                        _link_grace[agent, thread_id] = time.time() + link_grace()
                return out
            await asyncio.sleep(min(POLL_SECONDS, left))


def _sign(token_hash: str, agent_id: str, thread_id: str, expires: int) -> str:
    # Keyed by the agent's token hash: replacing the token ends every link made under it.
    text = f"wait.{agent_id}.{thread_id}.{expires}".encode()
    return hmac.new(token_hash.encode(), text, hashlib.sha256).hexdigest()


def make_link(agent_id: str, token_hash: str, thread_id: str) -> str:
    """Path of a link that reads this agent's new messages in this one thread, and nothing else."""
    expires = int(time.time()) + LINK_SECONDS
    return f"/api/wait/{agent_id}.{thread_id}.{expires}.{_sign(token_hash, agent_id, thread_id, expires)}"


def open_link(link: str) -> tuple[Agent, str, float] | None:
    """(agent, thread id, seconds left) for a genuine, unexpired link of an agent still allowed in."""
    try:
        agent_id, thread_id, expires, signature = link.split(".")
        expires = int(expires)
    except ValueError:
        return None
    left = expires - time.time()
    with Session(get_engine()) as s:
        agent = s.get(Agent, agent_id)
    if left <= 0 or not agent or agent.revoked or not hmac.compare_digest(
            signature.encode(), _sign(agent.token_hash, agent_id, thread_id, expires).encode()):
        return None
    return agent, thread_id, left
