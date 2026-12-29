import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { Plan, Usage } from "../../api/account";
import { goTo } from "../../lib/go-to";
import { accountServer, ASHA, DEV, MAIN, NO_LIMITS, refusal, signUpBy, type AccountServer } from "../../test/account-server";
import { jsonResponse, memoryStorage, renderApp } from "../../test/helpers";

vi.mock("../../lib/go-to", () => ({ goTo: vi.fn() }));

const FREE = { steps: 10_000, bytes: 50_000_000 };
const PRO = { steps: 200_000, bytes: 5_000_000_000 };
const plan = (overrides: Partial<Plan> = {}): Plan => ({
  paid: false,
  renewsAt: null,
  ends: false,
  keptUntil: null,
  offer: { name: "Reincarn8 Pro", price: { amount: 900, currency: "usd", per: "month", every: 1 }, limits: PRO, keptDays: 90 },
  ...overrides,
});
const usage = (paid: boolean | null): Usage => ({ ...NO_LIMITS, limits: paid === true ? PRO : FREE, paid });

interface Selling {
  server: AccountServer;
  now: Plan;
}

/** A server that sells a plan: `now` is what it says the person has. */
function selling({ now = plan(), role = "owner" as "owner" | "member", answers = {} as AccountServer["answers"] } = {}): Selling {
  const at: Selling = {
    now,
    server: accountServer({
      user: role === "owner" ? ASHA : DEV,
      github: signUpBy("open"),
      workspaces: [{ id: MAIN, name: "Asha’s workspace", role }],
      usage: usage(now.paid),
      answers: {
        "/api/plan": () => jsonResponse(at.now),
        "/api/plan/check": () => jsonResponse(at.now),
        "/api/plan/checkout": () => jsonResponse({ url: "https://polar.sh/checkout/1" }),
        "/api/plan/portal": () => jsonResponse({ url: "https://polar.sh/portal?token=1" }),
        ...answers,
      },
    }),
  };
  return at;
}

const open = (server: AccountServer, path = "/settings/usage") => renderApp(path, { fetchImpl: server.fetchImpl, storage: memoryStorage() });
const main = () => screen.getByRole("main").textContent;
const asked = ({ calls }: AccountServer) => calls.map(({ url }) => url.pathname).filter((path) => path.startsWith("/api/plan"));

beforeEach(() => vi.mocked(goTo).mockClear());
afterEach(() => vi.useRealTimers());

