import { useState, type FormEvent } from "react";
import { api, ApiError, type Me } from "../api";
import { Alert, Button, Field, Note, Page } from "../ui";

export function AccountScreen({ me, onBack }: { me: Me; onBack?: () => void }) {
  const [cur, setCur] = useState("");
  const [pw1, setPw1] = useState("");
  const [pw2, setPw2] = useState("");
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    setOk("");
    if (pw1.length < 12) return setErr("Use at least 12 characters.");
    if (pw1 !== pw2) return setErr("The two passwords do not match.");
    try {
      const r = await api<{ signed_out_elsewhere: number }>("/auth/password", { method: "POST", body: { current: cur, new: pw1 } });
      setErr(""); setCur(""); setPw1(""); setPw2("");
      setOk(`Password changed. ${r.signed_out_elsewhere ? `${r.signed_out_elsewhere} other device${r.signed_out_elsewhere > 1 ? "s" : ""} signed out.` : "No other devices were signed in."}`);
    } catch (x) {
      setErr(x instanceof ApiError && x.status === 403 ? "Your current password is not right." : x instanceof ApiError ? x.message : "Could not reach the server.");
    }
  }

  return (
    <Page title="Account" onBack={onBack}>
      <div className="pl-card p-4"><div className="pl-over">Signed in as</div><div className="mt-1">{me.email}{me.is_owner ? " · owner" : ""}</div></div>
      <form onSubmit={submit} noValidate className="flex flex-col gap-3">
        <div className="pl-over">Change password</div>
        <Field id="ch-cur" label="Current password" type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} />
        <Field id="ch-new" label="New password" type="password" autoComplete="new-password" value={pw1} onChange={(e) => setPw1(e.target.value)} />
        <Field id="ch-new2" label="Repeat new password" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
        <div className={`text-caption ${pw1.length >= 12 ? "text-status-done" : "text-muted-foreground"}`}>{pw1.length} of 12 characters minimum{pw1.length >= 12 ? " · long enough" : ""}</div>
        {err && <Alert>{err}</Alert>}
        {ok && <Note role="status">{ok}</Note>}
        <Button type="submit">Change password</Button>
      </form>
    </Page>
  );
}
