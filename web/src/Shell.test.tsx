// Ask: on desktop only the conversation scrolls, and Page Down and Space keep working. The page itself no
// longer scrolls there, so those keys reach the content only if it holds focus. jsdom has no layout: the
// scrolling itself is not covered here.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadDetail } from "./api";
import { Shell } from "./Shell";

const row = {
  id: "thr_1", status: "in_progress" as const, subject: "Is the arena API active?", intent: "check.arena-api",
  from: "forge", to: "bosun", messages: 1, agents: ["forge", "bosun"], waiting: false, failed: false,
  updated_at: "2026-12-30T13:25:00Z", created_at: "2026-12-30T13:20:00Z",
};
const detail: ThreadDetail = {
  ...row,
  items: [{
    id: "msg_1", thread_id: "thr_1", parent_id: null, from: "forge", to: "bosun", intent: "check.arena-api",
    payload: { summary: "Please check the arena API" }, state: "delivered", attempts: 1, last_error: null,
    approval: "auto", approval_rule: "baseline auto", decided_by: null, attachments: [],
    created_at: "2026-12-30T13:20:00Z", delivered_at: "2026-12-30T13:20:01Z",
  }],
};
const held = {
  id: "msg_1", thread_id: "thr_1", from: "forge", to: "bosun", type: "deploy.arena-api", risk: "high",
  payload: { summary: "Deploy the arena API" }, rule: "baseline strict", requested_at: "2026-12-30T13:20:00Z",
};

beforeEach(() => {
  const answers: Record<string, unknown> = {
    "/api/ui/approvals": [held], "/api/ui/approvals/decided": [], "/api/ui/threads": [row], "/api/ui/threads/thr_1": detail,
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(answers[url] ?? {}))));
});
afterEach(() => vi.unstubAllGlobals());

const shell = () => render(<Shell me={{ id: "usr_1", email: "sam@example.com", is_owner: true }} insecure={false} onSignedOut={() => {}} />);
// The desktop sidebar comes before the phone tab bar.
const go = (name: RegExp) => userEvent.click(screen.getAllByRole("button", { name })[0]);
// The focused part holds what was opened and not the list beside it, which is what the keys must not scroll.
async function expectFocusOnConversation() {
  const message = await screen.findByText("Please check the arena API");
  expect(document.activeElement).toContainElement(message);
  expect(document.activeElement).not.toContainElement(screen.getByRole("link", { name: /Is the arena API active/ }));
}

describe("keyboard scrolling", () => {
  it("is on the screen that was just chosen from the menu", async () => {
    shell();
    expect(screen.getByRole("main")).toHaveFocus();
    await go(/^Account$/);
    await waitFor(() => expect(screen.getByRole("main")).toHaveFocus());
  });

  it("is on the conversation that was just picked from the thread list, also when picked again", async () => {
    shell();
    await go(/^Threads$/);
    await userEvent.click(await screen.findByRole("link", { name: /Is the arena API active/ }));
    await expectFocusOnConversation();
    await userEvent.click(screen.getByRole("link", { name: /Is the arena API active/ }));
    await expectFocusOnConversation();
  });

  it("is on the conversation opened from a request waiting for approval", async () => {
    shell();
    await userEvent.click(await screen.findByRole("button", { name: "Details" }));
    await expectFocusOnConversation();
  });
});
