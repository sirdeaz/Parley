import hashlib
import secrets
import time

from fastapi import Depends, Header, HTTPException
from sqlmodel import Session, select

from .db import get_session
from .models import Agent


SEEN: dict[str, float] = {}  # agent name -> last time its token was used (since the broker started)


def mark_seen(name: str) -> None:
    SEEN[name] = time.time()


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
    mark_seen(agent.name)
    return agent
