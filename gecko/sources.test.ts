import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Rdp, RdpPacket } from './rdp.ts';
import { createGecko } from './session.ts';
import { handleInspect } from './inspect.ts';
import { inlineText, sourceOrder } from './sources.ts';

// A DevTools server speaking the packets recorded in rdp-notes.md (e, h): watcher forms for a frame, an iframe and a worker,
// `source` resources replayed from those targets, source text by the source actor.
const T = 'x.watcher4.process9//windowGlobalTarget2', IF = 'x.watcher4.process10//windowGlobalTarget2', W = 'x.watcher4.process9//workerTarget18/workerTarget5';
const DOC = '<!doctype html>\n<title>t</title>\n<script>let a;</script>\n';
const src = (actor: string, o: object) => ({ actor, extensionName: null, isBlackBoxed: false, sourceMapURL: null, introductionType: 'scriptElement', isInlineSource: false, sourceStartLine: 1, sourceStartColumn: 0, ...o });
const RES: Record<string, any[]> = {
  [T]: [
    src('x.watcher4.process9//source30', { url: 'http://h/', isInlineSource: true, sourceStartLine: 3, sourceStartColumn: 8, sourceLength: 6 }),
    src('x.watcher4.process9//source26', { url: 'http://h/ext.js', sourceLength: 99, sourceMapURL: 'ext.js.map' }),
    src('x.watcher4.process9//source27', { url: 'http://h/lab-eval.js', introductionType: 'eval', sourceLength: 20 }),
    src('x.watcher4.process9//source28', { url: null, introductionType: 'debugger eval', sourceLength: 5 }),
  ],
  [IF]: [src('x.watcher4.process10//source18', { url: 'http://o/frame.html', sourceLength: 114 })],
  [W]: [src('x.watcher4.process9//workerTarget18/source6', { url: 'http://h/worker.js', introductionType: undefined, sourceLength: 78 })],
};
const TEXT: Record<string, any> = {
  'x.watcher4.process9//source30': DOC,
  'x.watcher4.process9//source26': 'function externalFn() {}\nwindow.x = 1;\nfoo();\n',
  'x.watcher4.process9//source27': 'window.evalFn = 42;',
  'x.watcher4.process10//source18': { type: 'longString', actor: 'ls1', length: 30_000, initial: '' },
  'x.watcher4.process9//workerTarget18/source6': 'postMessage(1);',
};

function fake(opts: { pause?: boolean } = {}) {
  const calls: [string, string, any][] = [];
  const subs: { type: string; fn: (p: RdpPacket) => void }[] = [];
  const emit = (p: RdpPacket) => subs.filter((s) => s.type === p.type).forEach((s) => s.fn(p));
  const form = (actor: string, thread: string) => emit({ from: 'w1', type: 'target-available-form', target: { actor, threadActor: thread } });
  const rdp: Rdp = {
    hello: {},
    async request(to, type, params: any = {}) {
      calls.push([to, type, params]);
      switch (type) {
        case 'getWatcher': return { from: to, actor: 'w1' };
        case 'watchTargets':
          setImmediate(() => params.targetType === 'frame' ? (form(T, 'th1'), form(IF, 'th2')) : form(W, 'th3'));
          return { from: to };
        case 'watchResources':
          setImmediate(() => {
            if (opts.pause) emit({ from: 'th1', type: 'paused' });
            for (const [from, list] of Object.entries(RES)) emit({ from, type: 'resources-available-array', array: [['source', list]] });
          });
          return { from: to };
        case 'reconfigure': case 'resume': return { from: to };
        case 'source': return { from: to, source: TEXT[to], contentType: 'text/javascript' };
        case 'substring': return { from: to, substring: 'y'.repeat(params.end - params.start) };
      }
      throw new Error(`fake: ${type}`);
    },
    oneway(to, type, params) { calls.push([to, type, params]); },
    on(type, fn) { const s = { type, fn }; subs.push(s); return () => void subs.splice(subs.indexOf(s), 1); },
    close() {},
  };
  return { rdp, calls, types: () => calls.map((c) => c[1]) };
}
const loc = { tabId: 7, desc: 'tab1', bcid: 1, url: 'http://h/', active: true, windowId: 1, nonce: 'n' } as any;
const run = (g: ReturnType<typeof createGecko>, op: string, extra = {}) => handleInspect(g, { id: 1, op, tab: 7, ...extra } as any, loc);

