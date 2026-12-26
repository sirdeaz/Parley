import { useEffect, useState } from "react";
import { api, ApiError, type Agent } from "../api";
import { Icon } from "../icons";
import { Alert, Button, Field, Note } from "../ui";

export type Creds = { token: string; webhook_secret: string };
type TestResult = { ok: boolean; status: number | null; error: string | null; hint: string | null };

const PROMPT = "Parley message {id} from {from} in thread {thread_id} (intent: {intent}). Payload: {payload}. " +
  "Use your parley tools: call ack_message, do the work, then reply with send_message " +
  "(to {from}, thread_id {thread_id}, parent_id {id}). read_inbox shows anything you missed.";

export function mcpYaml(parleyUrl: string, token: string) {
  return `mcp_servers:\n  parley:\n    url: ${parleyUrl}/mcp\n    headers:\n      Authorization: "Bearer ${token}"\n`;
}
export function subscribeCommand(secret: string) {
  return `hermes webhook subscribe parley --secret '${secret}' --signature generic --prompt '${PROMPT}' --description 'Parley wake-up'`;
}
export function seenText(s: number | null | undefined) {
  if (s == null) return "Not seen yet";
  if (s < 60) return "Seen just now";
  if (s < 3600) return `Seen ${Math.floor(s / 60)} min ago`;
  return `Seen ${Math.floor(s / 3600)} h ago`;
}

/** navigator.clipboard is absent over plain HTTP away from localhost; the deprecated execCommand still copies there. */
async function copyText(value: string) {
  try { await navigator.clipboard.writeText(value); return true; } catch { /* the older way, below */ }
  const back = document.activeElement as HTMLElement | null;
  const box = document.createElement("textarea");
  box.value = value;
  box.readOnly = true; // keeps a phone's keyboard down
  box.className = "fixed top-0 opacity-0";
  document.body.append(box);
  box.select();
  try { return document.execCommand("copy"); } catch { return false; } finally { box.remove(); back?.focus(); }
}

/** `full` fetches the text to copy when the shown one is `masked`, which stays masked.
 *  `of` names what a copy was of when that is not the shown text, so unmasking keeps the outcome. */
function Snippet({ label, text, of = text, full, masked }: { label: string; text: string; of?: string; full?: () => Promise<string | null>; masked?: boolean }) {
  const [last, setLast] = useState<{ of: string; ok: boolean } | null>(null);
  const copied = last?.of === of ? last.ok : null; // a new token or address was never copied
  async function onCopy() {
    const value = full ? await full() : text;
    if (value === null) return;
    setLast({ of, ok: await copyText(value) });
  }
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-start gap-2">
        <pre aria-label={label} className="pl-payload m-0 min-w-0 flex-1 select-all whitespace-pre-wrap wrap-anywhere">{text}</pre>
        <Button variant="outline" small aria-label={`Copy ${label}`} onClick={onCopy}><Icon name="copy" />{copied ? "Copied" : "Copy"}</Button>
      </div>
      {copied === false && <div className="pl-cap" role="status">Copying did not work in this browser. {masked ? "Press Show, then select the text and copy it." : "Select the text and copy it."}</div>}
    </div>
  );
}

function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="pl-seg flex-wrap" role="group" aria-label={label}>
      {options.map(([id, text]) => <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(id)}>{text}</button>)}
    </div>
  );
}

function Examples({ children }: { children: React.ReactNode }) {
  return (
    <details className="rounded-md border border-border px-3 py-2">
      <summary className="cursor-pointer text-body-sm font-medium text-primary">Ready-made examples</summary>
      <div className="flex flex-col gap-2 pt-2.5">{children}</div>
    </details>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5" aria-label={title}>
      <div className="pl-over">{n}. {title}</div>
      {children}
    </section>
  );
}

