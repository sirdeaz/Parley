import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { agentPath, api, ApiError, readAgents, type Agent, type AgentMode, type Me } from "../api";
import { Icon } from "../icons";
import { hueFor } from "../parts";
import { Alert, Button, Field } from "../ui";
import { Connection } from "./Connection";
import { chipFor, type Chip, type Creds, type Header } from "./parts";
import { SettingUp } from "./SettingUp";
import { TemplatePicker } from "./TemplatePicker";

type NewAgent = Agent & Creds;
type CreatedAgent = { agent: NewAgent; template: string };

const MODES: { id: AgentMode; label: string; icon: "lock" | "hand" | "zap"; line: string }[] = [
  { id: "strict", label: "Strict", icon: "lock", line: "Everything waits for you." },
  { id: "ask_types", label: "Ask for types", icon: "hand", line: "Only the types you list wait." },
  { id: "auto", label: "Auto", icon: "zap", line: "Nothing waits. Everything is logged." },
];

function ModeChip({ agent }: { agent: Agent }) {
  if (agent.revoked) return <span className="pl-chip pl-chip-sm pl-chip-failed"><Icon name="lock" />Blocked</span>;
  const m = MODES.find((x) => x.id === agent.approval_mode)!;
  const tone = agent.approval_mode === "auto" ? "done" : agent.approval_mode === "strict" ? "failed" : "waiting";
  return <span className={`pl-chip pl-chip-sm pl-chip-${tone}`}><Icon name={m.icon} />{agent.approval_mode === "ask_types" ? "Ask" : m.label}</span>;
}

