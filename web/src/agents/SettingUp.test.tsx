// Standing ask: setting something up does not have people copy long texts; the full waiting rule sits behind a fold.
import { render, screen, within, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../api";
import { SettingUp } from "./SettingUp";
import { httpWaitRule, waitRule } from "./templates";

beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response("[]"))));
afterEach(() => vi.unstubAllGlobals());

const bosun: Agent = { id: "agt_bosun", name: "bosun", webhook_url: null, revoked: false, approval_mode: "strict", approval_rules: {}, set_up: false, last_seen_seconds: null, last_delivery: null };
const nothing = () => {};
const creds = { token: "pty_SECRET", webhook_secret: "whsec_SIGN" };
const show = (agent: Partial<Agent> = {}) => render(<SettingUp agent={{ ...bosun, ...agent }} creds={creds} owner creating header={() => null}
  onHeard={nothing} onToken={nothing} onChanged={nothing} onDone={nothing} onLeave={nothing} onDeleted={nothing} />);
const pick = (app = "Another app") => userEvent.click(screen.getByRole("button", { name: app }));
// the test page is served from a private address, as a home server is
const onMyNetwork = async () => {
  await pick();
  await userEvent.click(screen.getByRole("button", { name: "On my computer or network" }));
};
const parleyAddress = async (address: string) => {
  const field = screen.getByLabelText("Parley address, as bosun reaches it");
  await userEvent.clear(field);
  await userEvent.type(field, address);
};
const shortLine = "When you ask another agent something, wait for the answer in this chat before ending your turn.";
const openByHand = () => userEvent.click(screen.getByText("Set it up myself instead"));

describe("the waiting rule in setup", () => {
  it("asks for one short line, with the exact rules folded away", async () => {
    show();
    await onMyNetwork();
    await openByHand();
    expect(screen.getByText(shortLine)).toBeVisible();
    expect(screen.getByText(waitRule)).not.toBeVisible();
    await userEvent.click(screen.getByText("Exact waiting rule (optional)"));
    expect(screen.getByText(waitRule)).toBeVisible();
    expect(screen.getByText(httpWaitRule(window.location.origin))).toBeVisible();
  });
});

