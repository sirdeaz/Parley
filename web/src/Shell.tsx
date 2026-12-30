import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type Me } from "./api";
import { Approvals } from "./approvals/Approvals";
import { Agents } from "./agents/Agents";
import { Threads } from "./threads/Threads";
import { AccountScreen } from "./pages/Account";
import { DeliveryScreen } from "./pages/Delivery";
import { SettingsScreen } from "./pages/Settings";
import { UsersScreen } from "./pages/Users";
import { Icon, type IconName } from "./icons";
import { Logo, Button } from "./ui";

type Tab = "approvals" | "threads" | "agents" | "more" | "delivery" | "settings" | "account" | "users";
const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: "approvals", label: "Approvals", icon: "inbox" },
  { id: "threads", label: "Threads", icon: "branch" },
  { id: "agents", label: "Agents", icon: "bot" },
  { id: "more", label: "More", icon: "more" },
];
const SIDE: { id: Tab; label: string; icon: IconName }[] = [
  { id: "approvals", label: "Approvals", icon: "inbox" },
  { id: "threads", label: "Threads", icon: "branch" },
  { id: "agents", label: "Agents", icon: "bot" },
  { id: "delivery", label: "Delivery", icon: "send" },
  { id: "settings", label: "Settings", icon: "sliders" },
  { id: "users", label: "Users", icon: "users" },
  { id: "account", label: "Account", icon: "lock" },
];
const MORE: Tab[] = ["more", "delivery", "settings", "account", "users"];

type InstallEvent = Event & { prompt: () => Promise<unknown> };

function InstallCard() {
  const [ev, setEv] = useState<InstallEvent | null>(null);
  useEffect(() => {
    const h = (e: Event) => { e.preventDefault(); setEv(e as InstallEvent); };
    window.addEventListener("beforeinstallprompt", h);
    return () => window.removeEventListener("beforeinstallprompt", h);
  }, []);
  if (!ev) return null;
  return (
    <div className="pl-list">
      <a href="#install" className="pl-li" onClick={(e) => { e.preventDefault(); void ev.prompt().then(() => setEv(null)); }}>
        <Icon name="plus" size="lg" />
        <div className="main"><div className="t">Install Parley</div><div className="s">Add it to your home screen</div></div>
        <Icon name="right" />
      </a>
    </div>
  );
}

function More({ me, go, onSignOut }: { me: Me; go: (t: Tab) => void; onSignOut: () => void }) {
  const items: { id: Tab; icon: IconName; title: string; sub: string }[] = [
    { id: "delivery", icon: "send", title: "Delivery", sub: "Failures, retries and what is queued" },
    { id: "settings", icon: "sliders", title: "Settings", sub: "Retention, retries and appearance" },
    ...(me.is_owner ? [{ id: "users" as Tab, icon: "users" as IconName, title: "Users", sub: "Who can sign in" }] : []),
    { id: "account", icon: "lock", title: "Account", sub: me.email },
  ];
  return (
    <div className="flex flex-col">
      <div className="pl-appbar"><div className="grow"><h1 className="m-0 text-display">More</h1></div></div>
      <div className="flex flex-col gap-3 px-4">
        <InstallCard />
        <div className="pl-list">
          {items.map((i) => (
            <a key={i.id} href={`#${i.id}`} className="pl-li" onClick={(e) => { e.preventDefault(); go(i.id); }}>
              <Icon name={i.icon} size="lg" />
              <div className="main"><div className="t">{i.title}</div><div className="s">{i.sub}</div></div>
              <Icon name="right" />
            </a>
          ))}
        </div>
        <Button variant="outline" onClick={onSignOut}>Sign out</Button>
      </div>
    </div>
  );
}

