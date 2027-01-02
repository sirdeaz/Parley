// Pieces shared by the setting-up and Connection screens.
import { useEffect, useState, type ReactNode } from "react";
import { agentPath, api, ApiError, readAgents, type Agent } from "../api";
import { Icon } from "../icons";
import { Alert, Button, CopyFailed, useCopy } from "../ui";
import type { Block } from "./templates";

export type Creds = { token: string; webhook_secret: string };
export type Chip = { text: string; tone: "done" | "waiting" | "failed" | "neutral" };
export type Header = (title: string, chip: Chip) => ReactNode;

export function ago(s: number) {
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 172800) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} days ago`;
}

/** `failing` overrides the last stored notice, for a screen that has just sent a test. */
export function chipFor(a: Agent, failing = !!a.webhook_url && a.last_delivery?.ok === false): Chip {
  if (a.revoked) return { text: "Blocked", tone: "failed" };
  if (!a.set_up) return { text: "Not connected yet", tone: "waiting" };
  if (failing) return { text: `Cannot reach ${a.name}`, tone: "failed" };
  // no call since its key last changed: whether it has the new one is not known
  if (a.last_seen_seconds == null) return { text: "Not heard from lately", tone: "neutral" };
  return { text: "Working", tone: "done" };
}

/** The agent as Parley has it now, asked again every few seconds. */
export function useLive(agent: Agent) {
  const [live, setLive] = useState(agent);
  useEffect(() => { setLive(agent); }, [agent]);
  useEffect(() => {
    const t = setInterval(async () => {
      try { const now = (await readAgents())?.find((a) => a.id === agent.id); if (now) setLive(now); } catch { /* keep */ }
    }, 4000);
    return () => clearInterval(t);
  }, [agent.id]);
  return [live, setLive] as const;
}

/** `at` names the control pressed: its error shows beside it, on a screen too long for one place. */
export function useRun() {
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState<{ at: string; text: string } | null>(null);
  async function run(at: string, fn: () => Promise<void>) {
    setBusy(at); setErr(null);
    try { await fn(); } catch (x) { setErr({ at, text: x instanceof ApiError ? x.message : "Could not reach the server." }); }
    setBusy("");
  }
  const failure = (at: string) => err?.at === at && <Alert>{err.text}</Alert>;
  return { busy, run, failure, clear: () => setErr(null) };
}
export type Run = ReturnType<typeof useRun>;

export type SecretKind = "key" | "code";
/** The access key is known only right after Parley makes it; the security code the owner can ask for again.
 *  Both stay masked until Show, and the code is not fetched before Show or Copy. */
export function useSecrets(agent: Agent, creds: Creds | null, owner: boolean, run: Run) {
  const [fetched, setFetched] = useState<string | null>(null);
  // the value Show was pressed on, so that a replacement starts hidden
  const [revealed, setRevealed] = useState<Record<SecretKind, string | null>>({ key: null, code: null });
  const known = (kind: SecretKind) => (kind === "key" ? creds?.token ?? null : creds?.webhook_secret ?? fetched);
  const shown = { key: !!revealed.key && revealed.key === known("key"), code: !!revealed.code && revealed.code === known("code") };
  const placeholder = (kind: SecretKind) => (kind === "key" ? "YOUR_ACCESS_KEY" : "YOUR_SECURITY_CODE");
  const can = (kind: SecretKind) => owner && (kind === "code" || !!creds?.token);
  const masked = (kind: SecretKind) => (!can(kind) ? placeholder(kind) : kind === "key" ? "pty_••••••••" : "whsec_••••••••");
  async function get(kind: SecretKind, at: string) {
    const have = known(kind);
    if (have || kind === "key") return have;
    let value: string | null = null;
    await run.run(at, async () => {
      value = (await api<{ webhook_secret: string }>(agentPath(agent, "/secret"))).webhook_secret;
      setFetched(value);
    });
    return value;
  }
  async function toggle(kind: SecretKind) {
    const value = shown[kind] ? null : await get(kind, `show-${kind}`);
    setRevealed((s) => ({ ...s, [kind]: value }));
  }
  /** What a copy was of, so a new key never reads as already copied. The code stays the same for an
   *  agent's life and is fetched by the copy itself, so it is named by its mask. */
  const of = (kind: SecretKind) => (kind === "key" && creds?.token) || masked(kind);
  return { can, masked, of, get, toggle, shown, text: (kind: SecretKind) => (shown[kind] && can(kind) && known(kind)) || masked(kind), placeholder };
}
export type Secrets = ReturnType<typeof useSecrets>;

/** `full` fetches the text to copy when the shown one is `masked`, which stays masked.
 *  `of` names what a copy was of when that is not the shown text, so unmasking keeps the outcome. */
export function Snippet({ label, text, of = text, full, masked, button = "Copy", primary }:
  { label: string; text: string; of?: string; full?: () => Promise<string | null>; masked?: boolean; button?: string; primary?: boolean }) {
  const [copied, copy] = useCopy(of);
  async function onCopy() {
    const value = full ? await full() : text;
    if (value === null) return;
    await copy(value);
  }
  return (
    <div className="flex flex-col items-start gap-1.5">
      <pre aria-label={label} className="pl-payload m-0 w-full select-all whitespace-pre-wrap wrap-anywhere">{text}</pre>
      <Button variant={primary ? "primary" : "outline"} small aria-label={button === "Copy" ? `Copy ${label}` : undefined} onClick={onCopy}>
        <Icon name="copy" />{copied ? "Copied" : button}
      </Button>
      {copied === false && <CopyFailed next={masked ? "Press Show, then select the text and copy it." : undefined} />}
    </div>
  );
}

export function SecretSnippet({ label, kind, make, secrets, run }:
  { label: string; kind: SecretKind; make: (secret: string) => string; secrets: Secrets; run: Run }) {
  const can = secrets.can(kind);
  return (
    <>
      <Snippet label={label} text={make(secrets.text(kind))} of={make(secrets.of(kind))} masked={can && !secrets.shown[kind]}
        full={can ? async () => { const s = await secrets.get(kind, label); return s && make(s); } : undefined} />
      {run.failure(label)}
    </>
  );
}

/** One secret by itself: masked, with Show and Copy for who may have it. */
export function SecretRow({ label, kind, copy, secrets, run, name }:
  { label: string; kind: SecretKind; copy: string; secrets: Secrets; run: Run; name?: string }) {
  const [copied, doCopy] = useCopy(secrets.of(kind));
  const can = secrets.can(kind);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="pl-cap min-w-0 flex-1 wrap-anywhere">{label}: <span className="font-mono" aria-label={label}>{secrets.shown[kind] && can ? secrets.text(kind) : kind === "key" && !can ? "use the one you saved" : "••••••••"}</span></span>
        {can && <>
          <Button variant="outline" small aria-label={`${secrets.shown[kind] ? "Hide" : "Show"} ${label.toLowerCase()}`} onClick={() => secrets.toggle(kind)}>{secrets.shown[kind] ? "Hide" : "Show"}</Button>
          <Button variant="outline" small onClick={async () => { const s = await secrets.get(kind, `show-${kind}`); if (s) await doCopy(s); }}>
            <Icon name="copy" />{copied ? "Copied" : copy}
          </Button>
        </>}
      </div>
      {copied === false && <CopyFailed next="Press Show, then select the text and copy it." />}
      {name && <KeyName name={name} />}
      {run.failure(`show-${kind}`)}
    </div>
  );
}

/** The name a value is saved under in the agent's app, copyable so it cannot be mistyped. */
function KeyName({ name }: { name: string }) {
  const [copied, copy] = useCopy(name);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="pl-cap min-w-0 flex-1 wrap-anywhere">Name: <span className="font-mono">{name}</span></span>
      <Button variant="ghost" small aria-label={`Copy name ${name}`} onClick={() => copy(name)}><Icon name="copy" />{copied ? "Copied" : "Copy name"}</Button>
      {copied === false && <CopyFailed />}
    </div>
  );
}

/** What a message can make the agent do, and whether a person still sees each one first. */
export function Caution({ agent }: { agent: Agent }) {
  const { name } = agent;
  const title = "What an approved message can do";
  const held = agent.approval_mode === "strict" && !Object.values(agent.approval_rules).includes("auto");
  return (
    <div className="pl-secret flex flex-col gap-1.5" role="note" aria-label={title}>
      <div className="text-label font-semibold">{title}</div>
      <div className="text-body-sm">{name} may act on it with its own tools, which can include running commands and changing files.</div>
      <div className={`text-body-sm font-semibold ${held ? "" : "text-status-waiting"}`}>
        {held ? `Parley holds every message to ${name} until you approve it. Keep it that way.`
          : `Some messages now reach ${name} without your approval. Under Approvals, choose Strict and remove Auto overrides.`}
      </div>
    </div>
  );
}

export function Blocks({ items, secrets, run }: { items: Block[]; secrets: Secrets; run: Run }) {
  return (
    <>
      {items.map((b, i) => (
        <div key={b.label ?? b.value?.name ?? i} className="flex flex-col gap-1.5">
          {b.note && <div className="pl-cap">{b.note}</div>}
          {b.value && <SecretRow {...b.value} secrets={secrets} run={run} />}
          {typeof b.text === "function" ? <SecretSnippet label={b.label!} kind={b.secret!} make={b.text} secrets={secrets} run={run} />
            : b.text !== undefined && <Snippet label={b.label!} text={b.text} button={b.button} primary={!!b.button} />}
          {b.more && <Fold title={b.more.title}><Blocks items={b.more.blocks} secrets={secrets} run={run} /></Fold>}
          {b.link && <a className="text-sm text-primary underline" href={b.link.href} target="_blank" rel="noreferrer">{b.link.text}</a>}
        </div>
      ))}
    </>
  );
}

export function Fold({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="rounded-md border border-border px-3 py-2">
      <summary className="cursor-pointer text-body-sm font-medium text-primary">{title}</summary>
      <div className="flex flex-col gap-2.5 pt-2.5">{children}</div>
    </details>
  );
}

export function Choice<T extends string>({ label, value, options, onChange }:
  { label: string; value: T | null; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label={label}>
      {options.map(([id, text]) => (
        <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(id)}
          className={`min-h-9 rounded-full border px-3.5 text-label font-semibold ${value === id ? "border-primary bg-primary-soft text-primary" : "border-input bg-transparent text-foreground"}`}>
          {text}
        </button>
      ))}
    </div>
  );
}

export function Box({ title, label = title, tone, children }:
  { title?: string; label?: string; tone?: "done" | "failed" | "waiting"; children: ReactNode }) {
  const edge = tone === "done" ? "!border-status-done" : tone === "failed" ? "!border-status-failed !bg-status-failed-soft" : tone === "waiting" ? "!border-status-waiting" : "";
  return (
    <section aria-label={label} className={`pl-card flex flex-col gap-2.5 p-3.5 ${edge}`}>
      {title && <h2 className="pl-h">{title}</h2>}
      {children}
    </section>
  );
}

export type Ask = "key" | "block" | "delete";
/** The new key, block and delete confirms: nothing is called until the second press. */
export function Confirm({ ask, name, blocked, run, onCancel, onYes }:
  { ask: Ask; name: string; blocked: boolean; run: Run; onCancel: () => void; onYes: () => void }) {
  const [title, text, yes] = {
    key: [`Make a new key for ${name}?`, blocked ? `${name} is blocked. A new key lets it back in.`
      : `The old key stops working now. ${name} cannot use Parley until you give it the new one.`, "Make new key"],
    block: [`Block ${name}?`, `${name} cannot send or receive until you let it back in with a new key. Its messages and approval rules are kept.`, `Block ${name}`],
    delete: [`Delete ${name} for good?`, `${name} loses access and its settings and approval rules are erased. You cannot undo this. Old messages are kept. A new agent named ${name} would see them.`, `Delete ${name}`],
  }[ask];
  return (
    <div className="pl-secret flex flex-col gap-2.5" role="alertdialog" aria-label={title}>
      <div className="pl-h">{title}</div>
      <div className="text-body-sm">{text}</div>
      {run.failure(ask)}
      <div className="flex gap-2">
        <Button variant="outline" className="flex-1" onClick={onCancel}>Cancel</Button>
        {ask === "key" ? <Button className="flex-1" disabled={!!run.busy} onClick={onYes}>{yes}</Button>
          : <button type="button" className="min-h-11 flex-1 rounded-md bg-destructive-solid px-4 text-label font-semibold text-white" disabled={!!run.busy} onClick={onYes}>{yes}</button>}
      </div>
    </div>
  );
}
