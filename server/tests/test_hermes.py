import ast, functools, hashlib, hmac, json, os, shutil, subprocess, sys, threading, time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from sqlmodel import Session

from parley import cli, db, delivery
from parley.agents import create_agent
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
# The wording the job ships, read from it; the web's prompt tests own what it has to say.
RULES = next(ast.literal_eval(node.value)
             for node in ast.parse((SETUP / "hermes-parley-inbox.py").read_text()).body
             if isinstance(node, ast.Assign) and node.targets[0].id == "RULES")

# What the job imports from Hermes, with the settings the setup writes and the key kept in .env.
HERMES_CONFIG = """import json, os
def load_config():
    return {"mcp_servers": {"parley": {"url": os.environ["LAB_PARLEY"] + "/mcp",
                                       "headers": {"Authorization": "Bearer ${PARLEY_TOKEN}"}}}}
def load_env():
    return {"PARLEY_TOKEN": os.environ["LAB_TOKEN"]}
"""


# Hermes's own local gateway, as far as the job uses it: a title that exists answers with that chat.
HERMES_GATEWAY = """import contextlib, json, os
class Client:
    async def rpc(self, method, **params):
        with open(os.environ["LAB_CALLS"], "a") as calls:
            calls.write(json.dumps([method, params]) + "\\n")
        return {"session_id": "chat " + params["title"]} if method == "session.create" else {"status": "started"}
@contextlib.asynccontextmanager
async def connect_gateway():
    yield Client()
"""


def test_job_hands_each_message_once_into_its_senders_chat_with_the_thread_rules(parley, tmp_path):
    """Request: each agent's messages arrive in a chat of their own, kept from one message to the next."""
    (tmp_path / "hermes_cli").mkdir()
    (tmp_path / "hermes_cli" / "config.py").write_text(HERMES_CONFIG)
    (tmp_path / "hermes_cli" / "gateway_client.py").write_text(HERMES_GATEWAY)
    job = shutil.copy(SETUP / "hermes-parley-inbox.py", tmp_path / "parley_inbox.py")
    calls = tmp_path / "calls"
    with Session(db.get_engine()) as s:
        other, token = create_agent(s, "builder")
        other.approval_mode = "auto"
        s.add(other)
        s.commit()

    def run():
        env = {**os.environ, "PYTHONPATH": str(tmp_path), "LAB_CALLS": str(calls),
               "LAB_PARLEY": parley.url, "LAB_TOKEN": parley.tokens["helper"]}
        calls.write_text("")
        subprocess.run([sys.executable, job], env=env, capture_output=True, text=True, check=True, timeout=60)
        return [json.loads(line) for line in calls.read_text().splitlines()]

    def handed(seen):
        return [(p["session_id"], p["text"]) for method, p in seen if method == "prompt.submit"]

    assert run() == []  # nothing to say starts no turn in any chat
    first = ask(parley, payload={"text": "is the build green?"})
    with parley.client("asker") as asker:
        asker.headers["Authorization"] = f"Bearer {token}"
        assert asker.post("/api/agent/messages", json={"to": "helper", "intent": "investigate",
                                                       "payload": {"text": "tag it"}}).status_code == 201
    said = dict(handed(run()))
    assert set(said) == {"chat Parley: asker", "chat Parley: builder"}
    assert f"Message {first['id']} from asker in thread {first['thread_id']}" in said["chat Parley: asker"]
    assert "is the build green?" in said["chat Parley: asker"] and RULES in said["chat Parley: asker"]
    assert "tag it" in said["chat Parley: builder"]
    assert run() == []
    ask(parley, payload={"text": "and now?"})
    assert [chat for chat, _ in handed(run())] == ["chat Parley: asker"]


