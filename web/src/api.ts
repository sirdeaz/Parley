export class ApiError extends Error {
  constructor(public status: number, message: string, public retryAfter?: number) {
    super(message);
  }
}

// changes made from this page that have been answered
let writes = 0;

// Dashboard calls use the session cookie; state-changing calls need the CSRF header (spec 3.6).
export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? "GET";
  const res = await fetch(`/api/ui${path}`, {
    method,
    credentials: "same-origin",
    headers: {
      ...(method !== "GET" ? { "X-Parley-CSRF": "1" } : {}),
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  }).finally(() => { if (method !== "GET") writes++; });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const j = await res.json();
      detail = typeof j.detail === "string" ? j.detail : detail;
    } catch { /* not json */ }
    const ra = res.headers.get("retry-after");
    throw new ApiError(res.status, detail, ra ? Number(ra) : undefined);
  }
  return res.json() as Promise<T>;
}

/** The agents, or null when a change made here was answered after they were asked for: such a list may show
 *  an agent as it was, and its old key as heard from. */
export async function readAgents(): Promise<Agent[] | null> {
  const asked = writes;
  const list = await api<Agent[]>("/agents");
  return asked === writes ? list : null;
}

export type Me = { id: string; email: string; is_owner: boolean };
export type AuthState = { setup_required: boolean; insecure_http: boolean };

export type Risk = "high" | "medium" | "low";
export type Approval = {
  id: string; thread_id: string; from: string; to: string; type: string; risk: Risk;
  payload: Record<string, unknown>; rule: string | null; requested_at: string;
};
export type Decided = Approval & { verdict: "approved" | "rejected"; decided_by: string; decided_at: string };

export type ThreadStatus = "open" | "waiting_approval" | "in_progress" | "done" | "failed";
export type ThreadRow = {
  id: string; status: ThreadStatus; subject: string; intent: string; from: string; to: string;
  messages: number; agents: string[]; waiting: boolean; failed: boolean; updated_at: string; created_at: string;
};
export type Att = { id: string; filename: string; content_type: string; size: number };
export type ThreadMsg = {
  id: string; thread_id: string; parent_id: string | null; from: string; to: string; intent: string;
  payload: Record<string, unknown>; state: string; attempts: number; last_error: string | null;
  approval: "auto" | "waiting" | "approved" | "rejected"; approval_rule: string | null; decided_by: string | null;
  attachments: Att[]; created_at: string; delivered_at: string | null;
};
export type ThreadDetail = ThreadRow & { items: ThreadMsg[] };

export type AgentMode = "strict" | "ask_types" | "auto";
export type Agent = { id: string; name: string; webhook_url: string | null; revoked: boolean; approval_mode: AgentMode; approval_rules: Record<string, "ask" | "auto">; last_seen_seconds?: number | null;
  /** It has reached Parley at least once; until then it has the setting-up screen. */
  set_up?: boolean;
  /** Names of the extra headers sent with each wake-up; the values are secrets and are asked for apart. */
  wake_headers?: string[];
  /** The newest attempt to tell it of a message at its current address. */
  last_delivery?: { id: number; ok: boolean; error: string | null; seconds_ago: number } | null };

/** Names the agent by ID too: a deleted agent's name can be taken again, and a screen left open must not
 *  act on the newcomer. */
export const agentPath = (a: Agent, sub = "") => `/agents/${a.name}${sub}?id=${a.id}`;

export type Delivery = { id: string; thread_id: string; from: string; to: string; type: string; kind: "failed" | "retrying" | "queued"; state: string; attempts: number; last_error: string | null; created_at: string };
export type UserRow = { id: string; email: string; is_owner: boolean };
