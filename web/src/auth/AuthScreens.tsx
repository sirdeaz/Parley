import { useState, type FormEvent } from "react";
import { api, ApiError, type Me } from "../api";
import { Alert, Button, Code, Field, Heading, Note } from "../ui";

const MIN = 12;
const REMEMBER_KEY = "parley.remember";

// Storage can be blocked by the browser; signing in must still work then.
function rememberedChoice(): boolean {
  try { return localStorage.getItem(REMEMBER_KEY) === "1"; } catch { return false; }
}

function keepChoice(on: boolean) {
  try { localStorage.setItem(REMEMBER_KEY, on ? "1" : "0"); } catch { /* sign-in goes on; the device keeps whatever choice it held */ }
}

function PasswordCount({ n }: { n: number }) {
  const ok = n >= MIN;
  return <div className={`text-caption ${ok ? "text-status-done" : "text-muted-foreground"}`}>{n} of {MIN} characters minimum{ok ? " · long enough" : ""}</div>;
}

function pwProblem(a: string, b: string): string {
  if (a.length < MIN) return `Use at least ${MIN} characters.`;
  if (a !== b) return "The two passwords do not match.";
  return "";
}

export function SignIn({ onSignedIn, goReset, goSetup, notice }:
  { onSignedIn: (m: Me) => void; goReset: () => void; goSetup?: () => void; notice?: string }) {
  const [email, setEmail] = useState("");
  const [pw, setPw] = useState("");
  const [remember, setRemember] = useState(rememberedChoice);
  const [err, setErr] = useState("");
  const [lockedMin, setLockedMin] = useState(0);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (lockedMin) return;
    if (!email.trim() || !pw) return setErr("Enter your email and password.");
    setBusy(true);
    try {
      const me = await api<Me>("/auth/login", { method: "POST", body: { email, password: pw, remember } });
      keepChoice(remember); // only a sign-in that worked: a box ticked and abandoned is not this device's choice
      onSignedIn(me);
    } catch (x) {
      setPw("");
      if (x instanceof ApiError && x.status === 429) {
        setErr("");
        setLockedMin(Math.max(1, Math.ceil((x.retryAfter ?? 300) / 60)));
      } else setErr(x instanceof ApiError && x.status === 401 ? "Wrong email or password." : "Could not reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      <Heading title="Sign in">Use the account for this Parley server.</Heading>
      {notice && <Note role="status">{notice}</Note>}
      <Field id="si-email" label="Email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
      <Field id="si-pw" label="Password" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
      <label className="flex min-h-11 cursor-pointer items-start gap-2.5 py-1">
        <input type="checkbox" className="m-0 mt-px size-5 flex-none accent-primary" checked={remember} disabled={busy}
          onChange={(e) => setRemember(e.target.checked)} aria-labelledby="si-remember" aria-describedby="si-remember-help" />
        <span>
          <span id="si-remember" className="block text-sm font-semibold">Remember me on this device</span>
          <span id="si-remember-help" className="block text-caption text-muted-foreground">Stay signed in for 30 days. Leave this off on a shared computer.</span>
        </span>
      </label>
      {err && <Alert>{err}</Alert>}
      {lockedMin > 0 && <Alert><b>Too many wrong passwords.</b> Sign-in is paused for {lockedMin} minute{lockedMin > 1 ? "s" : ""}. Try again then.</Alert>}
      <Button type="submit" disabled={busy || lockedMin > 0}>Sign in</Button>
      <div className="flex items-center justify-between">
        <Button type="button" variant="ghost" small onClick={goReset}>Forgot password?</Button>
        {goSetup && <Button type="button" variant="ghost" small onClick={goSetup}>First time here?</Button>}
      </div>
    </form>
  );
}

export function Setup({ onDone, goSignin }: { onDone: (m: Me) => void; goSignin: () => void }) {
  const [code, setCode] = useState("");
  const [email, setEmail] = useState("");
  const [pw1, setPw1] = useState("");
  const [pw2, setPw2] = useState("");
  const [err, setErr] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    const problem = !code.trim() || !email.trim() ? "Enter the setup code and your email." : pwProblem(pw1, pw2);
    if (problem) return setErr(problem);
    try {
      onDone(await api<Me>("/auth/setup", { method: "POST", body: { code, email, password: pw1 } }));
    } catch (x) {
      setErr(x instanceof ApiError && x.status === 403 ? "That setup code is not right. Copy it from the server log." : x instanceof ApiError ? x.message : "Could not reach the server.");
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      <Heading title="Set up Parley">First run only. The server printed a one-time setup code in its log. Enter it to create the owner account. This screen disappears afterwards.</Heading>
      <Field id="su-code" label="Setup code" className="font-mono" autoComplete="off" value={code} onChange={(e) => setCode(e.target.value)} />
      <Field id="su-email" label="Email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
      <Field id="su-pw" label="Password" type="password" autoComplete="new-password" value={pw1} onChange={(e) => setPw1(e.target.value)} />
      <Field id="su-pw2" label="Repeat password" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
      <PasswordCount n={pw1.length} />
      {err && <Alert>{err}</Alert>}
      <Button type="submit">Create owner account</Button>
      <Button type="button" variant="ghost" small onClick={goSignin}>Back to sign in</Button>
    </form>
  );
}

/** Where to go when you forgot your password: Parley sends no email, the server operator resets it. */
export function ResetInfo({ goSignin }: { goSignin: () => void }) {
  return (
    <div className="flex flex-col gap-3">
      <Heading title="Reset your password">Parley does not send email. Passwords are reset on the server, by whoever runs it.</Heading>
      <div className="text-overline uppercase text-muted-foreground">Run on the server</div>
      <Code>parley reset-password you@example.com</Code>
      <div className="text-caption text-muted-foreground">In a container: <span className="font-mono">docker exec parley parley reset-password you@example.com</span></div>
      <p className="m-0 text-sm text-muted-foreground">It prints a one-time link and signs that account out everywhere. Open the link to choose a new password.</p>
      <Button type="button" variant="ghost" small onClick={goSignin}>Back to sign in</Button>
    </div>
  );
}

/** Opened from a reset or invite link: /reset?token=... */
export function NewPassword({ token, onDone }: { token: string; onDone: (m: Me) => void }) {
  const [pw1, setPw1] = useState("");
  const [pw2, setPw2] = useState("");
  const [err, setErr] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    const problem = pwProblem(pw1, pw2);
    if (problem) return setErr(problem);
    try {
      onDone(await api<Me>("/auth/redeem", { method: "POST", body: { token, password: pw1 } }));
    } catch (x) {
      setErr(x instanceof ApiError && x.status === 400 ? "This link is invalid or has expired. Ask for a new one." : "Could not reach the server.");
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      <Heading title="Choose a new password">This link works once. You will be signed out everywhere else.</Heading>
      <Field id="np-pw" label="New password" type="password" autoComplete="new-password" value={pw1} onChange={(e) => setPw1(e.target.value)} />
      <Field id="np-pw2" label="Repeat new password" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
      <PasswordCount n={pw1.length} />
      {err && <Alert>{err}</Alert>}
      <Button type="submit">Save password</Button>
    </form>
  );
}
