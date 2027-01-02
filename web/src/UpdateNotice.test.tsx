// Ask: an open Parley page shows a notice with a Reload button when the server has a newer build,
// and never reloads by itself, so typed text and a token shown only once stay until Reload is pressed.
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

// The asset tags of two real builds of the dashboard.
const page = (js: string, css = "index-D8jtWM3b.css") => `<!doctype html><html><head>
  <script type="module" crossorigin src="/assets/${js}"></script>
  <link rel="stylesheet" crossorigin href="/assets/${css}"></head><body><div id="root"></div></body></html>`;
const RUNNING = page("index-F5PL5yTF.js");

let served: string;
let asked: RequestInit[];
let reload: ReturnType<typeof vi.fn>;

beforeEach(() => {
  served = RUNNING;
  asked = [];
  document.head.innerHTML = new DOMParser().parseFromString(RUNNING, "text/html").head.innerHTML;
  reload = vi.fn();
  vi.stubGlobal("location", { origin: "http://parley.test", pathname: "/", search: "", reload });
  const agent = { name: "purser", webhook_url: null, revoked: false, approval_mode: "strict", approval_rules: {} };
  const answers: Record<string, unknown> = {
    "GET /api/ui/auth/state": { setup_required: false, insecure_http: true },
    "GET /api/ui/auth/me": { id: "u1", email: "o@x.io", is_owner: true },
    "GET /api/ui/approvals": [],
    "GET /api/ui/approvals/decided": [],
    "GET /api/ui/agents": [],
    "POST /api/ui/agents": { ...agent, token: "pty_SECRET", webhook_secret: "whsec_SIGN" },
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url.startsWith("/?")) {
      asked.push(init);
      return new Response(served);
    }
    return new Response(JSON.stringify(answers[`${init.method ?? "GET"} ${url}`] ?? {}));
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.head.innerHTML = "";
});

const comeBack = () => act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
const openAgents = async () => userEvent.click((await screen.findAllByRole("button", { name: "Agents" }))[0]);
const notice = () => screen.queryByText("Parley was updated.");

describe("update notice", () => {
  it("stays away while the server has the build this page runs", async () => {
    render(<App />);
    await screen.findAllByRole("button", { name: "Agents" });
    await comeBack();
    expect(asked).toEqual([{ cache: "no-store" }]);
    expect(notice()).not.toBeInTheDocument();
  });

  it("appears within a minute on a page left open", async () => {
    vi.useFakeTimers();
    render(<App />);
    served = page("index-BpSE44DX.js");
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(notice()).toBeInTheDocument();
  });

  // Accepted plan: an update never reloads by itself, so nothing half-done is lost.
  it("keeps typed text until Reload is pressed", async () => {
    render(<App />);
    await openAgents();
    await userEvent.click(await screen.findByRole("button", { name: "Add" }));
    await userEvent.type(screen.getByLabelText("Short name"), "half-typed");
    served = page("index-BpSE44DX.js");
    await comeBack();
    expect(notice()).toBeInTheDocument();
    expect(screen.getByLabelText("Short name")).toHaveValue("half-typed");
    expect(reload).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  // Accepted plan: a key shown only once is not lost to an update.
  it("keeps a one-time token on screen until Reload is pressed", async () => {
    render(<App />);
    await openAgents();
    await userEvent.click(await screen.findByRole("button", { name: "Add" }));
    await userEvent.type(screen.getByLabelText("Short name"), "purser");
    await userEvent.click(screen.getByRole("button", { name: "Add purser" }));
    // the key is shown once the app is picked
    await userEvent.click(await screen.findByRole("button", { name: "Claude Code" }));
    await userEvent.click(screen.getByRole("button", { name: "Show access key" }));
    expect(screen.getByText("pty_SECRET")).toBeInTheDocument();
    served = page("index-BpSE44DX.js");
    await comeBack();
    expect(notice()).toBeInTheDocument();
    expect(screen.getByText("pty_SECRET")).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
