"""Approval mode: the broker gates whether and when a request arrives (spec 3.2)."""
import fnmatch
import json
import re
from datetime import datetime, timezone

from sqlmodel import Session

from .delivery import NO_REPLY
from .models import Agent, Event, Message, Thread, now
from .visibility import SYSTEM

MODES = ("strict", "ask_types", "auto")
RULES = ("ask", "auto")


HIGH_WORDS = {"deploy", "delete", "drop", "destroy", "prod", "production", "rm", "revoke", "wipe"}
MEDIUM_WORDS = {"restart", "config", "write", "update", "migrate", "rollback", "install", "reboot"}


def risk(request_type: str) -> str:
    """Heuristic label for the dashboard (high/medium/low) from the request type's words.
    The broker never interprets intent beyond this display hint."""
    words = set(re.split(r"[._\-\s/]+", request_type.lower()))
    return "high" if words & HIGH_WORDS else "medium" if words & MEDIUM_WORDS else "low"


def decide(recipient: Agent, request_type: str) -> tuple[bool, str]:
    """Returns (needs_human, rule) where rule is the sentence shown next to the decision."""
    rules = recipient.approval_rules
    # An exact type wins, then the most specific glob (`deploy.*`); the longest pattern is the most specific.
    pattern = request_type if request_type in rules else next(
        (p for p in sorted(rules, key=len, reverse=True) if "*" in p and fnmatch.fnmatchcase(request_type, p)), None)
    if pattern and rules[pattern] in RULES:
        return rules[pattern] == "ask", f"override {pattern}: {rules[pattern]}"
    if recipient.approval_mode == "strict":
        return True, "baseline strict"
    return False, f"baseline {recipient.approval_mode}"


def _log(s: Session, kind: str, m: Message, actor: str, **data) -> None:
    s.add(Event(kind=kind, actor=actor, thread_id=m.thread_id, message_id=m.id, data_json=json.dumps(data)))


def hold(s: Session, m: Message, thread: Thread, rule: str) -> None:
    m.state, m.approval, m.approval_rule = "waiting_approval", "waiting", rule
    thread.status = "waiting_approval"
    _log(s, "approval.requested", m, m.sender, rule=rule, intent=m.intent)


def approve(s: Session, m: Message, user_email: str) -> None:
    m.state, m.approval, m.decided_by, m.decided_at = "pending", "approved", user_email, now()
    thread = s.get(Thread, m.thread_id)
    thread.status, thread.updated_at = "in_progress", now()
    _log(s, "approval.approved", m, user_email)


def reject(s: Session, m: Message, user_email: str, reason: str | None) -> Message:
    m.state, m.approval, m.decided_by, m.decided_at = "rejected", "rejected", user_email, now()
    thread = s.get(Thread, m.thread_id)
    if thread.status != "done":  # Parley's notice does not reopen a closed thread
        thread.status = "open"
    thread.updated_at = now()
    _log(s, "approval.rejected", m, user_email, reason=reason)
    note = Message(thread_id=m.thread_id, parent_id=m.id, sender=SYSTEM, recipient=m.sender,
                   intent="approval.rejected", approval="auto", approval_rule="system",
                   payload_json=json.dumps({"message_id": m.id, "to": m.recipient, "intent": m.intent,
                                            "rejected_by": user_email, "reason": reason, "note": NO_REPLY}))
    s.add(note)
    s.flush()
    _log(s, "message.sent", note, SYSTEM, to=m.sender, intent="approval.rejected")
    return note
