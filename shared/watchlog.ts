import { consoleText } from './consolelog.ts';
import type { createConsoleLog } from './consolelog.ts';
import { netJson, netLines } from './netlog.ts';
import type { NetEntry, NetLog } from './netlog.ts';
import type { ExtensionRequest } from './protocol.ts';

export const notWatched = (tabId: number, why = '') => new Error(`tab ${tabId} is not watched: run "da watch ${tabId}" first${why}`);

export function requestEntry(net: NetLog, n: number, tabId: number): NetEntry {
  const e = net.get(n);
  if (!e) throw new Error(`no request #${n} in the log (run "da net ${tabId} --all")`);
  return e;
}

// `da net` and `da console` read the same buffered logs on every browser.
export function readLog(
  req: Extract<ExtensionRequest, { op: 'net' | 'console' }>,
  log: { net: NetLog; con: ReturnType<typeof createConsoleLog> },
): string {
  if (req.op === 'console') return consoleText(log.con, req.clear, req.raw);
  return req.json ? netJson(log.net.entries(), req) : netLines(log.net.entries(), req);
}
