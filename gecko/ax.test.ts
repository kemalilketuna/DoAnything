import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeRdp, type FakeTab } from './fakerdp.ts';
import { createGecko } from './session.ts';
import { ax, toNodes } from './ax.ts';

// Packets recorded in rdp-notes.md (d): accessible walker children -> document accessible -> snapshot (whole subtree).
const leaf = (name: string) => ({ role: 'text leaf', name, children: [] });
const snap = {
  role: 'document', name: 'ax', children: [
    { role: 'main', name: null, children: [
      { role: 'heading', name: 'Title', level: '1', children: [leaf('Title')] },
      { role: 'navigation', name: 'Main nav', children: [{ role: 'link', name: 'Home', value: 'http://h/x', children: [leaf('Home')] }] },
      { role: 'label', name: 'Email', children: [leaf('Email')] },
      { role: 'textbox', name: 'Email', value: 'a@b.c', children: [leaf(' ')] },
      { role: 'internal frame', name: null, children: [] },
    ] },
  ],
};

function setup(on = false) {
  let enabled = on;
  const calls: string[] = [];
  const tab: FakeTab = { actor: 't1', url: 'http://a/', browsingContextID: 7, page: {} };
  const f = fakeRdp([tab], { Services: { appinfo: { get accessibilityEnabled() { return enabled; } } } }, { other: (to, type, p) => {
    calls.push(`${to}:${type}`);
    if (to === 'root' && type === 'getRoot') return { from: to, parentAccessibilityActor: 'pa' };
    if (to === 'pa') { enabled = type === 'enable'; return { from: to }; }
    if (type === 'getWalker' && to === 'acc') return { from: to, walker: { actor: 'aw' } };
    if (type === 'getWalker' && to === 'insp') return { from: to, walker: { actor: 'dw', root: { actor: 'doc' } } };
    if (type === 'children') return { from: to, children: [{ actor: 'a-doc', role: 'document' }] };
    if (type === 'querySelector') return { from: to, node: p.selector === '#e' ? { actor: 'dn1' } : p.selector === '#plain' ? { actor: 'dn2' } : null };
    if (type === 'getAccessibleFor') return { from: to, accessible: p.node === 'dn1' ? { actor: 'a-e' } : null };
    if (type === 'snapshot') return { from: to, snapshot: to === 'a-e' ? snap.children[0]!.children![3] : snap };
    if (type === 'releaseNode') return { from: to };
    return undefined;
  } });
  const orig = f.rdp.request;
  f.rdp.request = async (to, type, params) => type === 'getTarget' && to === 't1' ? { from: to, frame: { consoleActor: 'con:t1', processID: 7, browsingContextID: 7, inspectorActor: 'insp', accessibilityActor: 'acc' } } : orig(to, type, params);
  const g = createGecko(async () => f.rdp);
  const loc = { tabId: 1, desc: 't1', bcid: 7, url: 'http://a/', active: true, windowId: 1, nonce: 'n' };
  return { calls, isOn: () => enabled, run: (sel?: string) => g.withTab(loc, (s) => ax(g, s, sel)) };
}

test('ax: whole page in Chrome words; blank text skipped; engine enabled for the call only', async () => {
  const t = setup();
  assert.equal(await t.run(), [
    'RootWebArea "ax"', '  main', '    heading "Title"', '      StaticText "Title"', '    navigation "Main nav"', '      link "Home"', '        StaticText "Home"',
    '    LabelText "Email"', '      StaticText "Email"', '    textbox "Email"', '    Iframe',
  ].join('\n'));
  assert.deepEqual(t.calls.filter((c) => c.startsWith('pa:')), ['pa:enable', 'pa:disable']);
  assert.equal(t.isOn(), false);
});

test('ax: selector subtree; missing selector and node without accessible fail clearly; disabled again', async () => {
  const t = setup();
  assert.equal(await t.run('#e'), 'textbox "Email"');
  await assert.rejects(t.run('#nope'), /no element matches/i);
  await assert.rejects(t.run('#plain'), /no accessibility node for #plain/);
  assert.equal(t.isOn(), false);
});

test('ax: an engine somebody else turned on is left on', async () => {
  const t = setup(true);
  await t.run();
  assert.deepEqual(t.calls.filter((c) => c.startsWith('pa:')), []);
  assert.equal(t.isOn(), true);
});

test('toNodes: capped at the node limit', () => {
  const wide = { role: 'x', children: Array.from({ length: 30_000 }, () => ({ role: 'y' })) };
  assert.equal(toNodes(wide).length, 20_000);
});
