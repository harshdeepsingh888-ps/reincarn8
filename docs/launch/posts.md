> **DRAFT.** For the owner to post. Check every number against a fresh run first. The demo link works once GitHub
> Pages is on. scripts/launch-posts.test.mjs checks each limit below: the text inside each ```text block is the post,
> as you'd paste it.

# Launch posts

<!-- pre-release-note: npm pypi -->
The first comment, both Reddit posts and post 5 say the packages aren't on npm or PyPI yet: change that once they are.

Repository: https://github.com/harshdeepsingh888-ps/reincarn8

<!-- demo-link: pages -->
Demo: https://harshdeepsingh888-ps.github.io/reincarn8/

## Show HN

### Title, option A

At most 80 characters.

```text
Show HN: Reincarn8 – Replay an AI agent run from the step that broke
```

### Title, option B

At most 80 characters.

```text
Show HN: Reincarn8 – Re-run a failed AI agent from the broken step, not step 1
```

### First comment

At most 250 words.

<!-- demo-link: pages -->
```text
Reincarn8 records an AI agent's LLM calls and tool calls as a trace, then replays the run from any step. The steps before it return their recorded outputs without running, so you don't pay for them again. The step you pick and everything after it run live against your changed code. A viewer puts the two runs side by side and marks the first place they differ.

The same recordings work as regression tests: commit a cassette file, and the test replays it offline, with no API key or network, and fails at the first call that changed.

There are SDKs for TypeScript and Python. They record OpenAI, Anthropic and Gemini calls and your own tools, directly or through LangGraph (Python), CrewAI, Pydantic AI, the Vercel AI SDK, the OpenAI Agents SDK and more, in docs/INTEGRATIONS.md with what each supports.

Three ways to try it:
- in your browser, recorded runs, read-only: https://harshdeepsingh888-ps.github.io/reincarn8/
- offline in two minutes, no server and no key: "Try it offline" in the Python or TypeScript README
- the full stack with Docker Compose, about 10 minutes, from the README

Not done yet: the packages aren't on npm or PyPI until the first release, so for now you install from a clone. It's self-hosted only. Models reached through LiteLLM, and Gemini inside Google ADK or LangChain, aren't recorded yet, and traces that arrive over OpenTelemetry can be viewed but not replayed.

MIT licensed: https://github.com/harshdeepsingh888-ps/reincarn8

I'd like to hear where replay breaks for your agents.
```

## Reddit

### r/LocalLLaMA

At most 200 words.

```text
Title: Replay a failed agent run from the step that broke, with the earlier LLM calls served from a recording

I'm a student and this is a solo project, so I'd value feedback.

Reincarn8 records an agent's LLM and tool calls. When a run fails late, you fix the code and replay from the failed step: the calls before it return their recorded outputs, so the model isn't called again for them, and the rest runs live. A recording also works as an offline regression test.

For local models: it records calls made through the OpenAI client, so a client pointed at Ollama or another OpenAI-compatible server is recorded. One of the examples runs on Ollama. Chat models it has no wrapper for (LangChain's Ollama class, for one) aren't recorded.

TypeScript and Python, self-hosted, MIT. Not on npm or PyPI yet: you install from a clone.

https://github.com/harshdeepsingh888-ps/reincarn8

What would stop you from using it?
```

### r/LangChain

At most 200 words.

```text
Title: Replaying a LangGraph run from the step that broke, without re-running the steps before it

Solo student project, looking for feedback.

Reincarn8 records an agent's LLM and tool calls as a trace. In Python, LangChain and LangGraph runs are recorded when ChatOpenAI or ChatAnthropic is given a wrapped client and the tools are traced. In TypeScript, LangChain.js and LangGraph.js are partly covered: ChatAnthropic is recorded, ChatOpenAI isn't yet.

Beyond LangChain, it records and replays CrewAI, Pydantic AI, LlamaIndex, the Vercel AI SDK, the OpenAI Agents SDK and more, in docs/INTEGRATIONS.md.

When a run fails at a late step, you fix it and replay from that step. The steps before it are served from the recording: no tokens, no network. The rest runs live, and a viewer shows where the two runs differ. A recording also becomes a test that replays offline in CI and fails at the first call that changed.

It's self-hosted and MIT, and it isn't on npm or PyPI yet: you install from a clone. Traces that arrive over OpenTelemetry can be viewed but not replayed.

https://github.com/harshdeepsingh888-ps/reincarn8

I'd like to know where it falls short for your graphs.
```

## X / Bluesky thread

At most 5 posts, each at most 280 characters, links counted at full length.

### Post 1

```text
An AI agent fails at step 7. You fix it. To check the fix, you re-run steps 1-6 and pay for them again, and the model may not even take the same path.

Reincarn8 replays the run from the step that broke instead.

https://github.com/harshdeepsingh888-ps/reincarn8
```

### Post 2

```text
It records the agent's LLM and tool calls. On replay, everything before the chosen step returns its recorded output without running. That step and everything after it run live, and a viewer marks the first place the two runs differ.
```

### Post 3

```text
A recording is also a regression test: commit the cassette, and it replays offline in CI, with no API key or network. It fails at the first call that changed and says what changed.
```

### Post 4

<!-- demo-link: pages -->
```text
Try it:
- in your browser, read-only: https://harshdeepsingh888-ps.github.io/reincarn8/
- offline in two minutes, no server or key: "Try it offline" in the README
- the full stack with Docker Compose
```

### Post 5

```text
TypeScript and Python SDKs, OpenAI, Anthropic and Gemini calls, self-hosted, MIT. Not on npm or PyPI until the first release.

A solo student project, and feedback is welcome.
```
