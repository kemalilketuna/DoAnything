// What the extension's sync (extension/lib/sync.ts) and `da sync` (host/da.ts) share.
export type Summary = { pushed: number; pulled: number; conflicts: number; errors: string[] };
export type SyncStatus = { time: number; summary?: Summary; error?: string };
// The reply to the `sync` op. summary: null = the run is still going (the reply must come within the host's request timeout).
export type SyncReply = { configured: boolean; status: SyncStatus | null; summary?: Summary | null; gated: { id: string; reasons: string[] }[]; conflicts: string[] };

// https, or http for localhost only; the stored form has no trailing slash.
export function checkUrl(u: string): string {
  let x: URL;
  try {
    x = new URL(u);
  } catch {
    throw new Error(`invalid URL: ${u}`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname);
  if (x.protocol !== 'https:' && !(x.protocol === 'http:' && local)) throw new Error('URL must be https (http only for localhost)');
  return x.origin + x.pathname.replace(/\/+$/, '');
}

export const conflictIds = (ids: string[]) => ids.filter((i) => /-conflict(-\d+)?$/.test(i));