/** The same three steps for every agent: the tools, how it hears of messages, and a check. */
export function Connect({ agent, creds, owner, onRotated, onSaved }: {
  agent: Agent; creds: Creds | null; owner: boolean; onRotated?: (c: Creds) => void; onSaved?: () => void;
}) {
  const [parleyInput, setParleyUrl] = useState(window.location.origin);
  const [url, setUrl] = useState(agent.webhook_url ?? "");
  const [stored, setStored] = useState(agent.webhook_url);
  const [wake, setWake] = useState<"call" | "inbox">(agent.webhook_url ? "call" : "inbox");
  const [tools, setTools] = useState<"http" | "local" | "api">("http");
  const [listener, setListener] = useState<"own" | "receiver">("own");
  const [seen, setSeen] = useState<number | null | undefined>(agent.last_seen_seconds);
  const [result, setResult] = useState<TestResult | null>(null);
  const [secret, setSecret] = useState<string | null>(creds?.webhook_secret ?? null);
  const [shown, setShown] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState<{ at: string; text: string } | null>(null);

  useEffect(() => {
    const t = setInterval(async () => {
      try { setSeen((await api<Agent[]>("/agents")).find((a) => a.name === agent.name)?.last_seen_seconds); } catch { /* keep */ }
    }, 4000);
    return () => clearInterval(t);
  }, [agent.name]);

  const parleyUrl = parleyInput.replace(/\/+$/, "");
  const token = creds?.token ?? "YOUR_TOKEN";
  const hidden = owner ? "whsec_••••••••" : "YOUR_SIGNING_SECRET";

  // `at` names the control pressed: its error shows beside it, on a screen too long for one place
  async function run(at: string, fn: () => Promise<void>) {
    setBusy(at); setErr(null);
    try { await fn(); } catch (x) { setErr({ at, text: x instanceof ApiError ? x.message : "Could not reach the server." }); }
    setBusy("");
  }
  const failure = (at: string) => err?.at === at && <Alert>{err.text}</Alert>;
  async function fetchSecret(at: string) {
    if (secret) return secret;
    let value: string | null = null;
    await run(at, async () => {
      value = (await api<{ webhook_secret: string }>(`/agents/${agent.name}/secret`)).webhook_secret;
      setSecret(value);
    });
    return value;
  }
  async function toggleSecret() {
    if (shown) setShown(false);
    else if (await fetchSecret("show")) setShown(true);
  }
  /** A snippet with the signing secret in it: masked until Show, fetched only for Show or Copy. */
  function secretSnippet(label: string, text: (s: string) => string) {
    return (
      <>
        <Snippet label={label} text={text(shown && secret ? secret : hidden)} of={text(hidden)} masked={owner && !shown}
          full={owner ? async () => { const s = await fetchSecret(label); return s && text(s); } : undefined} />
        {failure(label)}
      </>
    );
  }

  const saveUrl = async (value: string) => {
    await api(`/agents/${agent.name}/webhook`, { method: "PUT", body: { webhook_url: value } });
    setStored(value.trim() || null);
    onSaved?.();
  };
  const saveAndTest = () => run("test", async () => {
    setResult(null);
    await saveUrl(url);
    setResult(await api<TestResult>(`/agents/${agent.name}/test`, { method: "POST" }));
  });
  const useInbox = () => run("inbox", async () => { await saveUrl(""); setUrl(""); setResult(null); });
  const replaceToken = () => run("replace", async () => {
    const r = await api<Creds>(`/agents/${agent.name}/token`, { method: "POST" });
    setConfirm(false); setSeen(null); setSecret(r.webhook_secret);
    onRotated?.(r);
  });

  const replaceLabel = agent.revoked ? "Make a new token" : "Replace token";
  const wakeState = !stored ? "off, the agent checks its inbox" : !result ? "not tested" : result.ok ? "test delivered" : "last test failed";
  const secretToggle = owner && (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="pl-cap">Signing secret</span>
        <Button variant="outline" small onClick={toggleSecret}>{shown ? "Hide" : "Show"}</Button>
      </div>
      {failure("show")}
    </>
  );

  return (
    <div className="flex flex-col gap-5 px-4">
      <div className="pl-card flex flex-col gap-2 px-3 py-2.5" role="status">
        <div className="flex items-center gap-2">
          <span className={`pl-chip pl-chip-sm pl-chip-${seen != null ? "done" : "waiting"}`}><span className="pl-dot" aria-hidden />{seenText(seen)}</span>
          <span className="pl-cap">{seen != null ? "The agent has called Parley with its token." : "Turns green once the agent calls Parley."}</span>
        </div>
        <div className="pl-cap">Wake-up: {wakeState}</div>
      </div>

      <Step n={1} title="Give it Parley's tools">
        {creds ? (
          <div className="rounded-md border border-status-done bg-status-done-soft px-3 py-2.5 text-body-sm"><b>New token filled in below.</b> Copy it now. Parley cannot show it again.</div>
        ) : !owner ? (
          <Note>Parley cannot show the current token again. Use the one you saved, or ask the owner.</Note>
        ) : confirm ? (
          <div className="pl-secret flex flex-col gap-2.5" role="alertdialog" aria-label="Confirm">
            <div className="pl-h">{agent.revoked ? `Make a new token for ${agent.name}?` : `Replace ${agent.name}'s token?`}</div>
            <div className="text-body-sm">{agent.revoked ? "It is revoked. A new token lets it connect again." : "The token in use stops working at once."}</div>
            {failure("replace")}
            <div className="flex gap-2">
              <Button variant="outline" className="flex-1" onClick={() => setConfirm(false)}>Cancel</Button>
              <Button className="flex-1" disabled={!!busy} onClick={replaceToken}>{replaceLabel}</Button>
            </div>
          </div>
        ) : (
          <>
            <Note>{agent.revoked ? "This agent is revoked, so its old token no longer works." : "Parley cannot show the current token again. Use the one you saved, or replace it."}</Note>
            <Button variant="outline" onClick={() => setConfirm(true)}><Icon name="key" />{agent.revoked ? replaceLabel : `${replaceLabel}…`}</Button>
          </>
        )}
        <Field id="cn-parley" label="Parley address, as the agent reaches it" type="url" className="font-mono text-xs" value={parleyInput} onChange={(e) => setParleyUrl(e.target.value)} />
        <Choice label="Tools through" value={tools} onChange={setTools} options={[["http", "MCP over HTTP"], ["local", "MCP local command"], ["api", "Plain HTTP API"]]} />
        {tools === "http" && (
          <>
            <div className="pl-cap">Address</div>
            <Snippet label="MCP address" text={`${parleyUrl}/mcp`} />
            <div className="pl-cap">Header</div>
            <Snippet label="auth header" text={`Authorization: Bearer ${token}`} />
          </>
        )}
        {tools === "local" && (
          <>
            <div className="pl-cap">Adds file attachments. Needs the Parley server package on the agent's computer.</div>
            <Snippet label="local command config" text={JSON.stringify({ mcpServers: { parley: { command: "parley-mcp", env: { PARLEY_URL: parleyUrl, PARLEY_TOKEN: token } } } }, null, 2)} />
          </>
        )}
        {tools === "api" && (
          <>
            <div className="pl-cap">Send and read messages without MCP. Same header on every call.</div>
            <Snippet label="HTTP API calls" text={`POST ${parleyUrl}/api/agent/messages\nGET  ${parleyUrl}/api/agent/inbox\nAuthorization: Bearer ${token}`} />
          </>
        )}
        <Examples>
          <div className="pl-cap">Hermes: add to <span className="font-mono">config.yaml</span>, then restart its gateway.</div>
          <Snippet label="Hermes tools config" text={mcpYaml(parleyUrl, token)} />
          <div className="pl-cap">Claude Code: run once on the agent's computer.</div>
          <Snippet label="Claude Code command" text={`claude mcp add --transport http parley ${parleyUrl}/mcp --header "Authorization: Bearer ${token}"`} />
        </Examples>
      </Step>

      <Step n={2} title="Choose how it hears of messages">
        <Choice label="Wake-up" value={wake} onChange={setWake} options={[["call", "Parley calls it"], ["inbox", "It checks its inbox"]]} />
        {wake === "inbox" ? (
          stored ? (
            <>
              <Note>Parley still calls <span className="font-mono wrap-anywhere">{stored}</span> until {owner ? "you save this choice" : "the owner changes it"}.</Note>
              {owner && <Button variant="outline" disabled={!!busy} onClick={useInbox}>Save: stop calling it</Button>}
              {failure("inbox")}
            </>
          ) : <Note>Nothing to set up. The agent reads its inbox when it runs. Parley never starts it.</Note>
        ) : (
          <>
            <Field id="cn-wake" label="Webhook address, as Parley reaches it" type="url" className="font-mono text-xs" placeholder="http://agent.example:9000"
              readOnly={!owner} value={url} onChange={(e) => { setUrl(e.target.value); setResult(null); setErr(null); }} />
            <Choice label="What listens there" value={listener} onChange={setListener} options={[["own", "Its own endpoint"], ["receiver", "Parley's receiver runs a command"]]} />
            {listener === "own" ? (
              <>
                <div className="pl-cap">Parley POSTs each message, signed: HMAC-SHA256 of <span className="font-mono">timestamp.body</span> in <span className="font-mono">X-Webhook-Signature-V2</span>, with <span className="font-mono">X-Webhook-Timestamp</span>.</div>
                {secretToggle}
                {secretSnippet("signing secret", (s) => s)}
                <Examples>
                  <div className="pl-cap">Hermes receives webhooks itself. The address ends in <span className="font-mono">/webhooks/parley</span>, on port 8644 by default. It needs <span className="font-mono">WEBHOOK_ENABLED=true</span> in its <span className="font-mono">.env</span> and one gateway restart. Then create the route:</div>
                  {secretSnippet("Hermes route command", subscribeCommand)}
                </Examples>
              </>
            ) : (
              <>
                <div className="pl-cap">Run next to the agent, from the Parley server package. It listens on 127.0.0.1:9000 unless <span className="font-mono">PARLEY_RECEIVER_HOST</span> or <span className="font-mono">PARLEY_RECEIVER_PORT</span> say otherwise.</div>
                {secretToggle}
                {secretSnippet("receiver command", (s) => `PARLEY_WEBHOOK_SECRET=${s} \\\nPARLEY_WAKE_COMMAND="<command that starts your agent>" \\\nparley-receiver`)}
                <Examples>
                  <div className="pl-cap">Infinitary has its own receiver. Run it next to Infinitary, as the same user.</div>
                  {secretSnippet("Infinitary receiver command", (s) => `PARLEY_WEBHOOK_SECRET=${s} parley-infinitary-receiver`)}
                </Examples>
              </>
            )}
          </>
        )}
      </Step>

      <Step n={3} title="Check it">
        {wake === "inbox" ? (
          <Note>{seen != null ? "Connected. The agent has called Parley." : "Waiting for the agent's first call. Ask it to read its inbox."}</Note>
        ) : !owner ? (
          <Note>Only the owner can save and test the wake-up.</Note>
        ) : (
          <>
            <Button onClick={saveAndTest} disabled={!!busy || !url.trim()}>{busy === "test" ? "Testing…" : "Save and test wake-up"}</Button>
            {failure("test")}
            {!url.trim() && <div className="pl-cap">Enter the webhook address first.</div>}
            {result && (result.ok
              ? <div role="status" className="rounded-md border border-status-done bg-status-done-soft px-3 py-2.5 text-body-sm"><b>Wake-up delivered</b> (HTTP {result.status}). Parley reached the agent and the signature was accepted.</div>
              : <Alert><b>{result.error}</b>{result.hint && <><br />{result.hint}</>}</Alert>)}
          </>
        )}
      </Step>
    </div>
  );
}
