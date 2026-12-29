import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NewPassword, Setup, SignIn } from "./AuthScreens";

function mockFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const f = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status, headers }));
  vi.stubGlobal("fetch", f);
  return f;
}
afterEach(() => vi.unstubAllGlobals());

describe("SignIn", () => {
  it("sends the CSRF header and signs in", async () => {
    const f = mockFetch(200, { id: "usr_1", email: "a@b.c", is_owner: true });
    const done = vi.fn();
    render(<SignIn onSignedIn={done} goReset={() => {}} />);
    await userEvent.type(screen.getByLabelText("Email"), "a@b.c");
    await userEvent.type(screen.getByLabelText("Password"), "whatever-it-is");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(f.mock.calls[0][0]).toBe("/api/ui/auth/login");
    expect(f.mock.calls[0][1].headers["X-Parley-CSRF"]).toBe("1");
    expect(done).toHaveBeenCalledWith({ id: "usr_1", email: "a@b.c", is_owner: true });
  });

  it("shows a generic error, then the lockout and disables the button", async () => {
    mockFetch(401, { detail: "Wrong email or password" });
    render(<SignIn onSignedIn={() => {}} goReset={() => {}} />);
    await userEvent.type(screen.getByLabelText("Email"), "a@b.c");
    await userEvent.type(screen.getByLabelText("Password"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Wrong email or password.")).toBeInTheDocument();
    mockFetch(429, { detail: "Too many" }, { "Retry-After": "300" });
    await userEvent.type(screen.getByLabelText("Password"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(/paused for 5 minutes/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
  });
});

// Intent: the box starts unticked, and the device remembers the last choice it signed in with.
describe("Remember me on this device", () => {
  beforeEach(() => localStorage.clear());
  const box = () => screen.getByRole("checkbox", { name: "Remember me on this device" });

  // One-letter fields: each keystroke is slow enough on a busy machine to run a test past its time limit.
  async function signIn(tick: boolean) {
    const f = mockFetch(200, { id: "usr_1", email: "a@b.c", is_owner: true });
    await userEvent.type(screen.getByLabelText("Email"), "a");
    await userEvent.type(screen.getByLabelText("Password"), "x");
    if (tick) await userEvent.click(box());
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    return JSON.parse(f.mock.calls[0][1].body).remember;
  }
  const open = () => render(<SignIn onSignedIn={() => {}} goReset={() => {}} />);

  it("is unticked the first time, sends a tick and shows it again", async () => {
    const first = open();
    expect(box()).not.toBeChecked();
    expect(box()).toHaveAccessibleDescription("Stay signed in for 30 days. Leave this off on a shared computer.");
    expect(await signIn(true)).toBe(true);
    first.unmount();
    open();
    expect(box()).toBeChecked();
  });

  it("forgets the tick after an unticked sign-in", async () => {
    const first = open();
    await signIn(true);
    first.unmount();
    const second = open();
    expect(await signIn(true)).toBe(false); // this click unticks it
    second.unmount();
    open();
    expect(box()).not.toBeChecked();
  });

  // Intent: the box shows the choice being applied, so it cannot change while the request is out.
  it("holds the box while signing in", async () => {
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise(() => {})));
    render(<SignIn onSignedIn={() => {}} goReset={() => {}} />);
    await userEvent.type(screen.getByLabelText("Email"), "a@b.c");
    await userEvent.type(screen.getByLabelText("Password"), "x");
    expect(box()).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(box()).toBeDisabled();
  });

  it("keeps the old choice when the sign-in fails", async () => {
    mockFetch(401, { detail: "Wrong email or password" });
    const first = render(<SignIn onSignedIn={() => {}} goReset={() => {}} />);
    await userEvent.type(screen.getByLabelText("Email"), "a@b.c");
    await userEvent.type(screen.getByLabelText("Password"), "x");
    await userEvent.click(box());
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText("Wrong email or password.");
    first.unmount();
    render(<SignIn onSignedIn={() => {}} goReset={() => {}} />);
    expect(box()).not.toBeChecked();
  });
});

describe("Setup and new password", () => {
  it("checks length and match before calling the server", async () => {
    const f = mockFetch(201, {});
    render(<Setup onDone={() => {}} goSignin={() => {}} />);
    await userEvent.type(screen.getByLabelText("Setup code"), "abc");
    await userEvent.type(screen.getByLabelText("Email"), "a@b.c");
    await userEvent.type(screen.getByLabelText("Password"), "short");
    await userEvent.type(screen.getByLabelText("Repeat password"), "short");
    await userEvent.click(screen.getByRole("button", { name: "Create owner account" }));
    expect(await screen.findByText("Use at least 12 characters.")).toBeInTheDocument();
    expect(f).not.toHaveBeenCalled();
  });

  it("explains an expired link", async () => {
    mockFetch(400, { detail: "This link is invalid or has expired" });
    render(<NewPassword token="t" onDone={() => {}} />);
    await userEvent.type(screen.getByLabelText("New password"), "a long enough password");
    await userEvent.type(screen.getByLabelText("Repeat new password"), "a long enough password");
    await userEvent.click(screen.getByRole("button", { name: "Save password" }));
    expect(await screen.findByText(/invalid or has expired/)).toBeInTheDocument();
  });
});
