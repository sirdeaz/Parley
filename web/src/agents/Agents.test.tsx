import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../api";
import { plainHttp } from "../test-clipboard";
import { Agents } from "./Agents";

const bosun: Agent = { id: "agt_bosun", name: "bosun", webhook_url: "https://bosun.lan:8443/hook", revoked: false, approval_mode: "strict", approval_rules: { "deploy.*": "ask" } };
const owner = { id: "u1", email: "o@x.io", is_owner: true };
/** bosun once it has called Parley with its key: set up, so it has the Connection screen. */
const connected: Agent = { ...bosun, set_up: true, last_seen_seconds: 120, last_delivery: null };
/** What creating an agent answers. */
const created = (name: string) => ({ ...bosun, id: `agt_${name}`, name, webhook_url: null, set_up: false, token: "pty_SECRET", webhook_secret: "whsec_SIGN" });
const box = (name: string | RegExp) => within(screen.getByRole("region", { name }));
const PICKS = ["Hermes", "Infinitary", "Claude Code", "OpenAI Dots", "Another app"];
const picks = () => screen.queryByRole("group", { name: "Which app is it?" });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
type User = ReturnType<typeof userEvent.setup>;
async function add(user: User, name: string, app = "Another app") {
  await user.click(await screen.findByRole("button", { name: "Add" }));
  await user.type(screen.getByLabelText("Short name"), name);
  await user.click(button(app));
  await user.click(button(`Add ${name.toLowerCase()}`));
}
async function open(user: User, agent: Agent, me = owner, handlers: Record<string, unknown> = {}) {
  const calls = mock({ "GET /api/ui/agents": [agent], ...handlers });
  render(<Agents me={me} />);
  await user.click(await screen.findByText("bosun"));
  return calls;
}
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");
const readsSecret = (calls: Call[]) => calls.some((c) => c.url.includes("/secret"));

