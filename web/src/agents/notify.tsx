// When an agent sees a new message: the choice and what each way needs, the same on both screens.
import { useState } from "react";
import { agentPath, api, type Agent } from "../api";
import { Alert, Button, Field } from "../ui";
import { Choice, Fold, SecretRow, SecretSnippet, Snippet, type Run, type Secrets } from "./parts";
import { helperCommand, lookWords, timerExample } from "./templates";
import { WakeHeaders } from "./WakeHeaders";

export type Wake = "call" | "inbox";
export type Listener = "agent" | "helper";
/** `url` is the address tried; `after` the newest message notice Parley knew of when the test ran. */
export type TestResult = { ok: boolean; status: number | null; error: string | null; hint: string | null; url: string; after: number };

/** What is chosen on screen. Parley saves one thing of it: the address it calls, or none. `saved` is that
 *  address as Parley has it now. */
export function useNotify(agent: Agent, saved: string | null, onSaved: (a: Agent) => void) {
  const [wake, setWake] = useState<Wake>(saved ? "call" : "inbox");
  const [address, setAddressValue] = useState(saved ?? "");
  const [listener, setListener] = useState<Listener>("agent");
  const [result, setResult] = useState<TestResult | null>(null);
  const [done, setDone] = useState(false);
  // headers the last change of address made Parley delete
  const [removed, setRemoved] = useState<string[]>([]);
  const [seen, setSeen] = useState(saved);
  // saved here or in another tab: an untouched draft follows it, an edited one stays
  if (saved !== seen) {
    setSeen(saved);
    if (address === (seen ?? "")) {
      setAddressValue(saved ?? "");
      if (wake === (seen ? "call" : "inbox")) setWake(saved ? "call" : "inbox");
    }
  }

  const edit = () => { setResult(null); setDone(false); };
  const url = address.trim();
  async function put(url: string) {
    const a = await api<Agent & { removed_headers?: string[] }>(agentPath(agent, "/webhook"), { method: "PUT", body: { webhook_url: url } });
    // a second save of the same address removes nothing and must not clear what the first one said
    if (a.removed_headers?.length) setRemoved(a.removed_headers);
    onSaved(a);
  }
  return {
    agent, stored: saved, wake, address, url, listener, done,
    /** Removed with the old address and not saved again since. */
    removed: removed.filter((r) => !agent.wake_headers?.some((h) => h.toLowerCase() === r.toLowerCase())),
    result: result && result.url === saved ? result : null,
    /** A changed header makes the last test result history. */
    changed: (a: Agent) => { edit(); onSaved(a); },
    setWake: (w: Wake) => { setWake(w); edit(); },
    setAddress: (v: string) => { setAddressValue(v); edit(); },
    setListener: (l: Listener) => { setListener(l); edit(); },
    /** Saves what is on screen; choosing to be asked removes the address. */
    save: (run: Run, at = "save") => run.run(at, async () => {
      setDone(false);
      await put(wake === "call" ? url : "");
      if (wake === "inbox") setAddressValue("");
      setResult(null); setDone(true);
    }),
    saveAndTest: (run: Run, at = "test") => run.run(at, async () => {
      setResult(null); setDone(false);
      await put(url);
      setResult(await api<TestResult>(agentPath(agent, "/test"), { method: "POST" }));
    }),
    test: (run: Run, at: string) => run.run(at, async () => {
      setResult(await api<TestResult>(agentPath(agent, "/test"), { method: "POST" }));
    }),
  };
}
export type Notify = ReturnType<typeof useNotify>;

export function TestOutcome({ result }: { result: TestResult | null }) {
  if (!result) return null;
  if (result.ok) return <div role="status" className="rounded-md border border-status-done bg-status-done-soft px-3 py-2.5 text-body-sm"><b>The test notice arrived.</b> It does not show that the agent has read or answered anything.</div>;
  return (
    <>
      <Alert><b>The test notice did not arrive.</b><br />{result.hint ?? "Check that the agent's app is running, then try again."}</Alert>
      <Fold title="What went wrong, in technical words"><div className="pl-cap wrap-anywhere">{result.error}</div></Fold>
    </>
  );
}

