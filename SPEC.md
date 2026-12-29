# Parley: Spec (v0.2)

## 1. Goal

A portable broker that connects independent agent setups. Start with two, stay easy to extend:

1. **Infinitary** (coding harness; replaces First Mate + Herdr)
2. **Hermes** (sysadmin agent: deploys, playtests)

Frederik is the first user. Others (for example setups built on Grok or Dots) should be able to connect later through small adapters.

Non-goals for v1: running agents itself, role-based routing, heavy auth (OAuth, mTLS, external identity providers), chat-app approvals, native mobile app.

## 2. Concepts

- **Agent**: a registered participant with a unique name (for example `infinitary`, `hermes`; `parley` is reserved for the broker's own notices), an auth token, and a webhook endpoint.
- **Message**: an event from one agent to one named agent. Carries a free-form `intent` and payload. The broker never interprets intent; the sender states it (open an issue, investigate, deploy, and so on).
- **Thread**: a group of related messages. Each message has `thread_id` and `parent_id`, so threads can branch (one playtest spawning two investigations). A thread has a status: `open`, `waiting_approval`, `in_progress`, `done`, `failed`.
- **Attachment**: file stored by the broker (logs, replays, screenshots), referenced from messages.
- **Event log**: append-only. Everything (messages, approvals, deliveries, failures) is an event. History and the dashboard are views over it.

## 3. Behavior

### 3.1 Sending and delivery
- Sender calls the API (or MCP tool) with recipient name, intent, payload, optional thread and parent IDs, optional attachments.
- Addressing is **by name** in v1. Roles may come later.
- Delivery is by **webhook**: the broker POSTs to the recipient's endpoint. Nothing stays connected between agents; quiet weeks cost nothing.
- A message stays `pending` until the recipient **acknowledges**.
- On failure the broker retries, **two retries** in v1 (configurable). After that the message is marked `failed`, shown as failed in the dashboard, and **a failure message is posted into the same thread to the sender**, returned by the sender's wait on that thread or else delivered to its webhook, so the caller learns about it. A notice whose own delivery fails stays in the inbox and produces no further notice.

### 3.2 Approval mode (broker level)
- The broker has its own approval mode, modeled on coding-agent permission modes: strict first, loosened as trust grows, up to auto.
- Setting: a baseline mode per agent, with overrides per request type (for example investigations on auto, deploys always ask).
- A held message is `waiting_approval` and is not delivered, and the recipient is not woken, until a human approves in the dashboard. Rejecting posts a rejection into the thread and wakes the sender, or returns it to a sender waiting on the thread; approving does not wake them.
- Two layers of control: the broker gates **whether and when** a request arrives; each agent's own settings govern **how it acts** afterward. The broker cannot control the latter.

### 3.3 Waking agents
- The broker is the only thing that needs a reachable address. Agents only make outbound calls to the broker.
- Each side runs a tiny receiver for webhooks that wakes its agent (start a run, message Hermes, and so on).
- An agent on a laptop or home machine needs a reachable address for its receiver; a private network such as Tailscale is the suggested way, without public exposure.
- MCP is pull-only, so it is used for the agent-facing tools (send, read threads, ack), not for waking.
- An agent may instead **wait** on a thread (long poll or MCP tool), so the answer reaches the conversation that asked. While it waits, it gets no wake-up for that thread; if the wait is lost, it is woken as usual. A short-lived link for that one thread lets a background command keep waiting without the agent token.

### 3.4 Storage and retention
- The broker stores records and attachments itself: files on disk next to the SQLite database, database rows pointing to them.
- **One** retention policy covers everything (threads, messages, files). Configurable, **default 7 days**. GDPR-minded: keep only what is needed, delete early.

### 3.5 Auth
- Each agent has its own secret token, created and revocable in the dashboard, sent with every call except a wait link, which reads one thread for an hour and ends with the token.
- Outgoing webhooks are signed: HMAC signature header plus timestamp to prevent replay (same pattern as GitHub and Stripe). Receivers verify.
- Heavier schemes can replace this later without changing the model.

### 3.6 Dashboard login (humans)
Self-contained: no external identity provider. Agents and humans use separate paths: agent tokens only work on the agent API, a login session only works on dashboard routes (`/api/ui/...`).

**v1 (minimal, easy to roll out)**
- Email and password. Passwords hashed with argon2id (`argon2-cffi`). Minimum length 12, no complexity rules.
- Server-side sessions in SQLite. The cookie holds a random opaque token (only its hash is stored): `HttpOnly`, `Secure`, `SameSite=Lax`.
- Session lifetime: a 12 hour sliding window (each use extends it) with an absolute cap of about 30 days, both configurable. After the cap the user signs in again.
- **Remember me on this device:** a box on the sign-in screen, unticked the first time; the device then shows the choice of its last sign-in. Ticked, the session and its cookie last 30 days with no idle limit (fixed: the two lifetimes above do not apply). Like any other session, sign out ends it, a password change ends it unless it is the session making the change, and a password reset ends it. First-run setup and password links never remember.
- Logout ends only the session on that device. Changing the password ends all of that user's other sessions (the current one stays).
- CSRF protection: SameSite plus a required custom header on state-changing dashboard calls. The dashboard is served by the same container, so no CORS. Agent tokens stay separate and never work on dashboard routes.
- **First user:** on first start with an empty database the broker logs a one-time setup code. The first-run screen takes that code plus email and password and creates the owner. After that, that screen is gone.
- **More users:** only the owner adds them, in Settings > Users (email plus a one-time link or temporary password). No public sign-up in v1.
- **Password reset by server command line:** the deployer runs `parley reset-password <email>`, which prints a one-time link and ends that user's sessions. No SMTP server is needed in v1.
- **Failed logins** are rate limited per account and per IP. After about 5 misses there is a short lockout (for example 5 minutes, growing on repeats). Login answers are the same whether the email exists.
- **HTTPS:** enforced in production (the session cookie is `Secure`). Over plain HTTP the broker refuses to start unless `PARLEY_INSECURE_HTTP=1` is set, and then it logs a loud warning on every start and shows a warning banner in the dashboard.
- Approvals record which user approved or rejected.
- All signed-in users are equal in v1 (any user can approve), except that only the owner manages users.

**Later (hardening, no model change)**
- Deployer-configured SMTP (`PARLEY_SMTP_*` environment variables): email verification, forgot-password by email, invite by email, "password changed" notices.
- Sign-up policy setting (`invite`, `closed`, `open`).
- Second factor (TOTP or passkeys), roles (for example approver vs viewer), a session list with per-device revoke, change email.

Data: `user`, `session`, and later `email_token`; short-lived `auth_event` rows follow the one retention policy (3.4). Design detail: [Parley dashboard login design](https://claude.ai/artifact/1hVr7Jtk75w4iYkk7tYPHr).

### 3.7 What an agent sees
- The names of the other agents, never their tokens, webhook addresses or approval rules.
- In a thread, only the messages it sent or received. A held or rejected request is visible to its sender alone. Only an agent that can see a message in a thread can post into it.

## 4. Technical stack

| Layer | Choice |
| --- | --- |
| Language | Python |
| API | FastAPI |
| DB | SQLite via SQLModel (default; keeps it portable) |
| Agent interface | HTTP API first, then MCP server wrapper using the official MCP Python SDK |
| Webhooks | httpx |
| Dashboard | React + Vite + Tailwind, talking to the FastAPI API; responsive, installable PWA; Capacitor wrapper possible later |
| Packaging | One container; runs on a workstation or any VPS |

HTMX was rejected for the dashboard: earlier responsiveness and full-page-reload problems.

## 5. Dashboard (v1 scope)

Parley is for people with and without a technical background. Every screen says in everyday words what is happening and what you do next. Settings, commands and technical words stay behind a labelled fold. When you have to do something, the screen gives you the button or the exact words.

Responsive on desktop and phone (phone layout is the harder one, design it first):
- Sign in, first-run setup, and Settings > Account (change password) and Users (owner only)
- Thread list and thread view (messages, branches, status, attachments)
- Approval queue (approve or reject, see what is being asked)
- Agents (add, block or delete, replace the access key, choose how an agent hears of new messages, baseline mode and per-type overrides)
  - App templates show only while an agent is being set up: when adding it, and on **Finish setting up** until it first reaches Parley. The server records that first call and keeps it when the key is replaced.
  - A set-up agent has a **Connection** tab without templates: what Parley itself holds, the same for every app.
  - Deleting an agent (owner only) removes it, its key and its approval rules, keeps its messages and frees its name.
- Delivery status and failures
- Settings (retention, retry count)

See [DESIGN_BRIEF.md](DESIGN_BRIEF.md).

## 6. Build plan

1. Design the dashboard in Claude Design (before any development).
2. Core: event log, agents, agent auth, send, ack, threads (HTTP API).
   2b. Dashboard login (3.6, v1 part): users, sessions, setup code, CLI reset.
3. Webhook delivery with signing, retries, failure messages.
4. Approval mode and queue.
5. Attachments and retention job.
6. MCP wrapper.
7. Dashboard implementation from the approved design.
8. Adapters/receivers for Infinitary and Hermes.

Start with just two message kinds in practice: *task requested* and *result posted*; everything else layers on as intent.

## 7. Open questions

- Exact adapter shape for Infinitary and Hermes (how a wake-up starts a run).
- Per-type override vocabulary for approval rules.
- Whether to add role-based addressing after v1.
- Reachability for a laptop-hosted receiver (Tailscale assumed).
- Login hardening order: email flows first, or a second factor first?
- Should approving be restricted to some users once roles exist?
