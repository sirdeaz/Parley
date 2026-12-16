from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel
from sqlmodel import Session, func, select

from . import auth
from .auth_models import AuthEvent, OneTimeToken, SetupCode, User, UserSession, utcnow
from .db import get_session

router = APIRouter(prefix="/api/ui", tags=["dashboard"])
write = [Depends(auth.csrf)]
GENERIC = "Wrong email or password"
DUMMY = auth.ph.hash("parley-dummy-password")


def user_out(u: User) -> dict:
    return {"id": u.id, "email": u.email, "is_owner": u.is_owner}


def ip_of(request: Request) -> str:
    return request.client.host if request.client else "?"


@router.get("/auth/state")
def state(s: Session = Depends(get_session)):
    users = s.exec(select(func.count()).select_from(User)).one()
    return {"setup_required": users == 0, "insecure_http": auth.insecure_http()}


class SetupIn(BaseModel):
    code: str
    email: str
    password: str


@router.post("/auth/setup", status_code=201, dependencies=write)
def setup(body: SetupIn, response: Response, request: Request, s: Session = Depends(get_session)):
    if s.exec(select(func.count()).select_from(User)).one() > 0:
        raise HTTPException(404, "Not found")
    row = s.get(SetupCode, 1)
    if not row or row.code_hash != auth.sha(body.code.strip()):
        auth.record(s, "setup.fail", None, ip_of(request))
        raise HTTPException(403, "Wrong setup code")
    auth.check_password_policy(body.password)
    user = User(email=auth.normalize(body.email), password_hash=auth.ph.hash(body.password), is_owner=True)
    s.add(user)
    s.delete(row)
    s.commit()
    auth.start_session(s, user, response)
    return user_out(user)


class LoginIn(BaseModel):
    email: str
    password: str


@router.post("/auth/login", dependencies=write)
def login(body: LoginIn, response: Response, request: Request, s: Session = Depends(get_session)):
    email, ip = auth.normalize(body.email), ip_of(request)
    left = auth.lockout_remaining(s, email, ip)
    if left > 0:
        raise HTTPException(429, "Too many attempts. Try again later.", headers={"Retry-After": str(left)})
    user = s.exec(select(User).where(User.email == email)).first()
    if user and user.password_hash:
        ok = auth.verify(user, body.password)
    else:
        auth.verify(User(email="", password_hash=DUMMY), body.password)  # equalize timing
        ok = False
    if not ok:
        auth.record(s, "login.fail", email, ip)
        raise HTTPException(401, GENERIC)
    auth.record(s, "login.ok", email, ip)
    auth.start_session(s, user, response)
    return user_out(user)


@router.post("/auth/logout", dependencies=write)
def logout(response: Response, sess: UserSession = Depends(auth.current_session), s: Session = Depends(get_session)):
    s.delete(sess)
    s.commit()
    response.delete_cookie(auth.COOKIE, path="/")
    return {"ok": True}


@router.get("/auth/me")
def me(user: User = Depends(auth.current_user)):
    return user_out(user)


class PasswordIn(BaseModel):
    current: str
    new: str


@router.post("/auth/password", dependencies=write)
def change_password(body: PasswordIn, sess: UserSession = Depends(auth.current_session),
                    user: User = Depends(auth.current_user), s: Session = Depends(get_session)):
    if not auth.verify(user, body.current):
        raise HTTPException(403, "Current password is wrong")
    auth.check_password_policy(body.new)
    user.password_hash = auth.ph.hash(body.new)
    s.commit()
    auth.end_sessions(s, user.id, except_id=sess.id)
    return {"ok": True}


class RedeemIn(BaseModel):
    token: str
    password: str


@router.post("/auth/redeem", dependencies=write)
def redeem(body: RedeemIn, response: Response, s: Session = Depends(get_session)):
    """Invite or reset link: set a password, sign in."""
    row = s.exec(select(OneTimeToken).where(OneTimeToken.token_hash == auth.sha(body.token))).first()
    if not row or row.used or row.expires_at < utcnow():
        raise HTTPException(400, "This link is invalid or has expired")
    auth.check_password_policy(body.password)
    user = s.get(User, row.user_id)
    user.password_hash = auth.ph.hash(body.password)
    row.used = True
    s.commit()
    auth.end_sessions(s, user.id)
    auth.start_session(s, user, response)
    return user_out(user)


@router.get("/users")
def users(_: User = Depends(auth.current_user), s: Session = Depends(get_session)):
    return [user_out(u) for u in s.exec(select(User).order_by(User.created_at)).all()]


class NewUserIn(BaseModel):
    email: str


@router.post("/users", status_code=201, dependencies=write)
def add_user(body: NewUserIn, _: User = Depends(auth.owner_only), s: Session = Depends(get_session)):
    email = auth.normalize(body.email)
    if "@" not in email or s.exec(select(User).where(User.email == email)).first():
        raise HTTPException(422, "Invalid or already used email")
    user = User(email=email)
    s.add(user)
    s.commit()
    return {**user_out(user), "invite_token": auth.issue_link_token(s, user)}
