export type Session = { token: string; who: string; role: string } | null;

export async function call<T = any>(path: string, opts: { method?: string; body?: unknown; token?: string } = {}): Promise<{ status: number; body: T }> {
  const r = await fetch(`/api${path}`, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text as any }; }
}

export const inr = (paise: number) => `₹${(Number(paise) / 100).toLocaleString("en-IN")}`;
export const when = (s?: string | null) => (s ? new Date(s).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "");
