import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Approval, type Decided } from "../api";
import { Icon } from "../icons";
import { Chip, RiskTag, Route, ago } from "../parts";
import { Button } from "../ui";

const UNDO_MS = 5000;
const HOLD_MS = 1200;

type Verdict = "approve" | "reject";
type Pending = { id: string; verdict: Verdict; timer: number };

function heading(a: Approval): string {
  const s = a.payload["summary"] ?? a.payload["title"];
  return typeof s === "string" && s ? s : a.type;
}

function payloadLines(a: Approval): [string, string][] {
  return Object.entries(a.payload)
    .filter(([k]) => k !== "summary" && k !== "title")
    .map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]);
}

/** Hold-to-approve (high risk): the fill completes in HOLD_MS; letting go early cancels. Space/Enter also work. */
function HoldButton({ onDone }: { onDone: () => void }) {
  const [p, setP] = useState(0);
  const raf = useRef(0);
  const start = useRef(0);

  const stop = useCallback(() => { cancelAnimationFrame(raf.current); setP(0); }, []);
  const begin = () => {
    start.current = performance.now();
    const tick = (now: number) => {
      const v = Math.min(1, (now - start.current) / HOLD_MS);
      setP(v);
      if (v >= 1) { setP(0); onDone(); } else raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
  };
  useEffect(() => stop, [stop]);

  return (
    <button
      type="button"
      className="relative inline-flex min-h-11 whitespace-nowrap touch-none select-none items-center justify-center gap-2 overflow-hidden rounded-md border border-transparent bg-primary px-4 text-label font-semibold text-primary-foreground"
      onPointerDown={begin} onPointerUp={stop} onPointerLeave={stop} onPointerCancel={stop}
      onKeyDown={(e) => { if ((e.key === " " || e.key === "Enter") && !e.repeat) begin(); }}
      onKeyUp={(e) => { if (e.key === " " || e.key === "Enter") stop(); }}
      onBlur={stop}
    >
      <i className="absolute inset-0 origin-left bg-white/30" style={{ transform: `scaleX(${p})` }} />
      <span className="relative">{p > 0 ? "Keep holding" : "Hold to approve"}</span>
    </button>
  );
}

function Card({ a, onApprove, onReject, onOpen }: { a: Approval; onApprove: () => void; onReject: () => void; onOpen: () => void }) {
  const lines = payloadLines(a);
  return (
    <article className="pl-card pl-ap" aria-label={`${a.type} from ${a.from} to ${a.to}`}>
      <div className={`pl-ap-band ${a.risk}`}>
        <RiskTag risk={a.risk} />
        <span className="pl-cap">{ago(a.requested_at)}</span>
      </div>
      <div className="pl-ap-body">
        <Route from={a.from} to={a.to} />
        <div>
          <div className="pl-ap-type">{a.type}</div>
          <h3 className="pl-ap-intent">{heading(a)}</h3>
        </div>
        {lines.length > 0 && <div className="pl-payload">{lines.map(([k, v]) => <div key={k}><span className="k">{k}: </span>{v}</div>)}</div>}
        {a.rule && <div className="pl-cap">Held by rule: <span className="font-mono">{a.rule}</span></div>}
      </div>
      <div className="pl-ap-actions" style={a.risk === "high" ? { gridTemplateColumns: "auto 1fr 1.5fr" } : undefined}>
        <Button variant="ghost" className="w-11 !px-0" aria-label="Details" onClick={onOpen}><Icon name="eye" size="lg" /></Button>
        <Button variant="reject" onClick={onReject}>Reject</Button>
        {a.risk === "high" ? <HoldButton onDone={onApprove} /> : <Button onClick={onApprove}>Approve</Button>}
      </div>
    </article>
  );
}

export function Approvals({ onCount, onOpenThread }: { onCount: (n: number) => void; onOpenThread: (id: string) => void }) {
  const [waiting, setWaiting] = useState<Approval[] | null>(null);
  const [decided, setDecided] = useState<Decided[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [error, setError] = useState("");
  const pendingRef = useRef<Pending[]>([]);
  pendingRef.current = pending;

  const load = useCallback(async () => {
    try {
      const [w, d] = await Promise.all([api<Approval[]>("/approvals"), api<Decided[]>("/approvals/decided")]);
      setWaiting(w);
      setDecided(d);
    } catch { /* keep what we have; the next poll retries */ }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [load]);

  const shown = (waiting ?? []).filter((a) => !pending.some((p) => p.id === a.id));
  useEffect(() => onCount(shown.length), [shown.length, onCount]);

  // Approve and reject resolve in place, with a 5 second undo; only then does the call go out.
  function decide(a: Approval, verdict: Verdict) {
    setError("");
    const timer = window.setTimeout(async () => {
      try {
        await api(`/approvals/${a.id}/${verdict}`, { method: "POST", body: verdict === "reject" ? {} : undefined });
      } catch {
        setError(`Could not ${verdict} ${a.type}. It is back in the queue.`);
      }
      setPending((p) => p.filter((x) => x.id !== a.id));
      load();
    }, UNDO_MS);
    setPending((p) => [...p, { id: a.id, verdict, timer }]);
  }

  function undo(p: Pending) {
    clearTimeout(p.timer);
    setPending((all) => all.filter((x) => x.id !== p.id));
  }

  const last = pending[pending.length - 1];
  const lastA = last && (waiting ?? []).find((a) => a.id === last.id);

  return (
    <div className="flex flex-col">
      <div className="pl-appbar">
        <div className="grow"><h1 className="m-0 text-display">Approvals</h1></div>
        {shown.length > 0 && <span className="pl-count pl-count-waiting" aria-label={`${shown.length} waiting`}>{shown.length} waiting</span>}
      </div>
      <div className="flex flex-col gap-3 px-4 pb-4">
        {error && <div role="alert" className="rounded-md border border-status-failed bg-status-failed-soft px-3 py-2.5 text-body-sm">{error}</div>}
        {waiting && shown.length > 0 && <div className="pl-over">Waiting on you</div>}
        {shown.map((a) => <Card key={a.id} a={a} onApprove={() => decide(a, "approve")} onReject={() => decide(a, "reject")} onOpen={() => onOpenThread(a.thread_id)} />)}
        {waiting && shown.length === 0 && (
          <div className="pl-card flex flex-col items-center gap-2 px-5 py-8 text-center">
            <h2 className="pl-h">Nothing waiting</h2>
            <p className="m-0 text-sm text-muted-foreground">Every request has a decision. New ones show up here first.</p>
          </div>
        )}
        {decided.length > 0 && (
          <>
            <div className="pl-over">Decided today</div>
            <div className="pl-list">
              {decided.map((d) => (
                <div key={d.id} className="pl-li">
                  <div className="main">
                    <div className="t text-sm">{d.verdict === "approved" ? "Approved" : "Rejected"} · {d.type}</div>
                    <div className="s">{d.from} → {d.to} · by {d.decided_by}</div>
                  </div>
                  <Chip tone={d.verdict === "approved" ? "done" : "failed"} small>{d.verdict === "approved" ? "Approved" : "Rejected"}</Chip>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
      {last && (
        <div className="fixed inset-x-4 bottom-[calc(var(--tabbar-height)+env(safe-area-inset-bottom)+12px)] z-20 mx-auto flex max-w-md flex-col gap-1 lg:bottom-6" role="status">
          <div className="pl-toast">
            <span className="flex-1">{last.verdict === "approve" ? "Approving" : "Rejecting"} {lastA?.type ?? "request"}</span>
            <button type="button" className="min-h-9 rounded-md px-3 font-semibold" onClick={() => undo(last)}>Undo</button>
          </div>
          <div className="pl-toast-bar h-0.5 overflow-hidden rounded-sm"><div key={last.id} className="bar h-full bg-primary" style={{ animation: `pl-drain ${UNDO_MS}ms linear forwards` }} /></div>
        </div>
      )}
    </div>
  );
}
