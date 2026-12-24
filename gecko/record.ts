import { formatRecord, settle, STARTED, type Logs, type Recorded } from '../shared/record.ts';
import type { ExtensionRequest } from '../shared/protocol.ts';
import type { Ask, Gecko, Located } from './session.ts';
import { handleWatch } from './watch.ts';

type Req = Extract<ExtensionRequest, { op: 'record' }>;
const KEPT = 5; // as in extension/lib/recorder.ts

// `da record`: the extension has the page events, this the requests and the console. The logs are held here, so they
// outlive a watch that ends before `stop` (idle, tab closed).
export function createRecorder(g: Gecko, ask: Ask) {
  const held = new Map<number, Logs>();
  return {
    async start(req: Extract<Req, { action: 'start' }>, loc: Located): Promise<string> {
      await handleWatch(g, { id: 0, op: 'watch', tab: loc.tabId }, loc);
      await ask({ op: 'record', tab: loc.tabId, action: 'start' });
      const s = g.tabs.get(loc.tabId);
      if (!s) throw new Error('the tab went away while the recording started');
      held.delete(loc.tabId);
      held.set(loc.tabId, { net: s.net, con: s.con });
      if (held.size > KEPT) held.delete(held.keys().next().value!);
      if (req.reload) await handleWatch(g, { id: 0, op: 'watch', tab: loc.tabId, reload: true }, loc);
      return STARTED(loc.tabId);
    },
    // Not through `locate`: the tab may be closed by now.
    async stop(req: Extract<Req, { action: 'stop' }>): Promise<string> {
      // named by URL text, the tab is known only from the answer: the recording started last is the likely one
      const live = typeof req.tab === 'number' ? held.get(req.tab) : [...held.values()].at(-1);
      if (live && [...g.tabs.values()].some((s) => s.net === live.net)) await settle(live);
      const r = await ask<Recorded>({ op: 'record', tab: req.tab, action: 'stop' });
      const logs = held.get(r.tabId);
      held.delete(r.tabId);
      if (!logs) r.notes.push('requests and console are missing: the connection to the browser was restarted during the recording');
      else if (g.tabs.get(r.tabId)?.net !== logs.net) r.notes.push('requests and console end before stop: the watch ended (unwatch, 15 minutes without a command, or the tab was closed); "da req" cannot show these requests');
      return formatRecord(r, logs ?? { net: { entries: () => [] }, con: { entries: () => [] } }, Date.now(), req.raw);
    },
  };
}
