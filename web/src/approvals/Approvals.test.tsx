import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Approvals } from "./Approvals";

const now = new Date().toISOString();
const waiting = [
  { id: "msg_hi", thread_id: "thr_1", from: "forge", to: "bosun", type: "deploy.production", risk: "high", payload: { summary: "Deploy to production", service: "arena-api" }, rule: "baseline strict", requested_at: now },
  { id: "msg_lo", thread_id: "thr_2", from: "forge", to: "bosun", type: "investigate", risk: "low", payload: { summary: "Look into slow login" }, rule: "baseline strict", requested_at: now },
];

let calls: { url: string; method: string; csrf?: string }[];
beforeEach(() => {
  calls = [];
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET", csrf: (init.headers as Record<string, string>)?.["X-Parley-CSRF"] });
    const body = url.endsWith("/approvals") ? waiting : [];
    return new Response(JSON.stringify(init.method === "POST" ? { ok: true } : body), { status: 200 });
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const posts = () => calls.filter((c) => c.method === "POST");

describe("Approvals", () => {
  it("shows risk, the held-by rule and hold-to-approve only for high risk", async () => {
    render(<Approvals onCount={() => {}} onOpenThread={() => {}} />);
    expect(await screen.findByText("Deploy to production")).toBeInTheDocument();
    expect(screen.getByText("High risk")).toBeInTheDocument();
    expect(screen.getByText("Low risk")).toBeInTheDocument();
    expect(screen.getAllByText("baseline strict")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Hold to approve" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Approve" })).toHaveLength(1);
  });

  it("waits 5 seconds before sending, and Undo cancels", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Approvals onCount={() => {}} onOpenThread={() => {}} />);
    await screen.findByText("investigate");
    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect(screen.getByRole("status")).toHaveTextContent("Approving investigate");
    await act(async () => { vi.advanceTimersByTime(4000); });
    expect(posts()).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(posts()).toHaveLength(0);
    expect(screen.getByText("investigate")).toBeInTheDocument();
  });

  it("sends the decision with the CSRF header after the undo window", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Approvals onCount={() => {}} onOpenThread={() => {}} />);
    await screen.findByText("investigate");
    await user.click(screen.getAllByRole("button", { name: "Reject" })[1]);
    await act(async () => { vi.advanceTimersByTime(5100); });
    expect(posts()).toEqual([{ url: "/api/ui/approvals/msg_lo/reject", method: "POST", csrf: "1" }]);
  });
});
