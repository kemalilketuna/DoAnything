import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleActions } from './actions.ts';
import { fakeRdp, type FakeTab } from './fakerdp.ts';
import { createGecko } from './session.ts';

const loc = { tabId: 1, desc: 't1', bcid: 1, url: 'http://a/', active: true, windowId: 1, nonce: 'n' };

class Ev { type: string; constructor(type: string, init: object) { this.type = type; Object.assign(this, init); } }
// The tab's page (top frame console) and the content process it lives in (chrome console, `Services`, the frame window).
function setup(opts: { rect?: object | null; hit?: object | null; active?: any } = {}) {
  const sent: any[] = [];
  const el = { scrollIntoView() {}, getBoundingClientRect: () => ({ x: 10, y: 20, width: 100, height: 40, ...opts.rect }), parentNode: null as unknown };
  const page = { document: { querySelector: () => (opts.rect === null ? null : el), elementFromPoint: () => (opts.hit === undefined ? el : opts.hit) } };
  const w: any = {
    browsingContext: { id: 1 }, PointerEvent: Ev, MouseEvent: Ev, KeyboardEvent: Ev,
    document: { querySelector: () => el, activeElement: opts.active ?? { localName: 'input' } },
    windowUtils: { dispatchDOMEventViaPresShellForTesting: (_t: unknown, e: Ev) => void sent.push(e) },
  };
  w.document.defaultView = w;
  const other = { browsingContext: { id: 99 }, windowUtils: { dispatchDOMEventViaPresShellForTesting: () => assert.fail('wrong window') } };
  const content = { Services: { ww: { getWindowEnumerator: () => [other, w] } } };
  const tab: FakeTab = { actor: 't1', url: 'http://a/', browsingContextID: 1, page };
  const f = fakeRdp([tab], {}, { content });
  const g = createGecko(async () => f.rdp);
  return { g, f, sent, run: (req: any) => handleActions(g, { id: 1, tab: 1, ...req }, loc) };
}

test('click: scrolls, checks the box and the hit, then sends pointerdown, mousedown, pointerup, mouseup (no click)', async () => {
  const { g, sent, run } = setup();
  assert.equal(await run({ op: 'click', selector: '#b' }), 'clicked #b at (60,40)');
  assert.deepEqual(sent.map((e) => e.type), ['pointerdown', 'mousedown', 'pointerup', 'mouseup']);
  assert.deepEqual([sent[1].clientX, sent[1].clientY, sent[1].buttons, sent[0].pointerType], [60, 40, 1, 'mouse']);
  await g.shutdown();
});

test('click: no match, no box and a covered point fail with the Chrome errors and send nothing', async () => {
  const none = setup({ rect: null });
  await assert.rejects(none.run({ op: 'click', selector: '#x' }), /^Error: no element matches #x$/);
  const flat = setup({ rect: { width: 0 } });
  await assert.rejects(flat.run({ op: 'click', selector: '#x' }), /^Error: #x has no box \(hidden, display:none or detached\)$/);
  const cov = setup({ hit: { nodeName: 'DIV', id: 'cover', className: '', parentNode: null } });
  await assert.rejects(cov.run({ op: 'click', selector: '#x' }), /^Error: #x is covered at \(60,40\) by div#cover$/);
  assert.deepEqual([none, flat, cov].map((s) => s.sent.length), [0, 0, 0]);
  for (const s of [none, flat, cov]) await s.g.shutdown();
});

test('key: keydown, keypress, keyup to the focused element; printable keys carry charCode, others keyCode', async () => {
  const { g, f, sent, run } = setup();
  assert.equal(await run({ op: 'key', key: 'a' }), 'pressed a');
  assert.deepEqual(sent.map((e) => [e.type, e.key, e.keyCode, e.charCode]), [['keydown', 'a', 65, 0], ['keypress', 'a', 0, 97], ['keyup', 'a', 65, 0]]);
  sent.length = 0;
  await run({ op: 'key', key: 'backspace' });
  assert.deepEqual(sent.map((e) => [e.type, e.key, e.keyCode, e.charCode]), [['keydown', 'Backspace', 8, 0], ['keypress', 'Backspace', 8, 0], ['keyup', 'Backspace', 8, 0]]);
  assert.equal(f.calls.filter((c) => c[1] === 'listProcesses').length, 1, 'the process console is cached with the tab');
  await g.shutdown();
});

test('key: an unknown name never touches the page; a focus in a cross-origin iframe is refused', async () => {
  const bad = setup();
  await assert.rejects(bad.run({ op: 'key', key: 'Hyper' }), /unknown key "Hyper"/);
  assert.equal(bad.f.calls.length, 0);
  const fr = setup({ active: { localName: 'iframe', contentDocument: null } });
  await assert.rejects(fr.run({ op: 'key', key: 'a' }), /^Error: the focus is inside a cross-origin iframe, which key cannot reach$/);
  assert.equal(fr.sent.length, 0);
  await bad.g.shutdown();
  await fr.g.shutdown();
});

test('click: a page that returns source text for the coordinates is refused; the text never reaches the content process', async () => {
  const evil = '0}); Services.prefs.clearUserPref("x"); ({';
  const { g, f, sent, run } = setup({ rect: { x: evil } });
  await assert.rejects(run({ op: 'click', selector: '#b' }), /^Error: the page returned an invalid number$/);
  assert.equal(f.calls.some((c) => c[0] === 'con:content' && c[1] === 'evaluateJSAsync'), false);
  assert.equal(sent.length, 0);
  await g.shutdown();
});
