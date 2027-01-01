import { describe, expect, it } from "vitest";
import { initialHermes, hermesEndpoint, hermesSetupMessage, httpBase, infinitarySetupPrompt, infinitaryReceiverCommand, infinitaryInboxPrompt, claudeMcpCommand, claudeSetupPrompt, claudeLoopPrompt, dotsMcpUrl, dotsSetupPrompt, dotsMonitorPrompt, dotsManualPrompt, claudeInboxPrompt, templates } from "./templates";
import jobScript from "../../public/setup/hermes-parley-inbox.py?raw";
import setupScript from "../../public/setup/hermes-setup.py?raw";
import infinitaryDocs from "../../../docs/connect-agents.md?raw";

const gateway = { ...initialHermes, gateway: "https://hermes.example/gateway/" };
describe("Hermes guide", () => {
  it("uses the gateway's own path, and the profile's path on a shared gateway", () => {
    expect(hermesEndpoint(gateway).url).toBe("https://hermes.example/gateway/webhooks/parley");
    const multiplex = { ...gateway, topology: "multiplex" as const, profile: "luke", route: "broker" };
    expect(hermesEndpoint(multiplex).url).toBe("https://hermes.example/gateway/p/luke/webhooks/broker");
    expect(hermesSetupMessage(multiplex, "https://parley.example")).toContain(
      "python3 hermes-setup.py https://parley.example --route broker --shared-gateway luke\n");
  });
  it("rejects malformed or credential-bearing addresses, missing profiles and unsafe route names", () => {
    for (const address of ["", "ftp://h", "https://user:pass@h", "https://h?token=x", "https://h#x"]) {
      expect(httpBase(address)).toBeNull();
      expect(hermesEndpoint({ ...gateway, gateway: address }).url).toBeNull();
    }
    expect(hermesEndpoint({ ...gateway, topology: "multiplex", profile: "" }).url).toBeNull();
    expect(hermesEndpoint({ ...gateway, route: "x/../y" }).url).toBeNull();
    expect(hermesSetupMessage({ ...gateway, profile: "bad';", topology: "multiplex" }, "https://parley.example")).toBeNull();
  });
});

// Request: the person gets one short message for Hermes; the agent can check it got the right file; served files
// hold no secret.
describe("Hermes setup message", () => {
  const sha256 = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
  it("names the setup file Parley serves, its hash, and the command to run it", async () => {
    const message = hermesSetupMessage(gateway, "https://parley.example/")!;
    expect(message).toContain("Download https://parley.example/setup/hermes-setup.py\n");
    expect(message).toContain(`SHA-256 is ${await sha256(setupScript)}\n`);
    expect(message).toContain("python3 hermes-setup.py https://parley.example\n");
    expect(message.length).toBeLessThan(500);
    expect(hermesSetupMessage(gateway, "https://user:secret@parley.example")).toBeNull();
  });
  it("serves files that hold no access key or security code", () => {
    for (const file of [setupScript, jobScript]) expect(file).not.toMatch(/(pty_|whsec_)[A-Za-z0-9_-]{8}/);
  });
});

// Request: the Hermes guide ends by checking that a reply lands in the asking chat, and says what an older
// connection needs.
describe("Hermes reply check", () => {
  it("is the last thing the guide asks for", () => {
    const last = templates.find((t) => t.id === "hermes")!.last!;
    expect(last.note).toContain("The answer must appear in that chat, and no new chat may open.");
    expect(last.note).toContain("restarted");
  });
});

describe("Infinitary guide", () => {
  it("keeps the setup prompt separate from credentials and uses notes rather than captain commands", () => {
    expect(infinitarySetupPrompt("https://parley.example")).not.toContain("whsec_SECRET");
    expect(infinitarySetupPrompt("https://user:pass@parley.example")).toBeNull();
    // Request: the documented command is the one the screen hands over; the server's tests run the documented one
    expect(infinitaryDocs.replace(/<security code>(?= \\\nPARLEY_WAKE_WAIT)/, "'whsec_SECRET'")).toContain(infinitaryReceiverCommand("whsec_SECRET"));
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
    // the Python source splits the text over lines
    ["Hermes job's wake-up", jobScript.replace(/"\s*\n\s*"/g, "")],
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
  it("keeps it as the address Parley calls and names its route and profile in the message", () => {
    expect(hermes.endpoint!(address + "/", c.fields)).toEqual({ url: address, error: null });
    expect(hermes.request!(c).text).toContain("python3 hermes-setup.py https://parley.example --route inbox --shared-gateway ops\n");
  });
});
