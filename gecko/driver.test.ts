import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDriver } from './driver.ts';
import { fakeRdp } from './fakerdp.ts';
import { createGecko } from './session.ts';

const LOC = Symbol.for('doanything.locate');
const R = { tabId: 3, url: 'http://a/', active: true, windowId: 1, nonce: 'n1' };

function setup(askErr?: string) {
  const asked: any[] = [];
  const f = fakeRdp([{ actor: 't1', url: 'http://a/', browsingContextID: 4, page: { [LOC]: 'n1', setTimeout, location: { href: 'http://b/' }, document: { title: 't' } } }]);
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

test('ops not moved over yet say so before touching the browser; coverage keeps its error', async () => {
  const { d, f, asked } = setup();
  for (const op of ['watch', 'unwatch', 'net', 'req', 'har', 'console', 'click', 'key', 'listeners', 'ax', 'sources', 'source'])
    await assert.rejects(d.handle({ id: 1, op, tab: 3 } as any), new RegExp(`^Error: ${op} is not available yet on Zen/Firefox$`));
  await assert.rejects(d.handle({ id: 1, op: 'coverage', tab: 3, action: 'start' } as any), /^Error: coverage is not available in Firefox\/Zen \(no debugger API\)$/);
  assert.deepEqual([asked.length, f.calls.length], [0, 0]);
});

test('locate failures are thrown as plain errors', async () => {
  const bad = setup('no tab matches "zz"');
  await assert.rejects(bad.d.handle({ id: 1, op: 'inspect', tab: 'zz' }), /no tab matches "zz"/);
  assert.equal(bad.f.types().includes('navigateTo'), false);
});
