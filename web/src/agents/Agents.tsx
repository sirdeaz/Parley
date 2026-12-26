import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, ApiError, type Agent, type AgentMode, type Me } from "../api";
import { Icon } from "../icons";
import { hueFor } from "../parts";
import { Alert, Button, Field } from "../ui";
import { Connect, type Creds } from "./Connect";

const MODES: { id: AgentMode; label: string; icon: "lock" | "hand" | "zap"; line: string }[] = [
  { id: "strict", label: "Strict", icon: "lock", line: "Everything waits for you." },
  { id: "ask_types", label: "Ask for types", icon: "hand", line: "Only the types you list wait." },
  { id: "auto", label: "Auto", icon: "zap", line: "Nothing waits. Everything is logged." },
];

function ModeChip({ agent }: { agent: Agent }) {
  if (agent.revoked) return <span className="pl-chip pl-chip-sm pl-chip-failed"><Icon name="lock" />Revoked</span>;
  const m = MODES.find((x) => x.id === agent.approval_mode)!;
  const tone = agent.approval_mode === "auto" ? "done" : agent.approval_mode === "strict" ? "failed" : "waiting";
  return <span className={`pl-chip pl-chip-sm pl-chip-${tone}`}><Icon name={m.icon} />{agent.approval_mode === "ask_types" ? "Ask" : m.label}</span>;
}

async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); } catch { /* clipboard blocked: the value stays selectable */ }
}

function Secret({ title, value, note }: { title: string; value: string; note: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="pl-secret flex flex-col gap-2">
      <div className="flex items-center justify-between"><b className="text-sm">{title}</b><Icon name="key" /></div>
      <div className="pl-payload break-all select-all">{value}</div>
      <div className="pl-cap">{note}</div>
      <Button onClick={async () => { await copy(value); setDone(true); }}><Icon name="copy" />{done ? "Copied" : "Copy"}</Button>
    </div>
  );
}

function AddAgent({ onCreated, onCancel }: { onCreated: (a: Agent & { token: string; webhook_secret: string }) => void; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [err, setErr] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    try {
      onCreated(await api("/agents", { method: "POST", body: { name: name.trim().toLowerCase(), webhook_url: url.trim() || null } }));
    } catch (x) { setErr(x instanceof ApiError ? x.message : "Could not reach the server."); }
  }
  return (
    <form onSubmit={submit} className="flex flex-col gap-3 px-4" noValidate>
      <h1 className="m-0 text-display">Add agent</h1>
      <p className="m-0 text-sm text-muted-foreground">Name it exactly as other agents will address it, in lowercase.</p>
      <Field id="ag-name" label="Name" autoComplete="off" autoCapitalize="none" value={name} onChange={(e) => setName(e.target.value)} />
      <Field id="ag-url" label="Webhook URL (optional)" type="url" className="font-mono" autoComplete="off" value={url} onChange={(e) => setUrl(e.target.value)} />
      <div className="pl-cap">Without a webhook the agent reads its inbox instead (pull only).</div>
      {err && <Alert>{err}</Alert>}
      <Button type="submit">Create agent</Button>
      <Button type="button" variant="ghost" small onClick={onCancel}>Cancel</Button>
    </form>
  );
}

function Created({ a, onDone }: { a: Agent & { token: string; webhook_secret: string }; onDone: () => void }) {
  return (
    <div className="flex flex-col gap-4 pb-6">
    <div className="flex flex-col gap-3 px-4">
      <h1 className="m-0 text-display">{a.name} is ready</h1>
      <Secret title="Agent token: copy it now" value={a.token} note="Shown once. Parley stores only a hash. The agent sends it with every call." />
      <Secret title="Webhook signing secret" value={a.webhook_secret} note="The receiver verifies webhook signatures with this. You can show it again later." />
      <h2 className="pl-h m-0">Connect it</h2>
    </div>
    <Connect agent={a} creds={a} owner />
    <div className="px-4"><Button variant="outline" className="w-full" onClick={onDone}>Done</Button></div>
    </div>
  );
}

