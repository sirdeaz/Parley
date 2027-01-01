// The extra headers Parley sends with each wake-up, such as a key the agent's app asks for.
import { useState } from "react";
import { agentPath, api, type Agent } from "../api";
import { Button, Field } from "../ui";
import { Fold, type Run } from "./parts";

export function WakeHeaders({ agent, owner, run, onSaved, unsavedAddress }:
  { agent: Agent; owner: boolean; run: Run; onSaved: (a: Agent) => void; unsavedAddress: boolean }) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  // the values shown right now; one not in here is masked and was not fetched for this screen
  const [shown, setShown] = useState<Record<string, string>>({});
  const names = agent.wake_headers ?? [];
  const hide = (header: string) => setShown(({ [header]: _, ...rest }) => rest);
  const put = (header: string, to: string | null) => api<Agent>(agentPath(agent, "/headers"), { method: "PUT", body: { name: header, value: to } });
  const show = (header: string) => run.run("header", async () => {
    const r = await api<{ wake_headers: Record<string, string> }>(agentPath(agent, "/secret"));
    setShown((s) => ({ ...s, [header]: r.wake_headers[header] }));
  });
  const save = () => run.run("header", async () => {
    onSaved(await put(name.trim(), value));
    hide(name.trim()); setName(""); setValue("");
  });
  const remove = (header: string) => run.run("header", async () => { onSaved(await put(header, null)); hide(header); });
  return (
    <Fold title={`Extra headers (only if ${agent.name}'s app asks for a key)`}>
      <div className="pl-cap">Parley sends these with every notice to {agent.name}. Their values are secrets.</div>
      {names.map((header) => (
        <div key={header} className="flex flex-wrap items-center gap-2">
          <span className="pl-cap min-w-0 flex-1 wrap-anywhere">{header}: <span className="font-mono" aria-label={`Value of ${header}`}>{shown[header] ?? "••••••••"}</span></span>
          {owner && <>
            <Button variant="outline" small aria-label={`${shown[header] === undefined ? "Show" : "Hide"} ${header}`} onClick={() => (shown[header] === undefined ? show(header) : hide(header))}>{shown[header] === undefined ? "Show" : "Hide"}</Button>
            <Button variant="reject" small aria-label={`Remove ${header}`} disabled={!!run.busy} onClick={() => remove(header)}>Remove</Button>
          </>}
        </div>
      ))}
      {owner ? <>
        {/* saving that address deletes what is saved here, a key typed for the new one included */}
        {unsavedAddress && <div className="pl-cap text-status-waiting" role="status">Save the new address first. Moving to another server removes saved headers.</div>}
        <Field id="cn-header-name" label="Header name" placeholder="Authorization" autoComplete="off" spellCheck={false} value={name} onChange={(e) => setName(e.target.value)} />
        <Field id="cn-header-value" label="Header value" type="password" autoComplete="new-password" value={value} onChange={(e) => setValue(e.target.value)} />
        {/* the screen's own Save and test buttons leave these two fields behind */}
        {(name || value) && <div className="pl-cap text-status-waiting" role="status">Not saved yet. Press Save header.</div>}
        <Button variant="outline" disabled={!!run.busy || !name.trim() || !value} onClick={save}>Save header</Button>
        {run.failure("header")}
      </> : !names.length && <div className="pl-cap">None. Only the owner can add one.</div>}
    </Fold>
  );
}
