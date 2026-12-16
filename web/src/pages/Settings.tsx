import { useEffect, useState } from "react";
import { api, ApiError, type Me } from "../api";
import { getTheme, setTheme, type Theme } from "../theme";
import { Alert, Page, Stepper } from "../ui";

type S = { retention_days: number; webhook_retries: number };

function Row({ title, hint, children }: { title: string; hint: string; children: React.ReactNode }) {
  return <div className="pl-field"><div><div className="text-[15px] font-medium">{title}</div><div className="d">{hint}</div></div>{children}</div>;
}

export function SettingsScreen({ me, onBack }: { me: Me; onBack?: () => void }) {
  const [s, setS] = useState<S | null>(null);
  const [theme, setT] = useState<Theme>(getTheme());
  const [err, setErr] = useState("");

  useEffect(() => { api<S>("/settings").then(setS).catch(() => setErr("Could not load settings.")); }, []);

  async function change(patch: Partial<S>) {
    if (!s) return;
    const prev = s;
    setS({ ...s, ...patch }); setErr("");
    try { setS(await api<S>("/settings", { method: "PUT", body: patch })); }
    catch (x) { setS(prev); setErr(x instanceof ApiError ? x.message : "Could not save."); }
  }

  const locked = !me.is_owner;
  return (
    <Page title="Settings" onBack={onBack}>
      {err && <Alert>{err}</Alert>}
      {locked && <div className="pl-cap">Only the owner can change these.</div>}
      {s && (
        <>
          <div className="pl-over">Data</div>
          <div className="pl-list">
            <Row title="Retention" hint="Threads, messages and attachments are deleted after this many days">
              <Stepper label="retention" value={s.retention_days} min={1} max={365} unit=" d" disabled={locked} onChange={(v) => change({ retention_days: v })} />
            </Row>
          </div>
          <div className="pl-over">Delivery</div>
          <div className="pl-list">
            <Row title="Retries" hint="Extra tries after the first, then the message is marked failed">
              <Stepper label="retries" value={s.webhook_retries} min={0} max={10} disabled={locked} onChange={(v) => change({ webhook_retries: v })} />
            </Row>
          </div>
        </>
      )}
      <div className="pl-over">Appearance</div>
      <div className="pl-seg" role="group" aria-label="Theme">
        {(["system", "light", "dark"] as const).map((t) => (
          <button key={t} type="button" aria-pressed={theme === t} onClick={() => { setTheme(t); setT(t); }}>{t[0].toUpperCase() + t.slice(1)}</button>
        ))}
      </div>
    </Page>
  );
}
