import { useEffect, useState } from "react";
import { api, ApiError, type Agent } from "../api";
import { Icon } from "../icons";
import { Alert, Button, Field } from "../ui";

export type Creds = { token: string; webhook_secret: string };
type TestResult = { ok: boolean; status: number | null; error: string | null; hint: string | null };

const PROMPT = "Parley message {id} from {from} in thread {thread_id} (intent: {intent}). Payload: {payload}. " +
  "Use your parley tools: call ack_message, do the work, then reply with send_message " +
  "(to {from}, thread_id {thread_id}, parent_id {id}). read_inbox shows anything you missed.";

export function mcpYaml(parleyUrl: string, token: string) {
  return `mcp_servers:\n  parley:\n    url: ${parleyUrl.replace(/\/+$/, "")}/mcp\n    headers:\n      Authorization: "Bearer ${token}"\n`;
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

async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); } catch { /* clipboard blocked: the text stays selectable */ }
}

function Snippet({ label, text }: { label: string; text: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <pre aria-label={label} className="pl-payload m-0 whitespace-pre-wrap break-all select-all">{text}</pre>
      <Button variant="outline" small onClick={async () => { await copy(text); setDone(true); }}><Icon name="copy" />{done ? "Copied" : `Copy ${label.toLowerCase()}`}</Button>
    </div>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5">
      <div className="pl-over">{n}. {title}</div>
      {children}
    </section>
  );
}

/** Guided connection: the tools (MCP), the wake-up (webhook), and a check that both work. */
export function Connect({ agent, creds, owner, onRotated }: {
  agent: Agent; creds: Creds | null; owner: boolean; onRotated?: (c: Creds) => void;
}) {
  const [parleyUrl, setParleyUrl] = useState(window.location.origin);
  const [hermesUrl, setHermesUrl] = useState(agent.webhook_url ? agent.webhook_url.replace(/\/webhooks\/parley$/, "") : "http://127.0.0.1:8644");
  const [kind, setKind] = useState<"hermes" | "other">("hermes");
  const [seen, setSeen] = useState<number | null | undefined>(agent.last_seen_seconds);
  const [result, setResult] = useState<TestResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    const t = setInterval(async () => {
      try { setSeen((await api<Agent[]>("/agents")).find((a) => a.name === agent.name)?.last_seen_seconds); } catch { /* keep */ }
    }, 4000);
    return () => clearInterval(t);
  }, [agent.name]);

  const wake = `${hermesUrl.trim().replace(/\/+$/, "")}/webhooks/parley`;
  async function saveAndTest() {
    setBusy(true); setErr(""); setResult(null);
    try {
      if (kind === "hermes") await api(`/agents/${agent.name}/webhook`, { method: "PUT", body: { webhook_url: wake } });
      setResult(await api<TestResult>(`/agents/${agent.name}/test`, { method: "POST" }));
    } catch (x) { setErr(x instanceof ApiError ? x.message : "Could not reach the server."); }
    setBusy(false);
  }
  async function newToken() {
    setErr("");
    try {
      const r = await api<Creds>(`/agents/${agent.name}/token`, { method: "POST" });
      onRotated?.(r);
    } catch (x) { setErr(x instanceof ApiError ? x.message : "Could not reach the server."); }
  }

  return (
    <div className="flex flex-col gap-5 px-4">
      {err && <Alert>{err}</Alert>}
      <div className="pl-card flex items-center gap-2 px-3 py-2.5" role="status">
        <span className={`pl-chip pl-chip-sm pl-chip-${seen != null ? "done" : "waiting"}`}><span className="pl-dot" aria-hidden />{seenText(seen)}</span>
        <span className="pl-cap">{seen != null ? "The agent has called Parley with its token." : "Turns green once the agent calls Parley."}</span>
      </div>

      <div className="pl-tabs" role="tablist" aria-label="Agent type">
        {([["hermes", "Hermes"], ["other", "Other agent"]] as const).map(([id, label]) => (
          <button key={id} role="tab" aria-selected={kind === id} type="button" onClick={() => setKind(id)}
            className="border-0 bg-transparent px-0 py-2 text-label font-semibold"
            style={{ borderBottom: kind === id ? "2px solid var(--primary)" : "2px solid transparent" }}>{label}</button>
        ))}
      </div>

      {!creds ? (
        <div className="flex flex-col gap-2">
          <p className="m-0 text-sm text-muted-foreground">Parley only keeps a hash of the token, so it cannot show it again. {owner ? "Make a new one and the steps below fill in. The old token stops working." : "Ask the owner."}</p>
          {owner && <Button onClick={newToken}><Icon name="key" />Make a new token</Button>}
        </div>
      ) : (
        <>
          <Step n={1} title="Give the agent its tools">
            <Field id="cn-parley" label="Parley address, as the agent reaches it" type="url" className="font-mono text-xs" value={parleyUrl} onChange={(e) => setParleyUrl(e.target.value)} />
            {kind === "hermes" ? (
              <>
                <div className="pl-cap">Add to Hermes' <span className="font-mono">config.yaml</span>, then restart its gateway. Nothing to install.</div>
                <Snippet label="Tools config" text={mcpYaml(parleyUrl, creds.token)} />
              </>
            ) : (
              <>
                <div className="pl-cap">Any MCP client that speaks streamable HTTP: point it at this address with this header.</div>
                <Snippet label="MCP address" text={`${parleyUrl.replace(/\/+$/, "")}/mcp`} />
                <Snippet label="Auth header" text={`Authorization: Bearer ${creds.token}`} />
              </>
            )}
          </Step>

          <Step n={2} title="Let Parley wake the agent">
            {kind === "hermes" ? (
              <>
                <Field id="cn-hermes" label="Hermes webhook address, as Parley reaches it" type="url" className="font-mono text-xs" value={hermesUrl} onChange={(e) => setHermesUrl(e.target.value)} />
                <div className="pl-cap">Once, Hermes needs <span className="font-mono">WEBHOOK_ENABLED=true</span> in its <span className="font-mono">.env</span> and a gateway restart. Then create the route:</div>
                <Snippet label="Wake route command" text={subscribeCommand(creds.webhook_secret)} />
              </>
            ) : (
              <>
                <Field id="cn-wake" label="Webhook URL (optional)" type="url" className="font-mono text-xs" value={hermesUrl} onChange={(e) => setHermesUrl(e.target.value)} />
                <div className="pl-cap">Parley POSTs each message there, signed with the secret below. Without a URL the agent reads its inbox instead.</div>
                <Snippet label="Signing secret" text={creds.webhook_secret} />
              </>
            )}
          </Step>
        </>
      )}

      {owner && (
        <Step n={3} title="Check it">
          <Button onClick={saveAndTest} disabled={busy || !hermesUrl.trim()}>{busy ? "Testing…" : kind === "hermes" ? "Save and test wake-up" : "Test webhook"}</Button>
          {result && (result.ok
            ? <div role="status" className="rounded-md border border-status-done bg-status-done-soft px-3 py-2.5 text-body-sm"><b>Wake-up delivered</b> (HTTP {result.status}). Parley can reach the agent and the signature was accepted.</div>
            : <Alert><b>{result.error}</b>{result.hint && <><br />{result.hint}</>}</Alert>)}
        </Step>
      )}
    </div>
  );
}
