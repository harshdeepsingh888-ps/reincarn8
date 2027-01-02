import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";

import { alertInWords } from "../../lib/alerts";
import { accountServer, ASHA, DEV, listedAlert, project, refusal } from "../../test/account-server";
import { jsonResponse, memoryStorage, renderApp } from "../../test/helpers";

const SLACK = "https://hooks.slack.com/services/T0AB/B0CD/x1Y2z3";
const NUMBERS = { runs: 3, failed: 1, costUsd: 0, runsWithoutCost: 0, inputTokens: 0, outputTokens: 0, medianMs: 1, p95Ms: 1 };

const server = (state: Parameters<typeof accountServer>[0] = {}) =>
  accountServer({
    user: ASHA,
    projects: [project("default", "2026-12-20T00:00:00.000Z")],
    ...state,
    answers: {
      "/v1/trends": () =>
        jsonResponse({
          buckets: [],
          total: NUMBERS,
          before: NUMBERS,
          names: ["support agent", null, "trip planner"].map((name) => ({ ...NUMBERS, name })),
          nameCount: 3,
          replays: 0,
        }),
      ...state.answers,
    },
  });

function open(from: ReturnType<typeof server>) {
  renderApp("/settings/alerts", { fetchImpl: from.fetchImpl, storage: memoryStorage() });
  return userEvent.setup();
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });

test("the owner adds an alert, for one agent, and hears that its first message is there", async () => {
  const from = server();
  const user = open(from);
  expect(await screen.findByText(/^There is no alert/)).toBeInTheDocument();
  expect(document.title).toBe("Alerts · Reincarn8");
  await user.click(button("Add an alert"));

  const dialog = within(screen.getByRole("dialog", { name: "Add an alert" }));
  expect(dialog.getByLabelText("Write when")).toHaveFocus();
  expect(dialog.getByText(/It is about the project/)).toHaveTextContent("It is about the project default.");
  await user.selectOptions(dialog.getByLabelText("Write when"), "The runs cost too much");
  const amount = dialog.getByLabelText("At least how many dollars");
  expect(amount).toHaveValue("5");
  await user.clear(amount);
  await user.type(amount, "2.5");
  await user.selectOptions(dialog.getByLabelText("Within"), "A day");
  await dialog.findByRole("option", { name: "trip planner" });
  await user.selectOptions(dialog.getByLabelText("Agent"), "trip planner");
  await user.type(dialog.getByLabelText("Webhook address"), SLACK);
  await user.click(dialog.getByRole("button", { name: "Add the alert" }));

  const done = await screen.findByText("The alert is on. Its first message is in Slack.");
  expect(done).toHaveFocus();
  expect(from.sent("/api/projects/p-default/alerts")).toEqual([{ metric: "cost", atLeast: "2.5", per: "day", agent: "trip planner", webhookUrl: SLACK }]);
  expect(await screen.findByRole("rowheader", { name: /^The runs of trip planner cost \$2\.50 or more in a day/ })).toBeInTheDocument();
});

test("an alert on runs that are scored bad", async () => {
  const from = server();
  const user = open(from);
  await user.click(await screen.findByRole("button", { name: "Add an alert" }));
  await user.selectOptions(screen.getByLabelText("Write when"), "Runs are scored bad");
  expect(screen.getByLabelText("At least how many")).toHaveValue("1");
  expect(screen.getByText("Marked Bad here, or by a check in your code.")).toBeInTheDocument();
  await user.type(screen.getByLabelText("Webhook address"), SLACK);
  await user.click(button("Add the alert"));
  expect(await screen.findByRole("rowheader", { name: /^A run is scored bad/ })).toBeInTheDocument();
  expect(from.sent("/api/projects/p-default/alerts")).toEqual([{ metric: "bad", atLeast: "1", per: "hour", agent: "", webhookUrl: SLACK }]);
});

test("what the server says is wrong with the address is beside it, and nothing typed is lost", async () => {
  const problem = "The first message did not get there: Slack no longer takes messages at that address (it answered 404).";
  const user = open(server({ answers: { "/api/projects/p-default/alerts": () => refusal(400, problem, { webhookUrl: problem }) } }));
  await user.click(await screen.findByRole("button", { name: "Add an alert" }));
  const address = screen.getByLabelText("Webhook address");
  await user.type(address, SLACK);
  await user.click(button("Add the alert"));
  expect(await screen.findByText(problem)).toBeInTheDocument();
  expect(address).toHaveFocus();
  expect(address).toHaveValue(SLACK);
});

test("lists every alert with what became of its last message, and deletes one after asking", async () => {
  const from = server({
    alerts: [
      listedAlert({ lastSentAt: new Date(Date.now() - 3 * 3_600_000).toISOString() }),
      listedAlert({ id: "a2", project: "bot", metric: "failedShare", atLeast: 20, agent: "support agent", sendsTo: "Discord", problem: "Discord answered 404." }),
    ],
  });
  const user = open(from);
  await screen.findByRole("rowheader", { name: /^5 or more runs fail in an hour/ });
  const cells = screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell").slice(0, 3).map(({ textContent }) => textContent));
  expect(cells).toEqual([
    ["default", "Slack", "3 h ago"],
    ["bot", "Discord", "Did not get there. Discord answered 404."],
  ]);

  await user.click(button("Delete the alert: 20% or more of the runs of support agent fail in an hour"));
  const asking = within(screen.getByRole("dialog", { name: "Delete this alert?" }));
  expect(from.changes()).toEqual([]);
  await user.click(asking.getByRole("button", { name: "Delete the alert" }));
  expect(await screen.findByText("The alert is deleted.")).toHaveFocus();
  expect(from.changes()).toEqual(["DELETE /api/alerts/a2"]);
  expect(screen.queryByText("bot")).not.toBeInTheDocument();
});

test("a member sees them, and who changes them", async () => {
  open(server({ user: DEV, alerts: [listedAlert()] }));
  expect(await screen.findByRole("rowheader", { name: /^5 or more runs fail/ })).toBeInTheDocument();
  expect(screen.getByText(/The owner of this workspace adds and deletes them\.$/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /alert/i })).not.toBeInTheDocument();
});

test("alerts in words", () => {
  const words = (more: object) => alertInWords(listedAlert(more));
  expect(words({ atLeast: 1 })).toBe("A run fails");
  expect(words({ atLeast: 1200, per: "day", agent: "x" })).toBe("1,200 or more runs of x fail in a day");
  expect(words({ metric: "failedShare", atLeast: 12.5 })).toBe("12.5% or more of the runs fail in an hour");
  expect(words({ metric: "bad", atLeast: 1, agent: "x" })).toBe("A run of x is scored bad");
  expect(words({ metric: "bad", atLeast: 3, per: "day" })).toBe("3 or more runs are scored bad in a day");
});
