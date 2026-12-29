import { useEffect, useState } from "react";
import { agentPath, api, type Agent } from "../api";
import { Button, Field } from "../ui";
import { NotifyChoice, SaveNotify, TestOutcome, useNotify } from "./notify";
import { ago, Box, chipFor, Confirm, Fold, SecretRow, SecretSnippet, Snippet, useLive, useRun, useSecrets, type Ask, type Chip, type Creds, type Header } from "./parts";
import { authHeader, httpBase, httpCalls, httpWaitRule, instruction, localProgram, replaceKeyRequest } from "./templates";

/** An agent that is set up: only what Parley holds, the same for every app. */
export function Connection({ agent, creds, owner, header, onToken, onChanged, onDeleted }: {
  agent: Agent; creds: Creds | null; owner: boolean; header: Header;
  onToken: (c: Creds | null) => void; onChanged: () => void; onDeleted: () => void;
}) {
  const [live, setLive] = useLive(agent);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [editing, setEditing] = useState(false);
  const [details, setDetails] = useState(false);
  const [parleyInput, setParleyInput] = useState(window.location.origin);
  const [keyDone, setKeyDone] = useState(false);
  const run = useRun();
  const secrets = useSecrets(agent, creds, owner, run);
  const n = useNotify(agent, live.webhook_url, null, (a) => { setLive(a); onChanged(); });
  const name = agent.name;
  const parley = httpBase(parleyInput);
  const ctx = { name, parley: parley ?? "", address: n.address, fields: n.fields };

  const heardAt = live.last_seen_seconds;
  const delivery = live.last_delivery;
  // of a test just sent and the last message notice, the newer one counts
  const result = n.result && !(delivery && delivery.id > n.result.after) ? n.result : null;
  const failing = !!n.stored && (result ? !result.ok : delivery?.ok === false);
  const newKeyPending = !!creds && heardAt == null;
  const chip: Chip = !live.revoked && newKeyPending ? { text: "Waiting for new key", tone: "waiting" }
    : chipFor({ ...live, set_up: true }, failing);

  const [toAddress, setToAddress] = useState(0);
  useEffect(() => { if (toAddress) document.getElementById("cn-wake")?.focus(); }, [toAddress]);
  function changeAddress() {
    setEditing(true);
    if (n.wake !== "call") n.setWake("call");
    setToAddress((x) => x + 1);
  }

  const newKey = () => run.run("key", async () => {
    const r = await api<Creds & Agent>(agentPath(agent, "/token"), { method: "POST" });
    setAsk(null); setKeyDone(false); setLive(r); onToken(r); onChanged();
  });
  const block = () => run.run("block", async () => {
    setLive(await api<Agent>(agentPath(agent, "/revoke"), { method: "POST" }));
    setAsk(null); onToken(null); onChanged(); // a key shown here is dead now
  });
  const remove = () => run.run("delete", async () => { await api(agentPath(agent), { method: "DELETE" }); onDeleted(); });
  const confirm = ask && <Confirm ask={ask} name={name} blocked={live.revoked} run={run} onCancel={() => setAsk(null)}
    onYes={{ key: newKey, block, delete: remove }[ask]} />;

  if (live.revoked) return (
    <div className="flex flex-col gap-3.5">
      {header(name, chip)}
      <div className="flex flex-col gap-3.5 px-4">
        <Box label="Blocked">
          <p className="m-0 text-body-sm">{name} cannot send or receive messages. Its messages and approval rules are kept.</p>
          {owner && (confirm || <>
            <Button onClick={() => setAsk("key")}>Let {name} back in with a new key</Button>
            <Button variant="reject" onClick={() => setAsk("delete")}>Delete {name}</Button>
          </>)}
        </Box>
      </div>
    </div>
  );

  return (
    <div className="flex flex-col gap-3.5">
      {header(name, chip)}
      <div className="flex flex-col gap-3.5 px-4">
        {failing && (
          <Box label="Problem" tone="failed">
            <h2 className="pl-h">Parley cannot reach {name}</h2>
            <p className="m-0 text-body-sm">New messages are saved, but {name} is not told about them.</p>
            <p className="m-0 text-body-sm">{result?.hint ?? `Check that ${name} is running, then try again.`}</p>
            {owner && <div className="flex flex-wrap gap-2">
              <Button disabled={!!run.busy} onClick={() => n.test(run, "retry")}>{run.busy === "retry" ? "Trying…" : "Try again"}</Button>
              <Button variant="outline" onClick={changeAddress}>Change the address</Button>
            </div>}
            {run.failure("retry")}
            <Fold title="Technical details">
              <div className="pl-cap wrap-anywhere">Address: {n.stored}</div>
              <div className="pl-cap wrap-anywhere">{result ? result.error : delivery?.error}{!result && delivery ? `. Failed ${ago(delivery.seconds_ago)}.` : ""}</div>
            </Fold>
          </Box>
        )}
        <div role="status" className="pl-card flex flex-col gap-1.5 p-3.5 text-body-sm">
          <div>{heardAt != null ? `Parley last heard from ${name} ${ago(heardAt)}.`
            : creds ? `Parley has not heard from ${name} since its key changed.` : `Parley has not heard from ${name} lately.`}</div>
          {!failing && <div>{!n.stored ? `New messages wait until you ask ${name} to look.`
            : result?.ok ? "The test notice just arrived."
            : delivery?.ok ? `The last message notice arrived ${ago(delivery.seconds_ago)}.` : "Parley has no message notice result for this address yet."}</div>}
        </div>

        {creds && heardAt == null && (
          <Box label="New key" tone="waiting">
            <h2 className="pl-h">Copy the new key now</h2>
            <p className="m-0 text-body-sm">Parley shows it only once.</p>
            <SecretRow label="Access key" kind="key" copy="Copy key" secrets={secrets} run={run} />
            <p className="m-0 text-body-sm">Then put it where {name} keeps the old one, and restart {name}. Not sure where? Paste this into {name}'s chat:</p>
            <Snippet label="replace key request" text={replaceKeyRequest} button="Copy request" />
          </Box>
        )}
        {creds && heardAt != null && !keyDone && (
          <Box label="New key in use" tone="done">
            <h2 className="pl-h">{name} is using the new key</h2>
            <Button onClick={() => { setKeyDone(true); onToken(null); }}>Done</Button>
          </Box>
        )}

        <Box label="New messages">
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="pl-h">New messages</h2>
              <div className="pl-cap">{n.stored ? `${name} is told right away.` : `${name} looks only when you ask.`}</div>
            </div>
            {owner && <Button variant="outline" small aria-expanded={editing} onClick={() => setEditing(!editing)}>{editing ? "Close" : "Change"}</Button>}
          </div>
          {editing && <>
            <NotifyChoice name={name} owner={owner} template={null} ctx={ctx} n={n} secrets={secrets} run={run} />
            {n.wake === "call" && <>
              <Button variant="outline" disabled={!!run.busy || !n.endpoint.url} onClick={() => n.saveAndTest(run)}>{run.busy === "test" ? "Sending…" : "Send a test notice"}</Button>
              <div className="pl-cap">Sending a test saves the address first.</div>
              {run.failure("test")}
              <TestOutcome result={result} />
            </>}
            <SaveNotify n={n} run={run} primary />
          </>}
        </Box>

        <Box label="Access key">
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="pl-h">Access key</h2>
              <div className="pl-cap">The password {name} uses for Parley.</div>
            </div>
            {owner && <Button variant="outline" small onClick={() => setAsk("key")}>New key</Button>}
          </div>
          {ask === "key" && confirm}
        </Box>

        <Box label="Technical details">
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="pl-h">Technical details</h2>
              <div className="pl-cap">For whoever looks after {name}.</div>
            </div>
            <Button variant="outline" small aria-label={`${details ? "Close" : "Show"} technical details`} aria-expanded={details} onClick={() => setDetails(!details)}>{details ? "Close" : "Show"}</Button>
          </div>
          {details && <>
            <Field id="cn-parley" label={`Parley address, as ${name} reaches it`} type="url" className="font-mono text-xs" value={parleyInput} onChange={(e) => setParleyInput(e.target.value)} />
            {parley ? <>
              <div className="pl-cap">Parley address for the app (MCP)</div>
              <Snippet label="MCP address" text={`${parley}/mcp`} />
            </> : <div className="pl-cap" role="status">Enter a valid HTTP or HTTPS Parley address without credentials, query or fragment.</div>}
            <div className="pl-cap">Header</div>
            <SecretSnippet label="auth header" kind="key" make={authHeader} secrets={secrets} run={run} />
            <div className="pl-cap">Instruction to give {name}</div>
            <Snippet label="instruction" text={instruction} />
            <div className="pl-cap">After Parley is updated, restart {name}.</div>
            {parley && <Fold title="Other ways to connect">
              <div className="pl-cap">Parley's local program, which adds file attachments. It needs the Parley server package on {name}'s computer.</div>
              <SecretSnippet label="local command config" kind="key" make={(key) => localProgram(parley, key)} secrets={secrets} run={run} />
              <div className="pl-cap">The web API, with the same header on every call, and its instruction:</div>
              <Snippet label="HTTP API calls" text={httpCalls(parley)} />
              <Snippet label="waiting rule for the web API" text={httpWaitRule(parley)} />
            </Fold>}
          </>}
        </Box>

        {owner && <>
          <div>
            <h2 className="pl-h">Stop using {name}</h2>
            <div className="pl-cap">Block keeps {name} so you can let it back in. Delete removes it for good.</div>
          </div>
          {ask === "block" ? confirm : <Button variant="outline" onClick={() => setAsk("block")}>Block {name}</Button>}
          {ask === "delete" ? confirm : <Button variant="reject" onClick={() => setAsk("delete")}>Delete {name}</Button>}
        </>}
      </div>
    </div>
  );
}
