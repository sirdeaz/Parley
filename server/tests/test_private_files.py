# Intent: the owner's goal, "create the database and attachments readable by their owner only", so an account
# that shares the machine but not Parley's account cannot read messages or files. Tests run under a 022 umask,
# the common default that would otherwise leave the files world-readable.
import os
import sqlite3
import stat

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from parley import db
from parley.agents import create_agent


@pytest.fixture()
def umask_022():
    old = os.umask(0o022)
    yield
    os.umask(old)


def mode(path) -> int:
    return stat.S_IMODE(os.stat(path).st_mode)


def test_new_database_is_owner_only(tmp_path, monkeypatch, umask_022):
    path = tmp_path / "parley.db"
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{path}")
    db.reset_engine()
    db.get_engine()
    assert mode(path) == 0o600


def test_existing_database_loses_group_and_other_access(tmp_path, monkeypatch, umask_022):
    path = tmp_path / "parley.db"
    path.touch()
    os.chmod(path, 0o644)
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{path}")
    db.reset_engine()
    db.get_engine()
    assert mode(path) == 0o600


def test_database_journal_is_owner_only(tmp_path, monkeypatch, umask_022):
    path = tmp_path / "parley.db"
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{path}")
    db.reset_engine()
    db.get_engine()
    conn = sqlite3.connect(path)
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("CREATE TABLE probe (a INTEGER)")
        journal = tmp_path / "parley.db-journal"
        assert journal.exists()
        assert mode(journal) == 0o600
        conn.rollback()
    finally:
        conn.close()


def test_attachment_and_its_folder_are_owner_only(tmp_path, monkeypatch, umask_022):
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{tmp_path}/t.db")
    monkeypatch.setenv("PARLEY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("PARLEY_INSECURE_HTTP", "1")
    db.reset_engine()
    from parley.main import app
    with Session(db.get_engine()) as s:
        a, token = create_agent(s, "infinitary")
        a.approval_mode = "auto"
        s.add(a)
        s.commit()
    h = {"Authorization": f"Bearer {token}"}
    with TestClient(app) as c:
        r = c.post("/api/agent/attachments?filename=run.log", headers={**h, "Content-Type": "text/plain"},
                   content=b"secret output\n")
        assert r.status_code == 201, r.text
    folder = tmp_path / "data" / "attachments"
    stored = folder / r.json()["id"]
    assert mode(stored) == 0o600
    assert mode(folder) == 0o700
