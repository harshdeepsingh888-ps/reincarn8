# @reincarn8/mcp

An [MCP](https://modelcontextprotocol.io) server for [Reincarn8](https://github.com/harshdeepsingh888-ps/reincarn8). It
lets a coding agent, such as Claude Code, look into the runs your own agent recorded:
- find the run that failed, and the step it failed at;
- read that step's input, output and error;
- get the script that replays the run from that step.

It only reads. It never runs your agent, and it changes nothing on the server.

It runs on Node 20 or later, on your machine: the coding agent starts it and talks to it over stdin and stdout.

> **Note:** On Node older than 22.12, npm may print an engine warning for `@hono/node-server`. It is harmless: that package
> belongs to the MCP SDK's HTTP transport, which this server never loads.

## Set it up

You need a running Reincarn8 server and an API key of the project your runs are in
([quickstart](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/README.md#quickstart-the-first-10-minutes)).

<!-- pre-release-note: npm -->
> **Note:** This package is not published yet, so `npx @reincarn8/mcp` does not work. Until it is, run it from a clone
> of the repository. Build it once:
>
> ```bash
> # in the clone
> npm install
> npm run build -w @reincarn8/mcp
> ```
>
> Then, wherever this page has the command `npx -y @reincarn8/mcp`, use `node` with the file's full path instead:
>
> ```bash
> node /path/to/reincarn8/packages/mcp/bin/reincarn8-mcp.js
> ```

### Claude Code

In your agent's project:

```bash
claude mcp add --env REINCARN8_API_KEY=at_your_key --transport stdio reincarn8 -- npx -y @reincarn8/mcp
```

Then ask, for example: "Why did my last agent run fail? Look in Reincarn8."

If your server is not at `http://127.0.0.1:4000`, add `REINCARN8_BASE_URL=https://your-server` after the key, separated by a
space.

### A project file

To share the setup with everyone who works on the project, put it in `.mcp.json` at the project's root. Claude Code
replaces `${REINCARN8_API_KEY}` with the variable from your shell, so the key itself is not in the file:

```json
{
  "mcpServers": {
    "reincarn8": {
      "command": "npx",
      "args": ["-y", "@reincarn8/mcp"],
      "env": {
        "REINCARN8_API_KEY": "${REINCARN8_API_KEY}",
        "REINCARN8_BASE_URL": "http://127.0.0.1:4000"
      }
    }
  }
}
```

Other MCP clients take the same command, arguments and variables, in a settings file of their own. If yours does not
replace `${...}`, write the key there, and keep that file out of git.

### Settings

It reads them from the environment the client gives it, and not from a `.env` file:

| Variable | Meaning |
| --- | --- |
| `REINCARN8_API_KEY` | An API key of the project your runs are in. Required |
| `REINCARN8_BASE_URL` | The server. Default `http://127.0.0.1:<PORT>` |
| `PORT` | The port of that default. Default 4000 |

If the key is missing or the URL is wrong, the server still starts, and the first tool call says what to fix.
`npx -y @reincarn8/mcp --help` and `--version` (or `-h` and `-v`) print the help and the version.

## Tools

All five are marked read-only.

| Tool | Takes | Gives |
| --- | --- | --- |
| `list_traces` | `status` (`ok` or `error`), `name`, `limit` (1 to 100, default 20), all optional | The latest runs, one a line: id, name, status, start, duration, spans, tokens, cost |
| `get_trace` | `traceId` | The run as a tree of steps, with each step's span id: the same text as `reincarn8 inspect` |
| `get_span` | `traceId`, `spanId` | One step's error, input, output and attributes |
| `find_failure` | `traceId` | The span where the run failed, as the server computes it, its error, and the path to it. Failed calls that the run recovered from are listed apart |
| `replay_snippet` | `traceId`, `spanId`, `language` (`typescript` or `python`, default `typescript`) | The script that replays the run from that step, the same as the viewer's **Replay from here** |

- **Large recordings are cut.** `get_span` and `find_failure` give about 20 KB of recorded data at most, and `get_trace` about 40 KB of
  the tree. A cut answer says how much is missing. The viewer shows everything.
- **The failed step is not always the one to change.** `find_failure` reads the recording and runs nothing. To find which step to change, use
  [`r8.findBreak` or `r8.find_break`](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/REPLAY.md#find-where-it-broke)
  in your own project: it runs your fixed agent from one step after another.
- **`replay_snippet` only writes the script.** Running it runs your agent: the calls before the chosen step are served
  from the recording, and that step and everything after it run live. See
  [REPLAY.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/REPLAY.md).

## What the coding agent sees

- **Recorded data goes to the coding agent's model.** That is the prompts, model output, tool results and errors in the traces it opens. Use a
  key of a project whose data may go there. A key only reaches its own project.
- **Recorded text can hold instructions,** for example from a web page your agent read. The server tells the coding
  agent to treat what traces hold as data, but that is no guarantee: keep its approval prompts on for commands and edits.
- **The API key** is sent only to `REINCARN8_BASE_URL`, and is never printed.

## License

MIT
