import { errMsg } from '../../shared/error.ts';
import { WATCH_MS } from '../../shared/protocol.ts';
import { addEvent, validEvent, type Recorded } from '../../shared/record.ts';
import { makeSerial } from './serial.ts';

// The page events of `da record`, the same on Chrome and Zen/Firefox. Requests and console come from the debugger there
// (cdp.ts) or the DevTools server (gecko/record.ts).
const SCRIPT = 'da-record';
const FILE = 'content-scripts/record.js';
const KEPT = 5; // recordings held at once, ended ones included

type Rec = Recorded & { on: boolean; timer: ReturnType<typeof setTimeout> };
const recs = new Map<number, Rec>();
const serial = makeSerial();

// Registered while anything records: pages and frames loaded meanwhile get it before their own code runs.
const register = () => serial(async () => {
  const want = [...recs.values()].some((r) => r.on);
  const have = (await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT] })).length > 0;
  if (want && !have) await chrome.scripting.registerContentScripts([{ id: SCRIPT, js: [FILE], matches: ['<all_urls>'], matchOriginAsFallback: true, allFrames: true, runAt: 'document_start', persistAcrossSessions: false }]);
  if (!want && have) await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT] });
});

// Stops listening; what was recorded stays until `stop` or the next `start`.
function end(r: Rec, why?: string): void {
  if (!r.on) return;
  r.on = false;
  clearTimeout(r.timer);
  if (why) r.notes.push(`page events end at ${new Date().toTimeString().slice(0, 8)}: ${why}`);
  void register().catch(() => {});
  // Every frame's next event would be answered with `false` too; this is so nothing is left in a page nobody touches.
  void chrome.scripting.executeScript({ target: { tabId: r.tabId, allFrames: true }, func: () => (globalThis as { __daRecord?: () => void }).__daRecord?.() }).catch(() => {});
}

export const hasRecord = (tabId: number) => recs.has(tabId);

export async function startEvents(tab: chrome.tabs.Tab): Promise<void> {
  const tabId = tab.id!;
  if (recs.get(tabId)?.on) throw new Error(`already recording: run "da record stop ${tabId}" first`);
  recs.delete(tabId);
  if (recs.size >= KEPT) {
    const old = [...recs.values()].find((r) => !r.on);
    if (!old) throw new Error(`${KEPT} tabs are being recorded already: stop one first (${[...recs.keys()].join(', ')})`);
    recs.delete(old.tabId);
  }
  const r: Rec = { tabId, startedAt: Date.now(), url: tab.url ?? '', events: [], dropped: 0, notes: [], on: true, timer: setTimeout(() => end(r, `a recording lasts ${WATCH_MS / 60_000} minutes at most`), WATCH_MS) };
  recs.set(tabId, r);
  try {
    await register();
  } catch (e) {
    dropEvents(tabId);
    throw e;
  }
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: [FILE], injectImmediately: true })
    .catch((e) => r.notes.push(`clicks and typing are not recorded on the page that was open at start (${errMsg(e)}); pages opened after it are`));
}

export function stopEvents(tabId: number): Recorded {
  const r = recs.get(tabId);
  if (!r) throw new Error(`tab ${tabId} is not being recorded: run "da record start ${tabId}" first`);
  end(r);
  recs.delete(tabId);
  const { on: _on, timer: _timer, ...out } = r;
  return out;
}

// A start that failed later on: as if it had never been.
export function dropEvents(tabId: number): void {
  const r = recs.get(tabId);
  if (r) (end(r), recs.delete(tabId));
}

export function initRecorder(): void {
  void register().catch(() => {}); // left registered by an earlier worker
  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (m?.da !== 'record' || sender.id !== chrome.runtime.id || sender.tab?.id === undefined) return false;
    const r = recs.get(sender.tab.id);
    reply(!!r?.on);
    const e = r?.on && validEvent(m.event);
    if (!e) return false;
    if (!sender.frameId) delete e.frame;
    else if (e.kind === 'page' || e.kind === 'loaded') return false;
    else e.frame = sender.url ?? '(unknown)';
    addEvent(r, e);
    return false;
  });
  // An address change without a page load, and pages no script may run on.
  chrome.tabs.onUpdated.addListener((id, c) => {
    const r = recs.get(id);
    if (r?.on && c.url) addEvent(r, { t: Date.now(), kind: 'address', url: c.url });
  });
  chrome.tabs.onCreated.addListener((t) => {
    const r = t.openerTabId === undefined ? undefined : recs.get(t.openerTabId);
    const url = t.pendingUrl || t.url;
    if (r?.on) addEvent(r, { t: Date.now(), kind: 'new tab', detail: `id ${t.id}`, ...(url && url !== 'about:blank' ? { url } : {}) });
  });
  chrome.tabs.onRemoved.addListener((id) => { const r = recs.get(id); if (r) end(r, 'the tab was closed'); });
}