def test_setup_checks_the_job_it_downloads_against_the_one_served():
    """Request: the agent can check it got the right file."""
    pinned = hashlib.sha256((SETUP / "hermes-parley-inbox.py").read_bytes()).hexdigest()
    assert f'SCRIPT_SHA256 = "{pinned}"' in (SETUP / "hermes-setup.py").read_text()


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
    done = subprocess.run([sys.executable, SETUP / "hermes-setup.py", "http://127.0.0.1:9"],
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


def answering_hermes(tmp_path, parley_url):
    """A profile that already has the Parley tools, and a `hermes` that records every change asked of it."""
    home = tmp_path / "home"
    (home / "cron").mkdir(parents=True)
    (home / "scripts").mkdir()
    (home / "config.yaml").write_text("mcp_servers: {}\n")
    asked = tmp_path / "asked"
    good = launcher(tmp_path / "bin", f"""case "$*" in
  --version) echo "Hermes Agent v1.0.8 (2026.9.24)";;
  "config env-path") echo "$HERMES_HOME/.env";;
  "config path") echo "$HERMES_HOME/config.yaml";;
  "config get mcp_servers.parley.url") echo "{parley_url}/mcp";;
  "config get "*) exit 1;;
  *) echo "$*" >> {asked};;
esac
""")

    def run(*args):
        done = subprocess.run([sys.executable, SETUP / "hermes-setup.py", *args], capture_output=True, text=True,
                              env={"PATH": f"{good}:/usr/bin:/bin", "HERMES_HOME": str(home)}, timeout=60)
        assert done.returncode == 0, done.stderr
        changes = asked.read_text().splitlines() if asked.exists() else []
        asked.unlink(missing_ok=True)
        return done.stdout, changes

    return home, run


@pytest.fixture()
def setup_files():
    handler = functools.partial(SimpleHTTPRequestHandler, directory=str(SETUP.parent))

    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}"
    server.shutdown()


def test_setup_switches_a_bot_chat_connection_by_changing_only_the_job_and_can_undo_it(tmp_path, setup_files):
    """Request: a Hermes already set up for Bot Chat moves to a chat per agent, with no key asked again."""
    home, run = answering_hermes(tmp_path, setup_files)
    (home / "scripts" / "parley_inbox.py").write_text("# the Bot Chat job\n")
    (home / "cron" / "jobs.json").write_text(json.dumps(
        {"jobs": [{"id": "abc123", "name": "parley-inbox", "deliver": "bot-chat", "script": "parley_inbox.py"}]}))
    (home / "webhook_subscriptions.json").write_text(json.dumps({"parley": {"cron_job": "abc123", "secret": "s"}}))

    said, changes = run(setup_files)
    assert changes == ["cron edit abc123 --script parley_inbox.py --deliver local"]
    assert "nothing needs a restart" in said
    assert (home / "scripts" / "parley_inbox.py").read_bytes() == (SETUP / "hermes-parley-inbox.py").read_bytes()

    _, changes = run("--undo")
    assert changes == ["cron edit abc123 --script parley_inbox.py --deliver bot-chat"]
    assert (home / "scripts" / "parley_inbox.py").read_text() == "# the Bot Chat job\n"


def test_setup_for_an_agent_added_anew_asks_for_a_restart(parley, tmp_path, monkeypatch):
    """Bug met in the lab: a running Hermes kept the old access key and acknowledged nothing."""
    (tmp_path / "web" / "setup").mkdir(parents=True)
    (tmp_path / "web" / "index.html").write_text("")  # Parley serves a web folder only once it is built
    shutil.copy(SETUP / "hermes-parley-inbox.py", tmp_path / "web" / "setup")
    monkeypatch.setenv("PARLEY_WEB_DIR", str(tmp_path / "web"))
    home, run = answering_hermes(tmp_path, parley.url)
    (home / ".env").write_text(f"PARLEY_TOKEN={parley.tokens['helper']}\nPARLEY_WEBHOOK_SECRET=new\n")
    (home / "webhook_subscriptions.json").write_text(json.dumps({"parley": {"cron_job": "x", "secret": "old"}}))
    said, _ = run(parley.url)
    assert "Hermes must restart once (the keys are new)" in said
