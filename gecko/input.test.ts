import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleActions } from './actions.ts';
import { fakeRdp, type FakeTab } from './fakerdp.ts';
import { createGecko } from './session.ts';

const loc = { tabId: 1, desc: 't1', bcid: 1, url: 'http://a/', active: true, windowId: 1, nonce: 'n' };

class Ev { type: string; constructor(type: string, init: object) { this.type = type; Object.assign(this, init); } }
// The tab's page (top frame console) and the content process it lives in (chrome console, `Services`, the frame windows).
function setup(opts: { rect?: object | null; hit?: object | null; active?: any; frameActive?: any; prevent?: boolean } = {}) {
  const sent: any[] = [], chromeOnly: any[] = [], did: string[] = [];
  const el = { scrollIntoView() {}, getBoundingClientRect: () => ({ x: 10, y: 20, width: 100, height: 40, ...opts.rect }), parentNode: null as unknown };
  const page = { document: { querySelector: () => (opts.rect === null ? null : el), elementFromPoint: () => (opts.hit === undefined ? el : opts.hit) } };
  const win = (id: number, active: any, name: string): any => {
    const w: any = {
      browsingContext: { id }, PointerEvent: Ev, MouseEvent: Ev, KeyboardEvent: Ev,
      document: { querySelector: () => el, activeElement: active, execCommand: (c: string) => void did.push(`${name}:${c}`) },
      windowUtils: {
        dispatchDOMEventViaPresShellForTesting: (_t: unknown, e: Ev) => (sent.push(Object.assign(e, { win: name })), !(opts.prevent && e.type === 'keydown')),
        dispatchEventToChromeOnly: (_t: unknown, e: Ev) => void chromeOnly.push(e),
      },
    };
    w.document.defaultView = w;
    return w;
  };
  const top = win(1, opts.active ?? { localName: 'input' }, 'top'), frame = win(2, opts.frameActive ?? { localName: 'input' }, 'frame');
  const content = { Services: { ww: { getWindowEnumerator: () => [frame, top] }, focus: { MOVEFOCUS_FORWARD: 1, FLAG_BYKEY: 4, moveFocus: () => void did.push('tab') } } };
  const tab: FakeTab = { actor: 't1', url: 'http://a/', browsingContextID: 1, page };
  const f = fakeRdp([tab], { BrowsingContext: { get: () => ({ currentWindowGlobal: { osPid: 7 } }) } }, { content });
  const g = createGecko(async () => f.rdp);
  return { g, f, sent, chromeOnly, did, run: (req: any) => handleActions(g, { id: 1, tab: 1, ...req }, loc) };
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

const seen = (sent: any[]) => sent.map((e) => [e.type, e.key, e.keyCode, e.charCode]);

test('key: printable keys and Enter send keydown, keypress (charCode / keyCode), keyup, as Firefox shows them to pages', async () => {
  const { g, f, sent, run } = setup();
  assert.equal(await run({ op: 'key', key: 'a' }), 'pressed a');
  assert.deepEqual(seen(sent), [['keydown', 'a', 65, 0], ['keypress', 'a', 0, 97], ['keyup', 'a', 65, 0]]);
  sent.length = 0;
  await run({ op: 'key', key: 'Enter' });
  assert.deepEqual(seen(sent), [['keydown', 'Enter', 13, 0], ['keypress', 'Enter', 13, 0], ['keyup', 'Enter', 13, 0]]);
  assert.equal(f.calls.filter((c) => c[1] === 'listProcesses').length, 1, 'the process console is cached with the tab');
  await g.shutdown();
});

test('key: editing keys run their editor command and Tab moves focus; pages see no keypress', async () => {
  const { g, sent, chromeOnly, did, run } = setup();
  await run({ op: 'key', key: 'backspace' });
  await run({ op: 'key', key: 'Delete' });
  await run({ op: 'key', key: 'Tab' });
  assert.deepEqual(did, ['top:delete', 'top:forwardDelete', 'tab']);
  assert.deepEqual(sent.map((e) => e.type), ['keydown', 'keyup', 'keydown', 'keyup', 'keydown', 'keyup']);
  assert.equal(chromeOnly.length, 0);
  await g.shutdown();
});

test('key: other keys get a keypress only the browser sees; a prevented keydown stops the default action but not keyup', async () => {
  const a = setup();
  await a.run({ op: 'key', key: 'ArrowLeft' });
  assert.deepEqual(a.sent.map((e) => e.type), ['keydown', 'keyup']);
  assert.deepEqual(a.chromeOnly.map((e) => [e.type, e.keyCode]), [['keypress', 37]]);
  const p = setup({ prevent: true });
  await p.run({ op: 'key', key: 'Backspace' });
  assert.deepEqual([p.did, p.sent.map((e) => e.type)], [[], ['keydown', 'keyup']]);
  await a.g.shutdown();
  await p.g.shutdown();
});

test('key: an unknown name never touches the page', async () => {
  const bad = setup();
  await assert.rejects(bad.run({ op: 'key', key: 'Hyper' }), /unknown key "Hyper"/);
  assert.equal(bad.f.calls.length, 0);
  await bad.g.shutdown();
});

test('key: focus inside an out-of-process iframe continues in that frame’s process', async () => {
  const { g, sent, run } = setup({ active: { localName: 'iframe', contentDocument: null, browsingContext: { id: 2 } } });
  assert.equal(await run({ op: 'key', key: 'a' }), 'pressed a');
  assert.deepEqual(sent.map((e) => [e.win, e.type]), [['frame', 'keydown'], ['frame', 'keypress'], ['frame', 'keyup']]);
  await g.shutdown();
});

test('click: a page that returns source text for the coordinates is refused; the text never reaches the content process', async () => {
  const evil = '0}); Services.prefs.clearUserPref("x"); ({';
  const { g, f, sent, run } = setup({ rect: { x: evil } });
  await assert.rejects(run({ op: 'click', selector: '#b' }), /^Error: the page returned an invalid number$/);
  assert.equal(f.calls.some((c) => c[0] === 'con:content' && c[1] === 'evaluateJSAsync'), false);
  assert.equal(sent.length, 0);
  await g.shutdown();
});
