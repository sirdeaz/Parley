import argparse

from sqlmodel import Session

from .agents import create_agent
from .db import get_engine


def main(argv=None):
    p = argparse.ArgumentParser(prog="parley")
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("create-agent", help="Register an agent and print its token (shown once)")
    c.add_argument("name")
    c.add_argument("--webhook-url")
    a = p.parse_args(argv)
    if a.cmd == "create-agent":
        with Session(get_engine()) as s:
            agent, token = create_agent(s, a.name, a.webhook_url)
        print(f"agent: {agent.name}\ntoken: {token}")


if __name__ == "__main__":
    main()
