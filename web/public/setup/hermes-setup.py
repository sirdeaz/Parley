"""Set up Hermes to take Parley messages, in one chat for each agent that sends them.

For the Hermes agent: run this from a chat of the profile that should receive messages.
Where an earlier setup put messages into Bot Chat, it changes only the job that delivers them.

    python3 hermes-setup.py <parley address> [--route NAME] [--shared-gateway PROFILE]
    python3 hermes-setup.py --undo

What it changes, after saving a copy of what it replaces in parley-chats-backup:
  - the MCP server "parley" (your Parley tools)
  - a job "parley-inbox" running hermes-parley-inbox.py, saved as scripts/parley_inbox.py
  - a signed webhook route that runs that job when Parley calls
It holds no key. It reads PARLEY_TOKEN and PARLEY_WEBHOOK_SECRET from Hermes's .env and never prints them.
"""
import argparse, hashlib, json, os, re, shutil, subprocess, sys, urllib.error, urllib.request
from pathlib import Path

NEEDS = (1, 0, 8)
JOB = "parley-inbox"
SCRIPT_URL = "/setup/hermes-parley-inbox.py"
SCRIPT_SHA256 = "2d359d146948646e633cb4f9d87bac30655ee9af9fc707c160838672e42104bc"
KEYS = {"PARLEY_TOKEN": "Access key", "PARLEY_WEBHOOK_SECRET": "Security code"}


HERMES = "hermes"  # the one that answers, once found


def stop(text):
    sys.exit("STOPPED. " + text)


def hermes(*args, profile=None):
    command = [HERMES, *(["-p", profile] if profile else []), *args]
    done = subprocess.run(command, capture_output=True, text=True, timeout=180)
    return done.returncode, done.stdout + done.stderr


def must(*args, profile=None, shown=None):
    code, out = hermes(*args, profile=profile)
    # several hermes commands report a refusal and still exit 0
    if code or re.search(r"^\s*(Error:|✗|Failed to)", out, re.M):
        stop(f"'hermes {shown or ' '.join(args)}' failed:\n{out.strip()}")
    return out


def path_of(kind, profile=None):
    return Path(must("config", kind, profile=profile).strip().splitlines()[-1]).expanduser()


def env_values(path):
    values = {}
    for line in path.read_text(encoding="utf-8").splitlines() if path.exists() else []:
        name, eq, value = line.strip().removeprefix("export ").partition("=")
        if eq and not name.startswith("#"):
            values[name.strip()] = value.strip().strip("\"'")
    return values


def read_json(path, default):
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else default


