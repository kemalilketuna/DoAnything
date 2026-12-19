import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleActions } from './actions.ts';
import { fakeRdp, type FakeTab } from './fakerdp.ts';
import { createGecko } from './session.ts';

const loc = { tabId: 1, desc: 't1', bcid: 1, url: 'http://a/', active: true, windowId: 1, nonce: 'n' };
const el = (o: object = {}) => ({ isContentEditable: false, value: 'abc', focus() { this.focused = true; }, focused: false, ...o });

function setup(page: Record<string, unknown> = {}, navigateTo?: (t: FakeTab, p: any) => unknown) {
  const tab: FakeTab = { actor: 't1', url: 'http://a/', browsingContextID: 1, page: { setTimeout, ...page } };
  const f = fakeRdp([tab], {}, { navigateTo });
  const g = createGecko(async () => f.rdp);
  return { g, f, run: (req: any) => handleActions(g, { id: 1, tab: 1, ...req }, loc) };
}

test('type: focuses, inserts through execCommand, answers with the field value; no match is the Chrome error', async () => {
  const inserted: string[] = [];
  const input = el();
  const { g, run } = setup({
    document: { querySelector: (s: string) => (s === '#in' ? input : null), execCommand: (c: string, _u: boolean, t: string) => (inserted.push(`${c}:${t}`), true) },
  });
  assert.equal(await run({ op: 'type', selector: '#in', text: 'héllo "x"' }), 'abc');
  assert.deepEqual(inserted, ['insertText:héllo "x"']);
  assert.equal(input.focused, true);
  await assert.rejects(run({ op: 'type', selector: '#nope', text: 'a' }), /^Error: no element matches #nope$/);
  await g.shutdown();
});

test('type: an element without a value says how much it typed', async () => {
  const div = el({ value: undefined, isContentEditable: false });
  const { g, run } = setup({ document: { querySelector: () => div, execCommand: () => true } });
  assert.equal(await run({ op: 'type', selector: 'div', text: 'four' }), 'typed 4 chars');
  await g.shutdown();
});

test('nav: navigates with the load wait, then reports the final url and title', async () => {
  const seen: any[] = [];
  const { g, f, run } = setup({ location: { href: 'http://b/final' }, document: { title: 'T' } }, (_t, p) => void seen.push(p));
  assert.deepEqual(await run({ op: 'nav', url: 'http://b/' }), { url: 'http://b/final', title: 'T' });
  assert.deepEqual(seen, [{ url: 'http://b/', waitForLoad: true }]);
  assert.ok(f.types().indexOf('navigateTo') < f.types().lastIndexOf('evaluateJSAsync'));
  await g.shutdown();
});

test('nav: unsafe urls never reach the browser; timeouts and failures read clearly', async () => {
  const s = setup({}, () => { throw new Error('RDP navigateTo timed out'); });
  await assert.rejects(s.run({ op: 'nav', url: 'javascript:alert(1)' }), /./);
  assert.equal(s.f.types().includes('navigateTo'), false);
  await assert.rejects(s.run({ op: 'nav', url: 'http://b/' }), /^Error: timeout: the page did not finish loading$/);
  const bad = setup({}, () => { throw new Error('noSuchActor: gone'); });
  await assert.rejects(bad.run({ op: 'nav', url: 'http://b/' }), /^Error: navigation failed: noSuchActor: gone$/);
  await s.g.shutdown();
  await bad.g.shutdown();
});

test('wait: found at once, or not found after the limit', async () => {
  let present = true;
  const { g, run } = setup({
    performance: { now: () => Date.now() },
    document: { querySelector: () => (present ? {} : null) },
    MutationObserver: class { observe() {} disconnect() {} },
    clearTimeout,
  });
  const a = await run({ op: 'wait', selector: '#x', ms: 1000 }) as { found: boolean };
  assert.equal(a.found, true);
  present = false;
  const b = await run({ op: 'wait', selector: '#x', ms: 1 }) as { found: boolean; ms: number };
  assert.equal(b.found, false);
  await g.shutdown();
});
