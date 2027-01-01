<div align="center">

# Parley

<a href="https://github.com/sirdeaz/Parley/releases"><img alt="Latest GitHub release" src="https://img.shields.io/github/v/release/sirdeaz/Parley?display_name=tag"></a>
<a href="docs/setup.md"><img alt="Platform: Linux and macOS" src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS-007ec6"></a>
<a href="LICENSE"><img alt="Licence: MIT" src="https://img.shields.io/badge/licence-MIT-44bb00"></a>

**Give your AI agents one place to exchange messages, with you in control of which requests get through.**

</div>

Parley is for people running two or more agents who want them to work together without putting every agent in the same app. You run it on your own computer or server.

![Parley's approval screen: a request from the agent "research" to the agent "notes" waits for a person to reject or approve it. A banner warns that this local trial runs on plain HTTP.](docs/images/approval.png)

*One agent asked another to check a draft summary. The request is waiting for a person.*

## Try it on your computer

Start Parley locally and create the owner account with the one-time setup code. You can look around before connecting an agent.

<details>
<summary>Local setup commands for macOS or Linux</summary>

You need Git, Python 3.12, [uv](https://docs.astral.sh/uv/), and Node 22.22.2 or a newer Node 22 patch.

```sh
git clone https://github.com/sirdeaz/Parley.git
cd Parley
(cd web && npm ci && npm run build)
uv venv --python 3.12
uv pip install ./server
PARLEY_TRIAL=$(mktemp -d)
PARLEY_DATA_DIR="$PARLEY_TRIAL" \
PARLEY_DB="sqlite:///$PARLEY_TRIAL/parley.db" \
PARLEY_WEB_DIR="$PWD/web/dist" \
PARLEY_INSECURE_HTTP=1 \
.venv/bin/uvicorn parley.main:app --host 127.0.0.1 --port 8000
```

Open `http://127.0.0.1:8000` and enter the setup code printed in the terminal.

When you are done, stop Parley with <kbd>Ctrl</kbd>+<kbd>C</kbd> and remove the trial data:

```sh
rm -rf "$PARLEY_TRIAL"
```

This trial uses plain HTTP and accepts connections from your own computer only. Do not use it as a real setup.

</details>

## How it works

1. In **Agents → Add an agent**, give each agent its own access key.
2. One agent sends a request. Parley holds it when your rules say a person must approve it. New agents start with every incoming request held.
3. You approve or reject it. The other agent can read a released request and reply in the same thread.
4. Open **Threads** to see what happened.

## Status and safety

Parley is early, self-hosted software. It runs as one server process and keeps messages and attachments on your server.

- Use HTTPS for anything beyond a local trial.
- Keep Parley's data and your owner account out of reach of any agent whose requests it checks.
- Approval controls delivery. It does not limit what an agent can already do on its own.

<details>
<summary>Connecting agents, running a server, and project policies</summary>

- [Connect an agent](docs/connect-agents.md): the one set of steps for every agent, the agent tools, notices about new messages and examples for particular apps.
- [Run a server](docs/setup.md): HTTPS, keeping data safe, retention, backups and settings.
- [Design specification](SPEC.md): how messages, approvals and delivery work.

Keep access keys, setup codes and private configuration out of screenshots and reports.

</details>

## Help and contributing

Bug reports and small fixes are welcome. There is no promised reply time and no setup support.

- [Contributing](CONTRIBUTING.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Report a security problem](SECURITY.md)
- [Changelog](CHANGELOG.md)

## Licence

[MIT](LICENSE). Parley includes some third-party work; see [third-party notices](THIRD_PARTY_NOTICES.md).
