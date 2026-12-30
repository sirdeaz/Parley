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
