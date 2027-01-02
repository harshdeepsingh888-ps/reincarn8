# Security policy

## Supported versions

Fixes go into the next release, and only the latest release of each is supported:

- `@reincarn8/sdk`, `@reincarn8/cli` and `@reincarn8/mcp` on npm;
- `reincarn8` on PyPI;
- the server image `ghcr.io/harshdeepsingh888-ps/reincarn8-server`, its `latest` tag.

If you run the server from a clone, keep it up to date with `master`.

## Reporting a vulnerability

Please report it privately, not in a public issue:

1. Open the repository's [Security tab](https://github.com/harshdeepsingh888-ps/reincarn8/security).
2. Choose **Report a vulnerability**.

Say what an attacker can do, how to reproduce it, and which commit you used. Leave out real API keys and real trace data.

If the button isn't there, open an issue that only asks for a private way to report a security problem, with no details.

## In scope

- The server: the API, accounts, sessions and links, API keys, the separation between projects for a key, and between workspaces for a person. Signing in with GitHub or Google, on a server that has it set up.
- The web UI, above all anything in a recorded trace that runs as code, leaks the API key or acts as the person signed in.
- The TypeScript and Python SDKs, the CLI, the MCP server (`@reincarn8/mcp`) and the GitHub Action.
- The Dockerfile, the published server image, `docker-compose.full.yml` and `docker-compose.image.yml`.

## Not in scope

These are how Reincarn8 is meant to work:

- An API key can read and write every trace in its project. Keys have no smaller permissions.
- Everyone in a workspace can read every project in it and make API keys for it. A server has one workspace, unless people [sign in with GitHub or Google](docs/SELF_HOSTING.md#signing-in-with-github-or-google): then anyone who can reach it can sign up, and gets a workspace of their own. Only the owner manages people and revokes others' keys. See [Accounts](docs/SELF_HOSTING.md#accounts).
- Whoever can read the server's log can use what it prints: the first API key, and the link that makes the owner's account until somebody has made it. Whoever can run commands on the server can read its database.
- Traces hold whatever the agent sent and received, secrets included, and are stored unencrypted in PostgreSQL. The SDKs' [`mask`](packages/sdk/README.md#mask) option hides secrets and personal data before they leave the agent's process; it is off unless you set it, and finds only what has a known form or name. See [Secrets](docs/TESTING.md#secrets) for what to keep out of recordings.
- An origin listed in `REINCARN8_CORS_ORIGINS`, or any with `*`, can call the API from a visitor's browser. It still needs an API key: a browser sends the session's cookie to the server's own pages only. By default no other origin can.
- A server exposed without TLS, or a database opened to the network. See [Self-hosting](docs/SELF_HOSTING.md#behind-a-reverse-proxy).
- `docker-compose.yml`, which is a development database with a known password, reachable from your own machine only.
