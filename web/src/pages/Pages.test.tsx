import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountScreen } from "./Account";
import { DeliveryScreen } from "./Delivery";
import { SettingsScreen } from "./Settings";
import { UsersScreen } from "./Users";
import { applyTheme, setTheme } from "../theme";
import { plainHttp } from "../test-clipboard";

const owner = { id: "u1", email: "o@x.io", is_owner: true };
type Call = { url: string; method: string; body?: unknown };

function mock(routes: Record<string, unknown>, status = 200) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(routes[`${method} ${url}`] ?? {}), { status });
  }));
  return calls;
}
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe("Delivery", () => {
  const rows = [
    { id: "msg_1", thread_id: "t", from: "forge", to: "purser", type: "release.notes", kind: "failed", state: "failed", attempts: 3, last_error: "503 Service Unavailable", created_at: new Date().toISOString() },
    { id: "msg_2", thread_id: "t", from: "forge", to: "bosun", type: "investigate", kind: "retrying", state: "pending", attempts: 1, last_error: "ECONNREFUSED", created_at: new Date().toISOString() },
  ];
  it("lists failures with the reason and retries on request", async () => {
    const calls = mock({ "GET /api/ui/deliveries": rows });
    render(<DeliveryScreen />);
    expect(await screen.findByText("503 Service Unavailable")).toBeInTheDocument();
    expect(screen.queryByText("ECONNREFUSED")).not.toBeInTheDocument(); // other segment
    await userEvent.click(screen.getByRole("button", { name: "Retry now" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/ui/messages/msg_1/retry" && c.method === "POST")).toBe(true));
    await userEvent.click(screen.getByRole("button", { name: /Retrying/ }));
    expect(screen.getByText("ECONNREFUSED")).toBeInTheDocument();
  });
});

describe("Settings", () => {
  it("saves a stepper change and rolls the theme choice into the page class", async () => {
    const calls = mock({ "GET /api/ui/settings": { retention_days: 7, webhook_retries: 2 }, "PUT /api/ui/settings": { retention_days: 8, webhook_retries: 2 } });
    render(<SettingsScreen me={owner} />);
    await userEvent.click(await screen.findByRole("button", { name: "Increase retention" }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ retention_days: 8 }));
    await userEvent.click(screen.getByRole("button", { name: "Light" }));
    expect(document.documentElement).toHaveClass("light");
    expect(document.documentElement).not.toHaveClass("dark");
    setTheme("dark");
    expect(document.documentElement).toHaveClass("dark");
  });

  it("is read only for people who are not the owner", async () => {
    mock({ "GET /api/ui/settings": { retention_days: 7, webhook_retries: 2 } });
    render(<SettingsScreen me={{ ...owner, is_owner: false }} />);
    expect(await screen.findByRole("button", { name: "Increase retention" })).toBeDisabled();
    expect(screen.getByText("Only the owner can change these.")).toBeInTheDocument();
  });
});

describe("Account", () => {
  it("checks the new password locally, then reports other devices signed out", async () => {
    const calls = mock({ "POST /api/ui/auth/password": { ok: true, signed_out_elsewhere: 2 } });
    const user = userEvent.setup();
    render(<AccountScreen me={owner} />);
    // Pasted, not typed: a key at a time re-renders the screen for every character and times out on a busy machine.
    const fill = async (label: string, value: string) => {
      const field = screen.getByLabelText(label);
      await user.clear(field);
      await user.paste(value);
    };
    await fill("Current password", "old password here");
    await fill("New password", "short");
    await fill("Repeat new password", "short");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText("Use at least 12 characters.")).toBeInTheDocument();
    expect(calls).toHaveLength(0);
    await fill("New password", "a much longer password");
    await fill("Repeat new password", "a much longer password");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText(/2 other devices signed out/)).toBeInTheDocument();
    expect(calls[0].body).toEqual({ current: "old password here", new: "a much longer password" });
  });
});

describe("Users", () => {
  it("creates an invite link that opens the choose-a-password page", async () => {
    mock({ "GET /api/ui/users": [owner], "POST /api/ui/users": { id: "u2", email: "pat@x.io", is_owner: false, invite_token: "TOKEN123" } });
    render(<UsersScreen />);
    await screen.findByText("o@x.io");
    await userEvent.type(screen.getByLabelText("Email"), "pat@x.io");
    await userEvent.click(screen.getByRole("button", { name: "Create invite link" }));
    expect(await screen.findByText(`${window.location.origin}/reset?token=TOKEN123`)).toBeInTheDocument();
    expect(screen.getByText(/Works once, for 24 hours/)).toBeInTheDocument();
  });

  // Ask: the invite link really copies over plain HTTP, says when it failed, and a new link is not "Copied".
  it("copies the invite link over plain HTTP, forgets Copied for the next link, and says when it cannot", async () => {
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit = {}) =>
      new Response(JSON.stringify(init.method === "POST" ? { email: "pat@x.io", invite_token: `TOKEN${++n}` } : [owner]))));
    const user = userEvent.setup();
    const browser = plainHttp();
    render(<UsersScreen />);
    const invite = async () => {
      await user.type(screen.getByLabelText("Email"), "pat@x.io");
      await user.click(screen.getByRole("button", { name: "Create invite link" }));
    };
    await invite();
    await user.click(await screen.findByRole("button", { name: "Copy link" }));
    expect(browser.copied).toEqual([`${window.location.origin}/reset?token=TOKEN1`]);
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    await invite();
    expect(await screen.findByText(`${window.location.origin}/reset?token=TOKEN2`)).toBeInTheDocument();
    browser.refuses = true;
    await user.click(screen.getByRole("button", { name: "Copy link" }));
    expect(screen.getByRole("button", { name: "Copy link" })).toBeInTheDocument();
    expect(screen.getByText(/Copying did not work/)).toBeInTheDocument();
  });
});

describe("theme", () => {
  const device = (light: boolean) => vi.stubGlobal("matchMedia", () => ({ matches: light }));
  it("follows the device for System, with dark as the design system's first theme", () => {
    device(false);
    applyTheme("system");
    expect(document.documentElement).toHaveClass("dark");
    device(true);
    applyTheme("system");
    expect(document.documentElement).toHaveClass("light");
  });
});
