import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, ApiError, type UserRow } from "../api";
import { Icon } from "../icons";
import { Alert, Button, Field, Page } from "../ui";

export function UsersScreen({ onBack }: { onBack?: () => void }) {
  const [users, setUsers] = useState<UserRow[]>([]);
  const [email, setEmail] = useState("");
  const [err, setErr] = useState("");
  const [invite, setInvite] = useState<{ email: string; link: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => { try { setUsers(await api<UserRow[]>("/users")); } catch { /* keep */ } }, []);
  useEffect(() => { load(); }, [load]);

  async function add(e: FormEvent) {
    e.preventDefault();
    setErr(""); setCopied(false);
    try {
      const r = await api<{ email: string; invite_token: string }>("/users", { method: "POST", body: { email } });
      setInvite({ email: r.email, link: `${window.location.origin}/reset?token=${r.invite_token}` });
      setEmail(""); load();
    } catch (x) { setErr(x instanceof ApiError ? x.message : "Could not reach the server."); }
  }

  return (
    <Page title="Users" onBack={onBack}>
      <div className="pl-list">
        {users.map((u) => (
          <div key={u.id} className="pl-li" style={{ minHeight: 56 }}>
            <div className="main"><div className="t text-sm">{u.email}</div></div>
            {u.is_owner && <span className="pl-chip pl-chip-sm pl-chip-open">Owner</span>}
          </div>
        ))}
      </div>
      <form onSubmit={add} className="flex flex-col gap-3" noValidate>
        <div className="pl-over">Add a user</div>
        <Field id="u-email" label="Email" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
        {err && <Alert>{err}</Alert>}
        <Button type="submit" variant="outline">Create invite link</Button>
      </form>
      {invite && (
        <div className="pl-secret flex flex-col gap-2">
          <b className="text-sm">Invite link for {invite.email}</b>
          <div className="pl-payload break-all select-all">{invite.link}</div>
          <div className="pl-cap">Works once, for 24 hours. They choose their own password.</div>
          <Button onClick={async () => { try { await navigator.clipboard.writeText(invite.link); } catch { /* selectable */ } setCopied(true); }}><Icon name="copy" />{copied ? "Copied" : "Copy link"}</Button>
        </div>
      )}
    </Page>
  );
}
