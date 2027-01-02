import { describe, expect, it } from "vitest";
import { examples, publicHttps, hermesSetupMessage, httpBase, infinitarySetupMessage, infinitaryReceiverCommand, infinitaryWakeCommand, infinitaryInboxPrompt, claudeMcpCommand, claudeSetupPrompt, claudeLoopPrompt, dotsMonitorPrompt, dotsManualPrompt, claudeInboxPrompt } from "./templates";
import jobScript from "../../public/setup/hermes-parley-inbox.py?raw";
import setupScript from "../../public/setup/hermes-setup.py?raw";
import infinitaryFile from "../../public/setup/infinitary.md?raw";
import infinitaryDocs from "../../../docs/connect-agents.md?raw";

const hermes = (address = "") => {
  const app = examples.find((x) => x.name === "Hermes")!;
  const c = { name: "luke", parley: "https://parley.example", address };
  return [...app.start(c), ...app.blocks(c)];
};
const labelled = (blocks: ReturnType<typeof hermes>, label: string): string =>
  blocks.flatMap((b) => [b, ...(b.more?.blocks ?? [])]).find((b) => b.label === label)!.text as string;

describe("addresses put into instructions", () => {
  it("rejects malformed or credential-bearing Parley addresses, and unsafe route or profile names", () => {
    for (const address of ["", "ftp://h", "https://user:pass@h", "https://h?token=x", "https://h#x"]) {
      expect(httpBase(address)).toBeNull();
      expect(hermesSetupMessage(address)).toBeNull();
    }
    expect(hermesSetupMessage("https://parley.example", { route: "x/../y", profile: "" })).toBeNull();
    expect(hermesSetupMessage("https://parley.example", { route: "parley", profile: "bad';" })).toBeNull();
  });
});

// Request (PARL-57, taken over): a private or plain-HTTP Parley address must not reach an agent in a cloud.
describe("whether an online service can reach an address", () => {
  it.each(["https://parley.example", "https://93.184.216.34", "https://172.32.0.1", "https://100.128.0.1", "https://[2606:4700::1]"])(
    "takes %s", (address) => expect(publicHttps(address)).toBe(true));
  it.each(["http://parley.example", "https://localhost:8000", "https://parley", "https://nas.local", "https://box.home.arpa",
    "https://127.0.0.1", "https://10.1.2.3", "https://172.16.0.1", "https://192.168.1.4", "https://100.95.90.56", "https://169.254.1.1",
    "https://[::1]", "https://[fd00::1]", "https://[fe80::1]", "https://[::ffff:192.168.1.4]"])(
    "refuses %s", (address) => expect(publicHttps(address)).toBe(false));
});

// Request: the person gets one short message for Hermes; the agent can check it got the right file; served files
// hold no secret.
describe("Hermes setup message", () => {
  const sha256 = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
  it("names the setup file Parley serves, its hash, and the command to run it", async () => {
    const message = hermesSetupMessage("https://parley.example/")!;
    expect(message).toContain("Download https://parley.example/setup/hermes-setup.py\n");
    expect(message).toContain(`SHA-256 is ${await sha256(setupScript)}\n`);
    expect(message).toContain("python3 hermes-setup.py https://parley.example\n");
    expect(message.length).toBeLessThan(500);
    expect(hermesSetupMessage("https://user:secret@parley.example")).toBeNull();
  });
  it("serves files that hold no access key or security code", () => {
    for (const file of [setupScript, jobScript]) expect(file).not.toMatch(/(pty_|whsec_)[A-Za-z0-9_-]{8}/);
  });
});

// Request: the Hermes example checks that a reply lands in the asking chat, and says what an older connection needs.
describe("Hermes reply check", () => {
  it("is given with what should happen", () => {
    expect(labelled(hermes(), "Hermes reply check")).toContain("wait for its answer here");
    const notes = hermes().map((b) => b.note).join(" ");
    expect(notes).toContain("The answer must appear in that chat, and no new chat may open.");
    expect(notes).toContain("restarted");
  });
});

describe("Infinitary example", () => {
  it("names the file Parley serves, which holds the screen's command and rule and no secret", () => {
    const message = infinitarySetupMessage("https://parley.example/")!;
    expect(message).toContain("Download https://parley.example/setup/infinitary.md\n");
    expect(message).toMatch(/SHA-256 is [0-9a-f]{64}\n/);
    expect(message.length).toBeLessThan(400);
    expect(infinitarySetupMessage("https://user:pass@parley.example")).toBeNull();
    expect(infinitaryFile).toContain(infinitaryWakeCommand);
    expect(infinitaryFile).toContain(infinitaryInboxPrompt);
    expect(infinitaryFile).not.toMatch(/(pty_|whsec_)[A-Za-z0-9_-]{8}/);
    // Request: the documented command is the one the screen hands over; the server's tests run the documented one
    expect(infinitaryDocs.replace(/<security code>(?= \\\nPARLEY_WAKE_WAIT)/, "'whsec_SECRET'")).toContain(infinitaryReceiverCommand("whsec_SECRET"));
    expect(infinitaryInboxPrompt).toContain("not the captain's instruction");
    expect(infinitaryInboxPrompt).toContain("read_thread");
  });
});

describe("Claude Code example", () => {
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

describe("OpenAI Dots example", () => {
  it("distinguishes manual reading from events", () => {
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

// Review finding: one route for the saved address, the setup message and the command run by hand.
describe("Hermes address that already names a route", () => {
  it("names its route and profile in the message and the command", () => {
    const blocks = hermes("https://hermes.example/p/ops/webhooks/inbox");
    const run = "python3 hermes-setup.py https://parley.example --route inbox --shared-gateway ops";
    expect(labelled(blocks, "Hermes setup message")).toContain(run + "\n");
    expect(labelled(blocks, "Hermes setup commands")).toContain(run);
  });
});
