import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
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