function AddAgent({ onCreated, onCancel }: { onCreated: (a: CreatedAgent) => void; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [template, setTemplate] = useState("manual");
  const [err, setErr] = useState("");
  const short = name.trim().toLowerCase();
  async function submit(e: FormEvent) {
    e.preventDefault();
    try {
      onCreated({ agent: await api<NewAgent>("/agents", { method: "POST", body: { name: short, webhook_url: null } }), template });
    } catch (x) { setErr(x instanceof ApiError ? x.message : "Could not reach the server."); }
  }
  return (
    <form onSubmit={submit} className="flex flex-col gap-3 px-4" noValidate>
      <h1 className="m-0 text-display">Add an agent</h1>
      <p className="m-0 text-sm text-muted-foreground">An agent is an AI app that can send and receive messages here.</p>
      <Field id="ag-name" label="Short name" autoComplete="off" autoCapitalize="none" value={name} onChange={(e) => setName(e.target.value)} />
      <div className="pl-cap">Small letters. Others send messages to this name.</div>
      <TemplatePicker value={template} onChange={setTemplate} />
      <div className="pl-cap">Not sure? Pick Another app.</div>
      {err && <Alert>{err}</Alert>}
      <Button type="submit">Add {short || "agent"}</Button>
      <Button type="button" variant="ghost" small onClick={onCancel}>Cancel</Button>
    </form>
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
    try { await api(agentPath(agent, "/approval"), { method: "PUT", body: { approval_mode: nextMode, approval_rules: nextRules } }); reload(); }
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

/** Which of the two screens an agent has is settled when it opens: a first call during setup must not
 *  take the steps away. `added` is the agent just created, whose key and picked app are still known. */
function Detail({ agent, added, owner, reload, refresh, onBack }:
  { agent: Agent; added: CreatedAgent | null; owner: boolean; reload: () => void; refresh: () => Promise<Agent[]>; onBack: () => void }) {
  const [tab, setTab] = useState<"conn" | "appr">("conn");
  const [creds, setCreds] = useState<Creds | null>(added ? { token: added.agent.token, webhook_secret: added.agent.webhook_secret } : null);
  const [settingUp, setSettingUp] = useState(!agent.set_up);
  const [fresh, setFresh] = useState(!!added);
  // the setting-up screen hears of the first call before the list does
  const heard = useRef(false);
  const first = settingUp ? "Finish setting up" : "Connection";
  const [stuck, setStuck] = useState("");
  async function show(id: "conn" | "appr") {
    setStuck("");
    if (id === tab) return;
    if (id === "appr") {
      if (agent.set_up || heard.current) setSettingUp(false);
    } else if (settingUp) {
      // entering setup again: the first call may have come while Approvals was open
      try { if ((await refresh()).find((a) => a.id === agent.id)?.set_up) setSettingUp(false); }
      catch { setStuck("Parley did not answer. Try again."); return; }
    }
    setTab(id);
  }
  const header: Header = (title: string, chip: Chip) => (
    <>
      <div className="pl-appbar">
        <Button variant="ghost" className="-ml-3 w-11 !px-0" aria-label="Back" onClick={onBack}><Icon name="back" size="lg" /></Button>
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className={`pl-av pl-av-lg pl-av-${hueClass(agent.name)}`}>{agent.name.slice(0, 2)}</span>
          <h1 className="pl-h wrap-anywhere">{title}</h1>
        </div>
        <span className={`pl-chip pl-chip-sm pl-chip-${chip.tone}`}><span className="pl-dot" aria-hidden />{chip.text}</span>
      </div>
      {!fresh && tabs}
    </>
  );
  const tabs = (
    <div className="pl-tabs mx-4" role="tablist">
      {([["conn", first], ["appr", "Approvals"]] as const).map(([id, label]) => (
        <button key={id} role="tab" aria-selected={tab === id} type="button"
          onClick={() => show(id)}
          className={`border-0 bg-transparent px-0 py-2 text-label font-semibold ${tab === id ? "-mb-px text-foreground" : "text-muted-foreground"}`}
          style={{ borderBottom: tab === id ? "2px solid var(--primary)" : "2px solid transparent" }}>{label}</button>
      ))}
    </div>
  );
  return (
    <div className="flex flex-col gap-3 pb-6">
      {tab === "appr" ? <>{header(agent.name, chipFor(agent))}
        {stuck && <div className="px-4"><Alert>{stuck}</Alert></div>}
        <Approvals key={agent.name} agent={agent} reload={reload} /></>
        : settingUp ? <SettingUp agent={agent} creds={creds} owner={owner} initial={added?.template ?? null} creating={fresh} header={header}
          onHeard={() => { heard.current = true; reload(); }}
          onToken={(c) => { setCreds(c); reload(); }} onChanged={reload} onLeave={onBack} onDeleted={onBack}
          onDone={() => { setSettingUp(false); setFresh(false); setCreds(null); reload(); }} />
        : <Connection agent={agent} creds={creds} owner={owner} header={header} onToken={setCreds} onChanged={reload} onDeleted={onBack} />}
    </div>
  );
}

const hueClass = hueFor;

export function Agents({ me }: { me: Me }) {
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<CreatedAgent | null>(null);

  // asks again until no change made here overtook the answer
  const refresh = useCallback(async () => {
    let list: Agent[] | null = null;
    while (!list) list = await readAgents();
    setAgents(list);
    return list;
  }, []);
  const load = useCallback(async () => { try { await refresh(); } catch { /* keep */ } }, [refresh]);
  useEffect(() => { load(); }, [load]);
  const [unopened, setUnopened] = useState("");
  // which screen an agent gets is settled as it opens, so never from a list that may be old
  const openAgent = async (id: string) => {
    setUnopened("");
    try { await refresh(); setOpen(id); }
    catch { setUnopened("Parley did not answer, so the agent was not opened. Try again."); }
  };

  if (adding) return <AddAgent onCancel={() => setAdding(false)} onCreated={(a) => { setAdding(false); setCreated(a); setOpen(a.agent.id); load(); }} />;
  const added = created && created.agent.id === open ? created : null;
  // the new agent shows at once, before the list has it
  const agent = agents?.find((a) => a.id === open) ?? added?.agent;
  const close = () => { setOpen(null); setCreated(null); load(); };
  if (agent) return <Detail key={agent.id} agent={agent} added={added} owner={me.is_owner} reload={load} refresh={refresh} onBack={close} />;

  return (
    <div className="flex flex-col">
      <div className="pl-appbar">
        <div className="grow"><h1 className="m-0 text-display">Agents</h1></div>
        {me.is_owner && <Button variant="outline" small onClick={() => setAdding(true)}><Icon name="plus" />Add</Button>}
      </div>
      <div className="flex flex-col gap-3 px-4 pb-4">
        {unopened && <Alert>{unopened}</Alert>}
        {agents && agents.length === 0 && (
          <div className="pl-card flex flex-col items-center gap-2 px-5 py-8 text-center">
            <h2 className="pl-h">No agents yet</h2>
            <p className="m-0 text-sm text-muted-foreground">{me.is_owner ? "Add the first agent to get its token." : "Ask the owner to add agents."}</p>
          </div>
        )}
        {agents && agents.length > 0 && (
          <div className="pl-list">
            {agents.map((a) => (
              <a key={a.name} href={`#${a.name}`} className="pl-li" onClick={(e) => { e.preventDefault(); openAgent(a.id); }}>
                <span className={`pl-av pl-av-lg pl-av-${hueClass(a.name)}`}>{a.name.slice(0, 2)}</span>
                <div className="main"><div className="t">{a.name}</div><div className="s">{!a.set_up ? "Not connected yet" : a.webhook_url ? "Notifies right away" : "Looks when asked"}</div></div>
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
