import hashlib, hmac, json, os, shutil, subprocess, sys, time
from pathlib import Path

import pytest

from parley import cli, delivery
from test_waits import ask, parley  # noqa: F401  (a live Parley)


def test_hermes_v2_headers_match_hermes_scheme():
    # Hermes generic V2: hex HMAC-SHA256 of "<ts>.<body>" under X-Webhook-Signature-V2
    ts, body = str(int(time.time())), b"{}"
    want = hmac.new(b"whsec_x", ts.encode() + b"." + body, hashlib.sha256).hexdigest()
    assert delivery.sign("whsec_x", ts, body) == "sha256=" + want


def test_plan_has_no_localhost_assumption():
    url, cmds, yaml = cli.hermes_plan("hermes", "parley", "https://h.example:8644/", "https://p.example/", "pty_t", "whsec_s")
    assert url == "https://h.example:8644/webhooks/parley"
    assert "whsec_s" in cmds[0]
    assert "url: https://p.example/mcp" in yaml and "Bearer pty_t" in yaml


def test_create_agent_refuses_a_duplicate_name(tmp_path, monkeypatch, capsys):
    import pytest
    from parley import db
    monkeypatch.setenv("PARLEY_DB", f"sqlite:///{tmp_path}/d.db")
    db.reset_engine()
    cli.main(["create-agent", "hermes"])
    with pytest.raises(SystemExit) as e:
        cli.main(["create-agent", "hermes"])
    assert "already exists" in str(e.value)


SETUP = Path(__file__).resolve().parents[2] / "web" / "public" / "setup"
# Request: every wake-up says who closes a thread and that the asking chat waits for its answer.
RULES = cli.HERMES_PROMPT[cli.HERMES_PROMPT.index("Once a thread"):]

# What the job imports from Hermes, with the settings the setup writes and the key kept in .env.
HERMES_CONFIG = """import json, os
def load_config():
    return {"mcp_servers": {"parley": {"url": os.environ["LAB_PARLEY"] + "/mcp",
                                       "headers": {"Authorization": "Bearer ${PARLEY_TOKEN}"}}}}
def load_env():
    return {"PARLEY_TOKEN": os.environ["LAB_TOKEN"]}
"""


def test_job_hands_each_message_over_once_with_the_thread_rules(parley, tmp_path):
    """Request: a new Hermes connection takes messages in its Bot Chat, which is whatever this job prints."""
    (tmp_path / "hermes_cli").mkdir()
    (tmp_path / "hermes_cli" / "config.py").write_text(HERMES_CONFIG)
    job = shutil.copy(SETUP / "hermes-parley-inbox.py", tmp_path / "parley_inbox.py")

    def run():
        env = {**os.environ, "PYTHONPATH": str(tmp_path), "LAB_PARLEY": parley.url, "LAB_TOKEN": parley.tokens["helper"]}
        return subprocess.run([sys.executable, job], env=env, capture_output=True, text=True, check=True, timeout=60).stdout

    assert run() == ""  # nothing to say starts no turn in the chat
    sent = ask(parley, payload={"text": "is the build green?"})
    said = run()
    assert f"Message {sent['id']} from asker in thread {sent['thread_id']}" in said
    assert "is the build green?" in said and RULES in said
    assert run() == ""


def test_setup_checks_the_job_it_downloads_against_the_one_served():
    """Request: the agent can check it got the right file."""
    pinned = hashlib.sha256((SETUP / "hermes-parley-inbox.py").read_bytes()).hexdigest()
    assert f'SCRIPT_SHA256 = "{pinned}"' in (SETUP / "hermes-bot-chat.py").read_text()


def launcher(folder, body):
    folder.mkdir()
    (folder / "hermes").write_text("#!/bin/sh\n" + body)
    (folder / "hermes").chmod(0o755)
    return folder


def run_setup(tmp_path, version, *first_on_path):
    """The setup file as Hermes would run it, with a `hermes` that answers only the two reads made this far."""
    home = tmp_path / "home"
    home.mkdir(exist_ok=True)
    good = launcher(tmp_path / "bin", f"""case "$*" in
  --version) echo "Hermes Agent v{version} (2026.9.24)";;
  "config env-path") echo "$HERMES_HOME/.env";;
  *) echo "Error: not expected: $*"; exit 1;;
esac
""")
    path = os.pathsep.join([*map(str, first_on_path), str(good), "/usr/bin", "/bin"])
    done = subprocess.run([sys.executable, SETUP / "hermes-bot-chat.py", "http://127.0.0.1:9"],
                          env={"PATH": path, "HERMES_HOME": str(home)}, capture_output=True, text=True, timeout=60)
    return done, list(home.iterdir())


def test_setup_on_an_older_hermes_changes_nothing_and_says_to_update(tmp_path):
    """Request: say what to do on a Hermes older than 1.0.8."""
    done, written = run_setup(tmp_path, "1.0.7")
    assert done.returncode == 1 and written == []
    assert "needs Hermes 1.0.8 or later and this is 1.0.7" in done.stderr and "update Hermes first" in done.stderr


@pytest.mark.parametrize("stale", [False, True], ids=["one hermes", "a dead launcher first on PATH"])
def test_setup_asks_for_the_keys_by_name_and_keeps_them_out_of_chat(tmp_path, stale):
    """Request: nobody handles code and served files hold no secret, so the person adds both keys in Hermes.
    The dead launcher is a bug met on a real machine: it read as an unknown Hermes version."""
    first = [launcher(tmp_path / "old", "exec /gone/hermes \"$@\"\n")] if stale else []
    done, written = run_setup(tmp_path, "1.0.8", *first)
    assert done.returncode == 1 and written == []
    assert "PARLEY_TOKEN" in done.stderr and "PARLEY_WEBHOOK_SECRET" in done.stderr
    assert "must not paste them into this chat" in done.stderr


def test_setup_leaves_another_profiles_route_alone(tmp_path):
    """Bug met while testing a shared gateway: a second setup under the same route name took the first one's route."""
    (tmp_path / "home").mkdir()
    (tmp_path / "home" / ".env").write_text("PARLEY_TOKEN=x\nPARLEY_WEBHOOK_SECRET=y\n")
    (tmp_path / "home" / "webhook_subscriptions.json").write_text(json.dumps({"parley": {"profile": "luke"}}))
    done, written = run_setup(tmp_path, "1.0.8")
    assert done.returncode == 1 and sorted(f.name for f in written) == [".env", "webhook_subscriptions.json"]
    assert "already serves the Hermes profile 'luke'" in done.stderr
