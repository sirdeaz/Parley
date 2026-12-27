import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../api";
import { plainHttp } from "../test-clipboard";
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
    return body instanceof Response ? body.clone() : new Response(JSON.stringify(body), { status: 201 });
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

  // Ask: the Connect screen is not generic enough; accepted design: three steps, no agent type to pick.
  it("gives a new agent the same three steps, and saves the webhook address exactly as typed", async () => {
    const calls = mock({
      "POST /api/ui/agents": { ...bosun, name: "purser", webhook_url: null, token: "pty_SECRET", webhook_secret: "whsec_SIGN" },
      "POST /api/ui/agents/purser/test": { ok: false, status: null, error: "Could not connect: refused", hint: "Nothing is listening at that address." },
    });
    render(<Agents me={owner} />);
    await userEvent.click(await screen.findByRole("button", { name: /Add/ }));
    await userEvent.type(screen.getByLabelText("Name"), "purser");
    await userEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect((await screen.findByLabelText("auth header")).textContent).toBe("Authorization: Bearer pty_SECRET");
    expect(screen.getByLabelText("MCP address").textContent).toBe(`${window.location.origin}/mcp`);
    await userEvent.click(screen.getByRole("button", { name: "Parley calls it" }));
    await userEvent.type(screen.getByLabelText("Webhook address, as Parley reaches it"), "http://10.0.0.7:8644/hook");
    await userEvent.click(screen.getByRole("button", { name: "Save and test wake-up" }));
    expect(await screen.findByText(/Nothing is listening/)).toBeInTheDocument();
    expect(calls.find((c) => c.method === "PUT")).toMatchObject({ url: "/api/ui/agents/purser/webhook", body: { webhook_url: "http://10.0.0.7:8644/hook" } });
  });

  // Accepted plan: one click must not replace a token, and the chosen options stay across a replace.
  it("replaces a token only after a confirm, keeping the chosen options", async () => {
    const calls = mock({ "POST /api/ui/agents/bosun/token": { ...bosun, token: "pty_NEW", webhook_secret: "whsec_S" } });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    await user.click(screen.getByRole("tab", { name: "Connect" }));
    expect(screen.getByLabelText("auth header").textContent).toBe("Authorization: Bearer YOUR_TOKEN");
    await user.click(screen.getByRole("button", { name: "Plain HTTP API" }));
    const copy = screen.getByRole("button", { name: "Copy HTTP API calls" });
    await user.click(copy);
    await waitFor(() => expect(copy).toHaveTextContent("Copied"));
    await user.click(screen.getByRole("button", { name: "Replace token…" }));
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Replace token" }));
    await waitFor(() => expect(screen.getByLabelText("HTTP API calls").textContent).toContain("Bearer pty_NEW"));
    expect(screen.getByRole("button", { name: "Copy HTTP API calls" })).not.toHaveTextContent("Copied"); // the clipboard holds the dead token
  });

  // Clean screen: what a press could not do is said where it was pressed.
  it("says why a save failed beside the Save and test button", async () => {
    mock({ "PUT /api/ui/agents/bosun/webhook": new Response(JSON.stringify({ detail: "Webhook URL must start with http:// or https://" }), { status: 422 }) });
    render(<Agents me={owner} />);
    await userEvent.click(await screen.findByText("bosun"));
    await userEvent.click(screen.getByRole("tab", { name: "Connect" }));
    await userEvent.click(screen.getByRole("button", { name: "Save and test wake-up" }));
    expect(await within(screen.getByRole("region", { name: "Check it" })).findByRole("alert")).toHaveTextContent("must start with http://");
  });

  // Accepted plan: the secret is fetched only on Show or Copy. Owner's choice: copy it another way, still hidden.
  it("copies the hidden signing secret where the browser has no clipboard, and keeps it hidden", async () => {
    const calls = mock({ "GET /api/ui/agents/bosun/secret": { webhook_secret: "whsec_S" } });
    const user = userEvent.setup();
    const browser = plainHttp();
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    await user.click(screen.getByRole("tab", { name: "Connect" }));
    expect(calls.some((c) => c.url.endsWith("/secret"))).toBe(false);
    const copy = screen.getByRole("button", { name: "Copy signing secret" });
    await user.click(copy);
    await waitFor(() => expect(copy).toHaveTextContent("Copied"));
    expect(browser.copied).toEqual(["whsec_S"]);
    expect(document.querySelector("textarea")).toBeNull();
    browser.refuses = true; // neither way works: say what to do, still without showing it
    await user.click(copy);
    expect(await screen.findByText(/Press Show, then select/)).toBeInTheDocument();
    expect(screen.getByLabelText("signing secret").textContent).toBe("whsec_••••••••");
  });

  // Ask: copy buttons really copy over plain HTTP and say when copying failed.
  it("copies a new agent's token and signing secret over plain HTTP, and says when it cannot", async () => {
    mock({ "POST /api/ui/agents": { ...bosun, name: "purser", token: "pty_SECRET", webhook_secret: "whsec_SIGN" } });
    const user = userEvent.setup();
    const browser = plainHttp();
    render(<Agents me={owner} />);
    await user.click(await screen.findByRole("button", { name: /Add/ }));
    await user.type(screen.getByLabelText("Name"), "purser");
    await user.click(screen.getByRole("button", { name: "Create agent" }));
    const [token, secret] = await screen.findAllByRole("button", { name: "Copy" });
    await user.click(token);
    await user.click(secret);
    expect(browser.copied).toEqual(["pty_SECRET", "whsec_SIGN"]);
    expect(token).toHaveTextContent("Copied");
    browser.refuses = true;
    await user.click(token);
    expect(token).not.toHaveTextContent("Copied");
    expect(screen.getByText(/Copying did not work/)).toBeInTheDocument();
  });

  // Ask: a button no longer reads Copied after its value changes.
  it("copies the Connection tab's new token, and drops Copied once the token is replaced again", async () => {
    let n = 0;
    mock();
    const answer = fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) =>
      url === "/api/ui/agents/bosun/token" ? new Response(JSON.stringify({ token: `pty_${++n}` }), { status: 201 }) : answer(url, init)));
    const user = userEvent.setup();
    const browser = plainHttp();
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    const rotate = async () => {
      await user.click(screen.getByRole("button", { name: "Rotate token" }));
      await user.click(screen.getByRole("button", { name: "Replace token" }));
    };
    await rotate();
    await user.click(await screen.findByRole("button", { name: "Copy" }));
    expect(browser.copied).toEqual(["pty_1"]);
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    await rotate();
    expect(await screen.findByText("pty_2")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copied" })).not.toBeInTheDocument();
  });

  // Accepted plan: looking at a choice writes nothing; only the button stops the wake-up.
  it("stops calling a webhook only on the save button, not on picking the inbox", async () => {
    const calls = mock();
    render(<Agents me={owner} />);
    await userEvent.click(await screen.findByText("bosun"));
    await userEvent.click(screen.getByRole("tab", { name: "Connect" }));
    await userEvent.click(screen.getByRole("button", { name: "It checks its inbox" }));
    expect(calls.some((c) => c.method !== "GET")).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Save: stop calling it" }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ webhook_url: "" }));
  });

  // Accepted plan: people who are not the owner get no secret, no Replace and no Save and test.
  it("offers no secret, replace or test to someone who is not the owner", async () => {
    mock();
    render(<Agents me={{ ...owner, is_owner: false }} />);
    await userEvent.click(await screen.findByText("bosun"));
    await userEvent.click(screen.getByRole("tab", { name: "Connect" }));
    expect(screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /Replace|Show|Save/ })).not.toBeInTheDocument();
  });
});
