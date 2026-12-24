import test from 'node:test';
import assert from 'node:assert/strict';
import { hasRecord, initRecorder, startEvents, stopEvents } from './recorder.ts';

const event = () => { const fns: any[] = []; return { addListener: (f: any) => void fns.push(f), fire: (...a: any[]) => fns.map((f) => f(...a)) }; };
const onMessage = event(), onUpdated = event(), onCreated = event(), onRemoved = event();
let scripts: any[] = [];
const ran: any[] = [];
let refuse = false;
(globalThis as any).chrome = {
  runtime: { id: 'me', onMessage }, tabs: { onUpdated, onCreated, onRemoved },
  scripting: {
    getRegisteredContentScripts: async () => scripts,
    registerContentScripts: async (s: any[]) => void scripts.push(...s),
    unregisterContentScripts: async () => void (scripts = []),
    executeScript: async (o: any) => { ran.push(o); if (refuse) throw new Error('Cannot access this page'); return []; },
  },
};
initRecorder();
const tick = () => new Promise((r) => setTimeout(r, 5));
const say = (tab: number | undefined, e: object, o: object = {}) => { let go: unknown; onMessage.fire({ da: 'record', event: { t: Date.now(), ...e } }, { id: 'me', frameId: 0, tab: tab && { id: tab }, ...o }, (v: unknown) => (go = v)); return go; };

test('events of the recorded tab only, with their frame; the content script is registered only meanwhile', async () => {
  await startEvents({ id: 1, url: 'http://a/' } as chrome.tabs.Tab);
  assert.deepEqual(scripts.map((s) => [s.id, s.allFrames, s.runAt, s.persistAcrossSessions]), [['da-record', true, 'document_start', false]]);
  assert.deepEqual(ran.at(-1).files, ['content-scripts/record.js']);
  await assert.rejects(startEvents({ id: 1, url: 'http://a/' } as chrome.tabs.Tab), /already recording: run "da record stop 1" first/);
  assert.equal(say(1, { kind: 'click', target: 'b', frame: 'forged' }), true);
  assert.equal(say(1, { kind: 'click', target: 'f' }, { frameId: 7, url: 'http://b/' }), true);
  assert.equal(say(1, { kind: 'loaded' }, { frameId: 7, url: 'http://b/' }), true); // a frame's load is no event
  assert.equal(say(2, { kind: 'click' }), false); // another tab: its script goes away
  assert.equal(say(1, { kind: 'click' }, { id: 'other' }), undefined); // another extension
  assert.equal(say(undefined, { kind: 'click' }), undefined); // no tab: one of our own pages
  onUpdated.fire(1, { url: 'http://a/next' });
  onUpdated.fire(2, { url: 'http://x/' });
  onCreated.fire({ id: 9, openerTabId: 1, pendingUrl: 'http://a/new' });
  const r = stopEvents(1);
  assert.deepEqual(r.events.map(({ t: _t, ...e }) => e), [{ kind: 'click', target: 'b' }, { kind: 'click', target: 'f', frame: 'http://b/' }, { kind: 'address', url: 'http://a/next' }, { kind: 'new tab', detail: 'id 9', url: 'http://a/new' }]);
  assert.deepEqual(Object.keys(r).sort(), ['dropped', 'events', 'notes', 'startedAt', 'tabId', 'url']);
  await tick();
  assert.deepEqual(scripts, []);
  assert.equal(say(1, { kind: 'click' }), false);
  assert.throws(() => stopEvents(1), /tab 1 is not being recorded: run "da record start 1" first/);
});

test('a closed tab keeps its events until stop; a page no script may run on is said', async () => {
  refuse = true;
  await startEvents({ id: 3, url: 'chrome://x/' } as chrome.tabs.Tab);
  refuse = false;
  say(3, { kind: 'click', target: 'b' });
  onRemoved.fire(3);
  say(3, { kind: 'click', target: 'late' });
  assert.equal(hasRecord(3), true);
  const r = stopEvents(3);
  assert.deepEqual(r.events.map((e) => e.target), ['b']);
  assert.match(r.notes[0]!, /not recorded on the page that was open at start \(Cannot access this page\)/);
  assert.match(r.notes[1]!, /^page events end at \d\d:\d\d:\d\d: the tab was closed$/);
});

test('a sixth recording takes the place of an ended one, and is refused while five run', async () => {
  for (const id of [11, 12, 13, 14, 15]) await startEvents({ id, url: '' } as chrome.tabs.Tab);
  await assert.rejects(startEvents({ id: 16, url: '' } as chrome.tabs.Tab), /5 tabs are being recorded already: stop one first \(11, 12, 13, 14, 15\)/);
  onRemoved.fire(12);
  await startEvents({ id: 16, url: '' } as chrome.tabs.Tab);
  assert.equal(hasRecord(12), false);
  for (const id of [11, 13, 14, 15, 16]) stopEvents(id);
});
