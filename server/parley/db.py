import os
from sqlmodel import Session, SQLModel, create_engine

from . import auth_models, models  # noqa: F401  (register tables)

_engine = None


def get_engine():
    global _engine
    if _engine is None:
        url = os.environ.get("PARLEY_DB", "sqlite:///parley.db")
        _engine = create_engine(url, connect_args={"check_same_thread": False})
        SQLModel.metadata.create_all(_engine)
    return _engine


def reset_engine():
    global _engine
    _engine = None


def get_session():
    with Session(get_engine()) as s:
        yield s
