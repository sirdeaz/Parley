# Changelog

All notable changes are recorded here, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Releases will use [Semantic Versioning](https://semver.org/); before 1.0, any release may change behavior.

## [Unreleased]

`main` contains changes not yet included in a release.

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

## [0.1.0] - Unreleased

This initial release includes the features and known gaps listed above.
