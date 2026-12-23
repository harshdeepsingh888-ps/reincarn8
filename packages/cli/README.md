# @reincarn8/cli

The command line for [Reincarn8](https://github.com/harshdeepsingh888-ps/reincarn8):
- download a recorded trace as a cassette file;
- print a cassette as a tree of spans.

It runs on Node 20 or later and has no dependencies.

> **Note:** This package is not published yet. npm has an empty placeholder package under its name
> (`0.0.1-bootstrap.0`), so `npm install @reincarn8/cli` succeeds but gives no working command, and `npx reincarn8`
> outside a clone runs the unrelated placeholder package `reincarn8`. Use it from a clone of the repository:
> inside the clone, after `npm install` and `npm run build` at the root, `npx reincarn8` runs the workspace's own
> copy. To use it from your own project, build it in the clone and install the folder:
>
> ```bash
> # in the clone
> npm install
> npm run build -w @reincarn8/cli
>
> # in your project
> npm install --save-dev /path/to/reincarn8/packages/cli
> ```
>
> Then `npx reincarn8` in your project runs it.

Once it is published:

```bash
npm install --save-dev @reincarn8/cli
```

## Commands

```bash
npx reincarn8 pull <traceId> [-o <file>]
npx reincarn8 inspect <file>
npx reincarn8 --help
npx reincarn8 --version
```

- `-o <file>` is short for `--output <file>`.
- `--help` (or `-h`, or `help`) prints the help, and so does `--help` or `-h` after `pull` or `inspect` (before a
  `--`, after which it is an argument). With no command at all, the help is printed and the exit code is `2`.
- `--version` (or `-v`) prints this package's version.

A folder install puts `reincarn8` in `node_modules/.bin`, not on your `PATH`: run it with `npx`, or from an npm
script.

### pull

`pull` reads these from your shell, or else from the `.env` in the current
folder (only these keys; a value set in the shell wins). Node 20.12 or later
reads `.env`; on older Node, set the variables in the shell (the CLI says so
when it finds a `.env` it cannot read):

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
`- agent  weather-agent  ok
   |- llm  chat gpt-4o-mini (gpt-4o-mini-2024-07-18)  ok  62 in / 18 out tokens
   |- tool  get_weather  ok
   `- llm  chat gpt-4o-mini (gpt-4o-mini-2024-07-18)  ok  104 in / 21 out tokens
```

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Done |
| `1` | The command failed. The message says why: 401 (wrong key), 404 (no such trace in the key's project), 409 (the trace is incomplete or cannot be replayed), an unreachable server, or a file that is not a cassette |
| `2` | Wrong arguments: no command (the help is printed), an unknown command or option, an option without its value, not exactly one trace id or file, or a trace id that is not 32 hex characters. Or `REINCARN8_API_KEY` is not set |

## License

MIT
