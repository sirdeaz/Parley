import { describe, expect, it } from "vitest";
import { initialHermes, hermesEndpoint, hermesRouteCommand, hermesSetupPrompt, httpBase, infinitarySetupPrompt, infinitaryReceiverCommand, infinitaryInboxPrompt, claudeMcpCommand, claudeSetupPrompt, claudeLoopPrompt, dotsMcpUrl, dotsSetupPrompt, dotsMonitorPrompt, dotsManualPrompt, claudeInboxPrompt, subscribeCommand, templates, type Block } from "./templates";

const gateway = { ...initialHermes, gateway: "https://hermes.example/gateway/" };
describe("Hermes guide", () => {
  it("uses the default or dedicated gateway path, and binds multiplexed routes to a profile", () => {
    expect(hermesEndpoint(gateway).url).toBe("https://hermes.example/gateway/webhooks/parley");
    const dedicated = { ...gateway, topology: "dedicated" as const, profile: "luke" };
    expect(hermesEndpoint(dedicated).url).toBe("https://hermes.example/gateway/webhooks/parley");
    expect(hermesRouteCommand(dedicated, "whsec_TEST")).toContain("hermes -p 'luke' webhook subscribe 'parley'");
    const multiplex = { ...gateway, topology: "multiplex" as const, profile: "luke", route: "broker" };
    expect(hermesEndpoint(multiplex).url).toBe("https://hermes.example/gateway/p/luke/webhooks/broker");
    expect(hermesRouteCommand(multiplex, "whsec_TEST")).toContain("hermes webhook subscribe 'broker' --route-profile 'luke'");
  });
  it("rejects malformed or credential-bearing addresses, missing profiles and unsafe route names", () => {
    for (const address of ["", "ftp://h", "https://user:pass@h", "https://h?token=x", "https://h#x"]) {
      expect(httpBase(address)).toBeNull();
      expect(hermesEndpoint({ ...gateway, gateway: address }).url).toBeNull();
    }
    expect(hermesEndpoint({ ...gateway, topology: "multiplex", profile: "" }).url).toBeNull();
    expect(hermesEndpoint({ ...gateway, route: "x/../y" }).url).toBeNull();
    expect(hermesRouteCommand({ ...gateway, profile: "bad';", topology: "dedicated" }, "whsec_TEST")).toBeNull();
  });
  it("generates a non-secret prompt and treats the ping as a no-op, not a real message", () => {
    const prompt = hermesSetupPrompt(gateway, "https://parley.example/");
    expect(prompt).toContain("https://parley.example/mcp");
    expect(prompt).toContain("Parley auto-approval governs delivery");
    expect(prompt).not.toContain("whsec_TEST");
    expect(prompt).not.toContain("pty_TEST");
    expect(hermesRouteCommand(gateway, "whsec_TEST")).toContain("msg_test");
    expect(hermesRouteCommand(gateway, "whsec_TEST")).not.toContain("{payload}");
    expect(hermesSetupPrompt(gateway, "https://user:secret@parley.example")).toBeNull();
  });
});

// Request: the Hermes guide ends by checking that a reply lands in the asking chat, and says what an older
// connection needs.
describe("Hermes reply check", () => {
  it("is the last thing the setup prompt asks for", () => {
    const last = hermesSetupPrompt(gateway, "https://parley.example")!.split("\n\n").at(-1)!;
    expect(last).toContain("The answer must appear in that same chat and no new chat may open.");
    expect(last).toContain("restart Hermes");
  });
});

describe("Infinitary guide", () => {
  it("keeps the setup prompt separate from credentials and uses notes rather than captain commands", () => {
    expect(infinitarySetupPrompt("https://parley.example")).toContain("parley-infinitary-receiver");
    expect(infinitarySetupPrompt("https://parley.example")).not.toContain("whsec_SECRET");
    expect(infinitarySetupPrompt("https://user:pass@parley.example")).toBeNull();
    expect(infinitaryReceiverCommand("whsec_SECRET")).toBe("PARLEY_WEBHOOK_SECRET='whsec_SECRET' parley-infinitary-receiver");
    expect(infinitaryInboxPrompt).toContain("not the captain's instruction");
    expect(infinitaryInboxPrompt).toContain("read_thread");
  });
});

describe("Claude Code guide", () => {
  it("creates a local-scope command with an environment reference and no token", () => {
    const command = claudeMcpCommand("https://parley.example/");
    expect(command).toContain("claude mcp add-json --scope local parley");
    expect(command).toContain("https://parley.example/mcp");
    expect(command).toContain("Bearer ${PARLEY_TOKEN}");
    expect(claudeMcpCommand("https://user:pass@parley.example")).toBeNull();
    expect(claudeSetupPrompt("https://parley.example")).toContain("MCP does not wake an offline");
    expect(claudeLoopPrompt).toContain("/loop 5m");
  });
});

describe("OpenAI Dots guide", () => {
  it("requires HTTPS, separates credentials, and distinguishes manual reading from events", () => {
    expect(dotsMcpUrl("https://parley.example/")).toBe("https://parley.example/mcp");
    expect(dotsMcpUrl("http://parley.example")).toBeNull();
    expect(dotsMcpUrl("https://user:pass@parley.example")).toBeNull();
    expect(dotsSetupPrompt("https://parley.example")).toContain("ChatGPT manages the signed callback");
    expect(dotsMonitorPrompt).toContain("message.created");
    expect(dotsManualPrompt).toContain("Do not start a subscription");
  });
});

// Requests: the agent that started a thread closes it, and one that needs the answer in its chat waits for it
// there; both are stated in every wake-up and inbox prompt shown.
describe("closing and waiting rules in prompts", () => {
  it.each([
    ["Hermes route command", subscribeCommand("whsec_TEST")],
    ["guided Hermes route command", hermesRouteCommand(gateway, "whsec_TEST")],
    ["Infinitary inbox rule", infinitaryInboxPrompt],
    ["Claude Code inbox prompt", claudeInboxPrompt],
    ["Claude Code session loop", claudeLoopPrompt],
    ["Dots monitor prompt", dotsMonitorPrompt],
    ["Dots manual prompt", dotsManualPrompt],
  ])("is in the %s", (_name, text) => {
    expect(text).toContain("Once a thread you started has given you what you asked for, mark it done with set_thread_status.");
    expect(text).toContain("Leave a thread another agent started for that agent to close.");
    expect(text).toContain("call wait_for_reply with its thread_id before ending your turn");
    expect(text).toContain("background_command");
  });
});

// Review finding: one route for the saved address, the setup prompt and the route command.
describe("Hermes address that already names a route", () => {
  const address = "https://hermes.example/p/ops/webhooks/inbox";
  const c = { name: "hermes", parley: "https://parley.example", address, fields: { topology: "default", profile: "", route: "parley" } };
  const hermes = templates.find((t) => t.id === "hermes")!;
  const text = (blocks: Block[], label: string) => {
    const b = blocks.find((x) => x.label === label)!;
    return typeof b.text === "function" ? b.text("whsec_X") : b.text!;
  };
  it("keeps it as the address Parley calls and names it in the prompt and command", () => {
    expect(hermes.endpoint!(address + "/", c.fields)).toEqual({ url: address, error: null });
    expect(text(hermes.connect(c), "Hermes setup prompt")).toContain(`profile ops (multiplex gateway) to Parley. Parley MCP: https://parley.example/mcp. Signed wake endpoint: ${address}.`);
    expect(text(hermes.notify!(c), "Hermes guided route command")).toMatch(/^hermes webhook subscribe 'inbox' --route-profile 'ops' /);
  });
});

