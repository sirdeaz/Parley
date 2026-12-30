// Standing ask: setting something up does not have people copy long texts; the full waiting rule sits behind a fold.
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Setup } from "./Setup";
import { httpWaitRule, waitRule } from "./templates";

beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response("[]"))));
afterEach(() => vi.unstubAllGlobals());

const bosun = { name: "bosun", webhook_url: null, revoked: false, approval_mode: "strict" as const, approval_rules: {} };
const show = () => render(<Setup agent={bosun} creds={null} owner isNew />);
const fold = () => screen.getByText("Exact waiting rule (optional)");

describe("the waiting rule in setup", () => {
  it("asks for one short line in Custom / manual, with the exact rule folded away", async () => {
    show();
    expect(screen.getByText("When you ask another agent something, wait for the answer in this chat before ending your turn.")).toBeVisible();
    expect(screen.getByText(waitRule)).not.toBeVisible();
    await userEvent.click(fold());
    expect(screen.getByText(waitRule)).toBeVisible();
    await userEvent.click(screen.getByText("Plain HTTP API"));
    expect(screen.getByText(httpWaitRule(window.location.origin))).toBeInTheDocument();
  });

  it("asks a guided setup to add nothing", async () => {
    show();
    await userEvent.click(screen.getByText("Hermes"));
    await userEvent.click(screen.getByRole("button", { name: "Advanced / manual setup" }));
    expect(screen.queryByText(/^When you ask another agent something/)).not.toBeInTheDocument();
    expect(screen.getByText(waitRule)).not.toBeVisible();
  });
});
