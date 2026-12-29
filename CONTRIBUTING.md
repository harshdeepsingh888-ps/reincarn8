# Contributing

Bug reports, questions and pull requests are welcome.

- **Something doesn't work:** [open a bug report](https://github.com/harshdeepsingh888-ps/reincarn8/issues/new/choose).
- **A framework or provider is missing:** the same page has a form for it. See first what
  [works today](docs/INTEGRATIONS.md).
- **A security problem:** report it privately, as [SECURITY.md](SECURITY.md) says.

Before a larger change, please open an issue, so that we agree on what it should do before you write it.

## Set up

You need Node.js 20.19 or later (22.12 or later on Node.js 22), and Python 3.10 or later for the Python SDK.

```bash
git clone https://github.com/harshdeepsingh888-ps/reincarn8.git
cd reincarn8
npm ci
npm run build
```

[Layout](README.md#layout) says what each folder holds. To start the server and the viewer from the clone, follow the
[Quickstart](README.md#quickstart-the-first-10-minutes).

For the Python SDK, in a virtual environment:

```bash
cd python
python -m pip install -e ".[dev]"
```

## Check your change

These are the checks CI runs first. None of them needs a database or an API key:

```bash
npm run check:links
npm run typecheck
npm run build
npm test
```

In `python/`:

```bash
python -m ruff check .
python -m pytest -q
```

The server's integration tests and the browser tests need PostgreSQL: see [Tests](README.md#tests). CI runs them on
your pull request too.

## What a pull request needs

- **A test** that fails without the change. `npm test` runs the files each package's `test` script lists, so add a new
  test file to that list; a check fails if one is missing.
- **Both SDKs**, where a change is about what is recorded or how a replay matches. The TypeScript and the Python SDK
  must agree: they share the cases in `fixtures/contract/`. If you can only do one, say so.
- **The docs**: the README of the package you changed, and a line under `## [Unreleased]` in
  [CHANGELOG.md](CHANGELOG.md) if a user would notice the change.
- **No new dependency** without asking in an issue first. The SDKs have none at run time, so that adding them to an
  agent brings nothing else along.

Never put a real API key or real trace data in a test, a fixture or an issue. The SDKs'
[`mask`](packages/sdk/README.md#mask) option hides the usual secrets in a recording.

By contributing, you agree that your work is released under the project's [MIT license](LICENSE).
