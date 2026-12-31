import { useEffect, useState } from "react";
import { agentPath, api, type Agent } from "../api";
import { Button, Field } from "../ui";
import { NotifyChoice, SaveNotify, TestOutcome, useNotify } from "./notify";
import { Blocks, Box, Caution, chipFor, Confirm, Fold, SecretRow, Snippet, useLive, useRun, useSecrets, type Ask, type Creds, type Header } from "./parts";
import { TemplatePicker } from "./TemplatePicker";
import { helpRequest, httpBase, lookWords, templates } from "./templates";

/** Add an agent's second half, and "Finish setting up": the screen an agent has until it first reaches
 *  Parley. `initial` is the template picked while adding it; Parley does not remember the pick. */
export function SettingUp({ agent, creds, owner, initial, creating, header, onHeard, onToken, onChanged, onDone, onLeave, onDeleted }: {
  agent: Agent; creds: Creds | null; owner: boolean; initial: string | null; header: Header;
  /** Part of adding the agent, rather than a return to finish. */
  creating: boolean;
  onHeard: () => void;
  onToken: (c: Creds | null) => void; onChanged: () => void; onDone: () => void; onLeave: () => void; onDeleted: () => void;
}) {
  const [live, setLive] = useLive(agent);
  const [picked, setPicked] = useState(initial);
  const [parleyInput, setParleyInput] = useState(window.location.origin);
  const [ask, setAsk] = useState<Ask | null>(null);
  const template = templates.find((t) => t.id === picked) ?? null;
  const run = useRun();
  const secrets = useSecrets(agent, creds, owner, run);
  const n = useNotify(agent, live.webhook_url, template, (a) => { setLive(a); onChanged(); });
  const name = agent.name;

  const heard = !!live.set_up;
  useEffect(() => { if (heard) onHeard(); }, [heard]);
  const parley = httpBase(parleyInput);
  const ctx = { name, parley: parley ?? "", address: n.address, fields: n.fields };
  function choose(id: string) {
    if (id === picked) return;
    setPicked(id);
    n.choose(templates.find((t) => t.id === id)!);
  }
  // an app's own message once it is picked, else the general request for help
  const message = template?.request?.(ctx) ?? (parley ? { intro: `Copy this request and paste it into ${name}'s chat.`, text: helpRequest(parley), button: "Copy request", needs: undefined } : null);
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
              : `Setup is finished. You can change things later on ${name}'s page.`}</p>
            <Button onClick={onDone}>Done</Button>
          </Box>
        )}
        {!owner && <div className="pl-cap">Only the owner can change things here.</div>}
        <TemplatePicker value={picked} onChange={choose} />
        {!template ? <div className="pl-cap">Pick the app to see the steps. Not sure? Pick Another app.</div> : <>
          <Box title={`1. Connect ${name} to Parley`}>
            {message?.text ? <>
              <p className="m-0 text-body-sm">{message.intro}</p>
              <Snippet label="setup request" text={message.text} button={message.button} primary />
              {message.needs && <div className="pl-cap">{message.needs}</div>}
            </> : <p className="m-0 text-body-sm">{parley ? "Finish Technical settings in step 2 to get the message." : "Correct the Parley address under Set it up myself instead to get the request."}</p>}
            {template.caution && <Caution name={name} agent={live} title={template.caution.title} text={template.caution.text} />}
            <p className="m-0 text-body-sm">{template.keys?.where ?? `${name} tells you where the access key goes. It works like a password.`}</p>
            {creds ? <>
              <SecretRow label="Access key" kind="key" copy="Copy key" secrets={secrets} run={run} name={template.keys?.names.key} />
              {template.keys && owner && <SecretRow label="Security code" kind="code" copy="Copy code" secrets={secrets} run={run} name={template.keys.names.code} />}
              <div className="pl-cap">Copy the access key before you leave this page. Parley cannot show it again.</div>
            </> : <>
              <div className="pl-cap">{live.revoked ? `${name} is blocked, so its old key no longer works.` : "Parley cannot show the access key again. Use the one you saved, or make a new one."}</div>
              {template.keys && owner && <SecretRow label="Security code" kind="code" copy="Copy code" secrets={secrets} run={run} name={template.keys.names.code} />}
            </>}
            {template.about && parley && <Fold title={template.about.title}><Blocks items={template.about.blocks(ctx)} secrets={secrets} run={run} /></Fold>}
            <Fold title="Set it up myself instead">
              {parley && <Blocks items={template.connect(ctx)} secrets={secrets} run={run} />}
              <Field id="cn-parley" label={`Parley address, as ${name} reaches it`} type="url" className="font-mono text-xs" value={parleyInput} onChange={(e) => setParleyInput(e.target.value)} />
              {!parley && <div className="pl-cap" role="status">Enter a valid HTTP or HTTPS Parley address without credentials, query or fragment.</div>}
            </Fold>
            {owner && (ask === "key" ? <Confirm ask="key" name={name} blocked={live.revoked} run={run} onCancel={() => setAsk(null)} onYes={newKey} />
              : <button type="button" className="self-start border-0 bg-transparent p-0 text-body-sm text-primary underline" onClick={() => setAsk("key")}>
                {live.revoked ? `Let ${name} back in with a new key` : "Lost the key? Make a new one"}
              </button>)}
          </Box>
          <Box title={`2. When should ${name} see a new message?`}>
            <NotifyChoice name={name} owner={owner} template={template} ctx={ctx} n={n} secrets={secrets} run={run} keysAbove={owner} />
            {owner && <SaveNotify n={n} run={run} />}
          </Box>
          <Box title="3. Check that it works">
            {n.wake === "call" ? <>
              <p className="m-0 text-body-sm">Type this in {name}'s chat. This page turns green when Parley hears from {name}.</p>
              <Snippet label="check words" text={lookWords} button="Copy words" />
              {owner && <>
                <Button variant="outline" disabled={!!run.busy || !n.endpoint.url} onClick={() => n.saveAndTest(run)}>{run.busy === "test" ? "Sending…" : "Send a test notice"}</Button>
                <div className="pl-cap">Sending a test saves the address from step 2 first.</div>
                {run.failure("test")}
                {!n.endpoint.url && <div className="pl-cap">Enter the address in step 2 first.</div>}
                <TestOutcome result={n.result} />
              </>}
            </> : <p className="m-0 text-body-sm">Type the words from step 2 in {name}'s chat. This page turns green when Parley hears from {name}.</p>}
            <Fold title="It does not turn green">
              <div className="pl-cap">Check that {name} is running and was restarted after setup, and that the whole key was copied.</div>
              {template.check && <Blocks items={template.check(ctx)} secrets={secrets} run={run} />}
            </Fold>
            {template.last && <>
              <div className="text-body-sm">{template.last.intro}</div>
              <Snippet label={template.last.label} text={template.last.text} />
              <Fold title="What should happen"><div className="pl-cap">{template.last.note}</div></Fold>
            </>}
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
