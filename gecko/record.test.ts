import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRecorder } from './record.ts';

const loc = { tabId: 3, desc: 't1', bcid: 1, url: 'http://a/', active: true, windowId: 1, nonce: 'n' };

// The browser side is a stub: watching is tested in watch.test.ts. `asked` is what the extension was sent.
function setup() {
  const asked: any[] = [], reloads: string[] = [];
  const log = (n: number) => ({ net: { entries: () => [{ n, requestId: 'r', method: 'POST', url: 'http://a/api', type: 'Fetch', reqHeaders: {}, start: 1, end: 1.1, status: 500, wallTime: Date.now() / 1000 }] }, con: { entries: () => [] } });
  const tab: any = { tabId: 3, desc: 't1', watching: true, ...log(1) };
  const g: any = { tabs: new Map([[3, tab]]), withTab: async (_l: unknown, fn: any) => fn(tab), request: async (_to: string, type: string) => void reloads.push(type) };
  const r = createRecorder(g, async (q: any): Promise<any> => { asked.push(q); return q.action === 'stop' ? { tabId: 3, startedAt: Date.now() - 1000, url: 'http://a/', events: [], dropped: 0, notes: [] } : null; });
  return { g, r, asked, reloads, log };
}

test('start: the page events first, then the reload; stop adds the requests of the watch', async () => {
  const x = setup();
  assert.equal(await x.r.start({ id: 1, op: 'record', tab: 'a', action: 'start', reload: true }, loc), 'recording tab 3: act now (da click, type, key), or let the user do it, then "da record stop 3"');
  assert.deepEqual([x.asked, x.reloads], [[{ op: 'record', tab: 3, action: 'start' }], ['reloadDescriptor']]);
  const out = await x.r.stop({ id: 2, op: 'record', tab: 3, action: 'stop' });
  assert.match(out, /request {2}#1 {2}POST {2}500/);
  assert.doesNotMatch(out, /note:/);
});

test('stop after the watch ended keeps its requests and says so; without any it says they are missing', async () => {
  const x = setup();
  await x.r.start({ id: 1, op: 'record', tab: 3, action: 'start' }, loc);
  x.g.tabs.clear(); // the tab was closed, or the watch ran out
  assert.match(await x.r.stop({ id: 2, op: 'record', tab: 3, action: 'stop' }), /note: requests and console end before stop[^]*POST {2}500/);
  assert.match(await x.r.stop({ id: 3, op: 'record', tab: 3, action: 'stop' }), /note: requests and console are missing: the connection to the browser was restarted/);
});
