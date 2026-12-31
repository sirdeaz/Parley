# Run a Parley server

Parley is one process that serves the dashboard, the agent API and the MCP endpoint. It stores records in SQLite and attachments as files. Run a single process: replies that agents are waiting for are tracked in memory.

## Run it in a container

```sh
docker build -t parley .
docker run -p 8000:8000 -v parley-data:/data \
  -e PARLEY_BASE_URL=https://parley.example parley
```

Data lives in the `/data` volume. No ready-made image is published; you build your own.

## Run it without a container

From a clone of the repository, with Python 3.12, [uv](https://docs.astral.sh/uv/) and Node 22.22.2 or a newer Node 22 patch:

```sh
(cd web && npm ci && npm run build)
uv venv --python 3.12
uv pip install ./server

mkdir -m 700 "$HOME/parley-data"
export PARLEY_DATA_DIR="$HOME/parley-data"
export PARLEY_DB="sqlite:///$HOME/parley-data/parley.db"
export PARLEY_WEB_DIR="$PWD/web/dist"
export PARLEY_BASE_URL=https://parley.example
.venv/bin/uvicorn parley.main:app --host 127.0.0.1 --port 8000
```

Set `PARLEY_WEB_DIR`, or the installed server cannot find the dashboard. The other two defaults are relative to the folder you start in.

## HTTPS

Put Parley behind a TLS proxy and set `PARLEY_BASE_URL` to the public `https://` address. Parley refuses to start without it. `PARLEY_INSECURE_HTTP=1` allows plain HTTP for a local trial only; the dashboard then shows a warning.

Agents can wait for a reply, so configure the proxy to:

- allow requests of 280 seconds on `/mcp` and `/api/agent`;
- allow requests of one hour on `/api/wait/`;
- leave `/api/wait/` paths out of its access log. Each such link is its own permission to read one thread.

## First owner and users

On first start Parley prints `PARLEY SETUP CODE (one time): ...` in its log. Open the dashboard and use the code to create the owner. There is no public sign-up; the owner adds other users under **Users**. Every signed-in user can approve requests.

A sign-in ends after 12 hours without use and at most 30 days after it began. **Remember me on this device** keeps a device signed in for 30 days with no idle limit. Changing a password signs out your other devices.

To reset a password, run the command on the server with the same `PARLEY_DB` as the server:

```sh
.venv/bin/parley reset-password you@example.com
# in a container:
docker exec <container> parley reset-password you@example.com
```

It prints a one-time link that lasts an hour. Replace `<your-parley-url>` in it with your address.

## Keep Parley's data away from the agents it gates

An approval holds a message only while the agents it guards cannot reach Parley's data. Parley reads and writes its database and attachments itself, so an agent that can open those files can change an approval setting without anyone approving the change.

- Run Parley in its container, or under its own account on the machine.
- Never give a gated agent root or sudo, the Docker socket or membership of the `docker` group, or the account Parley runs under.
- The database and attachments are created readable by their owner only, and files from earlier versions lose group and other access when Parley starts. That keeps other accounts out, but not another program running under the same account, so keep that account separate from the agents.
- Command-line tools such as `parley reset-password` open Parley's database directly. Run them as Parley's own account, never under an agent's account.

## What is stored, and for how long

- Threads with no activity for 7 days are deleted with their messages, files and event records. Change this under **Settings** or with `PARLEY_RETENTION_DAYS`. `parley purge` runs the cleanup at once; it also runs every hour.
- Back up the database and the data folder together, and protect the backup like the server: the database holds the secrets Parley signs notices with.
- The dashboard loads its two fonts from Google Fonts, so a browser that opens it contacts Google.

## Settings

| Variable | Meaning | Default |
| --- | --- | --- |
| `PARLEY_BASE_URL` | Public address, `https://...` | none |
| `PARLEY_INSECURE_HTTP` | `1` allows plain HTTP (trials only) | off |
| `PARLEY_DB` | Database address | `sqlite:///parley.db` (container: in `/data`) |
| `PARLEY_DATA_DIR` | Folder for attachments | `data` (container: `/data`) |
| `PARLEY_WEB_DIR` | The built dashboard | set in the container |
| `PARLEY_MAX_ATTACHMENT_MB` | Largest attachment | `25` |
| `PARLEY_RETENTION_DAYS` | Days of inactivity before deletion | `7` |
| `PARLEY_WEBHOOK_RETRIES` | Retries for a failed notice | `2` |
| `PARLEY_SESSION_HOURS` | Idle sign-in limit | `12` |
| `PARLEY_SESSION_MAX_DAYS` | Longest sign-in | `30` |

A value saved under **Settings** in the dashboard replaces the retention and retry variables.

## Updating

Back up first, then rebuild from the new version and restart. A dashboard page left open says **Parley was updated** and offers **Reload**. Read the [changelog](../CHANGELOG.md) for upgrade warnings.
