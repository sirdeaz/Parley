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
