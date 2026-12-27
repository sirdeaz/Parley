import hashlib
import logging
import secrets
import time

from fastapi import Depends, Header, HTTPException
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.exc import SQLAlchemyError
from sqlmodel import Session, select

from .db import get_engine, get_session
from .models import Agent, LastSeen
from .visibility import SYSTEM


log = logging.getLogger("parley")


def mark_seen(agent_id: str) -> None:
    """Never fails the agent's call: a locked database costs only the timestamp."""
    try:
        with Session(get_engine()) as s:
            last = s.get(LastSeen, agent_id)
            if last and time.time() - last.at < 30:  # seconds; reading spares SQLite's one write lock
                return
            # one statement: an agent's first two calls can arrive together
            row = insert(LastSeen).values(agent_id=agent_id, at=time.time())
            s.exec(row.on_conflict_do_update(index_elements=["agent_id"], set_={"at": row.excluded.at}))
            s.commit()
    except SQLAlchemyError:
        log.warning("Could not record when agent %s was seen", agent_id, exc_info=True)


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
    mark_seen(agent.id)
    return agent
