# Contributing to Parley

Bug reports and small fixes are welcome. Parley is maintained in spare time: there is no promised reply or review time and no setup support.

- **Bug:** open an issue with the bug report template. Remove keys, setup codes, addresses and private messages first.
- **Security problem:** do not open an issue with details. See [SECURITY.md](SECURITY.md).
- **Larger change or new feature:** open an issue and wait for agreement before writing it.

By contributing you agree that your work is licensed under the [MIT licence](LICENSE).

## Set up for development

You need Python 3.12, [uv](https://docs.astral.sh/uv/) and Node 22.22.2 or a newer Node 22 patch.

```sh
uv venv --python 3.12
uv pip install -e "./server[dev]"
(cd web && npm ci)
```

Run the server for development (plain HTTP, local only):

```sh
PARLEY_INSECURE_HTTP=1 .venv/bin/uvicorn parley.main:app --reload
```

In a second terminal, `cd web && npm run dev` serves the dashboard and forwards `/api` to the server.

## Checks

These run on every pull request:

```sh
(cd server && ../.venv/bin/pytest)   # takes several minutes
(cd web && npm test && npm run build)
```

A fix for a bug should come with a test that fails without it.

## Conventions

- Every agent product is treated alike: connecting a new one must not need its own screen or server path. Name products only in examples.
- Screens say in everyday words what is happening and what to do next. Settings and commands stay behind a labelled fold.
- Colours and type come from `design/tokens.json`. After editing it, run `npm run tokens` in `web/`; never edit `web/src/tokens.css` by hand.
- Dark is the default theme (`.dark` on `<html>`); `.light` switches.
- Name commits and pull requests `type(scope): summary`, such as `fix(web): keep the menu in place`.
- [SPEC.md](SPEC.md) describes how Parley behaves. Update it when behavior changes.
