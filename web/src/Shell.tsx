import { useCallback, useState, type ReactNode } from "react";
import { api, type Me } from "./api";
import { Approvals } from "./approvals/Approvals";
import { Agents } from "./agents/Agents";
import { Threads } from "./threads/Threads";
import { Icon, type IconName } from "./icons";
import { Logo, Button } from "./ui";

type Tab = "approvals" | "threads" | "agents" | "more";
const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: "approvals", label: "Approvals", icon: "inbox" },
  { id: "threads", label: "Threads", icon: "branch" },
  { id: "agents", label: "Agents", icon: "bot" },
  { id: "more", label: "More", icon: "more" },
];

function Soon({ title }: { title: string }) {
  return (
    <div className="px-4 pt-3">
      <h1 className="m-0 text-display">{title}</h1>
      <p className="mt-2 text-sm text-muted-foreground">This screen is built in a following step.</p>
    </div>
  );
}

function More({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  return (
    <div className="flex flex-col gap-3 px-4 pt-3">
      <h1 className="m-0 text-display">More</h1>
      <div className="pl-card p-4">
        <div className="pl-over">Signed in as</div>
        <div className="mt-1 text-body">{me.email}{me.is_owner ? " · owner" : ""}</div>
      </div>
      <Button variant="outline" onClick={onSignOut}>Sign out</Button>
    </div>
  );
}

export function Shell({ me, insecure, onSignedOut }: { me: Me; insecure: boolean; onSignedOut: () => void }) {
  const [tab, setTab] = useState<Tab>("approvals");
  const [waiting, setWaiting] = useState(0);
  const [thread, setThread] = useState<string | null>(null);
  const onCount = useCallback((n: number) => setWaiting(n), []);

  async function signOut() {
    await api("/auth/logout", { method: "POST" });
    onSignedOut();
  }

  const screen: ReactNode =
    tab === "approvals" ? <Approvals onCount={onCount} onOpenThread={(id) => { setThread(id); setTab("threads"); }} /> :
    tab === "threads" ? <Threads selected={thread} onSelect={setThread} onOpenApprovals={() => setTab("approvals")} /> :
    tab === "agents" ? <Agents me={me} /> :
    <More me={me} onSignOut={signOut} />;

  const badge = (id: Tab) => (id === "approvals" && waiting > 0 ? <span className="pl-count pl-count-waiting">{waiting}</span> : null);

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground lg:grid lg:grid-cols-[var(--sidebar-width)_1fr]">
      {/* Desktop sidebar (>= 1024px) */}
      <aside className="pl-side hidden lg:flex lg:min-h-dvh">
        <div className="mb-2 px-2 pb-3"><Logo /></div>
        {TABS.filter((t) => t.id !== "more").map((t) => (
          <button key={t.id} type="button" className={`pl-nav ${tab === t.id ? "on" : ""}`} aria-current={tab === t.id ? "page" : undefined} onClick={() => setTab(t.id)}>
            <Icon name={t.icon} size="lg" />{t.label}{badge(t.id)}
          </button>
        ))}
        <div className="mt-auto flex flex-col gap-2 border-t border-border pt-3">
          <div className="truncate px-2 text-caption text-muted-foreground">{me.email}</div>
          <Button variant="outline" small onClick={signOut}>Sign out</Button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {insecure && (
          <div role="status" className="border-b border-status-failed bg-status-failed-soft px-4 py-2 text-body-sm">
            <b>Not secure.</b> This server is on plain HTTP, so your sign-in cookie can be read on the network. Use it only for testing.
          </div>
        )}
        <main className={`w-full flex-1 ${tab === "threads" ? "" : "mx-auto max-w-3xl"} pb-[calc(var(--tabbar-height)+env(safe-area-inset-bottom)+16px)] lg:pb-8 lg:pt-4`}>{screen}</main>
      </div>

      {/* Phone tab bar (< 1024px) */}
      <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-10 grid h-[calc(var(--tabbar-height)+env(safe-area-inset-bottom))] grid-cols-4 border-t border-border bg-card pb-[env(safe-area-inset-bottom)] lg:hidden">
        {TABS.map((t) => (
          <button key={t.id} type="button" className={`pl-tab ${tab === t.id ? "on" : ""}`} aria-current={tab === t.id ? "page" : undefined} onClick={() => setTab(t.id)}>
            <Icon name={t.icon} size="xl" />{t.label}{badge(t.id)}
          </button>
        ))}
      </nav>
    </div>
  );
}
