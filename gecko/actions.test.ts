import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleActions } from './actions.ts';
import { keyActions, wdKey } from './keys.ts';
import { createGecko } from './session.ts';

const loc = { tabId: 1, context: 'c1', url: 'http://a/', active: true, windowId: 1, nonce: 'n' };

function fake(over: Record<string, (p: any) => any> = {}) {
  const calls: [string, any][] = [];
  const bidi = {
    async send(method: string, params: any = {}) {
      if (method !== 'session.subscribe') calls.push([method, params]);
      if (method === 'session.subscribe') return { subscription: 's' };
      if (over[method]) return over[method]!(params);
      if (method === 'browsingContext.locateNodes') return { nodes: [{ sharedId: 'sid' }] };
      if (method === 'script.callFunction') return { type: 'success', result: { type: 'string', value: JSON.stringify({ x: 10.4, y: 20.6, w: 5, h: 5 }) } };
      return {};
    },
    on: () => () => {},
    close() {},
  };
  const g = createGecko(async () => ({ bidi, end: async () => {} }));
  return { g, calls, names: () => calls.map((c) => c[0]) };
}
const run = (g: any, req: any) => handleActions(g, { id: 1, tab: 1, ...req }, loc);

test('key table', () => {
  const t: Record<string, string> = { Enter: '', Escape: '', Tab: '', Backspace: '', Delete: '', Home: '', End: '', PageUp: '', PageDown: '', ArrowLeft: '', ArrowUp: '', ArrowRight: '', ArrowDown: '', Space: ' ', a: 'a', '7': '7', '?': '?' };
  for (const [k, v] of Object.entries(t)) assert.equal(wdKey(k), v, k);
  assert.equal(wdKey('enter'), '');
  assert.deepEqual(keyActions('a'), [{ type: 'keyDown', value: 'a' }, { type: 'keyUp', value: 'a' }]);
  assert.throws(() => wdKey('Bogus'), /unknown key "Bogus" \(use Enter, Escape/);
});

test('click: locate, rect, hit, pointer actions, release', async () => {
  const { g, calls, names } = fake({ 'script.callFunction': (p) => ({ type: 'success', result: p.arguments.length ? { type: 'string', value: '' } : { type: 'string', value: JSON.stringify({ x: 10.4, y: 20.6, w: 5, h: 5 }) } }) });
  assert.equal(await run(g, { op: 'click', selector: '#b' }), 'clicked #b at (10,21)');
  assert.deepEqual(names(), ['browsingContext.locateNodes', 'script.callFunction', 'script.callFunction', 'input.performActions', 'input.releaseActions']);
  assert.deepEqual(calls[0]![1], { context: 'c1', locator: { type: 'css', value: '#b' }, maxNodeCount: 1 });
  assert.deepEqual(calls[1]![1].this, { sharedId: 'sid' });
  const acts = calls[3]![1].actions[0].actions;
  assert.deepEqual(acts[0], { type: 'pointerMove', x: 10, y: 21, origin: 'viewport' });
  assert.deepEqual(acts.slice(1).map((a: any) => a.type), ['pointerDown', 'pointerUp']);
  await g.shutdown();
});

test('click errors: missing, no box, covered', async () => {
  let f = fake({ 'browsingContext.locateNodes': () => ({ nodes: [] }) });
  await assert.rejects(run(f.g, { op: 'click', selector: '#x' }), /^Error: no element matches #x$/);
  f = fake({ 'script.callFunction': () => ({ type: 'success', result: { type: 'string', value: JSON.stringify({ x: 0, y: 0, w: 0, h: 0 }) } }) });
  await assert.rejects(run(f.g, { op: 'click', selector: '#x' }), /#x has no box/);
  f = fake({ 'script.callFunction': (p) => ({ type: 'success', result: { type: 'string', value: p.arguments.length ? 'div#cover' : JSON.stringify({ x: 5, y: 6, w: 1, h: 1 }) } }) });
  await assert.rejects(run(f.g, { op: 'click', selector: '#x' }), /#x is covered at \(5,6\) by div#cover/);
  assert.ok(!f.names().includes('input.performActions'));
});

test('type returns the value; key validates before the page', async () => {
  const { g, names } = fake({ 'script.callFunction': () => ({ type: 'success', result: { type: 'string', value: 'abc' } }) });
  assert.equal(await run(g, { op: 'type', selector: 'input', text: 'abc' }), 'abc');
  const f = fake();
  await assert.rejects(run(f.g, { op: 'key', key: 'Nope' }), /unknown key "Nope"/);
  assert.deepEqual(f.names(), []);
  assert.equal(await run(g, { op: 'key', key: 'Enter' }), 'pressed Enter');
  assert.ok(names().includes('input.performActions'));
});

test('nav validation and result', async () => {
  const f = fake({ 'script.evaluate': () => ({ type: 'success', result: { type: 'string', value: '{"url":"http://a/","title":"T"}' } }) });
  await assert.rejects(run(f.g, { op: 'nav', url: 'nope' }), /^Error: invalid URL: nope$/);
  await assert.rejects(run(f.g, { op: 'nav', url: 'file:///etc/passwd' }), /only http\(s\) URLs and about:blank are allowed/);
  assert.deepEqual(f.names(), []);
  assert.deepEqual(await run(f.g, { op: 'nav', url: 'http://a/' }), { url: 'http://a/', title: 'T' });
  assert.equal(f.calls[0]![1].wait, 'complete');
});

test('activate targets the resolved tab context', async () => {
  const { calls, g } = fake();
  assert.equal(await run(g, { op: 'activate' }), null);
  assert.deepEqual(calls, [['browsingContext.activate', { context: 'c1' }]]);
  await g.shutdown();
});

test('wait clamps ms', async () => {
  const f = fake({ 'script.evaluate': () => ({ type: 'success', result: { type: 'string', value: '{"found":true,"ms":3}' } }) });
  assert.deepEqual(await run(f.g, { op: 'wait', selector: '#x', ms: 999999 }), { found: true, ms: 3 });
  assert.match(f.calls[0]![1].expression, /setTimeout\(\(\) => done\(false\), 7500\)/);
  await run(f.g, { op: 'wait', selector: '#x' });
  assert.match(f.calls[1]![1].expression, /, 5000\)/);
  await run(f.g, { op: 'wait', selector: '#x', ms: -5 });
  assert.match(f.calls[2]![1].expression, /, 1\)/);
});
