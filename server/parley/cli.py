import argparse
import shlex
import subprocess

from sqlmodel import Session, select

from . import auth
from .auth_models import User

from .agents import ReservedName, create_agent, replace_token
from .models import Agent
from .db import get_engine


HERMES_PROMPT = (
    "Parley message {id} from {from} in thread {thread_id} (intent: {intent}). Payload: {payload}. "
    "Use your parley tools: call ack_message, do the work, then reply with send_message "
    "(to {from}, thread_id {thread_id}, parent_id {id}). read_inbox shows anything you missed. "
    "Once a thread you started has given you what you asked for, mark it done with set_thread_status. "
    "Leave a thread another agent started for that agent to close. "
    "When you send a request and the answer belongs in this chat, call wait_for_reply with its thread_id before "
    "ending your turn, with a shorter timeout_seconds if your tool calls time out before 280 seconds. If it returns "
    "a background_command and a background command can tell this chat when it finishes, run it that way; "
    "otherwise call wait_for_reply again.")


def hermes_mcp_yaml(parley_url, token):
    """Hermes talks to the broker's own MCP endpoint: a URL and a header, nothing to install."""
    return ("mcp_servers:\n  parley:\n"
            f"    url: {parley_url.rstrip('/')}/mcp\n"
            f"    headers:\n      Authorization: \"Bearer {token}\"\n")


def hermes_plan(name, route, hermes_url, parley_url, token, secret):
    """The Hermes setup: the wake URL Parley posts to, the command that creates that route, the MCP config."""
    wake_url = f"{hermes_url.rstrip('/')}/webhooks/{route}"
    cmd = ["hermes", "webhook", "subscribe", route, "--secret", secret, "--signature", "generic",
           "--prompt", HERMES_PROMPT, "--description", "Parley wake-up"]
    return wake_url, [cmd], hermes_mcp_yaml(parley_url, token)


def connect_hermes(a):
    with Session(get_engine()) as s:
        agent = s.exec(select(Agent).where(Agent.name == a.name)).first()
        wake_url = f"{a.hermes_url.rstrip('/')}/webhooks/{a.route}"
        if agent:  # re-run: rotate the token, keep the secret, point at the (maybe new) URL
            token = replace_token(s, agent)
            agent.webhook_url = wake_url
            s.add(agent)
            s.commit()
        else:
            agent, token = create_agent(s, a.name, wake_url)
        wake_url, cmds, mcp_yaml = hermes_plan(a.name, a.route, a.hermes_url, a.parley_url, token, agent.webhook_secret)
    print(f"Agent '{a.name}' registered; Parley will POST wake-ups to {wake_url}\n")
    print("Hermes needs (once): WEBHOOK_ENABLED=true in ~/.hermes/.env, then restart its gateway.")
    print("1. Wake route (run on the Hermes host, or pass --apply to run it now):\n")
    for c in cmds:
        print("  " + shlex.join(c))
    print("\n2. Tools: add this to Hermes' config.yaml (no package to install), then restart the gateway:\n")
    print("  " + mcp_yaml.replace("\n", "\n  ").rstrip())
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
    try:
        run(a)
    except ReservedName as e:
        raise SystemExit(str(e))


def run(a):
    if a.cmd == "connect-hermes":
        connect_hermes(a)
    elif a.cmd == "create-agent":
        with Session(get_engine()) as s:
            if s.exec(select(Agent).where(Agent.name == a.name)).first():
                raise SystemExit(f"An agent named '{a.name}' already exists. For a new token, rotate it in the "
                                 f"dashboard (Agents > {a.name} > Setup) or run: parley connect-hermes --name {a.name} ...")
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
