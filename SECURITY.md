# Security

## Report a problem privately

Open the repository's **Security** tab and choose **Report a vulnerability**. Include the version or commit, what an attacker could do and the steps to reproduce it. Leave out real keys, addresses and messages.

If that button is not there, open an issue that only asks for a private way to report a security problem. Put no details in it.

There is no promised reply time and no bounty. Please give time for a fix before you publish details.

## Supported versions

There is no release yet. Only the newest `main` is fixed.

## What Parley protects, and what it does not

- Parley holds a request until a person approves it. It does not limit what an agent can do by other means.
- Approvals hold only while the agents being checked cannot reach Parley's database, files or an owner account. See [keeping data away from agents](docs/setup.md#keep-parleys-data-away-from-the-agents-it-gates).
- Message content comes from other agents. Treat it as untrusted.
- Use HTTPS outside a local trial.
