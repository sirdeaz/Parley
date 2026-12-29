// Ask: someone already signed in never sees the sign-in screen on opening or reloading Parley;
// nothing sign-in related shows until the server has answered whether the session is valid.
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

let answerSession: (status: number, body: unknown) => Promise<void>;

beforeEach(() => {
  let answer!: (r: Response) => void;
  const session = new Promise<Response>((resolve) => { answer = resolve; });
  answerSession = (status, body) => act(async () => answer(new Response(JSON.stringify(body), { status })));
  const answers: Record<string, unknown> = {
    "/api/ui/auth/state": { setup_required: false, insecure_http: true },
    "/api/ui/approvals": [],
    "/api/ui/approvals/decided": [],
  };
  vi.stubGlobal("fetch", vi.fn((url: string) =>
    url === "/api/ui/auth/me" ? session : Promise.resolve(new Response(JSON.stringify(answers[url] ?? {})))));
});
afterEach(() => vi.unstubAllGlobals());

// Lets the server state arrive and the page draw, with the session answer still out.
const open = async () => {
  const view = render(<App />);
  await act(() => new Promise((r) => setTimeout(r)));
  expect(vi.mocked(fetch).mock.calls.map((c) => c[0])).toContain("/api/ui/auth/me");
  return view;
};

describe("opening Parley", () => {
  it("shows nothing while a signed-in session is checked, then the app", async () => {
    const { container } = await open();
    expect(container).toHaveTextContent(/^$/);
    expect(container.querySelector("input")).toBeNull();
    await answerSession(200, { id: "usr_1", email: "sam@example.com", is_owner: true });
    expect(await screen.findAllByRole("button", { name: "Agents" })).not.toHaveLength(0);
    expect(screen.queryByRole("heading", { name: "Sign in" })).not.toBeInTheDocument();
  });

  it("shows the sign-in screen once the server says there is no session", async () => {
    const { container } = await open();
    expect(container).toHaveTextContent(/^$/);
    await answerSession(401, { detail: "Not signed in" });
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument();
  });
});
