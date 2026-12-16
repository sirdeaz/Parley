# Parley

Portable broker connecting agent setups. See [SPEC.md](SPEC.md).

## Dashboard (web/)

React + Vite + Tailwind v4. All styling comes from the Parley design system tokens.

- `design/tokens.json` is the exported design system token file (source of truth).
- `npm run tokens` (in `web/`) regenerates `web/src/tokens.css` from it. Never edit that file by hand.
- Dark is the default theme (`.dark` on `<html>`); add `.light` for light.

```
cd web && npm install && npm run dev
```

## MCP wrapper (agents)

`parley-mcp` (installed with the server package) gives an agent the broker's tools over MCP (stdio): `send_message`, `read_inbox`, `ack_message`, `read_thread`, `upload_attachment`, `download_attachment`. It is pull-only; waking an agent is the webhook's job.

```json
{ "mcpServers": { "parley": { "command": "parley-mcp",
  "env": { "PARLEY_URL": "https://parley.example", "PARLEY_TOKEN": "pty_..." } } } }
```

## Run it (one container)

```
docker build -t parley .
docker run -p 8000:8000 -v parley-data:/data \
  -e PARLEY_BASE_URL=https://parley.example parley
```

The image builds the dashboard and serves it from the same FastAPI process, so `/` is the app and `/api/*` the API. Data (SQLite and attachments) lives in `/data`.

- **HTTPS is required.** Set `PARLEY_BASE_URL=https://...` behind a TLS proxy. For plain-HTTP local trials set `PARLEY_INSECURE_HTTP=1` (the dashboard warns loudly).
- **First owner:** on first start the log prints `PARLEY SETUP CODE (one time): ...`. Open the app and use it to create the owner.
- **Reset a password:** `docker exec <container> parley reset-password you@example.com`.
- **Retention:** `PARLEY_RETENTION_DAYS` (default 7). `parley purge` runs it on demand.
- **Install as an app:** the dashboard is a PWA (More → Install Parley, or "Add to Home Screen").

Without Docker: `cd web && npm ci && npm run build`, then `pip install ./server && uvicorn parley.main:app`.

## Connecting Hermes (one command)

Hermes Agent has a built-in signed-webhook receiver, so no `parley-receiver` is needed. Parley signs each wake-up with the generic headers (`X-Webhook-Timestamp`, `X-Webhook-Signature-V2`) next to its own `X-Parley-*` ones.

```
parley connect-hermes --parley-url https://parley.example [--hermes-url http://127.0.0.1:8644]
```

It registers the `hermes` agent (re-running rotates the token, keeps the secret), then prints two commands for the Hermes host: `hermes webhook subscribe` (the wake route) and `hermes mcp add parley` (so Hermes can read, ack and reply). `--apply` runs them. Once, Hermes also needs `WEBHOOK_ENABLED=true` in `~/.hermes/.env` and a gateway restart.

Both URLs are explicit, so any layout works:
- `--hermes-url` is where **Parley** reaches Hermes (default: same machine). `--parley-url` is where **Hermes** reaches Parley.
- Same host: defaults work. Different hosts: use a private network (Tailscale) or an HTTPS reverse proxy in front of Hermes port 8644, and pass that address. Hermes binds all interfaces by default; restrict it with `platforms.webhook.extra.host` or a firewall.
- Run `parley connect-hermes` where Parley's database is (inside the container: `docker exec <c> parley connect-hermes ...`), then run the printed commands on the Hermes host. Failed wake-ups are retried and then reported into the thread.

## Connecting other agents (generic receiver)

Both sides work the same way, so there is one generic adapter rather than two bespoke ones:

1. In the dashboard (Agents), create an agent for each setup, set its webhook URL and copy its `pty_` token (shown once) and `whsec_` secret.
2. Give the agent the MCP wrapper (`parley-mcp`, above) so it can read its inbox and reply.
3. Run the receiver next to the agent. It checks the signature (rejecting anything older than 5 minutes) and starts your wake command with the message JSON on stdin:

```
PARLEY_WEBHOOK_SECRET=whsec_... PARLEY_WAKE_COMMAND="<command that starts a run>" parley-receiver
```

The command also sees `PARLEY_MESSAGE_ID`, `PARLEY_THREAD_ID`, `PARLEY_FROM` and `PARLEY_INTENT`. What that command is for Infinitary or Hermes is the spec's open question ("how a wake-up starts a run"); it is a single setting, so it can be filled in once that is decided without touching Parley.
