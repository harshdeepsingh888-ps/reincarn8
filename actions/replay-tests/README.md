# Reincarn8 replay tests (GitHub Action)

Runs your cassette tests offline in GitHub Actions, and shows each replay in the job summary. It does four things:
1. runs your test command with `REINCARN8_RECORD=none`, so a missing cassette fails instead of recording one;
2. writes a summary of every replay to the job summary;
3. uploads the JSON reports as an artifact;
4. if you give it your Reincarn8 server, sends the results there, which keeps their history.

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
| `server` | none | The address of your Reincarn8 server, to [keep the results](#keep-the-results) there |
| `api-key` | none | An API key of the project to keep them in, from a secret. Without it nothing is sent |

The summary and the sending run with the runner's Node.js, so a Python job needs no `setup-node`.

The workflows below pin the action to a release tag, `@v0.5.1`, the release of `@reincarn8/sdk` and
`@reincarn8/cli` it shipped with. `@master` follows unreleased changes.

Your project lists the SDK among its dependencies as usual (`@reincarn8/sdk` in `package.json`, `reincarn8` in
`requirements.txt`), so the install step that runs your tests installs it too.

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

      - uses: harshdeepsingh888-ps/reincarn8/actions/replay-tests@v0.5.1
        with:
          command: npm test
```

`command` is whatever runs your cassette tests: `npm test`, or a script that runs only them, such as the example's
`npm run test:replay`.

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

      - uses: harshdeepsingh888-ps/reincarn8/actions/replay-tests@v0.5.1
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

## Keep the results

With `server` and `api-key`, **Tests** in the web UI of your server lists every run of the tests, and shows for each
which failed and why, and what is new since the run before:

```yaml
      - uses: harshdeepsingh888-ps/reincarn8/actions/replay-tests@v0.5.1
        with:
          command: npm test
          server: https://reincarn8.example.com
          api-key: ${{ secrets.REINCARN8_API_KEY }}
```

- **The key** is an API key of the project, from **Settings**, **API keys** in the web UI, saved as a secret of the
  repository. GitHub gives no secrets to a pull request from a fork, so nothing is sent for one.
- **The server** must be one that GitHub's runner can reach, so not `localhost`.
- **What is sent** is each test's name, status, duration, numbers and first failure, with the branch, the commit, its
  title and a link to the job. A failure can quote what was recorded. The replays themselves are not sent.
- **It never fails the job.** When the results can't be sent, the job has a warning that says why.

With another CI, see [Keep the results](../../docs/TESTING.md#keep-the-results).

## In this repository

[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) runs the action on the two example agents
(`examples/basic-agent` and `examples/study-agent`) with `command: npm run test:replay`. In a monorepo, set
`working-directory` to the package and give each use its own `artifact-name`.