function Connection({ agent, owner, reload }: { agent: Agent; owner: boolean; reload: () => void }) {
  const [url, setUrl] = useState(agent.webhook_url ?? "");
  const [msg, setMsg] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"rotate" | "revoke" | null>(null);
  const [err, setErr] = useState("");

  const run = async (fn: () => Promise<void>) => {
    setErr(""); setMsg("");
    try { await fn(); } catch (x) { setErr(x instanceof ApiError ? x.message : "Could not reach the server."); }
  };

  return (
    <div className="flex flex-col gap-4 px-4">
      {err && <Alert>{err}</Alert>}
      <div className="flex flex-col gap-2">
        <Field id="wh-url" label="Webhook URL" type="url" className="font-mono text-xs" disabled={!owner} value={url} onChange={(e) => setUrl(e.target.value)} />
        {owner && <Button variant="outline" onClick={() => run(async () => { await api(`/agents/${agent.name}/webhook`, { method: "PUT", body: { webhook_url: url } }); setMsg("Saved."); reload(); })}>Save webhook</Button>}
        {msg && <div className="pl-cap text-status-done" role="status">{msg}</div>}
      </div>

      {owner && (
        <div className="flex flex-col gap-2">
          <div className="pl-over">Signing secret</div>
          {secret === null
            ? <Button variant="outline" onClick={() => run(async () => setSecret((await api<{ webhook_secret: string }>(`/agents/${agent.name}/secret`)).webhook_secret))}>Show signing secret</Button>
            : <div className="pl-payload break-all select-all">{secret}</div>}
        </div>
      )}

      {fresh && <Secret title="New token: copy it now" value={fresh} note="Shown once. The old token no longer works." />}

      {owner && (
        <div className="flex flex-col gap-2">
          <div className="pl-over">Token</div>
          {confirm === null && (
            <div className="flex gap-2">
              <Button variant="outline" className="flex-1" onClick={() => setConfirm("rotate")}>Rotate token</Button>
              {!agent.revoked && <Button variant="reject" className="flex-1" onClick={() => setConfirm("revoke")}>Revoke</Button>}
            </div>
          )}
          {confirm && (
            <div className="pl-card flex flex-col gap-3 p-4" role="alertdialog" aria-label="Confirm">
              <div className="pl-h">{confirm === "rotate" ? `Replace ${agent.name}'s token?` : `Revoke ${agent.name}?`}</div>
              <div className="text-sm text-muted-foreground">{confirm === "rotate" ? "The current token stops working at once. You get a new one to copy." : "Its token stops working and it can no longer send or receive. You can issue a new token later."}</div>
              <div className="flex gap-2">
                <Button variant="outline" className="flex-1" onClick={() => setConfirm(null)}>Cancel</Button>
                <button type="button" className="min-h-11 flex-1 rounded-md bg-destructive-solid px-4 text-label font-semibold text-white"
                  onClick={() => run(async () => {
                    if (confirm === "rotate") setFresh((await api<{ token: string }>(`/agents/${agent.name}/token`, { method: "POST" })).token);
                    else await api(`/agents/${agent.name}/revoke`, { method: "POST" });
                    setConfirm(null); reload();
                  })}>{confirm === "rotate" ? "Replace token" : "Revoke agent"}</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Approvals({ agent, reload }: { agent: Agent; reload: () => void }) {
  const [mode, setMode] = useState(agent.approval_mode);
  const [rules, setRules] = useState(agent.approval_rules);
  const [pattern, setPattern] = useState("");
  const [err, setErr] = useState("");

  async function save(nextMode: AgentMode, nextRules: Record<string, "ask" | "auto">) {
    const prev = { mode, rules };
    setMode(nextMode); setRules(nextRules); setErr("");
    try { await api(`/agents/${agent.name}/approval`, { method: "PUT", body: { approval_mode: nextMode, approval_rules: nextRules } }); reload(); }
    catch { setMode(prev.mode); setRules(prev.rules); setErr("Could not save. Nothing changed."); }
  }

  const entries = Object.entries(rules);
  return (
    <div className="flex flex-col gap-3 px-4">
      {err && <Alert>{err}</Alert>}
      <div className="pl-over">Baseline for requests to {agent.name}</div>
      <div className="pl-mode" style={{ gridTemplateColumns: "1fr" }} role="radiogroup" aria-label="Baseline">
        {MODES.map((m) => (
          <button key={m.id} type="button" role="radio" aria-checked={mode === m.id} aria-pressed={mode === m.id} style={{ minHeight: 0 }} onClick={() => save(m.id, rules)}>
            <b><Icon name={m.icon} />{m.label}</b><span>{m.line}</span>
          </button>
        ))}
      </div>
      <div className="pl-over">Overrides</div>
      <div className="pl-cap">A type, or a pattern like <span className="font-mono">deploy.*</span>. The most specific one wins, and overrides win over the baseline.</div>
      {entries.length > 0 && (
        <div className="pl-card px-3">
          {entries.map(([p, v]) => (
            <div key={p} className="pl-ovr">
              <div className="ty"><span className="pl-mono">{p}</span></div>
              <div className="pl-seg" role="group" aria-label={`Rule for ${p}`}>
                {(["auto", "ask"] as const).map((o) => (
                  <button key={o} type="button" className={o} aria-pressed={v === o} onClick={() => save(mode, { ...rules, [p]: o })}>{o === "auto" ? "Auto" : "Ask"}</button>
                ))}
              </div>
              <Button variant="ghost" small className="w-8 !px-0" aria-label={`Remove ${p}`} onClick={() => { const { [p]: _gone, ...rest } = rules; save(mode, rest); }}><Icon name="trash" /></Button>
            </div>
          ))}
        </div>
      )}
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); const p = pattern.trim(); if (p && !(p in rules)) { save(mode, { ...rules, [p]: "ask" }); setPattern(""); } }}>
        <input aria-label="Request type or pattern" className="pl-input min-w-0 flex-1 font-mono text-sm" placeholder="deploy.*" value={pattern} onChange={(e) => setPattern(e.target.value)} />
        <Button type="submit" variant="outline"><Icon name="plus" />Add</Button>
      </form>
    </div>
  );
}

function Detail({ agent, owner, reload, onBack }: { agent: Agent; owner: boolean; reload: () => void; onBack: () => void }) {
  const [tab, setTab] = useState<"conn" | "setup" | "appr">("conn");
  const [creds, setCreds] = useState<Creds | null>(null);
  return (
    <div className="flex flex-col gap-3 pb-6">
      <div className="pl-appbar">
        <Button variant="ghost" className="-ml-3 w-11 !px-0" aria-label="Back" onClick={onBack}><Icon name="back" size="lg" /></Button>
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className={`pl-av pl-av-lg pl-av-${hueClass(agent.name)}`}>{agent.name.slice(0, 2)}</span>
          <div><div className="pl-h">{agent.name}</div><div className="pl-cap">{agent.webhook_url ? hostOf(agent.webhook_url) : "Pull only (no webhook)"}</div></div>
        </div>
        <ModeChip agent={agent} />
      </div>
      <div className="pl-tabs mx-4" role="tablist">
        {([["conn", "Connection"], ["setup", "Connect"], ["appr", "Approvals"]] as const).map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} type="button" onClick={() => setTab(id)}
            className={`border-0 bg-transparent px-0 py-2 text-label font-semibold ${tab === id ? "-mb-px border-b-2 border-primary text-foreground" : "text-muted-foreground"}`}
            style={{ borderBottom: tab === id ? "2px solid var(--primary)" : "2px solid transparent" }}>{label}</button>
        ))}
      </div>
      {tab === "conn" ? <Connection agent={agent} owner={owner} reload={reload} />
        : tab === "setup" ? <Connect agent={agent} creds={creds} owner={owner} onRotated={(c) => { setCreds(c); reload(); }} onSaved={reload} />
        : <Approvals key={agent.name} agent={agent} reload={reload} />}
    </div>
  );
}

