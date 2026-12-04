// The one JSON request helper (there were six copies): the server's own error text when it sends one, else
// "Porchlight answered N". It goes through window.fetch, which auth.ts wraps to sign out on a 401; auth.ts passes its
// unwrapped fetch for /api/auth/* and handles the 401 itself (onError).

export interface HttpOptions {
  method?: string;
  body?: unknown; // sent as JSON when given
  notFound?: string; // the message for a 404 whatever the body says ("Not found": pages tell a gone moment by it)
  fetch?: typeof fetch;
  onError?: (status: number, error: string | undefined) => void;
}

export async function http<T>(url: string, o: HttpOptions = {}): Promise<T> {
  const r = await (o.fetch ?? fetch)(url, {
    method: o.method ?? "GET",
    headers: { accept: "application/json", ...(o.body !== undefined ? { "content-type": "application/json" } : {}) },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  const data = (await r.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!r.ok) {
    o.onError?.(r.status, data?.error);
    throw new Error(r.status === 404 && o.notFound ? o.notFound : (data?.error ?? `Porchlight answered ${r.status}`));
  }
  return (data ?? {}) as T;
}
