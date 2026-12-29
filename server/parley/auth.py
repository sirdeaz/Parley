import hashlib
import logging
import os
import secrets
from datetime import timedelta

from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
from fastapi import Depends, Header, HTTPException, Request, Response
from sqlmodel import Session, func, select

from .auth_models import AuthEvent, OneTimeToken, SetupCode, User, UserSession, utcnow
from .db import get_session
from .models import new_id

log = logging.getLogger("parley")
ph = PasswordHasher()
COOKIE = "parley_session"
MIN_PASSWORD = 12
MISS_LIMIT = 5
REMEMBER = timedelta(days=30)  # the sign-in screen's help text names this number
REMEMBERED = "rem"  # session id prefix: marks no idle limit without a new column


def sliding_window() -> timedelta:
    return timedelta(hours=float(os.environ.get("PARLEY_SESSION_HOURS", "12")))


def absolute_cap() -> timedelta:
    return timedelta(days=float(os.environ.get("PARLEY_SESSION_MAX_DAYS", "30")))


def insecure_http() -> bool:
    return os.environ.get("PARLEY_INSECURE_HTTP") == "1"


def sha(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def check_password_policy(pw: str) -> None:
    if len(pw) < MIN_PASSWORD:
        raise HTTPException(422, f"Password must be at least {MIN_PASSWORD} characters")


def normalize(email: str) -> str:
    return email.strip().lower()


# ---- startup ---------------------------------------------------------------

def check_transport() -> None:
    base = os.environ.get("PARLEY_BASE_URL", "")
    if base.startswith("https://"):
        return
    if not insecure_http():
        raise SystemExit("Parley needs HTTPS: set PARLEY_BASE_URL=https://... "
                         "(or PARLEY_INSECURE_HTTP=1 to run over plain HTTP, not for production).")
    log.warning("!!! PARLEY_INSECURE_HTTP=1: sessions travel over plain HTTP. Do not use in production.")


def ensure_setup_code(s: Session) -> str | None:
    """With no users, (re)create a one-time setup code and log it."""
    if s.exec(select(func.count()).select_from(User)).one() > 0:
        return None
    code = secrets.token_urlsafe(9)
    row = s.get(SetupCode, 1)
    if row:
        row.code_hash = sha(code)
    else:
        s.add(SetupCode(code_hash=sha(code)))
    s.commit()
    log.warning("PARLEY SETUP CODE (one time): %s", code)
    return code


# ---- rate limiting ---------------------------------------------------------

def lockout_remaining(s: Session, email: str, ip: str) -> int:
    """Seconds left on a lockout. 5 misses within 24h lock for 5 min, doubling every further 5."""
    since = utcnow() - timedelta(hours=24)
    remaining = 0
    for col, val in ((AuthEvent.email, email), (AuthEvent.ip, ip)):
        rows = s.exec(select(AuthEvent.at).where(AuthEvent.kind == "login.fail", col == val,
                                                 AuthEvent.at > since).order_by(AuthEvent.at)).all()
        if len(rows) >= MISS_LIMIT:
            lock = timedelta(minutes=5 * 2 ** ((len(rows) - MISS_LIMIT) // MISS_LIMIT))
            left = (rows[-1] + min(lock, timedelta(hours=24)) - utcnow()).total_seconds()
            remaining = max(remaining, int(left))
    return max(remaining, 0)


def record(s: Session, kind: str, email: str | None, ip: str | None) -> None:
    s.add(AuthEvent(kind=kind, email=email, ip=ip))
    s.commit()


# ---- sessions --------------------------------------------------------------

def start_session(s: Session, user: User, response: Response, remember: bool = False) -> None:
    token = secrets.token_urlsafe(32)
    t = utcnow()
    life = REMEMBER if remember else absolute_cap()
    row = UserSession(user_id=user.id, token_hash=sha(token), expires_at=t + (life if remember else sliding_window()),
                      absolute_expires_at=t + life)
    if remember:
        row.id = new_id(REMEMBERED)
    s.add(row)
    s.commit()
    response.set_cookie(COOKIE, token, httponly=True, secure=not insecure_http(), samesite="lax",
                        max_age=int(life.total_seconds()), path="/")


def end_sessions(s: Session, user_id: str, except_id: str | None = None) -> int:
    ended = 0
    for row in s.exec(select(UserSession).where(UserSession.user_id == user_id)).all():
        if row.id != except_id:
            s.delete(row)
            ended += 1
    s.commit()
    return ended


def csrf(x_parley_csrf: str = Header(default="")) -> None:
    """State-changing dashboard calls must carry a custom header (SameSite does the rest)."""
    if x_parley_csrf != "1":
        raise HTTPException(403, "Missing CSRF header")


def current_session(request: Request, s: Session = Depends(get_session)) -> UserSession:
    token = request.cookies.get(COOKIE)
    row = s.exec(select(UserSession).where(UserSession.token_hash == sha(token))).first() if token else None
    t = utcnow()
    if not row or row.expires_at < t or row.absolute_expires_at < t:
        if row:
            s.delete(row)
            s.commit()
        raise HTTPException(401, "Not signed in")
    if not row.id.startswith(f"{REMEMBERED}_"):
        row.expires_at = min(t + sliding_window(), row.absolute_expires_at)
    s.commit()
    return row


def current_user(sess: UserSession = Depends(current_session), s: Session = Depends(get_session)) -> User:
    return s.get(User, sess.user_id)


def owner_only(user: User = Depends(current_user)) -> User:
    if not user.is_owner:
        raise HTTPException(403, "Owner only")
    return user


def issue_link_token(s: Session, user: User, hours: int = 24) -> str:
    token = secrets.token_urlsafe(32)
    s.add(OneTimeToken(user_id=user.id, token_hash=sha(token), expires_at=utcnow() + timedelta(hours=hours)))
    s.commit()
    return token


def verify(user: User, pw: str) -> bool:
    if not user.password_hash:
        return False
    try:
        return ph.verify(user.password_hash, pw)
    except VerifyMismatchError:
        return False
