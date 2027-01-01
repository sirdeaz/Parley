import { useEffect, useState } from "react";
import { api, type ThreadDetail, type ThreadMsg } from "../api";
import { Icon } from "../icons";
import { Avatar, StatusChip, bytes, formatTimestamp, hueFor } from "../parts";
import { Alert, Button } from "../ui";

const SYSTEM = "parley";

function text(m: ThreadMsg): string {
  for (const k of ["summary", "text", "message", "title"]) {
    const v = m.payload[k];
    if (typeof v === "string" && v) return v;
  }
  return m.intent;
}

// When a payload has both a summary and a longer text, show the text in full below the summary.
function fullText(m: ThreadMsg): string | null {
  const s = m.payload.summary, t = m.payload.text;
  return typeof s === "string" && s && typeof t === "string" && t && t !== s ? t : null;
}

function extra(m: ThreadMsg): [string, string][] {
  return Object.entries(m.payload).filter(([k]) => !["summary", "text", "message", "title"].includes(k))
    .map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]);
}

function Attachments({ items }: { items: ThreadMsg["attachments"] }) {
  if (!items.length) return null;
  return (
    <div className="pl-atts">
      {items.map((a) => (
        <a key={a.id} className="pl-att" href={`/api/ui/attachments/${a.id}`} download={a.filename}>
          <span className="th"><Icon name="file" /></span>
          <span className="min-w-0"><div className="nm">{a.filename}</div><div className="mt">{a.content_type.split("/").pop()} · {bytes(a.size)}</div></span>
        </a>
      ))}
    </div>
  );
}

function SystemNote({ m, onRetry, onOpenApprovals }: { m: ThreadMsg; onRetry: (id: string) => void; onOpenApprovals: () => void }) {
  const p = m.payload as Record<string, string | number | null>;
  if (m.intent === "delivery.failed") {
    return (
      <div className="pl-sys pl-sys-failed" role="status">
        <Icon name="alert" />
        <div className="flex-1">
          <b>Not delivered to {String(p.to)}</b>
          <span className="why">{String(p.attempts)} attempt{Number(p.attempts) === 1 ? "" : "s"} · {String(p.error ?? "no error text")}</span>
          <div className="acts"><Button small variant="outline" onClick={() => onRetry(String(p.message_id))}>Retry now</Button></div>
        </div>
      </div>
    );
  }
  if (m.intent === "approval.rejected") {
    return (
      <div className="pl-sys pl-sys-approval">
        <Icon name="hand" />
        <div><b>Rejected by {String(p.rejected_by)} · <span className="inline-block max-w-full">{formatTimestamp(m.created_at)}</span></b>
          <span className="why">{String(p.intent)} to {String(p.to)}{p.reason ? ` · ${p.reason}` : ""}</span></div>
      </div>
    );
  }
  return <div className="pl-sys pl-sys-info pl-cap text-center"><span>{m.intent} · <span className="inline-block max-w-full">{formatTimestamp(m.created_at)}</span></span></div>;
}

function Message({ m, onRetry, onOpenApprovals }: { m: ThreadMsg; onRetry: (id: string) => void; onOpenApprovals: () => void }) {
  if (m.from === SYSTEM) return <SystemNote m={m} onRetry={onRetry} onOpenApprovals={onOpenApprovals} />;
  const lines = extra(m);
  const full = fullText(m);
  return (
    <>
      <div className="pl-msg">
        <Avatar name={m.from} />
        <div>
          <div className="pl-msg-head"><b>{m.from}</b><span className="to">→ {m.to}</span><span className="pl-cap">{formatTimestamp(m.created_at)}</span></div>
          <div className={full ? "pl-msg-body font-semibold" : "pl-msg-body"}>{text(m)}</div>
          {full && <div className="pl-msg-body" style={{ whiteSpace: "pre-wrap" }}>{full}</div>}
          {lines.length > 0 && <div className="pl-payload mt-2">{lines.map(([k, v]) => <div key={k}><span className="k">{k}: </span>{v}</div>)}</div>}
          <div className="mt-2"><Attachments items={m.attachments} /></div>
        </div>
      </div>
      {m.approval === "waiting" && (
        <div className="pl-sys pl-sys-approval">
          <Icon name="hand" />
          <div className="flex-1"><b>Waiting for you · {m.intent}</b><span className="why">rule: {m.approval_rule}</span>
            <div className="acts"><Button small onClick={onOpenApprovals}>Open in Approvals</Button></div></div>
        </div>
      )}
      {(m.approval === "approved" || m.approval === "rejected") && m.decided_by && (
        <div className="pl-sys pl-sys-approval"><div><b>{m.approval === "approved" ? "Approved" : "Rejected"} by {m.decided_by}</b><span className="why">rule: {m.approval_rule}</span></div></div>
      )}
    </>
  );
}

function Branch({ head, all, ctx, depth }: { head: ThreadMsg; all: ThreadMsg[]; ctx: Ctx; depth: number }) {
  const [open, setOpen] = useState(true);
  const members = descendants(head, all);
  // as on the thread list: an undelivered notice does not mean the lane's work failed
  const failed = members.some((x) => x.state === "failed" && x.from !== SYSTEM);
  const waiting = members.some((x) => x.approval === "waiting");
  const lane = hueFor(head.to);
  return (
    <div className={`pl-branch lane-${lane}`} data-open={open}>
      <button type="button" className="pl-branch-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron" className="chev" />
        <Avatar name={head.to} small /><span className="min-w-0 truncate">{head.to} · {head.intent}</span>
        <span className="sum whitespace-nowrap">{members.length} msg{members.length > 1 ? "s" : ""}
          {failed ? <StatusChip status="failed" small /> : waiting ? <StatusChip status="waiting_approval" small /> : null}</span>
      </button>
      <div className="pl-branch-body"><Nodes list={[head]} all={all} ctx={ctx} depth={depth} /></div>
    </div>
  );
}

