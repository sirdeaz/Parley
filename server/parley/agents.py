import hashlib
import secrets
import time

from fastapi import Depends, Header, HTTPException
from sqlalchemy.dialects.sqlite import insert
from sqlmodel import Session, select

from .db import get_engine, get_session
from .models import Agent, LastSeen


def mark_seen(agent_id: str) -> None:
    # one statement: an agent's first two calls can arrive together
    row = insert(LastSeen).values(agent_id=agent_id, at=time.time())
    with Session(get_engine()) as s:
        s.exec(row.on_conflict_do_update(index_elements=["agent_id"], set_={"at": row.excluded.at}))
        s.commit()


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def create_agent(session: Session, name: str, webhook_url: str | None = None) -> tuple[Agent, str]:
    """Returns the agent and its plaintext token (shown once; only the hash is stored)."""
    token = "pty_" + secrets.token_urlsafe(32)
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
