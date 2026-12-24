import { formatRecord, settle, STARTED, type Logs } from '../../shared/record.ts';
import type { ExtensionRequest } from '../../shared/protocol.ts';
import { ended, handleCdp, keepFailedBodies, logsOf } from './cdp.ts';
import { dropEvents, startEvents, stopEvents } from './recorder.ts';

type Req = Extract<ExtensionRequest, { op: 'record' }>;
const held = new Map<number, Logs & { off(): void }>(); // one per recording: replaced by the next start, removed by stop

// `da record` on Chrome: page events from the content script, requests and console from a watch that `stop` leaves running for `da req`.
export async function startRecord(req: Extract<Req, { action: 'start' }>, tab: chrome.tabs.Tab): Promise<string> {
  const tabId = tab.id!;
  await handleCdp({ id: 0, op: 'watch', tab: tabId }, tabId);
  await startEvents(tab);
  const logs = logsOf(tabId);
  if (!logs) throw (dropEvents(tabId), new Error('the debugger was detached while the recording started; try again'));
  held.get(tabId)?.off();
  held.set(tabId, { ...logs, off: keepFailedBodies(tabId) });
  if (req.reload) await handleCdp({ id: 0, op: 'watch', tab: tabId, reload: true }, tabId);
  return STARTED(tabId);
}

export async function stopRecord(tabId: number, raw?: boolean): Promise<string> {
  const logs = held.get(tabId);
  if (logs && logsOf(tabId)?.net === logs.net) await settle(logs);
  const r = stopEvents(tabId);
  held.delete(tabId);
  logs?.off();
  if (logs && logsOf(tabId)?.net !== logs.net) r.notes.push(`requests and console end before stop: ${ended.has(tabId) ? `cut off at ${ended.get(tabId)}` : 'the watch ended (unwatch, or the tab was closed)'}; "da req" cannot show these requests`);
  return formatRecord(r, logs ?? { net: { entries: () => [] }, con: { entries: () => [] } }, Date.now(), raw);
}