describe("Plan", () => {
  test("says what the paid one gives and costs, and leads to Polar to pay", async () => {
    const { server } = selling();
    open(server);
    const upgrade = await screen.findByRole("button", { name: "Upgrade for $9 a month" });
    expect(main()).toContain("You’re on the free plan. With Reincarn8 Pro every workspace you own has 200,000 steps a month and 5 GB kept, each run for 90 days.");
    expect(main()).not.toContain("deleted on");
    expect(main()).toContain("0 of 10,000 steps this month");
    await userEvent.click(upgrade);
    await waitFor(() => expect(goTo).toHaveBeenCalledWith("https://polar.sh/checkout/1"));
    expect(server.changes()).toEqual(["POST /api/plan/checkout"]);
  });

  test("whoever pays sees until when, and changes it at Polar", async () => {
    const { server } = selling({ now: plan({ paid: true, renewsAt: "2027-01-28T10:00:00.000Z" }) });
    open(server);
    const manage = await screen.findByRole("button", { name: "Manage the plan" });
    expect(main()).toContain("You’re on Reincarn8 Pro, which renews on Jan 28, 2027.");
    expect(screen.queryByRole("button", { name: /Upgrade/ })).not.toBeInTheDocument();
    await userEvent.click(manage);
    await waitFor(() => expect(goTo).toHaveBeenCalledWith("https://polar.sh/portal?token=1"));
  });

  test("a cancelled plan says when it ends, and can be kept", async () => {
    open(selling({ now: plan({ paid: true, renewsAt: "2027-01-28T10:00:00.000Z", ends: true }) }).server);
    expect(await screen.findByRole("button", { name: "Keep the plan" })).toBeInTheDocument();
    expect(main()).toContain("You’re on Reincarn8 Pro, until Jan 28, 2027. After that your workspaces are on the free plan.");
    expect(main()).toContain("Runs that only this plan keeps stay for 30 days after it ends.");
  });

  test("after a plan has ended it says when the runs go that only the plan kept", async () => {
    open(selling({ now: plan({ keptUntil: "2027-02-27T10:00:00.000Z" }) }).server);
    expect(await screen.findByRole("button", { name: "Upgrade for $9 a month" })).toBeInTheDocument();
    expect(main()).toContain("The runs that only your last plan kept are deleted on Feb 27, 2027. Upgrade to keep them, or download them below.");
  });

  test("while Polar does not answer there is no price, and paying says why it does not work", async () => {
    const { server } = selling({
      now: plan({ offer: { name: null, price: null, limits: PRO, keptDays: null } }),
      answers: { "/api/plan/checkout": () => refusal(502, "Polar, which takes the payments, did not answer as it should. Try again in a minute.") },
    });
    open(server);
    await userEvent.click(await screen.findByRole("button", { name: "Upgrade" }));
    expect(main()).toContain("With the paid plan every workspace you own has");
    expect(await screen.findByRole("alert")).toHaveTextContent("Polar, which takes the payments, did not answer");
    expect(goTo).not.toHaveBeenCalled();
  });

  test("back from paying it waits for Polar, thanks, and shows the new limits", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const at = selling();
    const { router } = open(at.server, "/settings/usage?paid");
    expect(await screen.findByText(/^Waiting for Polar to say/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Upgrade/ })).not.toBeInTheDocument();
    at.now = plan({ paid: true, renewsAt: "2027-01-28T10:00:00.000Z" });
    at.server.usage = usage(true);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(await screen.findByText("Thank you! It counts from now on.")).toBeInTheDocument();
    await waitFor(() => expect(main()).toContain("0 of 200,000 steps this month"));
    expect(router.state.location.search).toBe("");
    expect(asked(at.server).slice(0, 2)).toEqual(["/api/plan/check", "/api/plan/check"]);
  });

  test("after a minute it stops asking, and says that the plan starts by itself", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { server } = selling();
    open(server, "/settings/usage?paid");
    await screen.findByText(/^Waiting for Polar to say/);
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    expect(screen.getByText(/The plan starts by itself once it does/)).toBeInTheDocument();
    const before = asked(server).length;
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(asked(server)).toHaveLength(before);
    expect(screen.getByRole("button", { name: "Ask Polar again" })).toBeInTheDocument();
  });

  test("a member reads what the workspace is on, and can't change it", async () => {
    const { server } = selling({ role: "member" });
    const first = open(server);
    expect(await screen.findByText("Asha’s workspace is on the free plan. Its owner can get it more room with the paid one.")).toBeInTheDocument();
    expect(asked(server)).toEqual([]);
    first.unmount();
    open(selling({ role: "member", now: plan({ paid: true }) }).server);
    expect(await screen.findByText("Asha’s workspace is on its owner’s paid plan.")).toBeInTheDocument();
  });

  test("an account that a plan would go on charging for stays, and the question says why", async () => {
    const { server } = selling({
      now: plan({ paid: true }),
      answers: { "/api/account": () => refusal(409, "You have a paid plan, which would go on. Cancel it first in Settings, under Usage, then delete your account.") },
    });
    open(server, "/settings/account");
    await userEvent.click(await screen.findByRole("button", { name: "Delete your account" }));
    const asking = within(screen.getByRole("dialog", { name: "Delete your account?" }));
    await userEvent.click(asking.getByRole("button", { name: "Delete my account" }));
    expect(await asking.findByRole("alert")).toHaveTextContent("Cancel it first in Settings, under Usage");
    expect(screen.getByRole("heading", { name: "Your account" })).toBeInTheDocument();
  });

  test("a server that sells nothing says nothing of plans", async () => {
    const server = accountServer({ user: ASHA, usage: usage(null) });
    open(server);
    expect(await screen.findByText("steps this month")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Plan" })).not.toBeInTheDocument();
    expect(asked(server)).toEqual([]);
  });
});
