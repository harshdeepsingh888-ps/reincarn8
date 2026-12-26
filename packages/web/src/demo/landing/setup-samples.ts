/*
 * What the setup page shows and copies. setup-samples.test.ts holds the
 * offline example to the SDKs' READMEs, which explain it line by line.
 */

/** Where the site serves docker-compose.image.yml, under the name Compose looks for (finish-demo.ts). */
export const COMPOSE_FILE = "docker-compose.yml";

export type System = "windows" | "unix";
export type Language = "python" | "typescript";

/** A file to save, or commands to type. */
export interface Sample {
  /** Where it goes: a file's name, or the program to type it in. */
  where: string;
  text: string;
  /** Commands wrap, so nothing to paste is out of sight; a file keeps its lines. */
  typed?: true;
}

const SHELL: Record<System, string> = { windows: "PowerShell", unix: "Terminal" };

function typed(system: System, ...lines: string[]): Sample {
  return { where: SHELL[system], text: lines.join("\n"), typed: true };
}

/** Windows PowerShell's own curl is another command. */
export const startServer = (system: System, site: string): Sample =>
  typed(
    system,
    "mkdir reincarn8",
    "cd reincarn8",
    `${system === "windows" ? "curl.exe" : "curl"} -fsSLO ${site}${COMPOSE_FILE}`,
    "docker compose up -d --wait",
  );

export const SHOW_KEY: Sample = { where: "In the same folder", text: "docker compose logs server", typed: true };

/** The two lines its answer ends with after the first start. */
export const FIRST_KEY = `Reincarn8: your first API key (shown once, save it now): at_…
Open the UI already connected: http://localhost:4000/connect#key=at_…`;

/** The environment's own Python by path: a bare python may be the Microsoft Store's placeholder, and Activate.ps1 may be blocked. */
const PYTHON: Record<System, string> = { windows: ".venv\\Scripts\\python.exe", unix: ".venv/bin/python" };
const makeVenv = (system: System) => `${system === "windows" ? "py" : "python3"} -m venv .venv`;

export const install = (system: System, language: Language): Sample =>
  language === "python"
    ? typed(system, makeVenv(system), `${PYTHON[system]} -m pip install reincarn8`)
    : typed(system, "npm install @reincarn8/sdk");

export const FIRST_RUN: Record<Language, Sample> = {
  python: {
    where: "first_run.py",
    text: `from reincarn8 import Reincarn8

r8 = Reincarn8()

@r8.span(kind="tool")
def search_notes(query):
    return ["normalization.md", "keys.md"]

@r8.trace("my-first-agent")
def agent(topic):
    notes = search_notes(topic)
    return f"Quiz on {topic}, from {len(notes)} notes"

print(agent("normalization"))
r8.flush()`,
  },
  typescript: {
    where: "first-run.mjs",
    text: `import { createReincarn8 } from "@reincarn8/sdk";

const r8 = createReincarn8();

const searchNotes = r8.wrap(
  async (query) => ["normalization.md", "keys.md"],
  { name: "search_notes", kind: "tool" },
);

const answer = await r8.trace("my-first-agent", async () => {
  const notes = await searchNotes("normalization");
  return \`Quiz on normalization, from \${notes.length} notes\`;
});

console.log(answer);
await r8.flush();`,
  },
};

const setVariable = (system: System, name: string, value: string) =>
  system === "windows" ? `$env:${name} = "${value}"` : `export ${name}=${value}`;

export const runIt = (system: System, language: Language): Sample =>
  typed(
    system,
    setVariable(system, "REINCARN8_API_KEY", "at_your_key"),
    language === "python" ? `${PYTHON[system]} first_run.py` : "node first-run.mjs",
  );

export const doctor = (system: System, language: Language): Sample =>
  typed(system, language === "python" ? `${PYTHON[system]} -m reincarn8 doctor` : "npx -y @reincarn8/cli doctor");

export const otherPort = (system: System): Sample =>
  typed(
    system,
    setVariable(system, "REINCARN8_PORT", "4010"),
    setVariable(system, "REINCARN8_BASE_URL", "http://127.0.0.1:4010"),
    "docker compose up -d --wait",
  );

