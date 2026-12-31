"""Webhook delivery: signed POST, retries, failure message back into the thread."""
import hashlib
import hmac
import json
import os
import time

import httpx
from sqlmodel import Session

from . import dots, headers, settings, waits
from .db import get_engine
from .models import Agent, Event, Message, Thread, now
from sqlmodel import select
from .visibility import SYSTEM as SYSTEM_SENDER, public_error

# Goes in every note's payload: a woken agent otherwise tries to answer "parley", which is no agent.
NO_REPLY = "No reply needed: this is a notice from Parley, which receives no messages."


def retries(s: Session | None = None) -> int:
    if s is None:
        return int(os.environ.get("PARLEY_WEBHOOK_RETRIES", "2"))
    return settings.get(s, "webhook_retries")


def backoff(attempt: int) -> float:
    return float(os.environ.get("PARLEY_WEBHOOK_BACKOFF", "2")) * 2 ** (attempt - 1)


def sign(secret: str, timestamp: str, body: bytes) -> str:
    mac = hmac.new(secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256)
    return "sha256=" + mac.hexdigest()


def verify(secret: str, timestamp: str, body: bytes, signature: str, tolerance: int = 300) -> bool:
    """For receivers: check the signature and reject old timestamps (replay)."""
    if abs(time.time() - int(timestamp)) > tolerance:
        return False
    return hmac.compare_digest(sign(secret, timestamp, body), signature)


def signed_headers(secret: str, body: bytes, ts: str | None = None, extra: dict[str, str] | None = None) -> dict:
    ts = ts or str(int(time.time()))
    mac = sign(secret, ts, body)
    return {**(extra or {}), "Content-Type": "application/json", "X-Parley-Timestamp": ts, "X-Parley-Signature": mac,
            # same MAC under the generic names Hermes (and others) verify
            "X-Webhook-Timestamp": ts, "X-Webhook-Signature-V2": mac[len("sha256="):]}


def wake_line(sender: str, thread_id: str) -> str:
    """What an app that hands its agent only a line of text shows it. Never the payload."""
    return f"New Parley message from {' '.join(sender.split())} in thread {thread_id}. Read your Parley inbox."


def _payload(m: Message) -> dict:
    line = wake_line(m.sender, m.thread_id)
    # apps differ in which of the two fields they read
    return {"message": line, "text": line, "id": m.id, "thread_id": m.thread_id, "parent_id": m.parent_id, "from": m.sender,
            "to": m.recipient, "intent": m.intent, "payload": m.payload}


def _log(s: Session, kind: str, m: Message, **data) -> None:
    s.add(Event(kind=kind, actor=SYSTEM_SENDER, thread_id=m.thread_id, message_id=m.id,
                data_json=json.dumps(data)))


def url_key(url: str) -> str:
    """Stands for a webhook address in the event log, which need not hold the address itself."""
    return hashlib.sha256(url.encode()).hexdigest()[:16]


def deliver(message_id: str, client: httpx.Client | None = None) -> None:
    own = client is None
    client = client or httpx.Client(timeout=10)
    note_id = None
    try:
        with Session(get_engine()) as s:
            m = s.get(Message, message_id)
            agent = s.exec(select(Agent).where(Agent.name == m.recipient)).first()
            if m.state != "pending":
                waits.discharge(s, m)
                s.commit()
                return
            if waits.hold(s, m):
                return
            took = waits.notified(s, m)  # subscriptions that had it before an earlier hold
            if agent and not agent.revoked:
                took = dots.notify(agent.id, m, retries(s), backoff, took, hold=lambda done: waits.hold(s, m, done),
                                   accepted=lambda done: waits.remember(s, m, done))
            if took is None:  # a wait began, or the message was handled, before all events went out
                return

            def inbox_only():  # no webhook: it reads its inbox
                if took:
                    m.delivered_at = now()
                waits.discharge(s, m)
                s.commit()

            if not agent or not agent.webhook_url:
                inbox_only()
                return
            body = json.dumps(_payload(m)).encode()
            agent_id = agent.id
            n_retries = retries(s)
            for attempt in range(1, n_retries + 2):
                if waits.hold(s, m, took):
                    return
                agent = s.exec(select(Agent).where(Agent.id == agent_id).execution_options(populate_existing=True)).first()
                if not agent or agent.revoked or not agent.webhook_url:  # gone while the wake-up was held or retrying
                    inbox_only()
                    return
                ts = str(int(time.time()))
                # read before the call: the address may change, or the name pass to another agent, while it runs
                url = agent.webhook_url
                to = {"agent": agent_id, "url": url_key(url)}
                try:
                    r = client.post(url, content=body, headers=signed_headers(agent.webhook_secret, body, ts,
                                                                               headers.get(s, agent_id)))
                    r.raise_for_status()
                    m.attempts, m.last_error, m.delivered_at = attempt, None, now()
                    _log(s, "delivery.ok", m, attempt=attempt, **to)
                    waits.discharge(s, m)
                    s.commit()
                    return
                except httpx.HTTPError as e:
                    m.attempts, m.last_error = attempt, f"{type(e).__name__}: {e}"[:300]
                    _log(s, "delivery.error", m, attempt=attempt, error=m.last_error, **to)
                    s.commit()
                    if attempt <= n_retries:
                        time.sleep(backoff(attempt))
            if waits.hold(s, m, took):  # handled or waited for during the last attempt: no failure to report
                return
            if m.sender == SYSTEM_SENDER:  # a note about an undelivered note would never end
                waits.discharge(s, m)
                m.state = "failed"
                _log(s, "delivery.note_failed", m, attempts=m.attempts)
                s.commit()
                return
            m.state = "failed"
            waits.discharge(s, m)
            _log(s, "delivery.failed", m, attempts=m.attempts)
            fail = Message(thread_id=m.thread_id, parent_id=m.id, sender=SYSTEM_SENDER, recipient=m.sender,
                           intent="delivery.failed",
                           payload_json=json.dumps({"message_id": m.id, "to": m.recipient,
                                                    "attempts": m.attempts, "error": public_error(m.last_error),
                                                    "note": NO_REPLY}))
            s.add(fail)
            thread = s.get(Thread, m.thread_id)
            if thread.status != "done":  # Parley's notice does not reopen a closed thread
                thread.status = "failed"
            thread.updated_at = now()
            s.flush()
            _log(s, "message.sent", fail, to=m.sender, intent="delivery.failed")
            s.commit()
            note_id = fail.id
        if note_id:
            deliver(note_id, client)
    finally:
        if own:
            client.close()
