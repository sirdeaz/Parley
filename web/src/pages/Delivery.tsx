import { useCallback, useEffect, useState } from "react";
import { api, ApiError, type Delivery } from "../api";
import { Chip, Route, ago } from "../parts";
import { Alert, Button, Page } from "../ui";

const SEGMENTS = [
  { id: "queued", label: "Queued" },
  { id: "retrying", label: "Retrying" },
  { id: "failed", label: "Failed", tone: "failed" },
] as const;

export function DeliveryScreen({ onBack }: { onBack?: () => void }) {
  const [rows, setRows] = useState<Delivery[] | null>(null);
  const [seg, setSeg] = useState<Delivery["kind"]>("failed");
  const [err, setErr] = useState("");

  const load = useCallback(async () => { try { setRows(await api<Delivery[]>("/deliveries")); } catch { /* keep */ } }, []);
  useEffect(() => { load(); const i = setInterval(load, 4000); return () => clearInterval(i); }, [load]);

  async function retry(id: string) {
    setErr("");
    try { await api(`/messages/${id}/retry`, { method: "POST" }); load(); }
    catch (x) { setErr(x instanceof ApiError ? x.message : "Could not reach the server."); }
  }

  const all = rows ?? [];
  const count = (k: Delivery["kind"]) => all.filter((r) => r.kind === k).length;
  const shown = all.filter((r) => r.kind === seg);

  return (
    <Page title="Delivery" onBack={onBack}>
      {err && <Alert>{err}</Alert>}
      <div className="pl-seg" role="group" aria-label="Delivery state">
        {SEGMENTS.map((s) => (
          <button key={s.id} type="button" aria-pressed={seg === s.id} onClick={() => setSeg(s.id)}>
            {s.label} {count(s.id) > 0 && <span className={`pl-count ${s.id === "failed" ? "pl-count-failed" : ""}`}>{count(s.id)}</span>}
          </button>
        ))}
      </div>
      {rows && shown.length === 0 && (
        <p className="my-6 text-center text-sm text-muted-foreground">
          {seg === "failed" ? "Nothing failed. Messages that run out of retries show up here." : seg === "retrying" ? "Nothing is being retried." : "Nothing is waiting to be delivered."}
        </p>
      )}
      {shown.length > 0 && (
        <div className="pl-list">
          {shown.map((d) => (
            <div key={d.id} className="pl-li" style={{ alignItems: "flex-start", flexDirection: "column", gap: 6 }}>
              <div className="flex w-full items-center justify-between">
                <Route from={d.from} to={d.to} />
                <Chip tone={d.kind === "failed" ? "failed" : d.kind === "retrying" ? "progress" : "open"} small>{d.kind === "failed" ? "Failed" : d.kind === "retrying" ? "Retrying" : "Queued"}</Chip>
              </div>
              <div className="t text-sm" style={{ whiteSpace: "normal" }}>{d.type}</div>
              <div className="font-mono text-xs text-muted-foreground">{d.id} · {d.attempts} attempt{d.attempts === 1 ? "" : "s"} · {ago(d.created_at)}</div>
              {d.last_error && <div className="pl-payload w-full break-all">{d.last_error}</div>}
              {d.kind === "failed" && <Button small className="w-full" onClick={() => retry(d.id)}>Retry now</Button>}
            </div>
          ))}
        </div>
      )}
    </Page>
  );
}