// Request (PARL-52): a first-time user picks the app and gets one thing to copy.
describe("an app's template", () => {
  it("shows that app's one message, without asking where an app that runs on your computer is", async () => {
    show();
    await pick("Hermes");
    expect(screen.queryByRole("group", { name: "Where does bosun run?" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Hermes setup message")).toBeVisible();
    expect(screen.getByLabelText("Hermes setup message")).toHaveTextContent(`python3 hermes-setup.py ${window.location.origin}`);
    expect(screen.queryByLabelText("setup request")).not.toBeInTheDocument();
    await pick("Infinitary");
    expect(screen.getByLabelText("setup request")).toBeVisible();
    expect(screen.getByLabelText("Infinitary setup prompt")).not.toBeVisible();
    expect(screen.queryByLabelText("Hermes setup message")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/pty_SECRET|whsec_SIGN/);
  });

  // PARL-31 ships the two key names Hermes's setup file reads; the security code is handed over only on a press.
  it("hands over Hermes's two keys under their names", async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: "Hermes" }));
    await user.click(screen.getByRole("button", { name: "Copy name PARLEY_TOKEN" }));
    expect(await navigator.clipboard.readText()).toBe("PARLEY_TOKEN");
    await user.click(screen.getByRole("button", { name: "Copy name PARLEY_WEBHOOK_SECRET" }));
    expect(await navigator.clipboard.readText()).toBe("PARLEY_WEBHOOK_SECRET");
    const code = screen.getByLabelText("Security code for Hermes").closest("div")!.parentElement!;
    await user.click(within(code).getByRole("button", { name: "Copy code" }));
    expect(await navigator.clipboard.readText()).toBe("whsec_SIGN");
    expect(screen.queryByLabelText("Access key")).not.toBeInTheDocument();
  });

  // ChatGPT cannot present a custom key, so no step may ask for it there (OpenAI's plugin sign-in documentation).
  it("says a Dot cannot be set up in a minute, even at a public address", async () => {
    show();
    await pick("OpenAI Dots");
    await parleyAddress("https://parley.example");
    expect(screen.getByText(/ChatGPT cannot take Parley's access key/)).toBeVisible();
    expect(screen.queryByLabelText("setup request")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("as the bearer credential");
  });
});

// Request (PARL-57, taken over): with a private or plain-HTTP Parley address, an agent in a cloud is offered no request
// with it, and is told it cannot reach it and what to do next.
describe("an address an online agent cannot reach", () => {
  const online = () => userEvent.click(screen.getByRole("button", { name: "In an online service, such as an OpenAI Dot" }));

  // Parley shows an access key once: later there is no button, so the row says which key to use
  it("names the saved key where Parley can no longer show it", () => {
    render(<SettingUp agent={bosun} creds={null} owner creating={false} header={() => null}
      onHeard={nothing} onToken={nothing} onChanged={nothing} onDone={nothing} onLeave={nothing} onDeleted={nothing} />);
    fireEvent.click(screen.getByRole("button", { name: "Hermes" }));
    expect(screen.getByLabelText("Access key for Hermes")).toHaveTextContent("use the one you saved");
  });

  it("offers nothing naming the address until it is known where the agent runs", async () => {
    show();
    await pick();
    expect(screen.getByRole("group", { name: "Where does bosun run?" })).toBeVisible();
    expect(screen.queryByLabelText("setup request")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(window.location.host);
  });

  it("says an online agent cannot reach it and what to do next", async () => {
    show();
    await pick();
    await online();
    expect(screen.getByRole("alert")).toHaveTextContent("bosun cannot reach Parley at this address.");
    expect(screen.getByRole("alert")).toHaveTextContent("a public address that starts with https");
    expect(screen.queryByLabelText("setup request")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(window.location.host);
    // a Dot's template never asks: it runs online, and PARL-51 found the tunnel reaches a private Parley
    await pick("OpenAI Dots");
    expect(screen.getByRole("alert")).toHaveTextContent("cannot reach Parley at this address");
    expect(screen.getByText(/Secure MCP Tunnel/)).toBeVisible();
    expect(document.body).not.toHaveTextContent(window.location.host);
    await pick();
    await parleyAddress("https://parley.example");
    expect(screen.queryByRole("group", { name: "Where does bosun run?" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("setup request")).toHaveTextContent("https://parley.example/mcp");
  });

  it("gives the new key even before it is known where the agent runs", async () => {
    show();
    await pick();
    expect(screen.getByRole("button", { name: "Show access key" })).toBeVisible();
  });

  it("offers the request to an agent on the same network", async () => {
    show();
    await onMyNetwork();
    expect(screen.getByLabelText("setup request")).toHaveTextContent(window.location.origin + "/mcp");
  });
});

// Request (PARL-30's choice): a person is told in plain words what an approved message can do, and message approval is
// what holds it back.
describe("what an approved message can do", () => {
  const caution = async (agent: Partial<Agent> = {}) => {
    show(agent);
    await onMyNetwork();
    return screen.getByRole("note", { name: "What an approved message can do" });
  };

  it("says what a message can do and that each one waits for approval", async () => {
    const note = await caution();
    expect(note).toHaveTextContent("running commands and changing files");
    expect(note).toHaveTextContent("Parley holds every message to bosun until you approve it.");
  });

  it.each([
    ["Auto", { approval_mode: "auto" as const }],
    ["a type that passes unasked", { approval_rules: { "status.*": "auto" as const } }],
  ])("warns when approval is not on for every message: %s", async (_name, agent) => {
    expect(await caution(agent)).toHaveTextContent("Some messages now reach bosun without your approval.");
  });

  // An agent's first call can come from its own setup, before the person has given Parley its address.
  it("says how to be told right away while no address is saved", () => {
    show({ set_up: true });
    expect(screen.getByRole("region", { name: "Connected" })).toHaveTextContent("To have Parley tell it right away, save its address in step 2.");
  });
});
