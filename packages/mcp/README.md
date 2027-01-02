# @reincarn8/mcp

An [MCP](https://modelcontextprotocol.io) server for [Reincarn8](https://github.com/harshdeepsingh888-ps/reincarn8). It
lets a coding agent, such as Claude Code, look into the runs your own agent recorded:
- find the run that failed, and the step it failed at;
- find the runs that somebody, or a check of yours, marked bad, and why;
- read that step's input, output and error;
- get the script that replays the run from that step;
- compare the replay with the run that failed, and get the test that keeps the fix.

It only reads. It never runs your agent, and it changes nothing on the server.

It runs on Node 20 or later, on your machine: the coding agent starts it and talks to it over stdin and stdout.

> **Note:** On Node older than 22.12, npm may print an engine warning for `@hono/node-server`. It is harmless: that package
> belongs to the MCP SDK's HTTP transport, which this server never loads.

## Set it up

You need a running Reincarn8 server and an API key of the project your runs are in
([quickstart](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/README.md#quickstart-the-first-10-minutes)).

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

All seven are marked read-only.

| Tool | Takes | Gives |
| --- | --- | --- |
| `list_traces` | `status` (`ok` or `error`), `score` (`good`, `bad` or `none`), `name`, `contains` (a text in any step), `replayOf` (a run, for its replays), `from` and `to` (times), `limit` (1 to 100, default 20), all optional | The latest runs, one a line: id, name, status, start, duration, spans, tokens, cost, and whether it is scored good or bad. With `contains`, also the step the text is in and what it says there |
| `get_trace` | `traceId` | The run as a tree of steps, with each step's span id: the same text as `reincarn8 inspect`. Then its [scores](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/SCORES.md), if it has any |
| `get_span` | `traceId`, `spanId` | One step's error, input, output and attributes |
| `find_failure` | `traceId` | The span where the run failed, as the server computes it, its error, and the path to it. Failed calls that the run recovered from are listed apart |
| `replay_snippet` | `traceId`, `spanId`, `language` (`typescript` or `python`, default `typescript`) | The script that replays the run from that step, the same as the viewer's **Replay from here** |
| `compare_traces` | `base`, `head` (two runs, such as one that failed and its replay) | Where they first go apart, and each step that differs, with its span id in both runs and [how much it matters](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/INGESTION_API.md#divergence-classes). Without inputs and outputs, which `get_span` shows |
| `test_snippet` | `traceId`, `language` | The test file that replays the run offline, the same as the viewer's **Make this a test**, and the command that pulls its recording. For a run that failed, what to do first |

- **Large recordings are cut.** `get_span` and `find_failure` give about 20 KB of recorded data at most, and `get_trace` about 40 KB of
  the tree. A cut answer says how much is missing. The viewer shows everything.
- **The failed step is not always the one to change.** `find_failure` reads the recording and runs nothing. To find which step to change, use
  [`r8.findBreak` or `r8.find_break`](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/REPLAY.md#find-where-it-broke)
  in your own project: it runs your fixed agent from one step after another.
- **Make the test from a run that is right.** A test of a failed run fails the same way, so `test_snippet` asks for the
  fix and its replay first. It warns when the run is scored bad. See [TESTING.md](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/docs/TESTING.md).
- **`replay_snippet` only writes the script,** as `test_snippet` only writes the test. Running the script runs your agent: the calls before the chosen step are served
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
