"""OpenAI Dots via MCP Events, scoped to the connected Parley inbox."""
import base64
import hashlib
import hmac
import ipaddress
import json
import secrets
import socket
import time
import zlib
from datetime import datetime, timezone

import httpx
from sqlmodel import Session, select

from .db import get_engine
from .models import Agent, EventSubscription

NAME = "message.created"
EVENT = {
    "name": NAME, "description": "A message is ready in the connected Parley agent's inbox.",
    "delivery": ["webhook"],
    "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    "payloadSchema": {"type": "object", "additionalProperties": False,
                      "properties": {k: {"type": "string"} for k in ("message_id", "thread_id")},
                      "required": ["message_id", "thread_id"]},
}


def gunzip(data, limit):
    inflater = zlib.decompressobj(wbits=16 + zlib.MAX_WBITS)
    try:
        plain = inflater.decompress(data, limit + 1)
    except zlib.error as exc:
        raise ValueError("Invalid gzip response") from exc
    if len(plain) > limit or not inflater.eof:
        raise ValueError("Oversized or truncated response")
    return plain


def post(sub, event_id, payload):
    url = httpx.URL(sub.url)
    if url.scheme != "https" or not url.host or url.userinfo or url.fragment or url.port:
        raise ValueError("Invalid HTTPS callback")
    # Pin a public address for this connection, retaining the hostname for TLS and Host.
    addresses = [ipaddress.ip_address(row[4][0]) for row in
                 socket.getaddrinfo(url.host, 443, type=socket.SOCK_STREAM)]
    if not addresses or any(not ip.is_global or ip.is_multicast or ip.is_reserved
                            or (ip.version == 6 and (ip.sixtofour or ip.teredo)) for ip in addresses):
        raise ValueError("Invalid destination")
    body = json.dumps(payload, separators=(",", ":")).encode()
    ts = str(int(time.time()))
    signed = f"{event_id}.{ts}.".encode() + body
    keys = [sub.secret]
    if sub.previous and time.time() < sub.rotated + 300:
        keys.append(sub.previous)
    signatures = ["v1," + base64.b64encode(hmac.digest(base64.b64decode(k[6:]), signed, "sha256")).decode()
                  for k in keys]
    headers = {"Host": url.raw_host.decode(), "Content-Type": "application/json",
               "webhook-id": event_id, "webhook-timestamp": ts,
               "webhook-signature": " ".join(signatures), "X-MCP-Subscription-Id": sub.id,
               "Accept-Encoding": "identity"}
    with httpx.Client(trust_env=False, timeout=8) as client:
        with client.stream("POST", url.copy_with(host=str(addresses[0])), headers=headers,
                           content=body, extensions={"sni_hostname": url.host}) as response:
            if "challenge" not in payload or not response.is_success:
                return response.status_code, None
            data = bytearray()
            for chunk in response.iter_raw():
                data.extend(chunk)
                if len(data) > 4096:
                    raise ValueError("Oversized response")
            # A receiver may compress although asked not to. Decoded here, not by iter_bytes,
            # which would inflate a whole chunk before the size could be checked.
            if response.headers.get("Content-Encoding", "").lower() == "gzip":
                data = gunzip(data, 4096)
            result = json.loads(data)
            return response.status_code, result.get("challenge") if isinstance(result, dict) else None


