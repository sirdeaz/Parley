import logging
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from parley import auth, db
from parley.auth_models import User, UserSession, utcnow
from parley import cli

H = {"X-Parley-CSRF": "1"}
PW = "correct horse battery"


@pytest.fixture()
def env(tmp_path, monkeypatch, caplog):
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{tmp_path}/t.db")
    monkeypatch.setenv("PARLEY_INSECURE_HTTP", "1")
    db.reset_engine()
    from parley.main import app
    caplog.set_level(logging.WARNING, logger="parley")
    with TestClient(app) as c:
        code = next(r.message.split(": ")[1] for r in caplog.records if "SETUP CODE" in r.message)
        yield c, code


def setup_owner(c, code):
    r = c.post("/api/ui/auth/setup", headers=H, json={"code": code, "email": "Fred@Example.com", "password": PW})
    assert r.status_code == 201, r.text
    return r


def test_https_enforced(monkeypatch):
    monkeypatch.delenv("PARLEY_INSECURE_HTTP", raising=False)
    monkeypatch.delenv("PARLEY_BASE_URL", raising=False)
    with pytest.raises(SystemExit):
        auth.check_transport()
    monkeypatch.setenv("PARLEY_BASE_URL", "https://parley.example")
    auth.check_transport()


def test_setup_flow(env):
    c, code = env
    assert c.get("/api/ui/auth/state").json()["setup_required"] is True
    assert c.post("/api/ui/auth/setup", json={"code": code, "email": "a@b.c", "password": PW}).status_code == 403  # no CSRF
    assert c.post("/api/ui/auth/setup", headers=H, json={"code": "bad", "email": "a@b.c", "password": PW}).status_code == 403
    assert c.post("/api/ui/auth/setup", headers=H, json={"code": code, "email": "a@b.c", "password": "short"}).status_code == 422
    r = setup_owner(c, code)
    assert r.json()["email"] == "fred@example.com" and r.json()["is_owner"]
    assert "httponly" in r.headers["set-cookie"].lower()
    assert c.get("/api/ui/auth/me").json()["email"] == "fred@example.com"
    assert c.get("/api/ui/auth/state").json()["setup_required"] is False
    assert c.post("/api/ui/auth/setup", headers=H, json={"code": code, "email": "x@y.z", "password": PW}).status_code == 404


def test_login_logout_and_generic_errors(env):
    c, code = env
    setup_owner(c, code)
    c.post("/api/ui/auth/logout", headers=H)
    assert c.get("/api/ui/auth/me").status_code == 401
    a = c.post("/api/ui/auth/login", headers=H, json={"email": "fred@example.com", "password": "wrong-password-1"})
    b = c.post("/api/ui/auth/login", headers=H, json={"email": "nobody@example.com", "password": "wrong-password-1"})
    assert (a.status_code, a.json()) == (b.status_code, b.json()) == (401, {"detail": auth_msg()})
    assert c.post("/api/ui/auth/login", headers=H, json={"email": "fred@example.com", "password": PW}).status_code == 200


def auth_msg():
    return "Wrong email or password"


def test_lockout(env):
    c, code = env
    setup_owner(c, code)
    c.post("/api/ui/auth/logout", headers=H)
    bad = {"email": "fred@example.com", "password": "nope-nope-nope"}
    for _ in range(4):
        assert c.post("/api/ui/auth/login", headers=H, json=bad).status_code == 401
    assert c.post("/api/ui/auth/login", headers=H, json=bad).status_code == 429  # the fifth miss locks
    r = c.post("/api/ui/auth/login", headers=H, json={"email": "fred@example.com", "password": PW})
    assert r.status_code == 429 and int(r.headers["retry-after"]) > 0


def test_agent_token_not_valid_on_dashboard(env):
    c, code = env
    assert c.get("/api/ui/users", headers={"Authorization": "Bearer pty_x"}).status_code == 401


def test_session_expiry_and_sliding(env):
    c, code = env
    setup_owner(c, code)
    with Session(db.get_engine()) as s:
        row = s.exec(select(UserSession)).one()
        before = row.expires_at
        row.expires_at = utcnow() - auth.timedelta(seconds=1)
        s.commit()
    assert c.get("/api/ui/auth/me").status_code == 401
    c.post("/api/ui/auth/login", headers=H, json={"email": "fred@example.com", "password": PW})
    assert c.get("/api/ui/auth/me").status_code == 200


