"""One retention policy for threads, messages, files and logs (spec 3.4)."""
import logging
import time
from datetime import timedelta, timezone

from sqlmodel import Session, delete, select

from . import settings
from .auth_models import AuthEvent, OneTimeToken, UserSession, utcnow
from .models import Attachment, Event, EventSubscription, Message, Thread
from .storage import attachment_path

log = logging.getLogger("parley")


def purge(s: Session, days: int | None = None) -> dict:
    days = days if days is not None else settings.get(s, "retention_days")
    cutoff_naive = utcnow() - timedelta(days=days)  # auth tables store naive UTC
    cutoff = cutoff_naive.replace(tzinfo=timezone.utc)  # broker tables are tz-aware
    threads = s.exec(select(Thread.id).where(Thread.updated_at < cutoff)).all()
    counts = {"threads": len(threads), "messages": 0, "attachments": 0}
    for tid in threads:
        msg_ids = s.exec(select(Message.id).where(Message.thread_id == tid)).all()
        for att in s.exec(select(Attachment).where(Attachment.message_id.in_(msg_ids))).all() if msg_ids else []:
            attachment_path(att.id).unlink(missing_ok=True)
            s.delete(att)
            counts["attachments"] += 1
        s.exec(delete(Message).where(Message.thread_id == tid))
        s.exec(delete(Event).where(Event.thread_id == tid))
        counts["messages"] += len(msg_ids)
        s.exec(delete(Thread).where(Thread.id == tid))
    # uploads never attached to a message
    for att in s.exec(select(Attachment).where(Attachment.message_id.is_(None), Attachment.created_at < cutoff)).all():
        attachment_path(att.id).unlink(missing_ok=True)
        s.delete(att)
        counts["attachments"] += 1
    s.exec(delete(EventSubscription).where(EventSubscription.expires <= time.time()))
    s.exec(delete(Event).where(Event.at < cutoff))
    s.exec(delete(AuthEvent).where(AuthEvent.at < cutoff_naive))
    now = utcnow()
    s.exec(delete(UserSession).where(UserSession.absolute_expires_at < now))
    s.exec(delete(OneTimeToken).where(OneTimeToken.expires_at < now))
    s.commit()
    if any(counts.values()):
        log.info("retention purge (%s days): %s", days, counts)
    return counts