def write_private(path, text):
    part = path.with_name(path.name + ".part")
    with open(os.open(part, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as out:
        out.write(text)
    part.replace(path)


def fetch(url, token=None):
    request = urllib.request.Request(url, headers={"Authorization": "Bearer " + token} if token else {})
    with urllib.request.urlopen(request, timeout=20) as answer:
        return answer.read()


def jobs(home):
    return [j for j in read_json(home / "cron" / "jobs.json", {}).get("jobs", []) if j.get("name") == JOB]


def configured(key, profile=None):
    code, out = hermes("config", "get", key, profile=profile)
    return out.strip() if code == 0 else ""


def check_version():
    global HERMES
    # a leftover launcher from another install can come first on PATH and no longer run
    said = ""
    for folder in os.get_exec_path():
        HERMES = shutil.which("hermes", path=folder)
        if not HERMES:
            continue
        code, said = hermes("--version")
        found = re.search(r"Hermes Agent v(\d+)\.(\d+)\.(\d+)", said)
        if code == 0 and found:
            break
    else:
        stop("No working 'hermes' command was found here. Nothing was changed. " + said.strip())
    if tuple(map(int, found.groups())) < NEEDS:
        stop(f"Nothing was changed. This needs Hermes 1.0.8 or later and this is {'.'.join(found.groups())}. Tell the "
             "user: update Hermes first (the Update button in Hermes, or 'hermes update'), then send the same message again.")


def setup(args):
    check_version()
    parley = args.parley.rstrip("/")
    env_file = path_of("env-path")
    home = env_file.parent
    shared = args.shared_gateway
    gateway = "default" if shared else None
    if shared and (home.parent.name != "profiles" or home.name != shared):
        stop(f"Nothing was changed. Run this from a chat of the Hermes profile '{shared}'.")
    gateway_home = path_of("env-path", profile=gateway).parent if shared else home

    routes = gateway_home / "webhook_subscriptions.json"
    taken = read_json(routes, {}).get(args.route)
    had = jobs(home)
    secret = env_values(env_file).get("PARLEY_WEBHOOK_SECRET")
    # An earlier setup already has the keys, tools and route, so switching it asks for nothing. A security code
    # in .env that the route does not use means the user added this agent anew, which needs the whole setup.
    switching = bool(had and configured("mcp_servers.parley.url")
                     and not (secret and taken and taken.get("secret") != secret)
                     and (not taken or taken.get("profile", "default") == (shared or "default"))
                     and (taken.get("cron_job") if taken else configured(
                         f"platforms.webhook.extra.routes.{args.route}.cron_job", gateway)) in (had[0]["id"], JOB))
    if switching:
        script = download(parley)
        save_originals(home, {"switching": True}, had)
        install_job(home, script, had)
        print("DONE. Each agent's messages now arrive in a chat of their own, named 'Parley: <agent>'. "
              "Only the delivery job changed, so nothing needs a restart.")
        print("TELL THE USER:")
        print("  1. From now on each agent that writes to them gets its own chat. Parley still holds each message "
              "until they approve it, and Hermes can act on it with its usual tools.")
        print("  2. A message Bot Chat received but never marked received comes once more, in the new chat.")
        print("  To undo: run this file with --undo.")
        return

    env = env_values(env_file)
    missing = [name for name in KEYS if not env.get(name)]
    if missing:
        stop("Nothing was changed. Ask the user to add these in Hermes under Settings > Tools & Keys > Custom Keys > "
             "Add a custom key (in the web dashboard: Keys), with the values Parley's setup screen copies for them. "
             "They must not paste them into this chat.\n"
             + "".join(f"  {name}  (Parley's '{KEYS[name]}')\n" for name in missing)
             + "When they say it is done, run the same command again.")
    if configured(f"platforms.webhook.extra.routes.{args.route}", gateway):
        stop(f"Nothing was changed. The webhook route '{args.route}' is written in config.yaml, which this cannot "
             f"edit safely. Tell the user, and with their yes add 'cron_job: {JOB}' to that route yourself, "
             "or run this again with another --route name and give Parley that route's address.")

    # 'webhook subscribe' keeps a route's old profile, and takes over another profile's route without a word
    if taken and taken.get("profile", "default") != (shared or "default"):
        stop(f"Nothing was changed. The webhook route '{args.route}' already serves the Hermes profile "
             f"'{taken.get('profile', 'default')}'. Tell the user: give this connection another Route name in Parley "
             "under step 2, Technical settings, then send the new message.")

    script = download(parley, env["PARLEY_TOKEN"])
    # read from config.yaml alone: WEBHOOK_ENABLED in .env starts the receiver but 'webhook subscribe' still refuses
    receiver_off = "Webhook platform is not enabled" in hermes("webhook", "list", profile=gateway)[1]
    save_originals(home, {
        "switching": False, "route": args.route, "shared": shared, "had_route": args.route in read_json(routes, {}),
        "had_server": bool(configured("mcp_servers.parley.url")), "had_receiver": not receiver_off}, had, routes)

    restart = []
    server = (parley + "/mcp", "Bearer ${PARLEY_TOKEN}")
    before = configured("mcp_servers.parley.url")
    must("config", "set", "mcp_servers.parley.url", server[0])
    must("config", "set", "mcp_servers.parley.headers.Authorization", server[1])
    if before != server[0]:
        restart.append("the Parley tools are new")
    elif taken and taken.get("secret") != env["PARLEY_WEBHOOK_SECRET"]:
        # A running Hermes keeps its Parley connection open with the access key it started with.
        restart.append("the keys are new")

    install_job(home, script, had)

    if receiver_off:
        must("config", "set", "platforms.webhook.enabled", "true", profile=gateway)
        restart.append("the webhook receiver was off")
    must("webhook", "subscribe", args.route, "--secret", env["PARLEY_WEBHOOK_SECRET"], "--signature", "generic",
         "--cron-job", JOB, "--batch-window", "10", "--description", "Parley wake-up",
         *(["--route-profile", shared] if shared else []), profile=gateway,
         shown=f"webhook subscribe {args.route}")

    port = (env_values(gateway_home / ".env").get("WEBHOOK_PORT")
            or configured("platforms.webhook.extra.port", gateway) or "8644")
    # the whole route, so it also works on Parley's Connection screen, which adds nothing to what is typed
    address = f"http://<this computer as Parley reaches it>:{port}{f'/p/{shared}' if shared else ''}/webhooks/{args.route}"
    print("DONE. Each agent's messages now arrive in a chat of their own, named 'Parley: <agent>'.")
    if restart:
        print(f"NEXT: Hermes must restart once ({', '.join(restart)}). Ask the user, then run 'hermes gateway restart'. "
              "If that is refused here, ask them to restart Hermes (quit and reopen it, or restart its container).")
    print("TELL THE USER, with the <...> part filled in:")
    print(f"  1. In Parley, step 2, keep 'Right away', enter {address} and press Save.")
    print("  2. Parley holds each message until they approve it. An approved message lands in the chat for the agent "
          "that sent it, where Hermes can act on it with its usual tools.")
    print("  To undo: run this file with --undo.")


def download(parley, token=None):
    try:
        script = fetch(parley + SCRIPT_URL)
        if hashlib.sha256(script).hexdigest() != SCRIPT_SHA256:
            stop(f"Nothing was changed. {parley}{SCRIPT_URL} is not the expected file. Download this setup file "
                 "again from Parley, or tell the user.")
        if token:
            fetch(parley + "/api/agent/inbox", token)
    except urllib.error.HTTPError as error:
        stop(f"Nothing was changed. Parley answered {error.code}." + (
            " Tell the user: PARLEY_TOKEN is not this agent's current access key." if error.code == 401 else ""))
    except (urllib.error.URLError, TimeoutError) as error:
        stop(f"Nothing was changed. Parley could not be reached at {parley}: {error}")
    return script.decode("utf-8")


def save_originals(home, made, had, *files):
    backup = home / "parley-chats-backup"
    record = backup / "made.json"
    if record.exists():  # a second run must not replace the copy from before the first
        return
    backup.mkdir(mode=0o700, exist_ok=True)
    for source in (path_of("path"), home / "scripts" / "parley_inbox.py", *files):
        if source.exists():
            write_private(backup / source.name, source.read_text(encoding="utf-8"))
    write_private(record, json.dumps({**made, "job": {k: had[0].get(k) for k in ("deliver", "script")} if had else None}))


def install_job(home, script, had):
    (home / "scripts").mkdir(exist_ok=True)
    # The new file goes first: it hands messages over itself, so under the old delivery it still loses nothing.
    write_private(home / "scripts" / "parley_inbox.py", script)
    if had:
        must("cron", "edit", had[0]["id"], "--script", "parley_inbox.py", "--deliver", "local")
    else:
        must("cron", "create", "every 5m", "--name", JOB, "--script", "parley_inbox.py", "--no-agent",
             "--deliver", "local", "--failure-deliver", "local")


def undo():
    home = path_of("env-path").parent
    backup = home / "parley-chats-backup"
    made = read_json(backup / "made.json", None)
    if made is None:
        stop("There is no record of a setup in this profile.")
    if made["job"]:
        old = backup / "parley_inbox.py"
        if old.exists():
            write_private(home / "scripts" / old.name, old.read_text(encoding="utf-8"))
        for job in jobs(home):
            must("cron", "edit", job["id"], "--script", made["job"]["script"], "--deliver", made["job"]["deliver"])
    else:
        for job in jobs(home):
            must("cron", "remove", job["id"])
        for name in ("parley_inbox.py", "parley_inbox.lock", "parley_seen.json"):
            (home / "scripts" / name).unlink(missing_ok=True)
    if made["switching"]:
        (backup / "made.json").unlink()
        print("UNDONE. Messages arrive as they did before.")
        return

    gateway = "default" if made["shared"] else None
    gateway_home = path_of("env-path", profile=gateway).parent if made["shared"] else home
    routes, route = gateway_home / "webhook_subscriptions.json", made["route"]
    if made["had_route"]:
        current = read_json(routes, {})
        current[route] = read_json(backup / routes.name, {})[route]
        write_private(routes, json.dumps(current, indent=2))
    elif route in read_json(routes, {}):
        must("webhook", "remove", route, profile=gateway)
    if not made["had_receiver"]:
        must("config", "set", "platforms.webhook.enabled", "false", profile=gateway)
    if not made["had_server"]:
        must("mcp", "remove", "parley")
    (backup / "made.json").unlink()
    print("UNDONE. Ask the user to delete PARLEY_TOKEN and PARLEY_WEBHOOK_SECRET under Keys, then restart Hermes."
          + (" The earlier settings are still in parley-chats-backup/config.yaml." if made["had_server"] else ""))


def main():
    parser = argparse.ArgumentParser(description="Deliver Parley messages into Hermes, one chat for each agent.")
    parser.add_argument("parley", nargs="?", help="Parley's address, as this computer reaches it")
    parser.add_argument("--route", default="parley")
    parser.add_argument("--shared-gateway", metavar="PROFILE")
    parser.add_argument("--undo", action="store_true")
    args = parser.parse_args()
    if args.undo:
        undo()
    elif args.parley:
        setup(args)
    else:
        parser.error("give Parley's address")


if __name__ == "__main__":
    main()
