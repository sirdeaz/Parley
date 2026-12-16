// Design-system smoke page: shows tokens in use. Replaced by real screens in later PRs.
const chips = [
  ["Open", "status-open"], ["Waiting", "status-waiting"], ["In progress", "status-progress"],
  ["Done", "status-done"], ["Failed", "status-failed"],
] as const;
const chipClass: Record<string, string> = {
  "status-open": "bg-status-open-soft text-status-open",
  "status-waiting": "bg-status-waiting-soft text-status-waiting",
  "status-progress": "bg-status-progress-soft text-status-progress",
  "status-done": "bg-status-done-soft text-status-done",
  "status-failed": "bg-status-failed-soft text-status-failed",
};

export function App() {
  return (
    <main className="mx-auto max-w-xl p-4 space-y-4">
      <h1 className="text-display">Parley</h1>
      <section className="rounded-lg border border-border bg-card p-4 shadow-sm space-y-3">
        <h2 className="text-heading">Design tokens</h2>
        <p className="text-body-sm text-muted-foreground">forge → bosun · <span className="font-mono text-mono-xs">msg_7f3a</span></p>
        <div className="flex flex-wrap gap-2">
          {chips.map(([l, k]) => (
            <span key={k} className={`rounded-sm px-2 py-1 text-label ${chipClass[k]}`}>{l}</span>
          ))}
        </div>
        <button className="min-h-11 rounded-md bg-primary px-4 text-label text-primary-foreground">Approve</button>
      </section>
    </main>
  );
}
