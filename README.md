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
