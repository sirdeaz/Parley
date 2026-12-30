import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadDetail, ThreadMsg } from "../api";
import { Threads } from "./Threads";
import { ThreadView } from "./ThreadView";

const msg = (id: string, parent: string | null, from: string, to: string, intent: string, extra: Partial<ThreadMsg> = {}): ThreadMsg => ({
  id, thread_id: "thr_1", parent_id: parent, from, to, intent, payload: { summary: `${intent} text` }, state: "pending",
  attempts: 0, last_error: null, approval: "auto", approval_rule: null, decided_by: null, attachments: [],
  created_at: "2026-12-16T10:00:00Z", delivered_at: null, ...extra,
});

function thread(items: ThreadMsg[]): ThreadDetail {
  return { id: "thr_1", status: "in_progress", subject: "Ship it", intent: "x", from: "forge", to: "bosun", messages: items.length,
    agents: [], waiting: false, failed: false, updated_at: "", created_at: "", items };
}

function mockThread(t: ThreadDetail) {
  const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(t), { status: 200 }));
  vi.stubGlobal("fetch", f);
  return f;
}
afterEach(() => vi.unstubAllGlobals());


describe("ThreadView", () => {
  it("keeps a single reply in line and splits several replies into branches", async () => {
    mockThread(thread([
      msg("m1", null, "forge", "bosun", "task"),
      msg("m2", "m1", "bosun", "forge", "result"),
      msg("m3", "m2", "forge", "purser", "notes"),
      msg("m4", "m2", "forge", "bosun", "deploy"),
    ]));
    render(<ThreadView id="thr_1" onOpenApprovals={() => {}} />);
    expect(await screen.findByText("task text")).toBeInTheDocument();
    expect(screen.getByText("result text")).toBeInTheDocument();
    expect(screen.getByText("Split into 2 branches")).toBeInTheDocument();
    expect(screen.getByText("purser · notes")).toBeInTheDocument();
    expect(screen.getByText("bosun · deploy")).toBeInTheDocument();
    // a branch can be collapsed
    const head = screen.getByRole("button", { name: /purser · notes/ });
    await userEvent.click(head);
    expect(head).toHaveAttribute("aria-expanded", "false");
  });

  it("shows both the summary and the full text of a reply", async () => {
    mockThread(thread([
      msg("m1", null, "infinitary", "forge", "reply", { payload: { summary: "One merge decision is open", text: "1. First point\n2. Second point" } }),
    ]));
    render(<ThreadView id="thr_1" onOpenApprovals={() => {}} />);
    expect(await screen.findByText("One merge decision is open")).toBeInTheDocument();
    expect(screen.getByText(/1\. First point/)).toBeInTheDocument();
    expect(screen.getByText(/2\. Second point/)).toBeInTheDocument();
  });

  it("shows a failed delivery with the reason and a retry that calls the API", async () => {
    const f = mockThread(thread([
      msg("m1", null, "forge", "bosun", "task", { state: "failed" }),
      msg("m2", "m1", "parley", "forge", "delivery.failed", { payload: { message_id: "m1", to: "bosun", attempts: 3, error: "ConnectError: refused" } }),
    ]));
    render(<ThreadView id="thr_1" onOpenApprovals={() => {}} />);
    expect(await screen.findByText("Not delivered to bosun")).toBeInTheDocument();
    expect(screen.getByText(/3 attempts · ConnectError: refused/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry now" }));
    const post = f.mock.calls.find((c) => c[1]?.method === "POST");
    expect(post?.[0]).toBe("/api/ui/messages/m1/retry");
  });

  // Request: an undelivered notice from Parley does not fail the thread's work.
  it("does not mark a branch failed for an undelivered notice", async () => {
    mockThread(thread([
      msg("m1", null, "forge", "bosun", "task"),
      msg("m2", "m1", "bosun", "forge", "deploy.production", { state: "rejected", approval: "rejected" }),
      msg("m3", "m1", "bosun", "purser", "notes", { state: "failed" }),
      msg("m4", "m2", "parley", "bosun", "approval.rejected", { state: "failed", payload: { rejected_by: "me@x.io", to: "forge", intent: "deploy.production" } }),
    ]));
    render(<ThreadView id="thr_1" onOpenApprovals={() => {}} />);
    expect(await screen.findByRole("button", { name: /forge · deploy\.production/ })).not.toHaveTextContent("Failed");
    expect(screen.getByRole("button", { name: /purser · notes/ })).toHaveTextContent("Failed");
  });

  it("explains who decided an approval and by which rule", async () => {
    mockThread(thread([msg("m1", null, "forge", "bosun", "deploy.production", { approval: "approved", decided_by: "me@x.io", approval_rule: "baseline strict" })]));
    render(<ThreadView id="thr_1" onOpenApprovals={() => {}} />);
    expect(await screen.findByText("Approved by me@x.io")).toBeInTheDocument();
    expect(screen.getByText("rule: baseline strict")).toBeInTheDocument();
  });

  // Approved plan: a person gets Mark done on every thread not already done, and no way to reopen.
  it.each(["open", "waiting_approval", "in_progress", "failed"] as const)("lets a person mark an %s thread done", async (status) => {
    const f = mockThread({ ...thread([msg("m1", null, "forge", "bosun", "task")]), status });
    render(<ThreadView id="thr_1" onOpenApprovals={() => {}} />);
    await userEvent.click(await screen.findByRole("button", { name: "Mark done" }));
    const post = f.mock.calls.find((c) => c[1]?.method === "POST");
    expect(post?.[0]).toBe("/api/ui/threads/thr_1/done");
  });

  // Approved plan: a person marks a thread done; the list beside it must not keep the old status.
  it("shows a thread as done in the list as soon as it is marked", async () => {
    let status: ThreadDetail["status"] = "open";
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") status = "done";
      const t = { ...thread([msg("m1", null, "forge", "bosun", "task")]), status };
      return new Response(JSON.stringify(url.endsWith("/threads") ? [t] : t), { status: 200 });
    }));
    render(<Threads selected="thr_1" onSelect={() => {}} onOpenApprovals={() => {}} />);
    const row = await screen.findByRole("link", { name: /Ship it/ });
    await userEvent.click(await screen.findByRole("button", { name: "Mark done" }));
    await waitFor(() => expect(row).toHaveTextContent("Done"));
  });

  it("offers neither Mark done nor reopen on a done thread", async () => {
    mockThread({ ...thread([msg("m1", null, "forge", "bosun", "task")]), status: "done" });
    render(<ThreadView id="thr_1" onOpenApprovals={() => {}} />);
    await screen.findByText("task text");
    expect(screen.queryByRole("button", { name: /done|reopen/i })).not.toBeInTheDocument();
  });

  it("sorts the list newest activity first by default and can flip it", async () => {
    const row = (id: string, subject: string, updated_at: string) => ({ ...thread([]), id, subject, updated_at, created_at: updated_at, messages: 1 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([
      row("a", "Old one", "2026-12-01T10:00:00Z"), row("b", "New one", "2026-12-20T10:00:00Z")]), { status: 200 })));
    render(<Threads selected={null} onSelect={() => {}} onOpenApprovals={() => {}} />);
    const order = () => screen.getAllByRole("link").map((l) => l.textContent?.match(/(Old|New) one/)?.[0]);
    await screen.findByRole("link", { name: /Old one/ });
    expect(order()).toEqual(["New one", "Old one"]);
    await userEvent.selectOptions(screen.getByLabelText("Sort threads"), "updated_asc");
    expect(order()).toEqual(["Old one", "New one"]);
  });

  it("orders branches by their last message, latest first by default, and flips on Oldest activity", async () => {
    mockThread(thread([
      msg("m1", null, "forge", "bosun", "task", { created_at: "2026-12-16T10:00:00Z" }),
      msg("m2", "m1", "bosun", "forge", "alpha", { created_at: "2026-12-16T10:05:00Z" }),
      msg("m3", "m1", "bosun", "forge", "beta", { created_at: "2026-12-16T10:10:00Z" }),
      msg("m4", "m2", "forge", "bosun", "alpha2", { created_at: "2026-12-16T11:00:00Z" }),
    ]));
    render(<ThreadView id="thr_1" onOpenApprovals={() => {}} />);
    await screen.findByText("Split into 2 branches");
    const order = () => screen.getAllByRole("button", { expanded: true }).map((b) => b.textContent?.match(/alpha|beta/)?.[0]);
    expect(order()).toEqual(["alpha", "beta"]); // alpha's reply is the latest message
    await userEvent.selectOptions(screen.getByLabelText("Message order"), "oldest");
    expect(order()).toEqual(["beta", "alpha"]);
  });

  it("indents a single reply under the message it answers", async () => {
    mockThread(thread([msg("m1", null, "forge", "bosun", "task"), msg("m2", "m1", "bosun", "forge", "result")]));
    const { container } = render(<ThreadView id="thr_1" onOpenApprovals={() => {}} />);
    await screen.findByText("result text");
    expect(container.querySelector(".pl-reply")).toHaveTextContent("result text");
    expect(container.querySelector(".pl-reply")).not.toHaveTextContent("task text");
  });
});