type Call = { url: string; method: string; body?: unknown };
function mock(handlers: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const key = `${method} ${url.split("?")[0]}`;
    let body = key in handlers ? handlers[key] : method === "GET" && url === "/api/ui/agents" ? [bosun] : {};
    // as the server does: a saved address is in the answer and in every later list
    const saving = method === "PUT" && url.match(/^\/api\/ui\/agents\/([a-z]+)\/webhook/);
    if (saving && !(key in handlers)) {
      const list = (handlers["GET /api/ui/agents"] ?? [bosun]) as Agent[];
      const agent = { ...(list.find((a) => a.name === saving[1]) ?? created(saving[1])), webhook_url: JSON.parse(String(init.body)).webhook_url || null };
      handlers["GET /api/ui/agents"] = [...list.filter((a) => a.name !== agent.name), agent];
      body = agent;
    }
    // likewise a saved extra header: its name is then on the agent in every later list
    const header = method === "PUT" && url.match(/^\/api\/ui\/agents\/([a-z]+)\/headers/);
    if (header && !(key in handlers)) {
      const agent = (handlers["GET /api/ui/agents"] as Agent[]).find((a) => a.name === header[1])!;
      const { name, value } = JSON.parse(String(init.body));
      const names = (agent.wake_headers ?? []).filter((n) => n !== name);
      body = { ...agent, wake_headers: value === null ? names : [...names, name] };
      handlers["GET /api/ui/agents"] = [body];
    }
    return body instanceof Response ? body.clone() : new Response(JSON.stringify(body), { status: 201 });
  }));
  return calls;
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Agents", () => {
  // Request: the new agent's key and signing secret are shown only on demand, right after creating it.
  it("keeps a new agent's key and security code hidden until Show", async () => {
    const calls = mock({ "POST /api/ui/agents": created("purser") });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await add(user, "Purser");
    expect(await screen.findByLabelText("Access key")).toHaveTextContent("••••••••");
    expect(document.body).not.toHaveTextContent("pty_SECRET");
    await user.click(button("Show access key"));
    expect(screen.getByLabelText("Access key")).toHaveTextContent("pty_SECRET");
    expect(writes(calls)).toEqual([{ url: "/api/ui/agents", method: "POST", body: { name: "purser", webhook_url: null } }]);
  });

  it("hides Add from people who are not the owner", async () => {
    mock();
    render(<Agents me={{ ...owner, is_owner: false }} />);
    await screen.findByText("bosun");
    expect(screen.queryByRole("button", { name: "Add" })).not.toBeInTheDocument();
  });

  it("saves baseline and override changes right away", async () => {
    const calls = mock();
    render(<Agents me={owner} />);
    await userEvent.click(await screen.findByText("bosun"));
    await userEvent.click(screen.getByRole("tab", { name: "Approvals" }));
    await userEvent.click(screen.getByRole("radio", { name: /Auto/ }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")).toMatchObject({ url: "/api/ui/agents/bosun/approval?id=agt_bosun", body: { approval_mode: "auto", approval_rules: { "deploy.*": "ask" } } });
    await userEvent.type(screen.getByLabelText("Request type or pattern"), "investigate.*");
    await userEvent.click(screen.getByRole("button", { name: /Add/ }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
    expect(calls.filter((c) => c.method === "PUT")[1].body).toMatchObject({ approval_rules: { "deploy.*": "ask", "investigate.*": "ask" } });
  });

  it("asks for confirmation before blocking", async () => {
    const user = userEvent.setup();
    const calls = await open(user, connected);
    await user.click(button("Block bosun"));
    const confirm = within(screen.getByRole("alertdialog", { name: "Block bosun?" }));
    expect(writes(calls)).toEqual([]);
    await user.click(confirm.getByRole("button", { name: "Block bosun" }));
    await waitFor(() => expect(writes(calls).map((c) => c.url)).toEqual(["/api/ui/agents/bosun/revoke?id=agt_bosun"]));
  });

  // Request: "add an owner-only Delete agent". Nothing is deleted on the first press.
  it.each([["set up", connected], ["still being set up", bosun]])("deletes an agent %s only after a confirm", async (_, agent) => {
    const user = userEvent.setup();
    const calls = await open(user, agent);
    await user.click(button("Delete bosun"));
    const confirm = within(screen.getByRole("alertdialog", { name: "Delete bosun for good?" }));
    expect(writes(calls)).toEqual([]);
    await user.click(confirm.getByRole("button", { name: "Delete bosun" }));
    expect(await screen.findByRole("heading", { name: "Agents" })).toBeInTheDocument();
    expect(writes(calls)).toEqual([{ url: "/api/ui/agents/bosun?id=agt_bosun", method: "DELETE", body: undefined }]);
  });

  // Request: "templates show only when adding an agent and on Finish setting up, until the agent first
  // reaches Parley"; on reopening, no template is preselected.
  it("offers the templates, none picked, to an agent that has not reached Parley", async () => {
    const user = userEvent.setup();
    await open(user, bosun);
    expect(within(picks()!).getAllByRole("button").map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual(PICKS.map((p) => [p, "false"]));
    expect(screen.getByRole("tab", { name: "Finish setting up" })).toHaveAttribute("aria-selected", "true");
  });

  // Request: a set-up agent gets a Connection screen without templates. Card answer: the tab is "Connection".
  it("gives a set-up agent a Connection tab and no templates", async () => {
    const user = userEvent.setup();
    const calls = await open(user, connected);
    expect(screen.getAllByRole("tab").map((t) => [t.textContent, t.getAttribute("aria-selected")])).toEqual([["Connection", "true"], ["Approvals", "false"]]);
    expect(picks()).not.toBeInTheDocument();
    for (const app of PICKS) expect(screen.queryByRole("button", { name: app })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("auth header")).not.toBeInTheDocument();
    await user.click(button("Show technical details"));
    expect(screen.getByLabelText("auth header").textContent).toBe("Authorization: Bearer YOUR_ACCESS_KEY");
    expect(screen.getByLabelText("MCP address").textContent).toBe(`${window.location.origin}/mcp`);
    expect(screen.getByLabelText("instruction")).toHaveTextContent("call wait_for_reply with its thread_id");
    expect(screen.getByText("After Parley is updated, restart bosun.")).toBeInTheDocument();
    expect(readsSecret(calls)).toBe(false);
  });

  // Request: one screen for every app; the address is saved exactly as typed, and a failed test says why in
  // everyday words with the technical text apart.
  it("saves the address exactly as typed and says why the test failed", async () => {
    const calls = mock({
      "POST /api/ui/agents": created("purser"),
      "POST /api/ui/agents/purser/test": { ok: false, status: null, error: "Could not connect: refused", hint: "Nothing answers at that address.", url: "http://10.0.0.7:8644/hook", after: 0 },
    });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await add(user, "purser");
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.getByLabelText("auth header").textContent).toBe("Authorization: Bearer pty_••••••••");
    await user.click(button(/^Right away/));
    await user.type(screen.getByLabelText("Address where Parley can reach purser"), "http://10.0.0.7:8644/hook");
    await user.click(button("Send a test notice"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Nothing answers at that address.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("refused");
    expect(screen.getByText("Sending a test saves the address from step 2 first.")).toBeInTheDocument();
    expect(calls.find((c) => c.method === "PUT")).toMatchObject({ url: "/api/ui/agents/purser/webhook?id=agt_purser", body: { webhook_url: "http://10.0.0.7:8644/hook" } });
  });

  it("guides a new Hermes agent, keeps secrets hidden, and saves only on a press", async () => {
    const calls = mock({
      "POST /api/ui/agents": created("luke"),
      "POST /api/ui/agents/luke/test": { ok: true, status: 200, error: null, hint: null, url: "https://hermes.lan:8644/p/luke/webhooks/parley", after: 0 },
    });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await add(user, "luke", "Hermes");
    expect(await screen.findByLabelText("Access key")).toHaveTextContent("••••••••");
    await user.click(button("Shared by profiles"));
    await user.type(screen.getByLabelText("Hermes profile name"), "luke");
    await user.type(screen.getByLabelText("Address where Parley can reach luke"), "https://hermes.lan:8644");
    const address = "https://hermes.lan:8644/p/luke/webhooks/parley";
    expect(screen.getByLabelText("address Parley will call").textContent).toBe(address);
    expect(screen.getByLabelText("setup request").textContent).toContain("--shared-gateway luke\n");
    expect(document.body).not.toHaveTextContent(/pty_SECRET|whsec_SIGN/);
    expect(writes(calls)).toHaveLength(1);
    await user.click(button("Send a test notice"));
    expect(await screen.findByText(/It does not show that the agent has read or answered anything/)).toBeInTheDocument();
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ webhook_url: address });
    // Review finding: the field keeps the gateway while Parley saves the route built from it; nothing is left to save
    expect(screen.queryByText(/Save the new address first/)).not.toBeInTheDocument();
    expect(calls.filter((c) => c.url.includes("/token") || c.url.includes("/approval"))).toHaveLength(0);
  });

  // Request: only the owner changes things; a guide can still be read.
  it("lets a non-owner read a guide without secrets or changes", async () => {
    const user = userEvent.setup();
    const calls = await open(user, bosun, { ...owner, is_owner: false });
    await user.click(button("Hermes"));
    expect(screen.getByLabelText("setup request").textContent).toContain("/setup/hermes-setup.py\n");
    expect(screen.getByLabelText("Address where Parley can reach bosun")).toHaveValue(bosun.webhook_url);
    expect(screen.queryByRole("button", { name: /^(Show|Save|Send a test|Delete|Block|Lost the key)/ })).not.toBeInTheDocument();
    expect(writes(calls)).toEqual([]);
    expect(readsSecret(calls)).toBe(false);
  });

  // Accepted plan: picking a template writes nothing and keeps a saved address.
  it("opens a guide without altering the saved address or the key", async () => {
    const user = userEvent.setup();
    const calls = await open(user, bosun);
    for (const app of ["Hermes", "Another app"]) {
      await user.click(button(app));
      expect(screen.getByLabelText("Address where Parley can reach bosun")).toHaveValue(bosun.webhook_url);
    }
    expect(writes(calls)).toEqual([]);
    expect(readsSecret(calls)).toBe(false);
  });

  it("guides Infinitary through the local program, helper and inbox rule without saving", async () => {
    const calls = mock({ "POST /api/ui/agents": created("mate") });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await add(user, "mate", "Infinitary");
    expect(await screen.findByLabelText("local command config")).toHaveTextContent("parley-mcp");
    expect(screen.getByLabelText("helper command")).toHaveTextContent("infinitary-axi note");
    expect(screen.getByLabelText("Infinitary inbox rule prompt")).toHaveTextContent("not the captain's instruction");
    expect(screen.getByLabelText("Infinitary test note")).toHaveTextContent("--source parley --request-id");
    expect(document.body).not.toHaveTextContent(/pty_SECRET|whsec_SIGN/);
    expect(writes(calls)).toHaveLength(1);
    await user.type(screen.getByLabelText("Address of mate's helper"), "https://mate.lan:9000/");
    await user.click(button("Save"));
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ webhook_url: "https://mate.lan:9000/" });
  });

  it("uses Claude Code's credential-free setup and starts with only when asked", async () => {
    const calls = mock({ "POST /api/ui/agents": created("claude") });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await add(user, "claude", "Claude Code");
    const command = await screen.findByLabelText("Claude Code MCP setup command");
    expect(command).toHaveTextContent("claude mcp add-json --scope local parley");
    expect(command).toHaveTextContent("Bearer ${PARLEY_TOKEN}");
    expect(button(/^Only when you ask/)).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("Claude Code inbox prompt")).toHaveTextContent("read_inbox");
    expect(screen.getByLabelText("Optional Claude Code session loop")).toHaveTextContent("/loop 5m");
    expect(screen.getByText(/there is no offline wake-up/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send a test notice" })).not.toBeInTheDocument();
    expect(writes(calls)).toHaveLength(1);
  });

  it("asks for an HTTPS Parley address for Dots and keeps credentials out of its prompts", async () => {
    const calls = mock({ "POST /api/ui/agents": created("dot") });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await add(user, "dot", "OpenAI Dots");
    const address = await screen.findByLabelText("Parley address, as dot reaches it");
    await user.clear(address);
    await user.type(address, "http://local.example");
    expect(screen.queryByLabelText("OpenAI Dots plugin MCP address")).not.toBeInTheDocument();
    await user.clear(address);
    await user.type(address, "https://parley.example");
    expect(screen.getByLabelText("OpenAI Dots plugin MCP address")).toHaveTextContent("https://parley.example/mcp");
    expect(screen.getByLabelText("OpenAI Dots setup prompt")).not.toHaveTextContent(/pty_SECRET|whsec_SIGN/);
    expect(screen.getByLabelText("OpenAI Dots monitor prompt")).toHaveTextContent("message.created");
    expect(screen.getByLabelText("OpenAI Dots manual inbox prompt")).toHaveTextContent("read_inbox");
    expect(screen.getByLabelText("OpenAI Dots stop monitoring")).toHaveTextContent("unsubscribe");
    expect(screen.getByText(/has not been live-validated/)).toBeInTheDocument();
    expect(writes(calls)).toHaveLength(1);
  });

  // Request: "the setup request must work before the address is known and for Another app".
  it.each(PICKS)("gives %s a setup request before any address is entered", async (app) => {
    mock({ "POST /api/ui/agents": created("purser") });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await add(user, "purser", app);
    const request = screen.getByLabelText("setup request").textContent;
    // Hermes's message sets it up; every other app is asked to help
    if (app === "Hermes") expect(request).toContain(`python3 hermes-setup.py ${window.location.origin}\n`);
    else expect(request).toBe(
      `Help me connect you to Parley at ${window.location.origin}/mcp. Tell me where to put the access key. Do not ask me to paste it into this chat.`);
  });

  // Request: how a self-checking agent is made to check.
  it("shows the words to type when the agent looks only when asked", async () => {
    const user = userEvent.setup();
    const calls = await open(user, connected);
    await user.click(box("New messages").getByRole("button", { name: "Change" }));
    await user.click(button(/^Only when you ask/));
    expect(screen.getByLabelText("words to type").textContent).toBe("Check your Parley inbox and answer what is there.");
    expect(screen.getByLabelText("timer command").textContent).toBe("/loop 5m Check your Parley inbox and answer what is there.");
    expect(writes(calls)).toEqual([]);
  });

  // Request: the receiver choice with its own address label.
  it("relabels the address when a helper starts the agent", async () => {
    const user = userEvent.setup();
    await open(user, connected);
    await user.click(box("New messages").getByRole("button", { name: "Change" }));
    await user.click(button("A helper that starts bosun"));
    expect(screen.getByLabelText("Address of bosun's helper")).toHaveValue(bosun.webhook_url);
    expect(screen.getByLabelText("helper command")).toHaveTextContent('PARLEY_WAKE_COMMAND="<command that starts bosun>"');
  });

  // Accepted plan: looking at a choice writes nothing; only the button stops the wake-up.
  it("stops telling the agent only on the save button, not on picking the choice", async () => {
    const user = userEvent.setup();
    const calls = await open(user, connected);
    await user.click(box("New messages").getByRole("button", { name: "Change" }));
    await user.click(button(/^Only when you ask/));
    expect(writes(calls)).toEqual([]);
    await user.click(button("Save: stop telling it"));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ webhook_url: "" }));
  });

  // Accepted plan: saving the address stays possible without notifying the agent.
  it("saves the address without sending a test", async () => {
    const user = userEvent.setup();
    const calls = await open(user, connected);
    await user.click(box("New messages").getByRole("button", { name: "Change" }));
    await user.click(button("Save"));
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    expect(writes(calls)).toEqual([{ url: "/api/ui/agents/bosun/webhook?id=agt_bosun", method: "PUT", body: { webhook_url: "https://bosun.lan:8443/hook" } }]);
  });

  // Request: the last delivery failure is shown, with the technical text folded.
  it("leads with the last delivery failure and keeps its error in the fold", async () => {
    const user = userEvent.setup();
    await open(user, { ...connected, last_delivery: { id: 7, ok: false, error: "ConnectError: refused", seconds_ago: 120 } });
    const problem = box("Problem");
    expect(problem.getByRole("heading", { name: "Parley cannot reach bosun" })).toBeInTheDocument();
    expect(problem.getByText(/ConnectError: refused\. Failed 2 min ago\./).closest("details")).not.toBeNull();
    expect(screen.getByText("Cannot reach bosun")).toBeInTheDocument();
  });

  // Request: what is wrong or right with deliveries is said plainly; no address means nothing can fail.
  it("shows no failure for an agent Parley does not tell", async () => {
    const user = userEvent.setup();
    await open(user, { ...connected, webhook_url: null, last_delivery: { id: 7, ok: false, error: "ConnectError", seconds_ago: 120 } });
    expect(screen.queryByRole("region", { name: "Problem" })).not.toBeInTheDocument();
    expect(screen.getByText("New messages wait until you ask bosun to look.")).toBeInTheDocument();
  });

  // Accepted plan: one click must not replace a key; a connected agent stays on Connection afterwards.
  it("replaces the key only after a confirm, and waits on Connection for the agent to use it", async () => {
    const user = userEvent.setup();
    const renewed = { ...connected, last_seen_seconds: null };
    const answers: Record<string, unknown> = { "GET /api/ui/agents": [connected], "POST /api/ui/agents/bosun/token": { ...renewed, token: "pty_NEW", webhook_secret: "whsec_S" } };
    const calls = mock(answers);
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    answers["GET /api/ui/agents"] = [renewed]; // what Parley lists once the key is replaced
    await user.click(button("Show technical details"));
    await user.click(button("New key"));
    expect(writes(calls)).toEqual([]);
    await user.click(button("Make new key"));
    expect(await screen.findByRole("heading", { name: "Copy the new key now" })).toBeInTheDocument();
    expect(screen.getByText("Waiting for new key")).toBeInTheDocument();
    expect(picks()).not.toBeInTheDocument();
    await user.click(button("Show access key"));
    expect(box("New key").getByText("pty_NEW")).toBeInTheDocument();
  });

  // Clean screen: what a press could not do is said where it was pressed.
  it("says why a save failed beside the Save button", async () => {
    const user = userEvent.setup();
    await open(user, connected, owner, { "PUT /api/ui/agents/bosun/webhook": new Response(JSON.stringify({ detail: "The address must start with http:// or https://" }), { status: 422 }) });
    await user.click(box("New messages").getByRole("button", { name: "Change" }));
    await user.click(button("Save"));
    expect(await box("New messages").findByRole("alert")).toHaveTextContent("must start with http://");
  });

  // Request: the owner can give an agent's wake-up extra headers, masked like the signing secret.
  it("saves a header without showing its value, and shows it only when asked", async () => {
    const user = userEvent.setup();
    const calls = await open(user, connected, owner, {
      "GET /api/ui/agents/bosun/secret": { webhook_secret: "whsec_S", wake_headers: { Authorization: "Bearer k3y" } },
    });
    await user.click(box("New messages").getByRole("button", { name: "Change" }));
    await user.type(screen.getByLabelText("Header name"), "Authorization");
    expect(screen.getByLabelText("Header value")).toHaveAttribute("type", "password");
    await user.type(screen.getByLabelText("Header value"), "Bearer k3y");
    // Review finding: a typed header the screen's Save leaves behind must say so
    expect(screen.getByText("Not saved yet. Press Save header.")).toBeInTheDocument();
    await user.click(button("Save header"));
    expect(await screen.findByLabelText("Value of Authorization")).toHaveTextContent("••••••••");
    expect(screen.queryByText("Not saved yet. Press Save header.")).not.toBeInTheDocument();
    expect(writes(calls).at(-1)?.body).toEqual({ name: "Authorization", value: "Bearer k3y" });
    expect(screen.getByLabelText("Header value")).toHaveValue("");
    expect(document.body).not.toHaveTextContent("k3y");
    expect(readsSecret(calls)).toBe(false);
    await user.click(button("Show Authorization"));
    expect(await screen.findByText("Bearer k3y")).toBeInTheDocument();
    await user.click(button("Hide Authorization"));
    expect(document.body).not.toHaveTextContent("k3y");
    await user.click(button("Remove Authorization"));
    await waitFor(() => expect(screen.queryByLabelText("Value of Authorization")).not.toBeInTheDocument());
    expect(writes(calls).at(-1)?.body).toEqual({ name: "Authorization", value: null });
  });

  // Owner's choice: a saved key is deleted when the address moves to another server, and the screen says so.
  it("says which saved header a new address removed", async () => {
    const user = userEvent.setup();
    const moved = { ...bosun, webhook_url: "http://elsewhere.test/hook", wake_headers: [], removed_headers: ["Authorization"] };
    await open(user, connected, owner, { "PUT /api/ui/agents/bosun/webhook": moved });
    await user.click(box("New messages").getByRole("button", { name: "Change" }));
    await user.click(button("Save"));
    expect(await screen.findByText(/Parley removed the saved extra header Authorization/)).toBeInTheDocument();
  });

  // Review finding: a key typed for a new address is deleted by saving that address, so the screen says which comes first
  it("says to save a changed address before saving a header", async () => {
    const user = userEvent.setup();
    await open(user, connected, owner);
    await user.click(box("New messages").getByRole("button", { name: "Change" }));
    const hint = () => screen.queryByText(/Save the new address first/);
    expect(hint()).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Address where Parley can reach bosun"), "x");
    expect(hint()).toBeInTheDocument();
    await user.click(button("Save"));
    await waitFor(() => expect(hint()).not.toBeInTheDocument());
  });

  // Accepted plan: the secret is fetched only on Show or Copy. Owner's choice: copy it another way, still hidden.
  it("copies the hidden security code where the browser has no clipboard, and keeps it hidden", async () => {
    const user = userEvent.setup();
    const browser = plainHttp();
    const calls = await open(user, connected, owner, { "GET /api/ui/agents/bosun/secret": { webhook_secret: "whsec_S" } });
    await user.click(box("New messages").getByRole("button", { name: "Change" }));
    expect(readsSecret(calls)).toBe(false);
    const copy = button("Copy code");
    await user.click(copy);
    await waitFor(() => expect(copy).toHaveTextContent("Copied"));
    expect(browser.copied).toEqual(["whsec_S"]);
    expect(document.querySelector("textarea")).toBeNull();
    browser.refuses = true; // neither way works: say what to do, still without showing it
    await user.click(copy);
    expect(await screen.findByText(/Press Show, then select/)).toBeInTheDocument();
    expect(screen.getByLabelText("Security code (signing secret)")).toHaveTextContent("••••••••");
  });

  // Ask: copy buttons really copy over plain HTTP and say when copying failed.
  it("copies a new agent's key over plain HTTP, and says when it cannot", async () => {
    mock({ "POST /api/ui/agents": created("purser") });
    const user = userEvent.setup();
    const browser = plainHttp();
    render(<Agents me={owner} />);
    await add(user, "purser");
    const copy = button("Copy key");
    await user.click(copy);
    expect(browser.copied).toEqual(["pty_SECRET"]);
    expect(copy).toHaveTextContent("Copied");
    browser.refuses = true;
    await user.click(copy);
    expect(copy).not.toHaveTextContent("Copied");
    expect(screen.getByText(/Copying did not work/)).toBeInTheDocument();
  });

  // Ask: a button no longer reads Copied after its value changes.
  it("drops Copied once the key is replaced again", async () => {
    let n = 0;
    const user = userEvent.setup();
    const browser = plainHttp();
    const answers: Record<string, unknown> = { "GET /api/ui/agents": [connected] };
    mock(answers);
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    answers["GET /api/ui/agents"] = [{ ...connected, last_seen_seconds: null }];
    const answer = fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) =>
      url === "/api/ui/agents/bosun/token?id=agt_bosun" ? new Response(JSON.stringify({ ...connected, last_seen_seconds: null, token: `pty_${++n}`, webhook_secret: "whsec_S" }), { status: 201 }) : answer(url, init)));
    const rotate = async () => {
      await user.click(button("New key"));
      await user.click(button("Make new key"));
    };
    await rotate();
    await user.click(await screen.findByRole("button", { name: "Copy key" }));
    expect(browser.copied).toEqual(["pty_1"]);
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    await rotate();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Copied" })).not.toBeInTheDocument());
  });

  // Accepted plan: a first call during setup never takes the steps away; the screen says it connected.
  it("keeps the steps open and turns green when the agent first calls during setup", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answers: Record<string, unknown> = {};
    mock(answers);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    await user.click(button("Another app"));
    answers["GET /api/ui/agents"] = [connected];
    await act(() => vi.advanceTimersByTimeAsync(4000));
    expect(screen.getByRole("heading", { name: "bosun is connected" })).toBeInTheDocument();
    expect(screen.getByLabelText("setup request")).toBeInTheDocument();
    await user.click(button("Done"));
    expect(picks()).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Connection" })).toHaveAttribute("aria-selected", "true");
  });

  // Accepted plan: a blocked agent is offered a new key or deletion, and has no access left to remove.
  it("offers a blocked agent a new key or deletion", async () => {
    const user = userEvent.setup();
    await open(user, { ...connected, revoked: true });
    expect(button("Let bosun back in with a new key")).toBeInTheDocument();
    expect(button("Delete bosun")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Block/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Security code (signing secret)")).not.toBeInTheDocument();
  });

  // Accepted plan: people who are not the owner get no secret and no way to change anything.
  it.each([["set up", connected], ["blocked", { ...connected, revoked: true }]])("offers no secret or change to a non-owner (%s)", async (_, agent) => {
    const user = userEvent.setup();
    const calls = await open(user, agent, { ...owner, is_owner: false });
    for (const show of screen.queryAllByRole("button", { name: "Show technical details" })) await user.click(show);
    expect(screen.queryByRole("button", { name: /^(Show (access|security)|Change|Save|Send|New key|Block|Delete|Let)/ })).not.toBeInTheDocument();
    expect(writes(calls)).toEqual([]);
    expect(readsSecret(calls)).toBe(false);
  });

  // Accepted plan: templates only until first contact, also when the list was drawn before it.
  it("opens Connection for an agent that called after the list was drawn", async () => {
    const answers: Record<string, unknown> = { "GET /api/ui/agents": [bosun] };
    mock(answers);
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await screen.findByText("bosun");
    answers["GET /api/ui/agents"] = [connected];
    await user.click(screen.getByText("bosun"));
    expect(await screen.findByRole("tab", { name: "Connection" })).toBeInTheDocument();
    expect(picks()).not.toBeInTheDocument();
  });

  // Review finding: a rejected Parley address, which may hold a password, is never put in text to copy.
  it.each([["finishing setup", bosun], ["on Connection", connected]])("offers no address text to copy while the Parley address is invalid (%s)", async (_, agent) => {
    const user = userEvent.setup();
    await open(user, agent);
    await user.click(agent.set_up ? button("Show technical details") : button("Another app"));
    const field = screen.getByLabelText("Parley address, as bosun reaches it");
    await user.clear(field);
    await user.type(field, "https://me:secret@parley.example");
    for (const label of ["setup request", "MCP address", "local command config", "HTTP API calls"]) expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("me:secret");
  });

  // Request: secrets show only on Show; that press was for the key on screen, not its replacement.
  it("keeps a replacement key hidden after the previous one was shown", async () => {
    const answers: Record<string, unknown> = { "POST /api/ui/agents/bosun/token": { ...connected, last_seen_seconds: null, token: "pty_FIRST", webhook_secret: "whsec_S" } };
    const user = userEvent.setup();
    await open(user, connected, owner, answers);
    mock({ "GET /api/ui/agents": [{ ...connected, last_seen_seconds: null }], ...answers });
    const rotate = async () => {
      await user.click(button("New key"));
      await user.click(button("Make new key"));
    };
    await rotate();
    await user.click(await screen.findByRole("button", { name: "Show access key" }));
    expect(box("New key").getByLabelText("Access key")).toHaveTextContent("pty_FIRST");
    mock({ "POST /api/ui/agents/bosun/token": { ...connected, last_seen_seconds: null, token: "pty_SECOND", webhook_secret: "whsec_S" } });
    await rotate();
    await waitFor(() => expect(box("New key").getByLabelText("Access key")).toHaveTextContent("••••••••"));
    expect(document.body).not.toHaveTextContent("pty_SECOND");
  });

  // Accepted plan: Connection shows the newer of a test and a real message notice.
  it("lets whichever is newer decide: the test just sent or a message notice", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const failed = (id: number) => ({ ...connected, last_delivery: { id, ok: false, error: "HTTP 500", seconds_ago: 5 } });
    const answers: Record<string, unknown> = { "GET /api/ui/agents": [failed(7)], "POST /api/ui/agents/bosun/test": { ok: true, status: 200, error: null, hint: null, url: bosun.webhook_url, after: 7 } };
    mock(answers);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    await user.click(box("New messages").getByRole("button", { name: "Change" }));
    await user.click(button("Send a test notice"));
    expect(await screen.findByText("Working")).toBeInTheDocument();
    answers["GET /api/ui/agents"] = [failed(9)];
    await act(() => vi.advanceTimersByTimeAsync(4100));
    expect(screen.getByText("Cannot reach bosun")).toBeInTheDocument();
    expect(screen.queryByText("The test notice arrived.")).not.toBeInTheDocument();
  });

  // Review finding: after a key change and a reload, nothing shows that the agent has the new key.
  it("does not call an agent Working when Parley has not heard from it since its key", async () => {
    await open(userEvent.setup(), { ...connected, last_seen_seconds: null });
    expect(screen.getByText("Not heard from lately")).toBeInTheDocument();
    expect(screen.queryByText("Working")).not.toBeInTheDocument();
  });

  // Review finding: Block, the reversible stop, stays for an agent that never called.
  it("offers Block on returning to finish setup, and not while adding", async () => {
    const user = userEvent.setup();
    const calls = await open(user, bosun);
    await user.click(button("Block bosun"));
    await user.click(within(screen.getByRole("alertdialog", { name: "Block bosun?" })).getByRole("button", { name: "Block bosun" }));
    await waitFor(() => expect(writes(calls).map((c) => c.url)).toEqual(["/api/ui/agents/bosun/revoke?id=agt_bosun"]));
    await user.click(button("Back"));
    mock({ "POST /api/ui/agents": created("purser") });
    await add(user, "purser");
    expect(await screen.findByRole("heading", { name: "Set up purser" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Block purser" })).not.toBeInTheDocument();
  });

  // Accepted plan: the failure has a button to change the address; it reaches the field and saves nothing.
  it("takes Change the address to the field, also after Only when you ask was picked", async () => {
    const user = userEvent.setup();
    const calls = await open(user, { ...connected, last_delivery: { id: 7, ok: false, error: "HTTP 500", seconds_ago: 5 } });
    const field = () => screen.getByLabelText("Address where Parley can reach bosun");
    await user.click(button("Change the address"));
    await waitFor(() => expect(field()).toHaveFocus());
    await user.click(button(/^Only when you ask/));
    await user.click(button("Change the address"));
    await waitFor(() => expect(field()).toHaveFocus());
    expect(writes(calls)).toEqual([]);
  });

  // Request: everyday words; the label has to fit a phone row whole.
  it("says in the list how each set-up agent hears of messages", async () => {
    mock({ "GET /api/ui/agents": [connected] });
    render(<Agents me={owner} />);
    expect(await screen.findByText("Notifies right away")).toBeInTheDocument();
  });

  // Accepted plan: templates only until first contact, so a screen is never chosen from an old list.
  it("does not open an agent when Parley cannot be asked how it is now", async () => {
    const answers: Record<string, unknown> = {};
    mock(answers);
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await screen.findByText("bosun");
    answers["GET /api/ui/agents"] = new Response("{}", { status: 502 });
    await user.click(screen.getByText("bosun"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Try again.");
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });

  // Accepted plan: the steps stay only while setup is open; a first call seen there counts after leaving it.
  it("remembers a first call seen during setup when the list cannot be read on leaving", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answers: Record<string, unknown> = {};
    mock(answers);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    const answer = fetch;
    let reads = 0;
    // the screen's own read sees the call; every read of the list after it fails
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) =>
      url === "/api/ui/agents" ? new Response(JSON.stringify([connected]), { status: reads++ ? 502 : 200 }) : answer(url, init)));
    await act(() => vi.advanceTimersByTimeAsync(4100));
    expect(screen.getByRole("tab", { name: "Finish setting up" })).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Approvals" }));
    await user.click(screen.getByRole("tab", { name: "Connection" }));
    expect(picks()).not.toBeInTheDocument();
  });

  // Accepted plan: a new key waits until the agent uses it; an answer asked for earlier says nothing about it.
  it("keeps the new key on screen when a reading from before it arrives late", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mock({ "GET /api/ui/agents": [connected] });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    const renewed = { ...connected, last_seen_seconds: null };
    let late: (r: Response) => void = () => {};
    let held = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/token")) return new Response(JSON.stringify({ ...renewed, token: "pty_NEW", webhook_secret: "whsec_S" }), { status: 201 });
      if (held) return new Response(JSON.stringify([renewed]), { status: 200 });
      held = true;
      return new Promise<Response>((resolve) => { late = resolve; });
    }));
    await act(() => vi.advanceTimersByTimeAsync(4100));
    await user.click(button("New key"));
    await user.click(button("Make new key"));
    await act(async () => { late(new Response(JSON.stringify([connected]), { status: 200 })); });
    expect(screen.getByRole("region", { name: "New key" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "New key in use" })).not.toBeInTheDocument();
  });

  // Accepted plan: Connection shows what Parley holds, also after another tab changed it.
  it("follows an address saved elsewhere, drops the old test and keeps an edited draft", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answers: Record<string, unknown> = { "GET /api/ui/agents": [connected], "POST /api/ui/agents/bosun/test": { ok: true, status: 200, error: null, hint: null, url: bosun.webhook_url, after: 0 } };
    mock(answers);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    await user.click(box("New messages").getByRole("button", { name: "Change" }));
    await user.click(button("Send a test notice"));
    expect(await screen.findByText("The test notice arrived.")).toBeInTheDocument();
    const field = () => screen.getByLabelText("Address where Parley can reach bosun");
    const elsewhere = async (webhook_url: string | null) => {
      answers["GET /api/ui/agents"] = [{ ...connected, webhook_url }];
      await act(() => vi.advanceTimersByTimeAsync(4100));
    };
    await elsewhere("http://other.lan/hook");
    expect(field()).toHaveValue("http://other.lan/hook");
    expect(screen.queryByText("The test notice arrived.")).not.toBeInTheDocument();
    await user.type(field(), "-draft");
    await elsewhere(null);
    expect(screen.getByText("bosun looks only when you ask.")).toBeInTheDocument();
    expect(field()).toBeInTheDocument();
    expect(field()).toHaveValue("http://other.lan/hook-draft");
  });

  // Accepted plan: templates only until first contact, also when it came while Approvals was open.
  it("opens Connection when the first call came while Approvals was open", async () => {
    const answers: Record<string, unknown> = {};
    mock(answers);
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    await user.click(screen.getByRole("tab", { name: "Approvals" }));
    answers["GET /api/ui/agents"] = [connected];
    await user.click(screen.getByRole("tab", { name: "Finish setting up" }));
    expect(await screen.findByRole("tab", { name: "Connection" })).toBeInTheDocument();
    expect(picks()).not.toBeInTheDocument();
  });

  // Accepted plan: a new key waits until the agent uses it, whichever reading arrives late.
  it("keeps the new key on screen when the list asked for before it arrives late", async () => {
    mock({ "GET /api/ui/agents": [connected] });
    const user = userEvent.setup();
    render(<Agents me={owner} />);
    await user.click(await screen.findByText("bosun"));
    const renewed = { ...connected, last_seen_seconds: null };
    let late: (r: Response) => void = () => {};
    let held = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/token")) return new Response(JSON.stringify({ ...renewed, token: "pty_NEW", webhook_secret: "whsec_S" }), { status: 201 });
      if (init?.method === "PUT") return new Response(JSON.stringify(connected), { status: 201 });
      if (held) return new Response(JSON.stringify([renewed]), { status: 200 });
      held = true;
      return new Promise<Response>((resolve) => { late = resolve; });
    }));
    await user.click(box("New messages").getByRole("button", { name: "Change" }));
    await user.click(button("Save"));
    await user.click(button("New key"));
    await user.click(button("Make new key"));
    await act(async () => { late(new Response(JSON.stringify([connected]), { status: 200 })); });
    expect(screen.getByRole("region", { name: "New key" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "New key in use" })).not.toBeInTheDocument();
  });
});
