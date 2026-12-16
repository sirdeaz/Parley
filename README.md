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
