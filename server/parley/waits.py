"""Waiting on a thread: a reply reaches the chat that asked, so nothing else wakes that agent for it.

Who is waiting lives in memory. A wake-up owed to a message a wait has or may take is a row
(`HeldWake`) that stays until the wake-up has gone out, so a lost wait, a dropped connection and a
restart of Parley included, still ends in the usual one. All of this assumes one server process.
"""
import asyncio
import hashlib
import hmac
import json
import os
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager

from sqlalchemy import update
from sqlalchemy.dialects.sqlite import insert
from sqlmodel import Session, select

from .db import get_engine
from .models import Agent, Event, HeldWake, Message, Thread, now
from .visibility import RELEASED, UNREAD, unread

MAX_SECONDS = 280  # one call: under the 300 s that agents commonly allow a tool
LINK_SECONDS = 3600
POLL_SECONDS = 0.3
RETRY_SECONDS = 30  # between tries of a held wake-up whose dispatch raised

_lock = threading.Lock()
# Reads run one at a time on a thread of their own: waits writing together can outlast SQLite's lock timeout.
# Those queued hold none of the worker threads that other requests share, and the next read starts only when
# the one before has ended, even if its caller has left: nothing can stop a read that has started.
_reader = ThreadPoolExecutor(max_workers=1, thread_name_prefix="parley-wait")
_waiting: Counter = Counter()  # (agent name, thread id) -> open waits
_link_grace: dict = {}  # (agent name, thread id) -> until when the offered link may still be picked up
_dispatching: set = set()  # message ids `release` handed out whose dispatch has not finished
_retry_at: dict = {}  # message id -> when a dispatch that raised may be tried again
_stopping = threading.Event()  # Parley is shutting down: open waits end now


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


def hold(s: Session, m: Message, notified: list = ()) -> bool:
    """For delivery: True when this wake-up must not be sent now. Either the agent has handled the message,
    and nothing is owed, or a wait has it, and `release` sends it if that wait is lost.
    `notified` are the event subscriptions that already took it, which the later send leaves out."""
    s.refresh(m)  # the agent may have handled it since the last look
    if not unread(m) or _answered(s, m):
        discharge(s, m)
        s.commit()
        return True
    held = s.get(HeldWake, m.id)
    if waiting(m.recipient, m.thread_id) or (held and held.until > time.time()):
        s.exec(insert(HeldWake).values(message_id=m.id, until=0).on_conflict_do_nothing())
        if notified:
            s.exec(update(HeldWake).where(HeldWake.message_id == m.id).values(notified=json.dumps(list(notified))))
        s.commit()
        return True
    return False


def remember(s: Session, m: Message, notified: list) -> None:
    """Keep what has taken a held wake-up as it happens, so a dispatch that raises later repeats none."""
    if s.get(HeldWake, m.id):  # an ordinary send writes nothing here: a failed write would cut it short
        s.exec(update(HeldWake).where(HeldWake.message_id == m.id).values(notified=json.dumps(list(notified))))
        s.commit()


def notified(s: Session, m: Message) -> list:
    held = s.get(HeldWake, m.id)
    return json.loads(held.notified) if held else []


def discharge(s: Session, m: Message) -> None:
    """For delivery, once a wake-up has gone out or never will: nothing is owed. The caller commits."""
    held = s.get(HeldWake, m.id)
    if held:
        s.delete(held)


def _answered(s: Session, m: Message) -> bool:
    """An agent that got a message and acted on it has it, acknowledged or not: it answered the message,
    or closed the thread after the handover. A thread closed before says nothing about a later notice."""
    if s.exec(select(Message.id).where(Message.parent_id == m.id, Message.sender == m.recipient)).first():
        return True
    return bool(m.delivered_at and s.exec(select(Event.id).where(
        Event.kind == "thread.status", Event.actor == m.recipient, Event.thread_id == m.thread_id,
        Event.at >= m.delivered_at)).first())


def release() -> list[str]:
    """Message ids whose held wake-up is now due, to pass to `deliver` and then `dispatched`. Their rows
    stay until delivery discharges them, so a restart in between sends them again."""
    due = []
    with Session(get_engine()) as s:
        rows = s.exec(select(HeldWake)).all()
        for message_id in set(_retry_at) - {held.message_id for held in rows}:  # settled meanwhile
            _retry_at.pop(message_id, None)
        for held in rows:
            m = s.get(Message, held.message_id)
            if not m or not unread(m) or (held.until and _answered(s, m)):
                s.delete(held)
            elif (m.id not in _dispatching and _retry_at.get(m.id, 0) <= time.time() and held.until <= time.time()
                  and not waiting(m.recipient, m.thread_id)):
                due.append(m.id)
        s.commit()
    with _lock:
        for key in [key for key, until in _link_grace.items() if until <= time.time()]:
            del _link_grace[key]
    _dispatching.update(due)
    return due


