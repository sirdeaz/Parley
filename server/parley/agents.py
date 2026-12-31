import hashlib
import logging
import secrets
import time

from fastapi import Depends, Header, HTTPException
from sqlalchemy import exists, literal, or_
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.exc import SQLAlchemyError
from sqlmodel import Session, delete, select

from .db import get_engine, get_session
from .models import Agent, EventSubscription, FirstContact, LastSeen, Message, WakeHeaders
from .visibility import SYSTEM


log = logging.getLogger("parley")


def mark_seen(agent_id: str, token_hash: str) -> None:
    """Never fails the agent's call: a locked database costs only the timestamp."""
    try:
        with Session(get_engine()) as s:
            last = s.get(LastSeen, agent_id)
            if last and time.time() - last.at < 30:  # seconds; reading spares SQLite's one write lock
                return
            # a call let in just before its key was replaced must not speak for the new key
            current = select(Agent.id, literal(time.time())).where(Agent.id == agent_id, Agent.token_hash == token_hash)
            # one statement: an agent's first two calls can arrive together
            row = insert(LastSeen).from_select(["agent_id", "at"], current)
            s.exec(row.on_conflict_do_update(index_elements=["agent_id"], set_={"at": row.excluded.at}))
            # same transaction: a recent LastSeen, which returns early above, then implies this row
            s.exec(insert(FirstContact).from_select(["agent_id", "at"], current).on_conflict_do_nothing())
            s.commit()
    except SQLAlchemyError:
        log.warning("Could not record when agent %s was seen", agent_id, exc_info=True)


def backfill_first_contact(s: Session) -> None:
    """For agents from before `FirstContact`: those seen, or with a message they sent or acknowledged.
    A message older than the agent belongs to a deleted namesake, so it proves nothing."""
    used_key = or_(
        exists().where(LastSeen.agent_id == Agent.id),
        exists().where(Message.sender == Agent.name, Message.created_at >= Agent.created_at),
        # `acked_at` is set only by the recipient itself
        exists().where(Message.recipient == Agent.name, Message.acked_at >= Agent.created_at))
    rows = select(Agent.id, literal(time.time())).where(used_key)
    s.exec(insert(FirstContact).from_select(["agent_id", "at"], rows).on_conflict_do_nothing())
    s.commit()


def delete_agent(s: Session, agent: Agent) -> None:
    """Removes the agent with its key, signing secret and approval rules. Messages stay, addressed by
    name, so a new agent of that name reads them. The caller commits."""
    for table in (LastSeen, FirstContact, WakeHeaders):
        s.exec(delete(table).where(table.agent_id == agent.id))
    s.exec(delete(EventSubscription).where(EventSubscription.agent_id == agent.id))
    s.delete(agent)


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def new_token() -> str:
    return "pty_" + secrets.token_urlsafe(32)


def replace_token(session: Session, agent: Agent) -> str:
    """The old token stops working once the caller commits; a revoked agent is let back in."""
    token = new_token()
    agent.token_hash, agent.revoked = hash_token(token), False
    if seen := session.get(LastSeen, agent.id):  # "Seen" spoke for the old token
        session.delete(seen)
    return token


class ReservedName(ValueError):
    pass


def create_agent(session: Session, name: str, webhook_url: str | None = None) -> tuple[Agent, str]:
    """Returns the agent and its plaintext token (shown once; only the hash is stored)."""
    # The broker's notices carry this sender, so an agent of that name could read what they say to others.
    if name == SYSTEM:
        raise ReservedName(f"The name '{SYSTEM}' is reserved for Parley's own notices. Choose another name.")
    token = new_token()
    agent = Agent(name=name, token_hash=hash_token(token), webhook_url=webhook_url)
    session.add(agent)
    session.commit()
    session.refresh(agent)
    return agent, token


def current_agent(
    authorization: str = Header(default=""), session: Session = Depends(get_session)
) -> Agent:
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise HTTPException(401, "Missing agent token")
    agent = session.exec(select(Agent).where(Agent.token_hash == hash_token(token))).first()
    if not agent or agent.revoked:
        raise HTTPException(401, "Invalid agent token")
    mark_seen(agent.id, agent.token_hash)
    return agent
