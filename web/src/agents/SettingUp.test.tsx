// Standing ask: setting something up does not have people copy long texts; the full waiting rule sits behind a fold.
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../api";
import { SettingUp } from "./SettingUp";
import { httpWaitRule, waitRule } from "./templates";

beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response("[]"))));
afterEach(() => vi.unstubAllGlobals());

const bosun: Agent = { id: "agt_bosun", name: "bosun", webhook_url: null, revoked: false, approval_mode: "strict", approval_rules: {}, set_up: false, last_seen_seconds: null, last_delivery: null };
const nothing = () => {};
const show = (app: string) => render(<SettingUp agent={bosun} creds={null} owner initial={app} creating header={() => null}
  onHeard={nothing} onToken={nothing} onChanged={nothing} onDone={nothing} onLeave={nothing} onDeleted={nothing} />);
const shortLine = "When you ask another agent something, wait for the answer in this chat before ending your turn.";
const openByHand = () => userEvent.click(screen.getByText("Set it up myself instead"));

describe("the waiting rule in setup", () => {
  it("asks for one short line in Another app, with the exact rules folded away", async () => {
    show("manual");
    await openByHand();
    expect(screen.getByText(shortLine)).toBeVisible();
    expect(screen.getByText(waitRule)).not.toBeVisible();
    expect(screen.getByLabelText("OpenAI Dots instruction")).not.toBeVisible();
    await userEvent.click(screen.getByText("Exact waiting rule (optional)"));
    expect(screen.getByText(waitRule)).toBeVisible();
    expect(screen.getByText(httpWaitRule(window.location.origin))).toBeVisible();
    await userEvent.click(screen.getByText("Ready-made examples"));
    expect(screen.getByLabelText("OpenAI Dots instruction")).toBeVisible();
  });

  it("asks a guided setup to add nothing", async () => {
    show("hermes");
    await openByHand();
    expect(screen.getByText("The prompts in this guide already tell the agent to wait for answers. There is nothing to add.")).toBeVisible();
    expect(screen.queryByText(shortLine)).not.toBeInTheDocument();
    expect(screen.getByText(waitRule)).not.toBeVisible();
  });
});

// Request (PARL-30's choice): a new Hermes connection gets one short message, keeps message approval and is told in
// plain words what an approved message can do; nobody types a key name or runs code.
describe("the Hermes guide", () => {
  const creds = { token: "pty_SECRET", webhook_secret: "whsec_SIGN" };
  const hermes = (agent: Partial<Agent>) => render(<SettingUp agent={{ ...bosun, ...agent }} creds={creds} owner initial="hermes" creating
    header={() => null} onHeard={nothing} onToken={nothing} onChanged={nothing} onDone={nothing} onLeave={nothing} onDeleted={nothing} />);
  const caution = () => screen.getByRole("note", { name: "What an approved message can do" });

  it("copies one message, hands over both keys under their names and keeps the detail folded", async () => {
    const user = userEvent.setup();
    hermes({});
    expect(screen.getAllByRole("button", { name: "Copy message" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Copy name PARLEY_TOKEN" }));
    expect(await navigator.clipboard.readText()).toBe("PARLEY_TOKEN");
    await user.click(screen.getByRole("button", { name: "Copy code" }));
    expect(await navigator.clipboard.readText()).toBe("whsec_SIGN");
    expect(screen.getByRole("button", { name: "Copy name PARLEY_WEBHOOK_SECRET" })).toBeVisible();
    expect(screen.getByText("Read the setup file")).not.toBeVisible();
    expect(screen.getByLabelText("Hermes setup commands")).not.toBeVisible();
    expect(document.body).not.toHaveTextContent(/pty_SECRET|whsec_SIGN/);
  });

  it("says what a message can do and that each one waits for approval", () => {
    hermes({});
    expect(caution()).toHaveTextContent("run commands, change files and memory, browse");
    expect(caution()).toHaveTextContent("Parley holds every message to bosun until you approve it.");
  });

  it.each([
    ["Auto", { approval_mode: "auto" as const }],
    ["a type that passes unasked", { approval_rules: { "status.*": "auto" as const } }],
  ])("warns when approval is not on for every message: %s", (_name, agent) => {
    hermes(agent);
    expect(caution()).toHaveTextContent("Some messages now reach bosun without your approval.");
  });

  // Hermes's first call comes from its setup, before the person has given Parley its address.
  it("does not call setup finished while the address is missing", () => {
    hermes({ set_up: true });
    expect(screen.getByRole("region", { name: "Connected" })).toHaveTextContent("Still to do: save its address in step 2.");
  });
});