export function Shell({ me, insecure, onSignedOut }: { me: Me; insecure: boolean; onSignedOut: () => void }) {
  const [tab, setTab] = useState<Tab>("approvals");
  const [waiting, setWaiting] = useState(0);
  const [thread, setThread] = useState<string | null>(null);
  const onCount = useCallback((n: number) => setWaiting(n), []);

  // Page Down and Space scroll whatever holds focus, and the page itself no longer scrolls on desktop.
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    // A screen may already have put focus on a part of itself.
    if (!main.current?.contains(document.activeElement)) main.current?.focus({ preventScroll: true });
  }, [tab]);

  async function signOut() {
    await api("/auth/logout", { method: "POST" });
    onSignedOut();
  }

  const screen: ReactNode =
    tab === "approvals" ? <Approvals onCount={onCount} onOpenThread={(id) => { setThread(id); setTab("threads"); }} /> :
    tab === "threads" ? <Threads selected={thread} onSelect={setThread} onOpenApprovals={() => setTab("approvals")} /> :
    tab === "agents" ? <Agents me={me} /> :
    tab === "delivery" ? <DeliveryScreen onBack={() => setTab("more")} /> :
    tab === "settings" ? <SettingsScreen me={me} onBack={() => setTab("more")} /> :
    tab === "account" ? <AccountScreen me={me} onBack={() => setTab("more")} /> :
    tab === "users" ? <UsersScreen onBack={() => setTab("more")} /> :
    <More me={me} go={setTab} onSignOut={signOut} />;

  const badge = (id: Tab) => (id === "approvals" && waiting > 0 ? <span className="pl-count pl-count-waiting">{waiting}</span> : null);

  return (
    <div className="flex flex-1 flex-col bg-background text-foreground lg:grid lg:min-h-0 lg:grid-cols-[var(--sidebar-width)_1fr] lg:grid-rows-[minmax(0,1fr)]" data-shell>
      {/* Desktop sidebar (>= 1024px) */}
      <aside className="pl-side hidden lg:flex lg:overflow-y-auto lg:[&>*]:shrink-0">
        <div className="mb-2 px-2 pb-3"><Logo /></div>
        {SIDE.filter((t) => t.id !== "users" || me.is_owner).map((t) => (
          <button key={t.id} type="button" className={`pl-nav ${tab === t.id ? "on" : ""}`} aria-current={tab === t.id ? "page" : undefined} onClick={() => setTab(t.id)}>
            <Icon name={t.icon} size="lg" />{t.label}{badge(t.id)}
          </button>
        ))}
        <div className="mt-auto flex flex-col gap-2 border-t border-border pt-3">
          <div className="truncate px-2 text-caption text-muted-foreground">{me.email}</div>
          <Button variant="outline" small onClick={signOut}>Sign out</Button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col lg:min-h-0">
        {insecure && (
          <div role="status" className="border-b border-status-failed bg-status-failed-soft px-4 py-2 text-body-sm">
            <b>Not secure.</b> This server is on plain HTTP, so your sign-in cookie can be read on the network. Use it only for testing.
          </div>
        )}
        {/* Keyed so that each screen starts at its top. The scroller is full width, so the wheel also works beside the column. */}
        <main key={tab} ref={main} tabIndex={-1} className={`w-full flex-1 outline-none pb-[calc(var(--tabbar-height)+env(safe-area-inset-bottom)+16px)] lg:min-h-0 ${tab === "threads" ? "lg:pb-0" : "lg:overflow-y-auto lg:pb-8 lg:pt-4"}`}>
          <div className={tab === "threads" ? "lg:h-full" : "mx-auto max-w-3xl"}>{screen}</div>
        </main>
      </div>

      {/* Phone tab bar (< 1024px) */}
      <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-10 grid h-[calc(var(--tabbar-height)+env(safe-area-inset-bottom))] grid-cols-4 border-t border-border bg-card pb-[env(safe-area-inset-bottom)] lg:hidden">
        {TABS.map((t) => (
          <button key={t.id} type="button" className={`pl-tab ${tab === t.id || (t.id === "more" && MORE.includes(tab)) ? "on" : ""}`} aria-current={tab === t.id ? "page" : undefined} onClick={() => setTab(t.id)}>
            <Icon name={t.icon} size="xl" />{t.label}{badge(t.id)}
          </button>
        ))}
      </nav>
    </div>
  );
}
