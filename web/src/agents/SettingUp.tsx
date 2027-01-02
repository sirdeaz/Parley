import { useEffect, useState } from "react";
import { agentPath, api, type Agent } from "../api";
import { Button, Field } from "../ui";
import { NotifyChoice, SaveNotify, TestOutcome, useNotify } from "./notify";
import { Blocks, Box, Caution, Choice, chipFor, Confirm, Fold, SecretRow, SecretSnippet, Snippet, useLive, useRun, useSecrets, type Ask, type Creds, type Header } from "./parts";
import { authHeader, examples, helpRequest, httpBase, httpCalls, httpWaitRule, localProgram, lookWords, publicHttps, shortWaitRule, waitRule } from "./templates";

/** Add an agent's second half, and "Finish setting up": the screen an agent has until it first reaches
 *  Parley. */
export function SettingUp({ agent, creds, owner, creating, header, onHeard, onToken, onChanged, onDone, onLeave, onDeleted }: {
  agent: Agent; creds: Creds | null; owner: boolean; header: Header;
  /** Part of adding the agent, rather than a return to finish. */
  creating: boolean;
  onHeard: () => void;
  onToken: (c: Creds | null) => void; onChanged: () => void; onDone: () => void; onLeave: () => void; onDeleted: () => void;
}) {
  const [live, setLive] = useLive(agent);
  // Parley cannot tell where an agent runs, so it asks, and only when the answer changes what is offered
  const [runs, setRuns] = useState<"own" | "online" | null>(null);
  const [parleyInput, setParleyInput] = useState(window.location.origin);
  const [ask, setAsk] = useState<Ask | null>(null);
  // which template is shown; not saved, and picking it again is one click
  const [appName, setAppName] = useState<string | null>(null);
  const app = examples.find((x) => x.name === appName);
  const run = useRun();
  const secrets = useSecrets(agent, creds, owner, run);
  const n = useNotify(live, live.webhook_url, (a) => { setLive(a); onChanged(); });
  const name = agent.name;

  const heard = !!live.set_up;
  useEffect(() => { if (heard) onHeard(); }, [heard]);
  const parley = httpBase(parleyInput);
  const ctx = { name, parley: parley ?? "", address: n.address };
  const unreachable = !!parley && !publicHttps(parley);
  const ask_where = unreachable && app?.online === undefined;
  const where = app?.online === undefined ? runs : app.online ? "online" : "own";
  const cut_off = unreachable && where === "online";
  // nothing that names the address is offered until Parley knows the agent can reach it
  const offer = parley && (!unreachable || where === "own") ? parley : null;
  const start = app && offer ? app.start({ ...ctx, parley: offer }) : [];
  const extra = app && offer ? app.blocks({ ...ctx, parley: offer }) : [];
  const hasKey = start.some((b) => b.value?.kind === "key");
  const pick = (next: string) => {
    setAppName(next);
    const wake = examples.find((x) => x.name === next)!.wake;
    if (!n.stored && !n.url) n.setWake(wake);
  };
  const newKey = () => run.run("key", async () => {
    const r = await api<Creds & Agent>(agentPath(agent, "/token"), { method: "POST" });
    setAsk(null); setLive(r); onToken(r);
  });
  const block = () => run.run("block", async () => {
    setLive(await api<Agent>(agentPath(agent, "/revoke"), { method: "POST" }));
    setAsk(null); onToken(null); // a key shown here is dead now
  });
  const remove = () => run.run("delete", async () => { await api(agentPath(agent), { method: "DELETE" }); onDeleted(); });

  return (
    <div className="flex flex-col gap-3.5">
      {header(`Set up ${name}`, heard && !live.revoked ? { text: "Connected", tone: "done" } : chipFor(live))}
      <div className="flex flex-col gap-3.5 px-4">
        {heard && (
          <Box label="Connected" tone="done">
            <h2 className="pl-h">{name} is connected</h2>
            <p className="m-0 text-body-sm">{n.wake === "call" && !n.stored
              ? `Parley has heard from ${name}. Still to do: save its address in step 2.`
              : n.wake === "inbox" && !n.stored
                ? `Setup is finished. ${name} looks when you ask. To have Parley tell it right away, save its address in step 2.`
                : `Setup is finished. You can change things later on ${name}'s page.`}</p>
            <Button onClick={onDone}>Done</Button>
          </Box>
        )}
        {!owner && <div className="pl-cap">Only the owner can change things here.</div>}
        <Box title={`Which app is ${name}?`}>
          <Choice label={`Which app is ${name}?`} value={appName} onChange={pick} options={examples.map((x): [string, string] => [x.name, x.name])} />
        </Box>
        {app && <>
        <Box title={`1. Connect ${name} to Parley`}>
          {ask_where && <>
            <p className="m-0 text-body-sm">Where does {name} run?</p>
            <Choice label={`Where does ${name} run?`} value={runs} onChange={setRuns}
              options={[["own", "On my computer or network"], ["online", "In an online service, such as an OpenAI Dot"]]} />
          </>}
          {cut_off && <div className="pl-secret flex flex-col gap-1.5" role="alert">
            <div className="text-body-sm font-semibold">{name} cannot reach Parley at this address.</div>
            {app.unreachable ? <Blocks items={app.unreachable} secrets={secrets} run={run} />
              : <div className="text-body-sm">An online service can only reach a public address that starts with https. Ask whoever looks after Parley for one and enter it below, or for a tunnel into their network.</div>}
          </div>}
          {!parley && <p className="m-0 text-body-sm">Correct the Parley address below to get the request.</p>}
          <Blocks items={start} secrets={secrets} run={run} />
          <Caution agent={live} />
          {!hasKey && (creds ? <SecretRow label="Access key" kind="key" copy="Copy key" secrets={secrets} run={run} />
            : <div className="pl-cap">{live.revoked ? `${name} is blocked, so its old key no longer works.` : "Parley cannot show the access key again. Use the one you saved, or make a new one."}</div>)}
          {creds && <div className="pl-cap">Copy the access key before you leave this page. Parley cannot show it again.</div>}
          {offer && <>
            {extra.length > 0 && <Fold title={`More for ${app.name}`}><Blocks items={extra} secrets={secrets} run={run} /></Fold>}
            <Fold title="Set it up myself instead">
              <div className="pl-cap">Put these in the app's connection settings (MCP).</div>
              <Snippet label="MCP address" text={`${offer}/mcp`} />
              <SecretSnippet label="auth header" kind="key" make={authHeader} secrets={secrets} run={run} />
              <div className="pl-cap">Or run Parley's local program, which adds file attachments. It needs the Parley server package on that computer.</div>
              <SecretSnippet label="local command config" kind="key" make={(key) => localProgram(offer, key)} secrets={secrets} run={run} />
              <div className="pl-cap">Or call the web API, with the same header on every call:</div>
              <Snippet label="HTTP API calls" text={httpCalls(offer)} />
              <div className="pl-cap">Add this line to the agent's instructions, so an answer comes back to the chat that asked.</div>
              <Snippet label="waiting instruction" text={shortWaitRule} />
              <Fold title="Exact waiting rule (optional)">
                <div className="pl-cap">For an agent that does not wait with the line alone.</div>
                <Snippet label="waiting rule" text={waitRule} />
                <div className="pl-cap">For an agent that uses the web API:</div>
                <Snippet label="waiting rule for the web API" text={httpWaitRule(offer)} />
              </Fold>
            </Fold>
          </>}
          <Fold title="Parley's address">
            <Field id="cn-parley" label={`Parley address, as ${name} reaches it`} type="url" className="font-mono text-xs" value={parleyInput} onChange={(e) => setParleyInput(e.target.value)} />
            {!parley && <div className="pl-cap" role="status">Enter a valid HTTP or HTTPS Parley address without credentials, query or fragment.</div>}
          </Fold>
          {owner && (ask === "key" ? <Confirm ask="key" name={name} blocked={live.revoked} run={run} onCancel={() => setAsk(null)} onYes={newKey} />
            : <button type="button" className="self-start border-0 bg-transparent p-0 text-body-sm text-primary underline" onClick={() => setAsk("key")}>
              {live.revoked ? `Let ${name} back in with a new key` : "Lost the key? Make a new one"}
            </button>)}
        </Box>
          <Box title={`2. When should ${name} see a new message?`}>
            <NotifyChoice name={name} owner={owner} n={n} secrets={secrets} run={run} />
            {owner && <SaveNotify n={n} run={run} />}
          </Box>
          <Box title="3. Check that it works">
            {n.wake === "call" ? <>
              <p className="m-0 text-body-sm">Type this in {name}'s chat. This page turns green when Parley hears from {name}.</p>
              <Snippet label="check words" text={lookWords} button="Copy words" />
              {owner && <>
                <Button variant="outline" disabled={!!run.busy || !n.address.trim()} onClick={() => n.saveAndTest(run)}>{run.busy === "test" ? "Sending…" : "Send a test notice"}</Button>
                <div className="pl-cap">Sending a test saves the address from step 2 first.</div>
                {run.failure("test")}
                {!n.address.trim() && <div className="pl-cap">Enter the address in step 2 first.</div>}
                <TestOutcome result={n.result} />
              </>}
            </> : <p className="m-0 text-body-sm">Type the words from step 2 in {name}'s chat. This page turns green when Parley hears from {name}.</p>}
            <Fold title="It does not turn green">
              <div className="pl-cap">Check that {name} is running and was restarted after setup, and that the whole key was copied.</div>
              <div className="pl-cap">For a real round trip, send a harmless read-only request from another Parley agent, and see that {name} replies in the same thread. A test notice or a recent call alone does not show that.</div>
            </Fold>
          </Box>
        </>}
        {!heard && <Button variant="outline" onClick={onLeave}>Finish later</Button>}
        {owner && !creating && !live.revoked && (ask === "block" ? <Confirm ask="block" name={name} blocked={false} run={run} onCancel={() => setAsk(null)} onYes={block} />
          : <Button variant="outline" onClick={() => setAsk("block")}>Block {name}</Button>)}
        {owner && (ask === "delete" ? <Confirm ask="delete" name={name} blocked={live.revoked} run={run} onCancel={() => setAsk(null)} onYes={remove} />
          : <Button variant="reject" onClick={() => setAsk("delete")}>Delete {name}</Button>)}
      </div>
    </div>
  );
}
