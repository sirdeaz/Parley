import argparse

from sqlmodel import Session, select

from . import auth
from .auth_models import User

from .agents import ReservedName, create_agent
from .models import Agent
from .db import get_engine


def main(argv=None):
    p = argparse.ArgumentParser(prog="parley")
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("create-agent", help="Register an agent and print its token (shown once)")
    c.add_argument("name")
    c.add_argument("--webhook-url")
    r = sub.add_parser("reset-password", help="Print a one-time reset link token and end the user's sessions")
    r.add_argument("email")
    sub.add_parser("purge", help="Run the retention job now")
    a = p.parse_args(argv)
    try:
        run(a)
    except ReservedName as e:
        raise SystemExit(str(e))


def run(a):
    if a.cmd == "create-agent":
        with Session(get_engine()) as s:
            if s.exec(select(Agent).where(Agent.name == a.name)).first():
                raise SystemExit(f"An agent named '{a.name}' already exists. For a new token, replace its access key in the "
                                 "dashboard (under Agents).")
            agent, token = create_agent(s, a.name, a.webhook_url)
        print(f"agent: {agent.name}\ntoken: {token}\nwebhook secret: {agent.webhook_secret}")
    elif a.cmd == "purge":
        from . import retention
        with Session(get_engine()) as s:
            print(retention.purge(s))
    elif a.cmd == "reset-password":
        with Session(get_engine()) as s:
            user = s.exec(select(User).where(User.email == auth.normalize(a.email))).first()
            if not user:
                raise SystemExit("No such user")
            auth.end_sessions(s, user.id)
            token = auth.issue_link_token(s, user, hours=1)
        print(f"One-time reset link (valid 1 hour): <your-parley-url>/reset?token={token}")


if __name__ == "__main__":
    main()