const hueClass = hueFor;
function hostOf(u: string) { try { return new URL(u).host; } catch { return u; } }

export function Agents({ me }: { me: Me }) {
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<(Agent & { token: string; webhook_secret: string }) | null>(null);

  const load = useCallback(async () => { try { setAgents(await api<Agent[]>("/agents")); } catch { /* keep */ } }, []);
  useEffect(() => { load(); }, [load]);

  if (created) return <Created a={created} onDone={() => { setOpen(created.name); setCreated(null); load(); }} />;
  if (adding) return <AddAgent onCancel={() => setAdding(false)} onCreated={(a) => { setAdding(false); setCreated(a); }} />;
  const agent = agents?.find((a) => a.name === open);
  if (agent) return <Detail agent={agent} owner={me.is_owner} reload={load} onBack={() => setOpen(null)} />;

  return (
    <div className="flex flex-col">
      <div className="pl-appbar">
        <div className="grow"><h1 className="m-0 text-display">Agents</h1></div>
        {me.is_owner && <Button variant="outline" small onClick={() => setAdding(true)}><Icon name="plus" />Add</Button>}
      </div>
      <div className="flex flex-col gap-3 px-4 pb-4">
        {agents && agents.length === 0 && (
          <div className="pl-card flex flex-col items-center gap-2 px-5 py-8 text-center">
            <h2 className="pl-h">No agents yet</h2>
            <p className="m-0 text-sm text-muted-foreground">{me.is_owner ? "Add the first agent to get its token." : "Ask the owner to add agents."}</p>
          </div>
        )}
        {agents && agents.length > 0 && (
          <div className="pl-list">
            {agents.map((a) => (
              <a key={a.name} href={`#${a.name}`} className="pl-li" onClick={(e) => { e.preventDefault(); setOpen(a.name); }}>
                <span className={`pl-av pl-av-lg pl-av-${hueClass(a.name)}`}>{a.name.slice(0, 2)}</span>
                <div className="main"><div className="t">{a.name}</div><div className="s">{a.webhook_url ? hostOf(a.webhook_url) : "Pull only (no webhook)"}</div></div>
                <ModeChip agent={a} />
              </a>
            ))}
          </div>
        )}
        <p className="pl-cap m-0">Baseline mode shown; open an agent for per-type overrides.</p>
      </div>
    </div>
  );
}
