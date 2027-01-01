// Parley parts: AgentAvatar, Route, StatusChip, RiskTag (ported markup from the design system).
import { Icon } from "./icons";
import type { Risk } from "./api";

const HUES = ["teal", "violet", "ochre", "rose"] as const;

/** Stable identity hue per agent name (avatar ink and ground only). */
export function hueFor(name: string): (typeof HUES)[number] {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return HUES[h % HUES.length];
}

export function Avatar({ name, small }: { name: string; small?: boolean }) {
  return <span className={`pl-av ${small ? "pl-av-sm" : ""} pl-av-${hueFor(name)}`} title={name}>{name.slice(0, 2)}</span>;
}

export function Route({ from, to }: { from: string; to: string }) {
  return (
    <span className="pl-route">
      <Avatar name={from} small />{from}
      <Icon name="arrow" />
      <Avatar name={to} small />{to}
    </span>
  );
}

const RISK_LABEL: Record<Risk, string> = { high: "High risk", medium: "Medium risk", low: "Low risk" };
const RISK_ICON = { high: "alert", medium: "zap", low: "shield" } as const;

export function RiskTag({ risk }: { risk: Risk }) {
  return <span className={`pl-risk pl-risk-${risk}`}><Icon name={RISK_ICON[risk]} />{RISK_LABEL[risk]}</span>;
}

export function Chip({ tone, children, small }: { tone: "open" | "waiting" | "progress" | "done" | "failed"; children: string; small?: boolean }) {
  return <span className={`pl-chip ${small ? "pl-chip-sm" : ""} pl-chip-${tone}`}><span className="pl-dot" />{children}</span>;
}

function withTimeZone(iso: string): string {
  // The API sends UTC without a zone marker in some fields; treat bare timestamps as UTC.
  return /[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + "Z";
}

export function ago(iso: string, now = Date.now()): string {
  const t = Date.parse(withTimeZone(iso));
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

const STATUS_TONE = { open: "open", waiting_approval: "waiting", in_progress: "progress", done: "done", failed: "failed" } as const;
export const STATUS_LABEL = { open: "Open", waiting_approval: "Waiting approval", in_progress: "In progress", done: "Done", failed: "Failed" } as const;

export function StatusChip({ status, small }: { status: keyof typeof STATUS_TONE; small?: boolean }) {
  return <Chip tone={STATUS_TONE[status]} small={small}>{STATUS_LABEL[status]}</Chip>;
}

export function formatTimestamp(iso: string, now = new Date()): string {
  const t = new Date(withTimeZone(iso));
  const today = t.getFullYear() === now.getFullYear() && t.getMonth() === now.getMonth() && t.getDate() === now.getDate();
  const time: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };
  return today
    ? t.toLocaleTimeString(undefined, time)
    : t.toLocaleString(undefined, { ...time, year: "numeric", month: "short", day: "numeric" });
}

export function bytes(n: number): string {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}
