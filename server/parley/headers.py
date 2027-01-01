"""The extra headers an owner adds to one agent's wake-ups."""
import json
import re

import httpx
from sqlmodel import Session

from .models import WakeHeaders

MAX_HEADERS = 10
MAX_VALUE = 4096
_NAME = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}")
# Printable ASCII with no edge spaces. The HTTP client quotes a value it cannot send in its error,
# which is stored and shown, so nothing it would refuse may be saved.
_VALUE = re.compile(r"[!-~]([ \t!-~]*[!-~])?")
# What Parley sets itself (the signature among them) or what decides how the request is framed or routed.
_RESERVED = ("content-type", "content-length", "content-encoding", "transfer-encoding", "host", "connection",
             "keep-alive", "expect", "upgrade", "te", "trailer", "proxy-connection")
_RESERVED_PREFIXES = ("x-parley-", "x-webhook-")


def check(name: str, value: str) -> None:
    """Raises ValueError with a sentence for the person, which never repeats the value."""
    if not _NAME.fullmatch(name):
        raise ValueError("A header name has no spaces or colons, for example Authorization.")
    if name.lower() in _RESERVED or name.lower().startswith(_RESERVED_PREFIXES):
        raise ValueError(f"Parley sets {name} itself. Choose another header name.")
    if len(value) > MAX_VALUE or not _VALUE.fullmatch(value):
        raise ValueError("Enter the value as one line of plain characters, without spaces at either end.")


def get(s: Session, agent_id: str) -> dict[str, str]:
    row = s.get(WakeHeaders, agent_id, populate_existing=True)
    return json.loads(row.headers_json) if row else {}


def put(s: Session, agent_id: str, name: str, value: str | None) -> None:
    """Adds or replaces a header (names ignore case); None removes it. The caller commits."""
    kept = {k: v for k, v in get(s, agent_id).items() if k.lower() != name.lower()}
    if value is not None:
        check(name, value)
        if len(kept) >= MAX_HEADERS:
            raise ValueError(f"An agent can have at most {MAX_HEADERS} extra headers.")
        kept[name] = value
    row = s.get(WakeHeaders, agent_id) or WakeHeaders(agent_id=agent_id)
    row.headers_json = json.dumps(kept)
    s.add(row)


def same_server(old: str, new: str) -> bool:
    """Whether two wake-up addresses lead to one server: scheme, host and port. A header is a key for the
    server it was saved for, so it must not follow the agent to another."""
    if old == new:
        return True
    try:
        # the parser that sends the wake-up, so that both read the address alike
        a, b = httpx.URL(old), httpx.URL(new)
    except httpx.InvalidURL:
        return False
    return (a.scheme, a.host, a.port) == (b.scheme, b.host, b.port)


def clear(s: Session, agent_id: str) -> list[str]:
    """Removes all of an agent's headers and returns their names. The caller commits."""
    names = sorted(get(s, agent_id))
    if names:
        s.delete(s.get(WakeHeaders, agent_id))
    return names
