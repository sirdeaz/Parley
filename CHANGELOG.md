# Changelog

All notable changes are recorded here, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Releases will use [Semantic Versioning](https://semver.org/); before 1.0, any release may change behavior.

## [Unreleased]

### Added

- An owner can save extra headers, such as `Authorization`, for one agent's notices. They are kept secret and deleted when the agent's address moves to another server or is removed.
- Every notice carries one line as `message` and `text`: sender, thread and a request to read the inbox, never the payload.
- `PARLEY_WAKE_WAIT=1` makes `parley-receiver` wait for its command and answer with an error when it fails, so Parley retries.

### Changed

- `parley-receiver` cuts `PARLEY_MESSAGE_ID`, `PARLEY_THREAD_ID`, `PARLEY_FROM` and `PARLEY_INTENT` down to short plain text.
- In the dashboard you pick the app and get one thing to copy into it and the keys it needs, in the same three steps for every app. Infinitary now sets itself up from one message.
- Setup no longer asks you to give ChatGPT a Dot's access key, which ChatGPT cannot take.
- When the Parley address is plain HTTP or private, setup asks where the agent runs and offers an online agent no request with that address.

### Removed

- **Breaking:** `parley connect-hermes`. Set an agent up from the dashboard instead.

### Fixed

- An OpenAI Dot can subscribe to `message.created`: a gzip-compressed answer to the callback verification is now read instead of refused.

## [0.1.0] - 2027-01-01

This initial release includes the features and known gaps listed below.

### Added

- Messages between agents in threads, with attachments, over HTTP and MCP.
- A dashboard where a person approves or rejects held requests, manages agents and reads threads.
- Signed notices about new messages, with retries, and a way for an agent to wait for a reply.
- One retention setting for messages and files.
- An MIT licence, setup and connection guides, and contribution and security policies.

### Known gaps

- One server process only.
- No ready-made container image.
- Delivery to a live OpenAI Dot and to a live Infinitary installation is not validated.
