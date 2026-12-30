import os
import stat
from pathlib import Path

from sqlmodel import Session, SQLModel, create_engine

from . import auth_models, models  # noqa: F401  (register tables)

_engine = None
SQLITE_FILE_PREFIX = "sqlite:///"


def _owner_only_sqlite_file(url: str) -> None:
    """Make the SQLite file owner-only before SQLite opens it. SQLite gives its journal and WAL files the
    database file's mode, so this covers them too. An existing file is narrowed, never widened."""
    if not url.startswith(SQLITE_FILE_PREFIX):
        return
    target = url[len(SQLITE_FILE_PREFIX):].split("?", 1)[0]
    if not target or target == ":memory:" or target.startswith("file:"):
        return
    path = Path(target)
    if not path.exists():
        fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)  # created here, so the umask only narrows it
        os.close(fd)
    try:
        mode = path.stat().st_mode
        if mode & (stat.S_IRWXG | stat.S_IRWXO):
            os.chmod(path, stat.S_IMODE(mode) & ~(stat.S_IRWXG | stat.S_IRWXO))
    except PermissionError:
        pass  # not ours to change: SQLite still opens it with the access it already has


def get_engine():
    global _engine
    if _engine is None:
        url = os.environ.get("PARLEY_DB", "sqlite:///parley.db")
        _owner_only_sqlite_file(url)
        _engine = create_engine(url, connect_args={"check_same_thread": False})
        SQLModel.metadata.create_all(_engine)
    return _engine


def reset_engine():
    global _engine
    _engine = None


def get_session():
    with Session(get_engine()) as s:
        yield s