test('sources: lists the page, iframe and worker scripts in Chrome format, ids by position, our own evals left out', async () => {
  const f = fake();
  const g = createGecko(async () => f.rdp);
  const out = await run(g, 'sources') as string;
  assert.equal(out, [
    '1  http://h/ext.js  99  map ext.js.map',
    '2  http://h/lab-eval.js  20',
    '3  http://h/  6',
    '4  http://o/frame.html  114',
    '5  http://h/worker.js  78',
  ].join('\n'));
  assert.equal(await run(g, 'sources'), out); // ids are stable between calls
  await g.shutdown();
});

test('sources: the page is never left pausable: threads are quieted and resumed, then the source watch is dropped', async () => {
  const f = fake({ pause: true });
  const g = createGecko(async () => f.rdp);
  await run(g, 'sources');
  const c = f.calls;
  for (const th of ['th1', 'th2', 'th3']) {
    const r = c.find((x) => x[0] === th && x[1] === 'reconfigure');
    assert.deepEqual(r?.[2], { options: { shouldPauseOnDebuggerStatement: false, pauseOnExceptions: false, ignoreCaughtExceptions: true, skipBreakpoints: true } });
    assert.ok(c.some((x) => x[0] === th && x[1] === 'resume'), `${th} resumed`);
  }
  assert.ok(c.filter((x) => x[0] === 'th1' && x[1] === 'resume').length >= 2, 'the paused event resumes at once');
  const at = (t: string, p?: object) => c.findIndex((x) => x[1] === t && (!p || JSON.stringify(x[2]) === JSON.stringify(p)));
  assert.deepEqual(c.slice(-3).map((x) => [x[1], x[2].resourceTypes ?? x[2].targetType]), [['unwatchResources', ['source']], ['unwatchTargets', 'worker'], ['unwatchTargets', 'frame']]);
  assert.ok(at('unwatchResources') > c.map((x) => x[1]).lastIndexOf('resume') - 3, 'unwatch comes after the last resume');
  await g.shutdown();
});

test('sources: a tab that is being watched keeps its frame targets; only the worker targets and the source resource are ours', async () => {
  const f = fake();
  const g = createGecko(async () => f.rdp);
  const s = (g as any).tabs; // eslint-disable-line
  await handleInspect(g, { id: 1, op: 'sources', tab: 7 } as any, loc); // creates the tab state
  const tab = s.get(7);
  tab.watching = true;
  tab.targets.set(T, 'th1').set(IF, 'th2');
  f.calls.length = 0;
  const out = await run(g, 'sources') as string;
  assert.match(out, /http:\/\/h\/ext\.js/);
  assert.deepEqual(f.calls.filter((c) => c[1] === 'watchTargets' || c[1] === 'unwatchTargets').map((c) => [c[1], c[2].targetType]), [['watchTargets', 'worker'], ['unwatchTargets', 'worker']]);
  await g.shutdown();
});

test('source: external, inline (its own text, not the whole document), long string, worker', async () => {
  const g = createGecko(async () => fake().rdp);
  assert.equal(await run(g, 'source', { query: 'ext.js', grep: 'foo' }), '3: foo();');
  assert.equal(await run(g, 'source', { query: '1', lines: '2:2' }), '2: window.x = 1;');
  assert.equal(await run(g, 'source', { query: '3' }), '1: let a;');
  assert.equal(await run(g, 'source', { query: 'worker.js' }), '1: postMessage(1);');
  assert.ok(((await run(g, 'source', { query: 'frame.html', lines: '1:1' })) as string).startsWith('1: yyyy')); // a 30000-char long string, read in pieces
  await g.shutdown();
});

test('source: a missing id, an ambiguous url and a bad range fail like Chrome', async () => {
  const g = createGecko(async () => fake().rdp);
  await assert.rejects(run(g, 'source', { query: '99' }), /no script matches "99" \(run "da sources"\)/);
  await assert.rejects(run(g, 'source', { query: 'http://h' }), /is ambiguous/);
  assert.doesNotMatch(await run(g, 'source', { query: 'http://h/' }) as string, /ambiguous/); // a whole URL is not a part of the longer ones
  await assert.rejects(run(g, 'source', { query: '1', lines: 'x' }), /--lines must look like a:b/);
  await g.shutdown();
});

test('helpers: inline text by line and column, order of actors', () => {
  assert.equal(inlineText(DOC, { line: 3, col: 8 }, 6), 'let a;');
  assert.equal(inlineText(DOC, { line: 9, col: 0 }), '');
  assert.deepEqual(sourceOrder('x.watcher4.process9//source30'), [0, 9, 30]);
  assert.deepEqual(sourceOrder('x.watcher4.process9//workerTarget18/source6'), [1, 9, 18, 6]);
});
