import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../api";
import { Agents } from "./Agents";

const bosun: Agent = { name: "bosun", webhook_url: "https://bosun.lan:8443/hook", revoked: false, approval_mode: "strict", approval_rules: { "deploy.*": "ask" } };
const owner = { id: "u1", email: "o@x.io", is_owner: true };

type Call = { url: string; method: string; body?: unknown };
function mock(handlers: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const key = `${method} ${url}`;
    const body = key in handlers ? handlers[key] : method === "GET" && url === "/api/ui/agents" ? [bosun] : {};
    return new Response(JSON.stringify(body), { status: 201 });
  }));
  return calls;
}
afterEach(() => vi.unstubAllGlobals());

describe("Agents", () => {
  it("shows a new agent's token and signing secret once after creating it", async () => {
    const calls = mock({ "POST /api/ui/agents": { ...bosun, name: "purser", token: "pty_SECRET", webhook_secret: "whsec_SIGN" } });
    render(<Agents me={owner} />);
    await userEvent.click(await screen.findByRole("button", { name: /Add/ }));
    await userEvent.type(screen.getByLabelText("Name"), "Purser");
    await userEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(await screen.findByText("pty_SECRET")).toBeInTheDocument();
    expect(screen.getByText("whsec_SIGN")).toBeInTheDocument();
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ name: "purser", webhook_url: null });
  });

  it("hides Add and the secrets for people who are not the owner", async () => {
    mock();
    render(<Agents me={{ ...owner, is_owner: false }} />);
    await screen.findByText("bosun");
    expect(screen.queryByRole("button", { name: /Add/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByText("bosun"));
    expect(screen.queryByRole("button", { name: "Show signing secret" })).not.toBeInTheDocument();
  });

  it("saves baseline and override changes right away", async () => {
    const calls = mock();
    render(<Agents me={owner} />);
    await userEvent.click(await screen.findByText("bosun"));
    await userEvent.click(screen.getByRole("tab", { name: "Approvals" }));
    await userEvent.click(screen.getByRole("radio", { name: /Auto/ }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")).toMatchObject({ url: "/api/ui/agents/bosun/approval", body: { approval_mode: "auto", approval_rules: { "deploy.*": "ask" } } });
    await userEvent.type(screen.getByLabelText("Request type or pattern"), "investigate.*");
    await userEvent.click(screen.getByRole("button", { name: /Add/ }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
    expect(calls.filter((c) => c.method === "PUT")[1].body).toMatchObject({ approval_rules: { "deploy.*": "ask", "investigate.*": "ask" } });
  });

  it("asks for confirmation before revoking", async () => {
    const calls = mock();
    render(<Agents me={owner} />);
    await userEvent.click(await screen.findByText("bosun"));
    await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
    expect(screen.getByText("Revoke bosun?")).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith("/revoke"))).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Revoke agent" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/ui/agents/bosun/revoke")).toBe(true));
  });
});