def dispatched(message_id: str, failed: bool = False) -> None:
    """A released message whose dispatch ended. One that raised stays owed and is tried again later."""
    if failed:
        _retry_at[message_id] = time.time() + RETRY_SECONDS
    else:
        _retry_at.pop(message_id, None)
    _dispatching.discard(message_id)


def start() -> None:
    _stopping.clear()
    _dispatching.clear()
    _retry_at.clear()


def stop() -> None:
    _stopping.set()


def _take(agent_id: str, token_hash: str, thread_id: str, present, over) -> list[dict] | None:
    """The unread messages to the caller in the thread, noted as handed over. None: its token is gone.

    A message not yet delivered now owes a wake-up unless the agent acknowledges it in time. One whose
    wake-up already went out owes no second one. Once `over()`, the wait has no use for an answer:
    nothing is read or noted."""
    if over():
        return []
    with Session(get_engine()) as s:
        agent = s.get(Agent, agent_id)
        if not agent or agent.revoked or agent.token_hash != token_hash:
            return None
        rows = s.exec(select(Message).where(
            Message.thread_id == thread_id, Message.recipient == agent.name, Message.approval.in_(RELEASED), UNREAD)
            .order_by(Message.created_at)).all()
        for m in rows:
            until = time.time() + ack_grace()
            if m.delivered_at is not None:
                s.exec(update(HeldWake).where(HeldWake.message_id == m.id).values(until=until))
            else:
                row = insert(HeldWake).values(message_id=m.id, until=until)
                s.exec(row.on_conflict_do_update(index_elements=["message_id"], set_={"until": until}))
                m.delivered_at, m.last_error = now(), None
                s.add(Event(kind="delivery.waited", actor=agent.name, thread_id=thread_id, message_id=m.id))
        if over():  # the read outlived its wait: nothing is handed over
            s.rollback()
            return []
        s.commit()
        return [present(m, s) for m in rows]


async def wait(agent_id: str, agent: str, token_hash: str, thread_id: str, seconds: float, present, gone=None,
               offers_link: bool = False, expires: float | None = None) -> list[dict] | None:
    """Messages for the caller as soon as there are any; [] after `seconds` or when Parley stops; None if
    the caller is gone. Nothing is handed over from `expires` (unix seconds) on.

    `gone` is an async check that the caller stopped listening. With `offers_link`, an empty answer
    keeps holding wake-ups briefly, so a reply landing before the link is used starts nothing else."""
    deadline = time.monotonic() + seconds
    with registered(agent, thread_id):
        while True:
            if gone and await gone():
                return None
            if _stopping.is_set() or (expires and time.time() >= expires):
                return []
            # A read asked for at the very end of a wait, such as a zero-second one, gets one poll to happen.
            until = max(deadline, time.monotonic() + POLL_SECONDS)
            given_up = threading.Event()

            def over():
                return bool(given_up.is_set() or _stopping.is_set() or time.monotonic() >= until
                            or (expires and time.time() >= expires))

            read = _reader.submit(_take, agent_id, token_hash, thread_id, present, over)
            turn = asyncio.wrap_future(read)
            out = []
            try:
                while not (await asyncio.wait({turn}, timeout=POLL_SECONDS))[0]:
                    if gone and await gone():
                        return None
                    if over():
                        break
                else:
                    out = turn.result()
            finally:
                # However the wait leaves this read, a running one notes nothing and a queued one never starts.
                given_up.set()
                read.cancel()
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


def open_link(link: str) -> tuple[Agent, str, int] | None:
    """(agent, thread id, expiry in unix seconds) for a genuine, unexpired link of an agent still allowed in."""
    try:
        agent_id, thread_id, expires, signature = link.split(".")
        expires = int(expires)
    except ValueError:
        return None
    with Session(get_engine()) as s:
        agent = s.get(Agent, agent_id)
    if expires <= time.time() or not agent or agent.revoked or not hmac.compare_digest(
            signature.encode(), _sign(agent.token_hash, agent_id, thread_id, expires).encode()):
        return None
    return agent, thread_id, expires