export function NotifyChoice({ name, owner, n, secrets, run }:
  { name: string; owner: boolean; n: Notify; secrets: Secrets; run: Run }) {
  const viaHelper = n.listener === "helper";
  const option = (wake: Wake, title: string, text: string) => (
    <button type="button" aria-pressed={n.wake === wake} onClick={() => n.setWake(wake)}
      className={`flex w-full flex-col gap-0.5 rounded-md border px-3.5 py-2.5 text-left text-foreground ${n.wake === wake ? "border-primary bg-primary-soft" : "border-input bg-transparent"}`}>
      <span className="text-label font-semibold">{title}</span>
      <span className="pl-cap">{text}</span>
    </button>
  );
  return (
    <>
      <div className="flex flex-col gap-2" role="group" aria-label={`When ${name} sees a new message`}>
        {option("call", "Right away", `Parley tells ${name} as soon as a message arrives. Needs an address for ${name}.`)}
        {option("inbox", "Only when you ask", `Messages wait until you ask ${name} to look. Nothing to set up.`)}
      </div>
      {n.wake === "call" ? (
        <>
          <Field id="cn-wake" label={viaHelper ? `Address of ${name}'s helper` : `Address where Parley can reach ${name}`} type="url"
            placeholder={viaHelper ? "http://agent.example:9000" : "http://agent.example:8644"} readOnly={!owner} value={n.address}
            onChange={(e) => n.setAddress(e.target.value)} />
          <div className="pl-cap">Do not know it? {name} may tell you once it is set up, or ask whoever looks after its computer.</div>
          <Fold title={viaHelper ? `Technical settings (uses a helper that starts ${name})` : "Technical settings"}>
            <div className="pl-cap">Who receives Parley's notice?</div>
            <Choice<Listener> label="Who receives Parley's notice" value={n.listener} onChange={n.setListener}
              options={[["agent", `${name} itself`], ["helper", `A helper that starts ${name}`]]} />
            {viaHelper ? <>
              <div className="pl-cap">The helper, also called a receiver, runs on {name}'s computer, port 9000. Leave it running:</div>
              <SecretSnippet label="helper command" kind="code" make={helperCommand(name)} secrets={secrets} run={run} />
              <div className="pl-cap">It comes with the Parley server package. If Parley is on another computer, also set <span className="font-mono">PARLEY_RECEIVER_HOST</span>; <span className="font-mono">PARLEY_RECEIVER_PORT</span> changes the port.</div>
            </> : <div className="pl-cap">{name} needs a webhook at that address that checks the security code. Parley POSTs each message, signed: HMAC-SHA256 of <span className="font-mono">timestamp.body</span> in <span className="font-mono">X-Webhook-Signature-V2</span>, with <span className="font-mono">X-Webhook-Timestamp</span>.</div>}
            <SecretRow label="Security code (signing secret)" kind="code" copy="Copy code" secrets={secrets} run={run} />
          </Fold>
          <WakeHeaders agent={n.agent} owner={owner} run={run} onSaved={n.changed} unsavedAddress={!!n.stored && n.url !== n.stored} />
        </>
      ) : (
        <>
          <div className="text-body-sm"><b>What you do:</b> when you want {name} to look, type this in its chat.</div>
          <Snippet label="words to type" text={lookWords} button="Copy words" />
          <div className="text-body-sm text-status-waiting">If nobody asks, {name} does not see new messages.</div>
          <Fold title={`Make ${name} look on a timer`}>
            <div className="pl-cap">Only if {name}'s app has a timer. In Claude Code, while it stays open:</div>
            <Snippet label="timer command" text={timerExample} />
          </Fold>
          {n.stored && <div className="pl-cap">Parley still tells {name} right away, at <span className="font-mono wrap-anywhere">{n.stored}</span>, until {owner ? "you save this choice" : "the owner changes it"}.</div>}
        </>
      )}
      {n.removed.length > 0 && <div className="pl-cap text-status-waiting" role="status">
        Parley removed {n.removed.length > 1 ? "the saved extra headers" : "the saved extra header"} {n.removed.join(", ")}, so a key does not reach a server it was not saved for. If {name} still needs {n.removed.length > 1 ? "them" : "it"}, save {n.removed.length > 1 ? "them" : "it"} again under Extra headers.
      </div>}
    </>
  );
}

/** Stores the choice without sending anything to the agent. */
export function SaveNotify({ n, run, primary }: { n: Notify; run: Run; primary?: boolean }) {
  const nothing = n.wake === "inbox" ? !n.stored : !n.url;
  return (
    <>
      {(n.wake === "call" || n.stored) && <Button variant={primary ? "primary" : "outline"} disabled={!!run.busy || nothing} onClick={() => n.save(run)}>
        {n.wake === "inbox" ? "Save: stop telling it" : "Save"}
      </Button>}
      {run.failure("save")}
      {n.done && <div className="pl-cap text-status-done" role="status">Saved.</div>}
    </>
  );
}
