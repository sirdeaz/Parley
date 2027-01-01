import json
import uuid
from datetime import datetime, timezone
from typing import Optional

from sqlmodel import Field, SQLModel


def now() -> datetime:
    return datetime.now(timezone.utc)


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


THREAD_STATUSES = ("open", "waiting_approval", "in_progress", "done", "failed")


class Agent(SQLModel, table=True):
    id: str = Field(default_factory=lambda: new_id("agt"), primary_key=True)
    name: str = Field(unique=True, index=True)
    token_hash: str = Field(index=True)
    webhook_url: Optional[str] = None
    webhook_secret: str = Field(default_factory=lambda: "whsec_" + uuid.uuid4().hex + uuid.uuid4().hex)
    approval_mode: str = "strict"  # strict | ask_types | auto (baseline for requests TO this agent)
    approval_rules_json: str = "{}"  # {request type: "ask" | "auto"}
    revoked: bool = False
    created_at: datetime = Field(default_factory=now)

    @property
    def approval_rules(self) -> dict:
        return json.loads(self.approval_rules_json)


class LastSeen(SQLModel, table=True):
    """When an agent's token was last used. Its own table: create_all adds tables, never columns."""

    agent_id: str = Field(primary_key=True, foreign_key="agent.id")
    at: float  # unix seconds


class FirstContact(SQLModel, table=True):
    """An agent's first call to Parley: from then on it is set up. Unlike `LastSeen` it outlives a token
    replacement, which changes the key and not the setup."""

    agent_id: str = Field(primary_key=True, foreign_key="agent.id")
    at: float  # unix seconds


class WakeHeaders(SQLModel, table=True):
    """What the owner has Parley send with each wake-up to this agent, such as a key its app asks for.
    Secret like `webhook_secret`. Its own table: create_all adds tables, never columns."""

    agent_id: str = Field(primary_key=True, foreign_key="agent.id")
    headers_json: str = "{}"


class Thread(SQLModel, table=True):
    id: str = Field(default_factory=lambda: new_id("thr"), primary_key=True)
    status: str = "open"
    created_at: datetime = Field(default_factory=now)
    updated_at: datetime = Field(default_factory=now)


class Message(SQLModel, table=True):
    id: str = Field(default_factory=lambda: new_id("msg"), primary_key=True)
    thread_id: str = Field(foreign_key="thread.id", index=True)
    parent_id: Optional[str] = Field(default=None, foreign_key="message.id")
    sender: str = Field(index=True)
    recipient: str = Field(index=True)
    intent: str
    payload_json: str = "{}"
    state: str = "pending"  # waiting_approval | pending | acknowledged | failed | rejected
    attempts: int = 0
    last_error: Optional[str] = None
    delivered_at: Optional[datetime] = None
    # Approval: "auto" (no human needed), "waiting", "approved", "rejected"
    approval: str = "auto"
    approval_rule: Optional[str] = None  # which rule decided: shown to the human
    decided_by: Optional[str] = None  # user email
    decided_at: Optional[datetime] = None
    created_at: datetime = Field(default_factory=now)
    acked_at: Optional[datetime] = None

    @property
    def payload(self):
        return json.loads(self.payload_json)


class Event(SQLModel, table=True):
    """Append-only log. Never updated or deleted outside the retention job."""

    id: Optional[int] = Field(default=None, primary_key=True)
    at: datetime = Field(default_factory=now, index=True)
    kind: str = Field(index=True)  # message.sent, message.acked, ...
    thread_id: Optional[str] = Field(default=None, index=True)
    message_id: Optional[str] = None
    actor: Optional[str] = None
    data_json: str = "{}"


class Attachment(SQLModel, table=True):
    """File stored next to the database; the row points to it."""

    id: str = Field(default_factory=lambda: new_id("att"), primary_key=True)
    uploader: str = Field(index=True)  # agent name
    message_id: Optional[str] = Field(default=None, foreign_key="message.id", index=True)
    filename: str
    content_type: str = "application/octet-stream"
    size: int = 0
    created_at: datetime = Field(default_factory=now, index=True)


class Setting(SQLModel, table=True):
    key: str = Field(primary_key=True)
    value: str


class HeldWake(SQLModel, table=True):
    """A wake-up not sent because its recipient is waiting on the thread (see waits)."""

    message_id: str = Field(primary_key=True)
    until: float = 0  # unix seconds; set once a wait returned the message, for its acknowledgement
    notified: str = "[]"  # JSON ids of event subscriptions that took it before the rest was held


class EventSubscription(SQLModel, table=True):
    id: str = Field(primary_key=True)
    agent_id: str = Field(index=True)
    token_hash: str
    url: str
    secret: str
    expires: float
    verified: float
    previous: str | None = None
    rotated: float = 0
