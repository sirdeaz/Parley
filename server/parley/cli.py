import argparse
import secrets
import shlex
import subprocess

from sqlmodel import Session, select

from . import auth
from .auth_models import User

from .agents import create_agent, hash_token
from .models import Agent
from .db import get_engine


HERMES_PROMPT = (
    "Parley message {id} from {from} in thread {thread_id} (intent: {intent}). Payload: {payload}. "
    "Use your parley tools: call ack_message, do the work, then reply with send_message "
    "(to {from}, thread_id {thread_id}, parent_id {id}). read_inbox shows anything you missed.")


def hermes_plan(name, route, hermes_url, parley_url, token, secret):
    """The commands that wire Hermes to Parley, plus the wake URL Parley must post to."""
    wake_url = f"{hermes_url.rstrip('/')}/webhooks/{route}"
    return wake_url, [
        ["hermes", "webhook", "subscribe", route, "--secret", secret, "--signature", "generic",
         "--prompt", HERMES_PROMPT, "--description", "Parley wake-up"],
        ["hermes", "mcp", "add", "parley", "--env", f"PARLEY_URL={parley_url}", f"PARLEY_TOKEN={token}",
         "--", "parley-mcp"],
    ]


def connect_hermes(a):
    with Session(get_engine()) as s:
        agent = s.exec(select(Agent).where(Agent.name == a.name)).first()
        wake_url = f"{a.hermes_url.rstrip('/')}/webhooks/{a.route}"
        if agent:  # re-run: rotate the token, keep the secret, point at the (maybe new) URL
            token = "pty_" + secrets.token_urlsafe(32)
            agent.token_hash, agent.webhook_url, agent.revoked = hash_token(token), wake_url, False
            s.add(agent)
            s.commit()
        else:
            agent, token = create_agent(s, a.name, wake_url)
        wake_url, cmds = hermes_plan(a.name, a.route, a.hermes_url, a.parley_url, token, agent.webhook_secret)
    print(f"Agent '{a.name}' registered; Parley will POST wake-ups to {wake_url}\n")
    print("Hermes needs (once): WEBHOOK_ENABLED=true in ~/.hermes/.env, then restart its gateway.")
    print("Then these two commands (run here on the Hermes host, or pass --apply to run them now):\n")
    for c in cmds:
        print("  " + shlex.join(c))
    if a.apply:
        for c in cmds:
            subprocess.run(c, check=True)


def main(argv=None):
    p = argparse.ArgumentParser(prog="parley")
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("create-agent", help="Register an agent and print its token (shown once)")
    c.add_argument("name")
    c.add_argument("--webhook-url")
    r = sub.add_parser("reset-password", help="Print a one-time reset link token and end the user's sessions")
    r.add_argument("email")
    h = sub.add_parser("connect-hermes", help="Register a Hermes agent and print/run the Hermes setup commands")
    h.add_argument("--parley-url", required=True, help="Parley address as Hermes reaches it (https://...)")
    h.add_argument("--hermes-url", default="http://127.0.0.1:8644",
                   help="Hermes webhook address as Parley reaches it (default: same machine)")
    h.add_argument("--name", default="hermes")
    h.add_argument("--route", default="parley")
    h.add_argument("--apply", action="store_true", help="run the hermes commands (edits Hermes config)")
    sub.add_parser("purge", help="Run the retention job now")
    a = p.parse_args(argv)
    if a.cmd == "connect-hermes":
        connect_hermes(a)
    elif a.cmd == "create-agent":
        with Session(get_engine()) as s:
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