/** Each one is typed in the folder with docker-compose.yml. */
export const EVERY_DAY: ReadonlyArray<{ want: string; command: string }> = [
  { want: "Stop the server", command: "docker compose stop" },
  { want: "Start it again", command: "docker compose up -d --wait" },
  { want: "Get the latest version, then start it again", command: "docker compose pull" },
  { want: "Make a new API key, if you lost yours", command: "docker compose exec server npm run keys:create -- --project default" },
  { want: "Remove it, with every run you recorded", command: "docker compose down -v" },
];

export const offlineInstall = (system: System, language: Language): Sample =>
  language === "python"
    ? typed(system, makeVenv(system), `${PYTHON[system]} -m pip install reincarn8 pytest`)
    : typed(system, "npm install @reincarn8/sdk");

export const OFFLINE_FILES: Record<Language, readonly [agent: Sample, test: Sample]> = {
  python: [
    {
      where: "agent.py",
      text: `from reincarn8 import Reincarn8

r8 = Reincarn8(enabled=False)  # no server and no key: nothing is sent anywhere


@r8.span(kind="tool")
def get_weather(city: str) -> dict:
    return {"city": city, "sky": "light rain", "temperature_c": 14}


@r8.span(kind="llm", name="model")
def model(prompt: str) -> str:
    # Stands in for a real model call. A replay serves what it returned, so the test never calls it.
    return "Yes, take an umbrella." if "rain" in prompt else "No umbrella needed."


@r8.trace("umbrella-agent")
def umbrella_agent(city: str) -> str:
    weather = get_weather(city)
    prompt = f"It is {weather['temperature_c']} degrees with {weather['sky']} in {city}. Do I need an umbrella?"
    return model(prompt)`,
    },
    {
      where: "test_agent.py",
      text: `from agent import r8, umbrella_agent


def test_umbrella_agent(reincarn8_cassette):
    run = reincarn8_cassette(lambda: umbrella_agent("Oslo"), reincarn8=r8)
    assert run.value == "Yes, take an umbrella."`,
    },
  ],
  typescript: [
    {
      where: "agent.mjs",
      text: `import { createReincarn8 } from "@reincarn8/sdk";

export const r8 = createReincarn8({ enabled: false }); // no server and no key: nothing is sent anywhere

const getWeather = r8.wrap(async (city) => ({ city, sky: "light rain", temperatureC: 14 }), {
  name: "get_weather",
  kind: "tool",
});

// Stands in for a real model call. A replay serves what it returned, so the test never calls it.
const model = r8.wrap(
  async (prompt) => (prompt.includes("rain") ? "Yes, take an umbrella." : "No umbrella needed."),
  { name: "model", kind: "llm" },
);

export function umbrellaAgent(city) {
  return r8.trace("umbrella-agent", async () => {
    const weather = await getWeather(city);
    const prompt = \`It is \${weather.temperatureC} degrees with \${weather.sky} in \${city}. Do I need an umbrella?\`;
    return model(prompt);
  });
}`,
    },
    {
      where: "agent.test.mjs",
      text: `import assert from "node:assert/strict";
import test from "node:test";
import { cassetteTest } from "@reincarn8/sdk/testing";
import { r8, umbrellaAgent } from "./agent.mjs";

test("the umbrella agent", async () => {
  const { value } = await cassetteTest({
    reincarn8: r8,
    cassette: "cassettes/umbrella-agent.cassette.json",
    run: () => umbrellaAgent("Oslo"),
  });
  assert.equal(value, "Yes, take an umbrella.");
});`,
    },
  ],
};

export const offlineRecord = (system: System, language: Language): Sample => {
  if (language === "python") {
    return typed(system, `${PYTHON[system]} -m pytest --reincarn8-record=missing`);
  }
  // PowerShell keeps a variable for the whole session, so the line takes it away again.
  return typed(
    system,
    system === "windows"
      ? '$env:REINCARN8_RECORD = "missing"; node --test; Remove-Item Env:REINCARN8_RECORD'
      : "REINCARN8_RECORD=missing node --test",
  );
};

export const offlineReplay = (system: System, language: Language): Sample =>
  typed(system, language === "python" ? `${PYTHON[system]} -m pytest` : "node --test");
