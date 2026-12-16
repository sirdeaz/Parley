"""Runtime settings (dashboard Settings): one retention policy, retry count."""
import os

from sqlmodel import Session

from .models import Setting

DEFAULTS = {"retention_days": 7, "webhook_retries": 2}
LIMITS = {"retention_days": (1, 3650), "webhook_retries": (0, 10)}


def get(s: Session, key: str) -> int:
    row = s.get(Setting, key)
    if row:
        return int(row.value)
    env = os.environ.get({"retention_days": "PARLEY_RETENTION_DAYS", "webhook_retries": "PARLEY_WEBHOOK_RETRIES"}[key])
    return int(env) if env else DEFAULTS[key]


def put(s: Session, key: str, value: int) -> None:
    lo, hi = LIMITS[key]
    if not lo <= value <= hi:
        raise ValueError(f"{key} must be between {lo} and {hi}")
    s.merge(Setting(key=key, value=str(value)))
    s.commit()


def all_settings(s: Session) -> dict:
    return {k: get(s, k) for k in DEFAULTS}
