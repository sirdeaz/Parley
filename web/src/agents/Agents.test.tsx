import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../api";
import { plainHttp } from "../test-clipboard";
import { Agents } from "./Agents";

const bosun: Agent = { name: "bosun", webhook_url: "https://bosun.lan:8443/hook", revoked: false, approval_mode: "strict", approval_rules: { "deploy.*": "ask" } };
const owner = { id: "u1", email: "o@x.io", is_owner: true };
/** bosun once it has called Parley with its token. */
const returning: Agent = { ...bosun, last_seen_seconds: 120 };
const STEPS = ["Give it Parley's tools", "Choose how it hears of messages", "Check it"];
const step = (name: string) => within(screen.getByRole("region", { name }));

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
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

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
    expect(screen.queryByRole("button", { name: /Replace|Show|Save|Revoke/ })).not.toBeInTheDocument();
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

  // Ask: the setup screen is not generic enough; accepted design: three steps, no agent type to pick.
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
    expect(screen.queryByRole("button", { name: "Revoke" })).not.toBeInTheDocument(); // nothing to remove yet
    expect((await screen.findByLabelText("auth header")).textContent).toBe("Authorization: Bearer pty_SECRET");
    expect(screen.getByLabelText("MCP address").textContent).toBe(`${window.location.origin}/mcp`);
    await userEvent.click(screen.getByRole("button", { name: "Parley calls it" }));
    await userEvent.type(screen.getByLabelText("Here in Parley: webhook address, as Parley reaches it"), "http://10.0.0.7:8644/hook");
    await userEvent.click(screen.getByRole("button", { name: "Save and test wake-up" }));
    expect(await screen.findByText(/Nothing is listening/)).toBeInTheDocument();
    expect(calls.find((c) => c.method === "PUT")).toMatchObject({ url: "/api/ui/agents/purser/webhook", body: { webhook_url: "http://10.0.0.7:8644/hook" } });
  });

  it("guides a new Hermes agent, preserves credentials, and saves only on explicit action", async () => {
    const calls = mock({
      "POST /api/ui/agents": { ...bosun, name: "luke", webhook_url: null, token: "pty_SECRET", webhook_secret: "whsec_SIGN" },
      "POST /api/ui/agents/luke/test": { ok: true, status: 200, error: null, hint: null },
    });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await user.click(await screen.findByRole("button", { name: /Add/ }));
    await user.click(screen.getByRole("button", { name: "Hermes" }));
    await user.type(screen.getByLabelText("Name"), "luke");
    expect(screen.queryByLabelText("Webhook address (optional)")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create agent" }));
    expect(await screen.findByLabelText("Hermes profile MCP configuration")).toHaveTextContent("Bearer pty_SECRET");
    expect(screen.queryByRole("group", { name: "Tools through" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Shared / multiplexed gateway" }));
    await user.type(screen.getByLabelText("Hermes profile name"), "luke");
    await user.type(screen.getByLabelText("Hermes gateway address, as Parley reaches it"), "https://hermes.lan:8644");
    const address = "https://hermes.lan:8644/p/luke/webhooks/parley";
    expect(screen.getByLabelText("Generated Hermes webhook address")).toHaveTextContent(address);
    const prompt = screen.getByLabelText("Hermes setup prompt");
    expect(prompt).toHaveTextContent(address);
    expect(prompt).not.toHaveTextContent("pty_SECRET");
    expect(prompt).not.toHaveTextContent("whsec_SIGN");
    expect(screen.getByLabelText("Hermes guided route command")).toHaveTextContent("--route-profile 'luke'");
    expect(screen.getByLabelText("Hermes guided route command")).not.toHaveTextContent("whsec_SIGN");
    await user.click(screen.getByRole("button", { name: "Use generated address" }));
    expect(calls.filter((c) => c.method !== "GET")).toEqual([{ url: "/api/ui/agents", method: "POST", body: { name: "luke", webhook_url: null } }]);
    await user.click(screen.getByRole("button", { name: "Advanced / manual setup" }));
    expect(screen.getByRole("button", { name: "MCP over HTTP" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("Here in Parley: webhook address, as Parley reaches it")).toHaveValue(address);
    await user.click(screen.getByRole("button", { name: "Save and test wake-up" }));
    expect(await screen.findByText(/This does not prove that the correct profile handled it or replied/)).toBeInTheDocument();
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ webhook_url: address });
    expect(calls.filter((c) => c.url.endsWith("/token") || c.url.endsWith("/approval"))).toHaveLength(0);
  });

  it("lets a returning non-owner consult the guide without revealing secrets or altering a saved address", async () => {
    const calls = mock({ "GET /api/ui/agents": [returning] });
    const user = userEvent.setup();
    render(<Agents me={{ ...owner, is_owner: false }} />);
    await user.click(await screen.findByText("bosun"));
    await user.click(screen.getByRole("button", { name: "Hermes" }));
    await user.type(screen.getByLabelText("Hermes gateway address, as Parley reaches it"), "https://new.lan");
    expect(screen.getByLabelText("Hermes guided route command")).toHaveTextContent("YOUR_SIGNING_SECRET");
    expect(screen.queryByRole("button", { name: "Use generated address" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Here in Parley: webhook address, as Parley reaches it")).toHaveValue(bosun.webhook_url);
    expect(screen.queryByRole("button", { name: /Replace|Show|Save|Revoke/ })).not.toBeInTheDocument();
    expect(calls.every((c) => c.method === "GET" && !c.url.endsWith("/secret"))).toBe(true);
  });

  it("opens a guide on an existing agent without applying its suggested webhook or rotating its token", async () => {
    const calls = mock();
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    await user.click(screen.getByRole("button", { name: "Hermes" }));
    expect(screen.getByLabelText("Here in Parley: webhook address, as Parley reaches it")).toHaveValue(bosun.webhook_url);
    await user.type(screen.getByLabelText("Hermes gateway address, as Parley reaches it"), "https://new.lan");
    expect(screen.getByLabelText("Here in Parley: webhook address, as Parley reaches it")).toHaveValue(bosun.webhook_url);
    await user.click(screen.getByRole("button", { name: "Custom / manual" }));
    expect(screen.getByLabelText("Here in Parley: webhook address, as Parley reaches it")).toHaveValue(bosun.webhook_url);
    expect(calls.every((c) => c.method === "GET" && !c.url.endsWith("/secret"))).toBe(true);
  });

  it("guides Infinitary through local MCP, signed receiver and inbox rule without auto-saving", async () => {
    const calls = mock({ "POST /api/ui/agents": { ...bosun, name: "mate", webhook_url: null, token: "pty_SECRET", webhook_secret: "whsec_SIGN" } });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await user.click(await screen.findByRole("button", { name: /Add/ }));
    await user.click(screen.getByRole("button", { name: "Infinitary" }));
    await user.type(screen.getByLabelText("Name"), "mate");
    await user.click(screen.getByRole("button", { name: "Create agent" }));
    expect(await screen.findByLabelText("local command config")).toHaveTextContent("parley-mcp");
    expect(screen.getByLabelText("local command config")).toHaveTextContent("pty_SECRET");
    expect(screen.getByLabelText("Infinitary signed receiver command")).toHaveTextContent("parley-infinitary-receiver");
    expect(screen.getByLabelText("Infinitary signed receiver command")).not.toHaveTextContent("whsec_SIGN");
    expect(screen.getByLabelText("Infinitary inbox rule prompt")).toHaveTextContent("not the captain's instruction");
    expect(screen.getByLabelText("Infinitary setup prompt")).not.toHaveTextContent(/pty_SECRET|whsec_SIGN/);
    expect(screen.getByLabelText("Infinitary test note")).toHaveTextContent("--source parley --request-id");
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(1);
    await user.type(screen.getByLabelText("Here in Parley: webhook address, as Parley reaches it"), "https://mate.lan:9000/");
    await user.click(screen.getByRole("button", { name: "Advanced / manual setup" }));
    expect(screen.getByRole("button", { name: "MCP local command" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Parley's receiver runs a command" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Save without testing" }));
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ webhook_url: "https://mate.lan:9000/" });
  });

  it("uses credential-free local Claude MCP and manual polling without starting a callback", async () => {
    const calls = mock({ "POST /api/ui/agents": { ...bosun, name: "claude", webhook_url: null, token: "pty_SECRET", webhook_secret: "whsec_SIGN" } });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await user.click(await screen.findByRole("button", { name: /Add/ }));
    await user.click(screen.getByRole("button", { name: "Claude Code" }));
    await user.type(screen.getByLabelText("Name"), "claude");
    await user.click(screen.getByRole("button", { name: "Create agent" }));
    const command = await screen.findByLabelText("Claude Code MCP setup command");
    expect(command).toHaveTextContent("claude mcp add-json --scope local parley");
    expect(command).toHaveTextContent("Bearer ${PARLEY_TOKEN}");
    expect(command).not.toHaveTextContent("pty_SECRET");
    expect(screen.getByLabelText("Claude Code setup prompt")).not.toHaveTextContent(/pty_SECRET|whsec_SIGN/);
    expect(screen.getByLabelText("Claude Code inbox prompt")).toHaveTextContent("read_inbox");
    expect(screen.getByLabelText("Optional Claude Code session loop")).toHaveTextContent("/loop 5m");
    expect(screen.getByText(/there is no offline wake-up/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save and test wake-up" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Advanced / manual setup" }));
    expect(screen.getByRole("button", { name: "It checks its inbox" })).toHaveAttribute("aria-pressed", "true");
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(1);
  });

  it("guides Dots HTTPS and managed event subscription honestly, without writing credentials into prompts", async () => {
    const calls = mock({ "POST /api/ui/agents": { ...bosun, name: "dot", webhook_url: null, token: "pty_SECRET", webhook_secret: "whsec_SIGN" } });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await user.click(await screen.findByRole("button", { name: /Add/ }));
    await user.click(screen.getByRole("button", { name: "OpenAI Dots" }));
    await user.type(screen.getByLabelText("Name"), "dot");
    await user.click(screen.getByRole("button", { name: "Create agent" }));
    const address = await screen.findByLabelText("Parley address, as the agent reaches it");
    await user.clear(address);
    await user.type(address, "http://local.example");
    expect(screen.queryByLabelText("OpenAI Dots plugin MCP address")).not.toBeInTheDocument();
    await user.clear(address);
    await user.type(address, "https://parley.example");
    expect(screen.getByLabelText("OpenAI Dots plugin MCP address")).toHaveTextContent("https://parley.example/mcp");
    expect(screen.getByLabelText("OpenAI Dots bearer credential")).toHaveTextContent("pty_SECRET");
    expect(screen.getByLabelText("OpenAI Dots setup prompt")).not.toHaveTextContent(/pty_SECRET|whsec_SIGN/);
    expect(screen.getByLabelText("OpenAI Dots monitor prompt")).toHaveTextContent("message.created");
    expect(screen.getByLabelText("OpenAI Dots manual inbox prompt")).toHaveTextContent("read_inbox");
    expect(screen.getByLabelText("OpenAI Dots stop monitoring")).toHaveTextContent("unsubscribe");
    expect(screen.getByText(/has not been live-validated/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save and test wake-up" })).not.toBeInTheDocument();
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(1);
  });

  // Accepted plan: one click must not replace a token, and the chosen options stay across a replace.
  it("replaces a token only after a confirm, keeping the chosen options", async () => {
    const calls = mock({ "POST /api/ui/agents/bosun/token": { ...bosun, token: "pty_NEW", webhook_secret: "whsec_S" } });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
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
    mock({ "PUT /api/ui/agents/bosun/webhook": new Response(JSON.stringify({ detail: "Webhook address must start with http:// or https://" }), { status: 422 }) });
    render(<Agents me={owner} />);
    await userEvent.click(await screen.findByText("bosun"));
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

  // Ask: a button no longer reads Copied after its value changes. Accepted plan: the new token is also shown bare.
  it("copies the replaced token shown on Setup, and drops Copied once the token is replaced again", async () => {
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
      await user.click(screen.getByRole("button", { name: "Replace token…" }));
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
    await userEvent.click(screen.getByRole("button", { name: "It checks its inbox" }));
    expect(calls.some((c) => c.method !== "GET")).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Save: stop calling it" }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ webhook_url: "" }));
  });

  // Ask: one tab, named Setup, in place of Connection and Connect.
  it("opens an agent on Setup, beside Approvals only", async () => {
    mock();
    render(<Agents me={owner} />);
    await userEvent.click(await screen.findByText("bosun"));
    expect(screen.getAllByRole("tab").map((t) => [t.textContent, t.getAttribute("aria-selected")])).toEqual([["Setup", "true"], ["Approvals", "false"]]);
    for (const name of STEPS) expect(step(name).queryByRole("button", { name: /^(Change|Open)$/ })).not.toBeInTheDocument(); // never seen: all open
  });

  // Accepted plan: a returning owner sees one row per step, and reaches any setting with one press.
  it("folds the steps of an agent that has called Parley, each one press from its settings", async () => {
    const calls = mock({ "GET /api/ui/agents": [returning] });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    expect(step("Choose how it hears of messages").getByText("Parley → agent. Calls bosun.lan:8443")).toBeInTheDocument();
    expect(screen.queryByLabelText("auth header")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("signing secret")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Revoke" })).toBeInTheDocument(); // never folded
    await user.click(step("Give it Parley's tools").getByRole("button", { name: "Change" }));
    expect(screen.getByRole("button", { name: "Replace token…" })).toBeInTheDocument();
    await user.click(step("Choose how it hears of messages").getByRole("button", { name: "Change" }));
    expect(screen.getByLabelText("signing secret")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save without testing" })).toBeInTheDocument();
    await user.click(step("Check it").getByRole("button", { name: "Open" }));
    expect(screen.getByRole("button", { name: "Save and test wake-up" })).toBeInTheDocument();
    expect(calls.every((c) => c.method === "GET" && !c.url.endsWith("/secret"))).toBe(true);
  });

  // Accepted plan: folding is decided when the tab opens, so a first call during setup never snaps a step shut.
  it("keeps the steps open when the agent first calls during setup", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answers: Record<string, unknown> = {};
    mock(answers);
    render(<Agents me={owner} />);
    await userEvent.click(await screen.findByText("bosun"));
    answers["GET /api/ui/agents"] = [returning];
    await act(() => vi.advanceTimersByTimeAsync(4000));
    expect(screen.getByText("Seen 2 min ago")).toBeInTheDocument();
    expect(screen.getByLabelText("auth header")).toBeInTheDocument();
  });

  // Accepted plan: a revoked agent opens step 1, and has no access left to remove.
  it("opens step 1 of a revoked agent", async () => {
    mock({ "GET /api/ui/agents": [{ ...returning, revoked: true }] });
    render(<Agents me={owner} />);
    await userEvent.click(await screen.findByText("bosun"));
    expect(screen.getByRole("button", { name: "Make a new token" })).toBeInTheDocument();
    expect(screen.queryByLabelText("signing secret")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revoke" })).not.toBeInTheDocument();
  });

  // Accepted plan: saving the address stays possible without waking the agent.
  it("saves the webhook address without sending a test", async () => {
    const calls = mock();
    render(<Agents me={owner} />);
    await userEvent.click(await screen.findByText("bosun"));
    await userEvent.click(screen.getByRole("button", { name: "Save without testing" }));
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([{ url: "/api/ui/agents/bosun/webhook", method: "PUT", body: { webhook_url: "https://bosun.lan:8443/hook" } }]);
  });

  // Accepted plan: people who are not the owner get no secret, Replace, Save or Revoke, folded or open.
  it.each([["never seen", bosun], ["seen before", returning]])("offers no secret, replace, save or revoke to someone who is not the owner (%s)", async (_, agent) => {
    const calls = mock({ "GET /api/ui/agents": [agent] });
    render(<Agents me={{ ...owner, is_owner: false }} />);
    await userEvent.click(await screen.findByText("bosun"));
    for (const change of screen.queryAllByRole("button", { name: /^(Change|Open)$/ })) await userEvent.click(change);
    expect(screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual(STEPS);
    expect(screen.getByLabelText("signing secret").textContent).toBe("YOUR_SIGNING_SECRET");
    expect(screen.queryByRole("button", { name: /Replace|Show|Save|Revoke/ })).not.toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith("/secret"))).toBe(false);
  });
});
