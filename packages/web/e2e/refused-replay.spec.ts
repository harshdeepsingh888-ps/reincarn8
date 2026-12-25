import { expect, test } from "@playwright/test";

// The SDK's source, as the examples run it in this repository: it needs no build first.
import { createReincarn8 } from "../../sdk/src/index";
import { E2E_BASE_URL, e2eEnabled } from "./environment";

test.skip(!e2eEnabled(), "Set E2E=1 and TEST_DATABASE_URL to run the e2e tests.");

test("a replay the SDK would refuse is announced, and moves to the call that cannot be served", async ({ page }) => {
  // Recorded in the replay project, so the smoke test's list is unchanged.
  const apiKey = process.env.E2E_REPLAY_API_KEY ?? "";
  const r8 = createReincarn8({ apiKey, baseUrl: E2E_BASE_URL });
  const { traceId } = await r8.record(() =>
    r8.trace("refund-agent", async () => {
      await r8.span("find_order", { kind: "tool" }, async () => ({ order: 7 }));
      await r8.span("refund", { kind: "tool" }, async (span) => {
        span.setOutput({ refunded: true });
        return { id: "re_1", refunded: true };
      });
      return r8.span("answer", { kind: "llm" }, async () => "Refunded.");
    }),
  );
  await r8.shutdown();

  await page.goto(`/traces/${traceId}`);
  await expect(page).toHaveURL(/\/connect$/);
  await page.getByLabel("API key").fill(apiKey);
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page).toHaveURL(new RegExp(`/traces/${traceId}$`));

  await page.getByRole("tree", { name: "Spans" }).getByRole("treeitem", { name: /^answer, llm, / }).click();
  await page.getByRole("button", { name: "Replay from here" }).click();
  const refused = page.getByRole("dialog", { name: "Replay from answer" });
  const note = refused.getByRole("note", { name: "Replay refused" });
  await expect(note).toContainText(
    "It needs the recorded result of refund, but its output was set with span.setOutput() / span.set_output()",
  );

  await note.getByRole("button", { name: "Replay from refund instead" }).click();
  const moved = page.getByRole("dialog", { name: "Replay from refund" });
  await expect(moved).toBeFocused();
  await expect(moved.getByRole("note")).toHaveCount(0);
  await expect(moved.getByTestId("replay-served")).toContainText("1 step");

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Replay from here" })).toBeFocused();
});