def rpc(agent_id, token_hash, method, params):
    invalid = {"error": {"code": -32602, "message": "Invalid event parameters"}}
    if not isinstance(params, dict):
        return invalid
    if method == "events/list":
        return {"result": {"events": [EVENT]}}
    delivery = params.get("delivery")
    if (params.get("name") != NAME or params.get("arguments", {}) != {}
            or not isinstance(delivery, dict) or delivery.get("mode") != "webhook"):
        return invalid
    url = delivery.get("url")
    if not isinstance(url, str) or not url or len(url) > 4096:
        return invalid
    sid = "sub_" + hashlib.sha256(json.dumps([agent_id, NAME, url]).encode()).hexdigest()
    with Session(get_engine()) as s:
        sub = s.get(EventSubscription, sid)
        if method == "events/unsubscribe":
            if sub:
                s.delete(sub)
                s.commit()
            return {"result": {}}
        key = delivery.get("secret")
        ttl = params.get("ttlMs")
        if ttl is not None and (type(ttl) is not int or ttl <= 0):
            return invalid
        try:
            if not (isinstance(key, str) and key.startswith("whsec_") and len(key) <= 94
                    and 24 <= len(base64.b64decode(key[6:], validate=True)) <= 64):
                return invalid
        except ValueError:
            return invalid
        now = time.time()
        if not sub or sub.token_hash != token_hash or sub.expires <= now:
            sub = EventSubscription(id=sid, agent_id=agent_id, token_hash=token_hash,
                                    url=url, secret=key, verified=0, expires=0)
        if sub.secret != key:
            sub.previous, sub.secret, sub.rotated = sub.secret, key, now
        if sub.verified + 300 <= now or sub.rotated == now:
            challenge = secrets.token_urlsafe(32)
            reason = "challenge_failed"
            try:
                status, echo = post(sub, secrets.token_hex(16), {"type": "verification", "challenge": challenge})
                if not (200 <= status < 300 and isinstance(echo, str)
                        and hmac.compare_digest(echo.encode(), challenge.encode())):
                    raise ValueError()
            except (ValueError, OSError, httpx.HTTPError, httpx.InvalidURL) as exc:
                if isinstance(exc, httpx.TimeoutException):
                    reason = "timeout"
                return {"error": {"code": -32015, "message": "Callback verification failed",
                                  "data": {"reason": reason}}}
            sub.verified = now
        sub.expires = time.time() + min(ttl or 86400000, 86400000) / 1000
        expires = datetime.fromtimestamp(sub.expires, timezone.utc).isoformat()
        s.merge(sub)
        s.commit()
        return {"result": {"id": sid, "refreshBefore": expires, "cursor": None, "truncated": False}}


def notify(agent_id, message, retries, backoff, took=(), hold=lambda done: False, accepted=lambda done: None):
    """Best-effort wake-ups. The inbox remains authoritative even if a callback fails.

    `took` are subscriptions that already have the event. `hold` is asked before every attempt, with all
    that have it by then, and `accepted` told as each one takes it. None when `hold` said no, else the ids of all
    that took it."""
    event = {"name": NAME, "eventId": message.id, "cursor": None,
             "timestamp": message.created_at.replace(tzinfo=timezone.utc).isoformat(),
             "data": {"message_id": message.id, "thread_id": message.thread_id}}
    with Session(get_engine()) as s:
        ids = s.exec(select(EventSubscription.id).where(EventSubscription.agent_id == agent_id)).all()
    took = list(took)
    for sid in ids:
        if sid in took:
            continue
        for attempt in range(retries + 1):
            with Session(get_engine()) as s:
                sub = s.get(EventSubscription, sid)
                agent = s.get(Agent, agent_id)
                if not sub or not agent or agent.revoked:
                    break
                if sub.expires <= time.time() or sub.token_hash != agent.token_hash:
                    s.delete(sub)
                    s.commit()
                    break
            if hold(took):
                return None
            try:
                status, _ = post(sub, message.id, event)
            except (OSError, httpx.HTTPError):
                status = 503
            except (ValueError, httpx.InvalidURL):
                break
            if status == 410:
                with Session(get_engine()) as s:
                    current = s.get(EventSubscription, sid)
                    if current and current.expires == sub.expires:
                        s.delete(current)
                        s.commit()
            if 200 <= status < 300:
                took.append(sid)
                accepted(took)
            if status < 500 and status not in (408, 429):
                break
            if attempt < retries:
                time.sleep(backoff(attempt + 1))
    return took
