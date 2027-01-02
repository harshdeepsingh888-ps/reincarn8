/** One of the repository's Markdown files, as a page of the site. */
export interface DocPage {
  /** The file, from the repository's root. */
  file: string;
  /** Its address, after docs/. */
  slug: string;
  /** What the site calls it. */
  name: string;
  /** What it answers, in one line. */
  about: string;
}

export interface DocGroup {
  name: string;
  pages: DocPage[];
}

/**
 * The docs the site has, in the order it lists them. What is for working on
 * Reincarn8 itself (releasing, the vision) stays in the repository.
 */
export const DOC_GROUPS: DocGroup[] = [
  {
    name: "Use it",
    pages: [
      {
        file: "docs/REPLAY.md",
        slug: "replay",
        name: "Replay from any step",
        about: "What is served from the recording, what runs live, and what to do when a replay stops.",
      },
      {
        file: "docs/TESTING.md",
        slug: "testing",
        name: "Runs as tests",
        about: "Save a run as a file, commit it, and let CI replay it with no API key.",
      },
      {
        file: "docs/SCORES.md",
        slug: "scores",
        name: "Good and bad runs",
        about: "Say that a run was wrong though it did not fail, by hand or from your code, and find it again.",
      },
      {
        file: "docs/COSTS.md",
        slug: "costs",
        name: "Estimated costs",
        about: "How a run’s cost is worked out, and how to use your own prices.",
      },
      {
        file: "docs/SELF_HOSTING.md",
        slug: "self-hosting",
        name: "Self-hosting",
        about: "Settings, keys, backups, updates and HTTPS for a server of your own.",
      },
    ],
  },
  {
    name: "Packages",
    pages: [
      {
        file: "python/README.md",
        slug: "python",
        name: "Python SDK",
        about: "Record, replay and test Python agents, with the pytest plugin.",
      },
      {
        file: "packages/sdk/README.md",
        slug: "typescript",
        name: "TypeScript SDK",
        about: "Record, replay and test agents that run on Node.js.",
      },
      {
        file: "packages/cli/README.md",
        slug: "cli",
        name: "Command line",
        about: "Pull runs, look into them and check your setup from a terminal.",
      },
      {
        file: "packages/mcp/README.md",
        slug: "mcp",
        name: "MCP server",
        about: "Let Claude Code and other MCP clients read your runs.",
      },
      {
        file: "actions/replay-tests/README.md",
        slug: "github-action",
        name: "GitHub Action",
        about: "Run your replay tests on every pull request, with a summary of each.",
      },
    ],
  },
  {
    name: "Works with",
    pages: [
      {
        file: "docs/INTEGRATIONS.md",
        slug: "integrations",
        name: "All integrations",
        about: "Every library Reincarn8 records, and what each one can do.",
      },
      {
        file: "docs/AI_SDK.md",
        slug: "ai-sdk",
        name: "Vercel AI SDK",
        about: "Record an agent’s model calls and tools with a middleware, in TypeScript.",
      },
      {
        file: "docs/MASTRA.md",
        slug: "mastra",
        name: "Mastra",
        about: "Record an agent’s model and tools, in TypeScript, or send Mastra’s own traces.",
      },
      {
        file: "docs/CREWAI.md",
        slug: "crewai",
        name: "CrewAI",
        about: "Wrap a crew’s LLM and its tools, in Python.",
      },
      {
        file: "docs/PYDANTIC_AI.md",
        slug: "pydantic-ai",
        name: "Pydantic AI",
        about: "Give an agent a wrapped client and trace its tools, in Python.",
      },
      {
        file: "docs/LLAMA_INDEX.md",
        slug: "llamaindex",
        name: "LlamaIndex",
        about: "Record workflow agents and their function tools, in Python.",
      },
      {
        file: "docs/ADK.md",
        slug: "google-adk",
        name: "Google ADK",
        about: "Record agents on Gemini, OpenAI or Claude models, in Python.",
      },
      {
        file: "docs/AGNO.md",
        slug: "agno",
        name: "Agno",
        about: "Wrap the model’s client and add one tool hook, in Python.",
      },
      {
        file: "docs/AGENT_FRAMEWORK.md",
        slug: "agent-framework",
        name: "Microsoft Agent Framework",
        about: "Record an agent’s chat client and function tools, in Python.",
      },
      {
        file: "docs/OTLP.md",
        slug: "opentelemetry",
        name: "OpenTelemetry",
        about: "Send traces from any language that has an OTLP exporter.",
      },
    ],
  },
  {
    name: "Reference",
    pages: [
      {
        file: "docs/INGESTION_API.md",
        slug: "api",
        name: "HTTP API",
        about: "What the SDKs and the viewer send and read, endpoint by endpoint.",
      },
    ],
  },
];

export const DOC_PAGES: DocPage[] = DOC_GROUPS.flatMap((group) => group.pages);

/** The page made from a file of the repository. */
export function docPage(file: string): DocPage | undefined {
  return DOC_PAGES.find((page) => page.file === file);
}

/** A page's address on a site served at `base`. */
export function docAddress(base: string, page: DocPage, section?: string): string {
  return `${base}docs/${page.slug}${section === undefined ? "" : `#${section}`}`;
}