def test_users_invite_and_password_change(env):
    c, code = env
    setup_owner(c, code)
    r = c.post("/api/ui/users", headers=H, json={"email": "Pat@example.com"})
    token = r.json()["invite_token"]
    with TestClient(c.app) as c2:
        assert c2.post("/api/ui/auth/redeem", headers=H, json={"token": token, "password": "another long pass"}).status_code == 200
        assert c2.post("/api/ui/auth/redeem", headers=H, json={"token": token, "password": "another long pass"}).status_code == 400
        assert c2.post("/api/ui/users", headers=H, json={"email": "z@z.zz"}).status_code == 403  # not owner
        assert c2.get("/api/ui/users").status_code == 200
    # owner has two devices; password change ends the other
    with TestClient(c.app) as other:
        other.post("/api/ui/auth/login", headers=H, json={"email": "fred@example.com", "password": PW, "remember": True})
        assert other.get("/api/ui/auth/me").status_code == 200
        r = c.post("/api/ui/auth/password", headers=H, json={"current": PW, "new": "brand new password!"})
        assert (r.status_code, r.json()["signed_out_elsewhere"]) == (200, 1)
        assert other.get("/api/ui/auth/me").status_code == 401
    assert c.get("/api/ui/auth/me").status_code == 200  # current stays


def test_cli_reset(env, capsys):
    c, code = env
    setup_owner(c, code)
    c.post("/api/ui/auth/login", headers=H, json={"email": "fred@example.com", "password": PW, "remember": True})
    cli.main(["reset-password", "fred@example.com"])
    out = capsys.readouterr().out
    token = out.split("token=")[1].strip()
    assert c.get("/api/ui/auth/me").status_code == 401  # sessions ended
    assert c.post("/api/ui/auth/redeem", headers=H, json={"token": token, "password": "reset password ok"}).status_code == 200


@pytest.fixture()
def lifetimes(monkeypatch):
    """The documented defaults, whatever the caller's shell says."""
    monkeypatch.setenv("PARLEY_SESSION_HOURS", "12")
    monkeypatch.setenv("PARLEY_SESSION_MAX_DAYS", "30")


# Intent (the sign-in's "Remember me on this device"): ticked lasts 30 days with no idle limit,
# unticked ends after 12 hours without use and 30 days at most.
@pytest.mark.parametrize("remember, idle, signed_in", [
    (True, timedelta(hours=13), True),
    (True, timedelta(days=29, hours=23), True),
    (True, timedelta(days=30, minutes=1), False),
    (False, timedelta(hours=11), True),
    (False, timedelta(hours=12, minutes=1), False),
])
def test_how_long_a_sign_in_lasts(env, lifetimes, remember, idle, signed_in):
    c, code = env
    setup_owner(c, code)
    r = c.post("/api/ui/auth/login", headers=H,
               json={"email": "fred@example.com", "password": PW, "remember": remember})
    assert "Max-Age=2592000" in r.headers["set-cookie"]
    # a first use must leave a remembered end where it is
    assert c.get("/api/ui/auth/me").status_code == 200
    age_sessions(idle)
    assert c.get("/api/ui/auth/me").status_code == (200 if signed_in else 401)


def test_remember_outlives_a_shorter_configured_cap_in_the_cookie_too(env, lifetimes, monkeypatch):
    c, code = env
    setup_owner(c, code)
    monkeypatch.setenv("PARLEY_SESSION_MAX_DAYS", "7")
    login = {"email": "fred@example.com", "password": PW}
    assert "Max-Age=604800" in c.post("/api/ui/auth/login", headers=H, json=login).headers["set-cookie"]
    r = c.post("/api/ui/auth/login", headers=H, json={**login, "remember": True})
    assert "Max-Age=2592000" in r.headers["set-cookie"]
    age_sessions(timedelta(days=8))
    assert c.get("/api/ui/auth/me").status_code == 200


# Intent: unticked behaves as before, so a shortened idle limit reaches a session already signed in on its next use.
def test_a_shortened_idle_limit_still_reaches_an_unticked_session(env, lifetimes, monkeypatch):
    c, code = env
    setup_owner(c, code)
    monkeypatch.setenv("PARLEY_SESSION_HOURS", "1")
    assert c.get("/api/ui/auth/me").status_code == 200
    age_sessions(timedelta(hours=2))
    assert c.get("/api/ui/auth/me").status_code == 401


def age_sessions(by):
    """Let time pass: move every stored session end back."""
    with Session(db.get_engine()) as s:
        for row in s.exec(select(UserSession)).all():
            row.expires_at -= by
            row.absolute_expires_at -= by
        s.commit()
