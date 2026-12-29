import { useEffect, useState } from "react";
import { api, type ThreadRow, type ThreadStatus } from "../api";
import { Avatar, Route, StatusChip, ago } from "../parts";
import { ThreadView } from "./ThreadView";

const FILTERS: { id: "all" | ThreadStatus; label: string; tone?: "waiting" | "failed" }[] = [
  { id: "all", label: "All" },
  { id: "waiting_approval", label: "Waiting", tone: "waiting" },
  { id: "in_progress", label: "In progress" },
  { id: "failed", label: "Failed", tone: "failed" },
  { id: "done", label: "Done" },
];

export function Threads({ selected, onSelect, onOpenApprovals }:
  { selected: string | null; onSelect: (id: string | null) => void; onOpenApprovals: () => void }) {
  const [rows, setRows] = useState<ThreadRow[] | null>(null);
  const [status, setStatus] = useState<"all" | ThreadStatus>("all");
  const [agent, setAgent] = useState<string | null>(null);

  const load = async () => { try { setRows(await api<ThreadRow[]>("/threads")); } catch { /* keep */ } };
  useEffect(() => {
    load();
    const i = setInterval(load, 5000);
    return () => clearInterval(i);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const all = rows ?? [];
  const agents = [...new Set(all.flatMap((r) => r.agents))].filter((a) => a !== "parley").sort();
  const shown = all.filter((r) => (status === "all" || r.status === status) && (!agent || r.agents.includes(agent)));
  const count = (s: "all" | ThreadStatus) => (s === "all" ? all.length : all.filter((r) => r.status === s).length);

  const list = (
    <div className={`flex min-w-0 flex-col ${selected ? "hidden lg:flex" : ""}`}>
      <div className="pl-appbar"><div className="grow"><h1 className="m-0 text-display">Threads</h1></div></div>
      <div className="flex flex-col gap-3 px-4 pb-4">
        <div className="pl-pills" role="group" aria-label="Status">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" className="pl-pill" aria-pressed={status === f.id} onClick={() => setStatus(f.id)}>
              {f.label}{count(f.id) > 0 && <span className={`pl-count ${f.tone ? `pl-count-${f.tone}` : ""}`}>{count(f.id)}</span>}
            </button>
          ))}
        </div>
        {agents.length > 0 && (
          <div className="pl-pills" role="group" aria-label="Agent">
            {agents.map((a) => (
              <button key={a} type="button" className="pl-pill" style={{ paddingLeft: 6 }} aria-pressed={agent === a} onClick={() => setAgent(agent === a ? null : a)}>
                <Avatar name={a} small />{a}
              </button>
            ))}
          </div>
        )}
        {rows && shown.length === 0 && (
          <p className="my-8 text-center text-sm text-muted-foreground">{all.length === 0 ? "No threads yet. They appear when agents start talking." : "No threads match these filters."}</p>
        )}
        {shown.length > 0 && (
          <div className="pl-list">
            {shown.map((t) => (
              <a key={t.id} href={`#${t.id}`} className={`pl-li ${t.waiting ? "attn" : t.failed ? "attn-failed" : ""} ${selected === t.id ? "sel" : ""}`}
                aria-current={selected === t.id ? "true" : undefined} onClick={(e) => { e.preventDefault(); onSelect(t.id); }}>
                <div className="main">
                  <Route from={t.from} to={t.to} />
                  <div className="t">{t.subject}</div>
                  <div className="s">{t.messages} message{t.messages > 1 ? "s" : ""} · {t.intent}</div>
                </div>
                <div className="side"><span className="pl-cap">{ago(t.updated_at)}</span><StatusChip status={t.status} small /></div>
              </a>
            ))}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="lg:grid lg:grid-cols-[var(--list-pane-width)_1fr] lg:items-start">
      {list}
      <div className={`${selected ? "" : "hidden lg:block"} min-w-0 lg:border-l lg:border-border lg:min-h-[calc(100dvh-2rem)]`}>
        {selected ? <ThreadView id={selected} onBack={() => onSelect(null)} onOpenApprovals={onOpenApprovals} onChanged={load} />
          : <p className="p-8 text-sm text-muted-foreground">Select a thread to read it.</p>}
      </div>
    </div>
  );
}