type Order = "latest" | "oldest";
type Ctx = { onRetry: (id: string) => void; onOpenApprovals: () => void; order: Order };

function descendants(m: ThreadMsg, all: ThreadMsg[]): ThreadMsg[] {
  const kids = all.filter((x) => x.parent_id === m.id);
  return [m, ...kids.flatMap((k) => descendants(k, all))];
}

/** One message, then its replies: a single reply continues in line, several replies split into lanes. */
/** Branches are ordered by their last message, as the Threads list is by last activity. */
function lastActivity(m: ThreadMsg, all: ThreadMsg[]): string {
  return descendants(m, all).reduce((a, x) => (x.created_at > a ? x.created_at : a), m.created_at);
}
export function byActivity(list: ThreadMsg[], all: ThreadMsg[], order: Order): ThreadMsg[] {
  const sign = order === "latest" ? -1 : 1;
  return [...list].sort((a, b) => sign * lastActivity(a, all).localeCompare(lastActivity(b, all)));
}

const MAX_INDENT = 3; // deeper replies stay in line so a long back-and-forth does not squeeze against the edge

function Nodes({ list, all, ctx, depth = 0 }: { list: ThreadMsg[]; all: ThreadMsg[]; ctx: Ctx; depth?: number }) {
  return (
    <>
      {list.map((m) => {
        const kids = byActivity(all.filter((x) => x.parent_id === m.id), all, ctx.order);
        return (
          <div key={m.id}>
            <Message m={m} onRetry={ctx.onRetry} onOpenApprovals={ctx.onOpenApprovals} />
            {kids.length === 1 && (depth < MAX_INDENT
              ? <div className="pl-reply"><Nodes list={kids} all={all} ctx={ctx} depth={depth + 1} /></div>
              : <Nodes list={kids} all={all} ctx={ctx} depth={depth} />)}
            {kids.length > 1 && (
              <>
                <div className="pl-fork"><Icon name="branch" />Split into {kids.length} branches</div>
                {kids.map((k) => <Branch key={k.id} head={k} all={all} ctx={ctx} depth={depth} />)}
              </>
            )}
          </div>
        );
      })}
    </>
  );
}

export function ThreadView({ id, onBack, onOpenApprovals, onChanged }:
  { id: string; onBack?: () => void; onOpenApprovals: () => void; onChanged?: () => void }) {
  const [t, setT] = useState<ThreadDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [doneError, setDoneError] = useState("");
  const [order, setOrder] = useState<Order>("latest");

  const load = async () => {
    try { setT(await api<ThreadDetail>(`/threads/${id}`)); setMissing(false); } catch { setMissing(true); }
  };
  useEffect(() => {
    setT(null);
    setDoneError("");
    load();
    const i = setInterval(load, 4000);
    return () => clearInterval(i);
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function retry(messageId: string) {
    await api(`/messages/${messageId}/retry`, { method: "POST" });
    load();
  }

  async function markDone() {
    setDoneError("");
    try { await api(`/threads/${id}/done`, { method: "POST" }); } catch (e) {
      setDoneError(`Not marked done: ${(e as Error).message}`);
    }
    load();
    onChanged?.(); // the list beside this view would otherwise show the old status until its next poll
  }

  if (missing && !t) return <div className="p-4 text-sm text-muted-foreground">This thread no longer exists. It may have passed the retention period.</div>;
  if (!t) return null;
  const roots = t.items.filter((m) => !m.parent_id || !t.items.some((x) => x.id === m.parent_id));

  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex items-start gap-1 px-4 py-2">
        {onBack && <Button variant="ghost" className="-ml-3 w-11 !px-0 lg:hidden" aria-label="Back" onClick={onBack}><Icon name="back" size="lg" /></Button>}
        <div className="min-w-0 flex-1">
          <div className="truncate pl-h">{t.subject}</div>
          <div className="mt-1 flex flex-wrap items-center gap-2"><StatusChip status={t.status} small /><span className="pl-cap">{t.from} → {t.to}</span>
            {t.status !== "done" && <Button variant="outline" small className="ml-auto max-lg:min-h-11" onClick={markDone}>Mark done</Button>}
          </div>
        </div>
      </div>
      {doneError && <div className="px-4 pb-2"><Alert>{doneError}</Alert></div>}
      <label className="flex items-center gap-2 px-4 pb-2 text-sm text-muted-foreground">
        Sort by
        <select value={order} onChange={(e) => setOrder(e.target.value as Order)} aria-label="Message order"
          className="rounded-md border border-border bg-transparent px-2 py-1 text-foreground">
          <option value="latest">Latest activity</option>
          <option value="oldest">Oldest activity</option>
        </select>
      </label>
      <div className="px-4 pb-6 pl-lanes">
        <Nodes list={byActivity(roots, t.items, order)} all={t.items} ctx={{ onRetry: retry, onOpenApprovals, order }} />
      </div>
    </div>
  );
}
