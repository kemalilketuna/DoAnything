import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDriver } from './driver.ts';
import { fakeRdp, fakeSessionStore } from './fakerdp.ts';
import { createGecko } from './session.ts';

const R = { tabId: 3, url: 'http://a/', active: true, windowId: 1, nonce: 'n1' };

function setup(askErr?: string) {
  const asked: any[] = [];
  const f = fakeRdp([{ actor: 't1', url: 'http://a/', browsingContextID: 4, page: { setTimeout, location: { href: 'http://b/' }, document: { title: 't' } } }], fakeSessionStore(new Map([[4, 'n1']])) as any);
  const gecko = createGecko(async () => f.rdp);
  const d = createDriver({ app: 'zen', gecko, askExtension: async (r) => (asked.push(r), askErr ? Promise.reject(new Error(askErr)) : R) });
  return { d, f, asked };
}

test('locates through the extension, then runs the op over the DevTools server', async () => {
  const { d, f, asked } = setup();
  assert.deepEqual(await d.handle({ id: 1, op: 'nav', tab: 'a.com', url: 'http://b/' }), { url: 'http://b/', title: 't' });
  assert.deepEqual(asked, [{ op: 'locate', tab: 'a.com' }]);
  assert.ok(f.types().includes('navigateTo'));
  await d.shutdown();
});

test('coverage says it is not available before touching the browser', async () => {
  const { d, f, asked } = setup();
  await assert.rejects(d.handle({ id: 1, op: 'coverage', tab: 3, action: 'start' } as any), /^Error: coverage is not available in Firefox\/Zen \(no debugger API\)$/);
  assert.deepEqual([asked.length, f.calls.length], [0, 0]);
});

test('locate failures are thrown as plain errors', async () => {
  const bad = setup('no tab matches "zz"');
  await assert.rejects(bad.d.handle({ id: 1, op: 'inspect', tab: 'zz' }), /no tab matches "zz"/);
  assert.equal(bad.f.types().includes('navigateTo'), false);
});
