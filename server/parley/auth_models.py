from datetime import datetime, timezone
from typing import Optional

from pydantic import NaiveDatetime
from sqlmodel import Field, SQLModel

from .models import new_id


def utcnow() -> datetime:
    """Naive UTC (SQLite drops tzinfo on read, so keep everything naive)."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


class User(SQLModel, table=True):
    id: str = Field(default_factory=lambda: new_id("usr"), primary_key=True)
    email: str = Field(unique=True, index=True)
    password_hash: Optional[str] = None  # None until the invite link is redeemed
    is_owner: bool = False
    created_at: NaiveDatetime = Field(default_factory=utcnow)


class UserSession(SQLModel, table=True):
    id: str = Field(default_factory=lambda: new_id("ses"), primary_key=True)
    user_id: str = Field(foreign_key="user.id", index=True)
    token_hash: str = Field(unique=True, index=True)
    created_at: NaiveDatetime = Field(default_factory=utcnow)
    expires_at: NaiveDatetime  # idle limit, slides with use; a remembered session's never moves
    absolute_expires_at: NaiveDatetime


class OneTimeToken(SQLModel, table=True):
    """Invite and password-reset links. Only the hash is stored."""

    id: str = Field(default_factory=lambda: new_id("ott"), primary_key=True)
    user_id: str = Field(foreign_key="user.id", index=True)
    token_hash: str = Field(unique=True, index=True)
    expires_at: NaiveDatetime
    used: bool = False


class SetupCode(SQLModel, table=True):
    id: int = Field(default=1, primary_key=True)
    code_hash: str


class AuthEvent(SQLModel, table=True):
    """Short-lived; follows the retention policy."""

    id: Optional[int] = Field(default=None, primary_key=True)
    at: NaiveDatetime = Field(default_factory=utcnow, index=True)
    kind: str  # login.fail, login.ok, ...
    email: Optional[str] = Field(default=None, index=True)
    ip: Optional[str] = Field(default=None, index=True)
