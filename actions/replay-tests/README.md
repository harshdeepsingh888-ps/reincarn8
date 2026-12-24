# Reincarn8 replay tests (GitHub Action)

Runs your cassette tests offline in GitHub Actions, and shows each replay in the job summary. It does three things:
1. runs your test command with `REINCARN8_RECORD=none`, so a missing cassette fails instead of recording one;
2. writes a summary of every replay to the job summary;
3. uploads the JSON reports as an artifact.

It works for TypeScript tests (`cassetteTest` from `@reincarn8/sdk/testing`) and Python tests (`cassette_test`,
`acassette_test` or the `reincarn8_cassette` fixture from `reincarn8.testing`). Both write their reports to
`REINCARN8_REPORT_DIR`, which the action sets. See [docs/TESTING.md](../../docs/TESTING.md) for writing the tests.

## Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `command` | (required) | The command that runs the tests, such as `npm test` or `python -m pytest` |
| `working-directory` | `.` | Where to run the command |
| `report-dir` | `.reincarn8/reports` | Where the tests write their reports (`REINCARN8_REPORT_DIR`), relative to `working-directory` |
| `artifact-name` | `reincarn8-replay-reports` | The uploaded artifact's name. Give each use of the action in one job its own |

The summary step runs `summary.mjs` with the runner's Node.js, so a Python job needs no `setup-node`.

## The SDK must be installable in CI

<!-- pre-release-note: npm pypi -->
`@reincarn8/sdk` and the Python SDK are not published to npm or PyPI yet. Your CI has to install them the way you
do locally, from the Reincarn8 repository. The workflows below do that. Once the packages are published, a plain
`npm ci` or `pip install -r requirements.txt` does it, and those steps go.

## TypeScript

```yaml
name: replay tests
on: [push, pull_request]

jobs:
  replay-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: npm
      - run: npm ci

      # pre-release-note: npm
      # @reincarn8/sdk is not on npm yet: build it from the Reincarn8 repository.
      - uses: actions/checkout@v7
        with:
          repository: harshdeepsingh888-ps/reincarn8
          path: .reincarn8-src
      - run: npm ci && npm run build -w @reincarn8/sdk
        working-directory: .reincarn8-src
      - run: npm install --no-save ./.reincarn8-src/packages/sdk

      - uses: harshdeepsingh888-ps/reincarn8/actions/replay-tests@master
        with:
          command: npm test
```

`command` is whatever runs your cassette tests: `npm test`, or a script that runs only them, such as the example's
`npm run test:replay`. Keep `.reincarn8-src` out of your test runner's search path if it looks for tests everywhere.

## Python

```yaml
name: replay tests
on: [push, pull_request]

jobs:
  replay-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-python@v7
        with:
          python-version: "3.12"
      - run: python -m pip install -r requirements.txt

      # pre-release-note: pypi
      # reincarn8 is not on PyPI yet: install it from the Reincarn8 repository.
      - run: python -m pip install "git+https://github.com/harshdeepsingh888-ps/reincarn8#subdirectory=python"

      - uses: harshdeepsingh888-ps/reincarn8/actions/replay-tests@master
        with:
          command: python -m pytest -q
```

The pytest plugin comes with the package, so the `reincarn8_cassette` fixture needs no setup. Don't pass
`--reincarn8-record` in `command`: under pytest it wins over the action's `REINCARN8_RECORD=none`, so the tests would
record, and call your real models, in CI.

## What the job summary shows

A table with one row per cassette test:

```text
### Reincarn8 replay tests

2 of 3 passed.

| Test | Status | Calls | Divergences | Duration |
| --- | --- | --- | --- | --- |
| weather | ✅ passed | 3 cached, 1 live, 0 blocked | 0 | 41 ms |
| refund | ❌ failed | 2 cached, 1 live, 0 blocked | 1 | 38 ms |
| new-flow | ❌ failed |  | 0 | 2 ms |
```

- **Calls:** what the replay served from the cassette (`cached`), ran (`live`; the root call, and anything after a
  replay point) and refused (`blocked`).
- **Divergences:** where the replay did not follow the cassette.
- **Each failed test** gets a section below the table with its first failure. That is a divergence, a failed
  expectation, the run's own error (`the run threw ...`), or a missing cassette, which was never recorded.

When no report was written, the summary says so. That usually means the tests don't use the cassette helpers, or
write their reports elsewhere than `report-dir`.

The reports are uploaded as the `artifact-name` artifact, even when the tests fail. Each one is the JSON a test
wrote, with the whole replay in it.

## In this repository

[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) runs the action on the two example agents
(`examples/basic-agent` and `examples/study-agent`) with `command: npm run test:replay`. In a monorepo, set
`working-directory` to the package and give each use its own `artifact-name`.
