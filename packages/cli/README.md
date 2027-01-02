# @reincarn8/cli

The command line for [Reincarn8](https://github.com/harshdeepsingh888-ps/reincarn8):
- download a recorded trace as a cassette file;
- print a cassette as a tree of spans;
- record the runs of a downloaded file on another server.

It runs on Node 20 or later and has no dependencies.

```bash
npm install --save-dev @reincarn8/cli
```

Then `npx reincarn8` in your project runs it. In a folder without it installed, `npx reincarn8` runs `reincarn8`, a
placeholder package that only points here; `npx -p @reincarn8/cli reincarn8 <command>` runs this one without
installing it. Inside a clone of the Reincarn8 repository, after `npm install` and `npm run build` at the root,
`npx reincarn8` runs the workspace's own copy.

## Commands

```bash
npx reincarn8 pull <traceId> [-o <file>]
npx reincarn8 inspect <file>
npx reincarn8 import <file> [--project <name>]
npx reincarn8 doctor [--allow-insecure]
npx reincarn8 --help
npx reincarn8 --version
```

- `-o <file>` is short for `--output <file>`.
- `--help` (or `-h`, or `help`) prints the help, and so does `--help` or `-h` after `pull`, `inspect`, `import` or `doctor` (before a
  `--`, after which it is an argument). With no command at all, the help is printed and the exit code is `2`.
- `--version` (or `-v`) prints this package's version.

A folder install puts `reincarn8` in `node_modules/.bin`, not on your `PATH`: run it with `npx`, or from an npm
script.

### pull

`pull` reads these from your shell, or else from the `.env` in the current
folder (only these keys; a value set in the shell wins):

| Variable | Meaning |
| --- | --- |
| `REINCARN8_API_KEY` | An API key of the trace's project. Required |
| `REINCARN8_BASE_URL` | The server. Default `http://127.0.0.1:<PORT>` |
| `PORT` | The port of that default, as the server's `.env` sets it. Default 4000 |

`pull` downloads `GET /v1/traces/<traceId>/cassette`. It writes the file to:

```text
.reincarn8/cassettes/<root span name>-<first 8 characters of the trace id>.cassette.json
```

Use `-o` to name another file. The file is pretty JSON with LF line
endings, ready to commit and to replay with `cassetteTest` from
`@reincarn8/sdk/testing`.

The file is written whole or not at all: to `.<name>.<pid>.tmp` beside it,
then renamed over it. A failed pull leaves the file that was there, and so
does Ctrl-C or SIGTERM while it writes (exit 130 or 143). A process killed
with SIGKILL, which cannot be caught, can leave that `.tmp` file: the old
file is intact, and the `.tmp` can be deleted.

### inspect

```text
$ npx reincarn8 inspect examples/basic-agent/test/cassettes/weather.cassette.json
Trace 1e3c341848819168e79f56a80a1be697  weather-agent  ok  4 spans  103 ms
`- agent  weather-agent  ok  [ea1b4969e04d82b6]
   |- llm  chat gpt-4o-mini (gpt-4o-mini-2024-07-18)  ok  62 in / 18 out tokens  [ff04e73373a72785]
   |- tool  get_weather  ok  [9fa7c7d07587c5ec]
   `- llm  chat gpt-4o-mini (gpt-4o-mini-2024-07-18)  ok  104 in / 21 out tokens  [cfefae53013ff05e]
```

Each line ends with the span's id, whole, in brackets: paste it as `fromSpanId` to replay from that span.

### import

`import` records the runs of a file from the viewer (**Usage**, **Download the runs**) in the project of
`REINCARN8_API_KEY`. It reads the same settings as `pull`. So runs move from one Reincarn8 server to another, or into
another project:

```text
$ npx reincarn8 import "Main runs 2026-12-28.jsonl" --project quiz-agent
Recorded 1,132 steps in 61 runs.
```

- `--project <name>` takes only the runs that were in that project. Without it, every run in the file goes in.
- A run keeps its id and times. A step the project has already is not recorded twice, so an import that stopped midway can
  be run again.
- A run gets its [scores](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/SCORES.md) too, but for those it has: what was said of it since stays.
- When the server is busy, out of reach or fails, `import` tries up to 5 more times, for about half a minute, before it stops.
- Costs that the first server estimated are worked out again by the second, from its own prices.

### doctor

`doctor` checks your setup, one line per check (`ok`, `warn` or `FAIL`), in this order:

- the server URL `pull` would use, and where it came from (`REINCARN8_BASE_URL` or `PORT`, in the shell or in
  `./.env`, or the default);
- whether `GET /health` answers within 3 seconds, with the quickstart's start commands when it doesn't;
- whether `REINCARN8_API_KEY` is set in the shell, only in `./.env` (a warning: the SDK reads only the environment),
  or not at all;
- whether the server accepts the key (`GET /v1/pricing`);
- the transport: over plain `http://` to a host other than this machine (`127.0.0.1`, `::1`, `localhost`) the key
  would travel unencrypted, so `doctor` warns and doesn't send it unless given `--allow-insecure`;
- `REINCARN8_RECORD`: unset or `none` is fine, `missing` or `all` is a warning (tests will record), anything else
  fails;
- this package's and Node's versions.

It never prints any part of the key, and never follows a redirect (a `3xx` is reported as the answer), so the key
can't be forwarded to another server. It exits `0` when no check fails (warnings allowed), `1` when one does. Its
text is the Python CLI's `python -m reincarn8 doctor`, word for word (`fixtures/contract/doctor.json`). With the
server not started:

```text
$ npx reincarn8 doctor
ok    server URL: http://127.0.0.1:4000 (from the default)
FAIL  reachable: http://127.0.0.1:4000/health: connection refused
      Start it from the root of a clone of the repository, as the README's quickstart does:
        docker compose up -d --wait
        npm start
      (the quickstart's steps 1 to 4: the first time, create .env and run npm install, npm run build and
      npm run db:migrate before npm start)
ok    API key: REINCARN8_API_KEY is set in the environment
warn  key accepted: skipped: the server didn't answer
ok    transport: http to this machine (loopback)
ok    record mode: REINCARN8_RECORD is not set: cassette tests replay
ok    versions: @reincarn8/cli 0.6.0, Node 22.12.0
1 check failed.
```

A refused connection, a timeout and an unknown host read the same on every system; the versions are yours. A
`user:password@` in `REINCARN8_BASE_URL` fails the first check, since neither the CLI nor the SDKs can use one, and
then nothing is sent. An empty `REINCARN8_API_KEY` in the shell fails the key check, as it hides any key in `./.env`.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Done |
| `1` | The command failed, or a `doctor` check failed. The message says why: 401 (wrong key), 404 (no such trace in the key's project), 409 (the trace is incomplete or cannot be replayed), an unreachable server, a file that is not a cassette, or one that `import` can't read or the server refuses |
| `2` | Wrong arguments: no command (the help is printed), an unknown command or option, an option without its value, not exactly one trace id or file, or a trace id that is not 32 hex characters. Or `REINCARN8_API_KEY` is not set |

## License

MIT
