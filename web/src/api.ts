export class ApiError extends Error {
  constructor(public status: number, message: string, public retryAfter?: number) {
    super(message);
  }
}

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
  });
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

export type Me = { id: string; email: string; is_owner: boolean };
export type AuthState = { setup_required: boolean; insecure_http: boolean };

export type Risk = "high" | "medium" | "low";
export type Approval = {
  id: string; thread_id: string; from: string; to: string; type: string; risk: Risk;
  payload: Record<string, unknown>; rule: string | null; requested_at: string;
};
export type Decided = Approval & { verdict: "approved" | "rejected"; decided_by: string; decided_at: string };
