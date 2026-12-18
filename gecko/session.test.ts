import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { BidiEvent } from './bidi.ts';
import { createGecko } from './session.ts';
import type { CaptureEvent, CaptureSink } from '../shared/capture.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ask = (tabId: number, nonce: string) => async () => ({ tabId, url: 'http://a/', active: true, windowId: 1, nonce });

// contexts: id -> value of the locate symbol there; evalErr: ids whose evaluate throws
function fake(contexts: Record<string, string | undefined>, evalErr: Record<string, string> = {}, urls: Record<string, string> = {}, sink?: CaptureSink) {
  const calls: [string, any][] = [];
  const subs = new Set<(e: BidiEvent) => void>();
  let ended = 0;
  const bidi = {
    async send(method: string, params: any = {}) {
      calls.push([method, params]);
      if (method === 'browsingContext.getTree') return { contexts: Object.keys(contexts).filter((c) => !params.root || c === params.root).map((context) => ({ context, url: urls[context] ?? 'http://a/' })) };
      if (method === 'script.evaluate') {
        const c = params.target.context;
        if (evalErr[c]) throw new Error(evalErr[c]);
        if (/^delete/.test(params.expression)) { contexts[c] = undefined; return { type: 'success', result: { type: 'boolean', value: true } }; }
        const v = contexts[c];
        return { type: 'success', result: v === undefined ? { type: 'undefined' } : { type: 'string', value: v } };
      }
      if (method === 'session.subscribe') return { subscription: 'sub1' };
      if (method === 'network.addDataCollector') return { collector: 'col1' };
      return {};
    },
    on: (f: (e: BidiEvent) => void) => (subs.add(f), () => subs.delete(f)),
    close() {},
  };
  const g = createGecko(async () => ({ bidi, end: async () => void ended++ }), sink);
  return { g, calls, emit: (e: BidiEvent) => subs.forEach((f) => f(e)), ended: () => ended, names: () => calls.map((c) => c[0]) };
}

afterEach(() => void delete process.env.DOANYTHING_BIDI_IDLE_MS);

test('metadata-only recording keeps network events and declares the omitted bodies', async () => {
  const events: CaptureEvent[] = [];
  const { g, calls, emit } = fake({ a: 'n' }, {}, {}, async (_, event) => {
    events.push(event);
    return { lastSequence: event.sequence };
  });
  const location = await g.locate(5, ask(5, 'n'));
  await g.withTab(location, async (state) => {
    await g.startWatch(state, 'capture', true);
    emit({ method: 'network.responseCompleted', params: { context: 'a', request: { request: 'r1', bodySize: 40 }, response: { status: 200 } } });
    await state.capture!.finish();
    state.capture = undefined;
  });
  assert.deepEqual(events.map(event => event.method), ['capture.scope', 'network.responseCompleted', 'capture.stopped']);
  const scope = events[0]!.params as { bodies: string; unsupported: string[] };
  assert.equal(scope.bodies, 'omitted by request');
  assert.ok(scope.unsupported.includes('response-bodies'));
  assert.ok(!calls.some(([name]) => name === 'network.addDataCollector' || name === 'network.getData'));
  await g.shutdown();
});

test('locate: exactly one match, nonce deleted there, other contexts untouched', async () => {
  const ctxs = { a: undefined, b: 'n1', c: 'other' };
  const { g } = fake(ctxs);
  const l = await g.locate(5, ask(5, 'n1'));
  assert.equal(l.context, 'b');
  assert.equal(l.tabId, 5);
  assert.deepEqual(ctxs, { a: undefined, b: undefined, c: 'other' });
  await g.shutdown();
});

test('locate: 0 and 2 matches fail with the reload hint', async () => {
  for (const ctxs of [{ a: 'x' }, { a: 'n', b: 'n' }]) {
    const { g } = fake(ctxs);
    await assert.rejects(g.locate(5, ask(5, 'n')), /could not match tab 5 to a browsing context; reload the tab and retry/);
    await g.shutdown();
  }
});

test('locate: contexts scripts cannot reach never match; cache skips the scan; no such frame re-scans once', async () => {
  const ctxs: Record<string, string | undefined> = { a: 'n1', sys: undefined };
  const err: Record<string, string> = { sys: 'System access is required' };
  const { g, calls } = fake(ctxs, err);
  const scans = () => calls.filter((c) => c[0] === 'browsingContext.getTree' && !c[1].root).length;
  assert.equal((await g.locate(5, ask(5, 'n1'))).context, 'a');
  ctxs.a = 'n2'; // the extension set a new nonce in the same context
  const t = scans();
  assert.equal((await g.locate(5, ask(5, 'n2'))).context, 'a');
  assert.equal(scans(), t); // cache hit
  // tab navigated to a new context; the cached one is gone
  err.a = 'no such frame: gone';
  ctxs.z = 'n3';
  assert.equal((await g.locate(5, ask(5, 'n3'))).context, 'z');
  assert.equal(g.cache.get(5), 'z');
  await g.shutdown();
});

test('session open subscribes once, globally, to contextCreated and contextDestroyed', async () => {
  const { g, calls } = fake({ a: 'n' });
  await g.locate(5, ask(5, 'n'));
  const subs = calls.filter((c) => c[0] === 'session.subscribe');
  assert.equal(subs.length, 1);
  assert.deepEqual(subs[0]![1], { events: ['browsingContext.contextCreated', 'browsingContext.contextDestroyed'] });
  await g.shutdown();
});

test('contextDestroyed drops the cache entry and the tab state', async () => {
  const { g, emit } = fake({ a: 'n' });
  const l = await g.locate(5, ask(5, 'n'));
  await g.withTab(l, async () => {});
  assert.equal(g.tabs.size, 1);
  emit({ method: 'browsingContext.contextDestroyed', params: { context: 'a' } });
  await sleep(5);
  assert.equal(g.tabs.size, 0);
  assert.equal(g.cache.has(5), false);
  await g.shutdown();
});

test('watch routes events by context; log.entryAdded uses source.context; idle detach unsubscribes and ends the session', async () => {
  process.env.DOANYTHING_BIDI_IDLE_MS = '40';
  const { g, emit, names, ended } = fake({ a: 'n' });
  const l = await g.locate(5, ask(5, 'n'));
  const s = await g.withTab(l, async (s) => (await g.startWatch(s), s));
  assert.deepEqual([s.subscription, s.collector], ['sub1', 'col1']);
  emit({ method: 'network.beforeRequestSent', params: { context: 'a', request: { request: 'r', url: 'http://a/', method: 'GET' }, timestamp: 1 } });
  emit({ method: 'network.beforeRequestSent', params: { context: 'other', request: { request: 'q', url: 'http://b/', method: 'GET' }, timestamp: 1 } });
  emit({ method: 'log.entryAdded', params: { source: { context: 'a' }, type: 'console', method: 'log', level: 'info', text: 'hi' } });
  assert.equal(s.net.entries().length, 1);
  assert.equal(s.con.entries().length, 1);
  emit({ method: 'browsingContext.contextCreated', params: { context: 'kid', parent: 'a' } });
  emit({ method: 'browsingContext.contextCreated', params: { context: 'grandkid', parent: 'kid' } });
  emit({ method: 'network.beforeRequestSent', params: { context: 'grandkid', request: { request: 'r2', url: 'http://a/f', method: 'GET' }, timestamp: 1 } });
  emit({ method: 'log.entryAdded', params: { source: { context: 'kid' }, type: 'console', method: 'log', level: 'info', text: 'from frame' } });
  assert.equal(s.net.entries().length, 2);
  assert.equal(s.con.entries().length, 2);
  emit({ method: 'browsingContext.contextDestroyed', params: { context: 'kid' } });
  emit({ method: 'log.entryAdded', params: { source: { context: 'kid' }, type: 'console', method: 'log', level: 'info', text: 'gone' } });
  assert.equal(s.con.entries().length, 2);
  await sleep(120);
  assert.equal(g.tabs.size, 0);
  assert.equal(s.net.entries().length, 0);
  assert.ok(names().includes('session.unsubscribe'));
  assert.ok(names().includes('network.removeDataCollector'));
  await sleep(100);
  assert.equal(ended(), 1); // no tab state left: session.end
});

test('shutdown ends the session once', async () => {
  const { g, ended } = fake({ a: 'n' });
  await g.locate(5, ask(5, 'n'));
  await g.shutdown();
  await g.shutdown();
  assert.equal(ended(), 1);
});

test('locate: a transport error from the scan surfaces, it is not reported as a missing tab', async () => {
  const g = createGecko(async () => ({ bidi: { async send() { throw new Error('socket closed'); }, on: () => () => {}, close() {} }, end: async () => {} }));
  await assert.rejects(g.locate(5, ask(5, 'n')), /socket closed/);
  await g.shutdown();
});

test('locate: a context echoing the nonce with another URL is rejected; hash differences are fine', async () => {
  const { g } = fake({ evil: 'n', real: 'n' }, {}, { evil: 'http://evil/', real: 'http://a/#frag' });
  assert.equal((await g.locate(5, ask(5, 'n'))).context, 'real');
  await g.shutdown();
  const only = fake({ evil: 'n' }, {}, { evil: 'http://evil/' });
  await assert.rejects(only.g.locate(5, ask(5, 'n')), /could not match tab 5/);
  await only.g.shutdown();
});

test('locate: cache hit with a mismatching URL is dropped and rescanned', async () => {
  const ctxs: Record<string, string | undefined> = { a: 'n1' };
  const urls: Record<string, string> = {};
  const { g } = fake(ctxs, {}, urls);
  assert.equal((await g.locate(5, ask(5, 'n1'))).context, 'a');
  ctxs.a = 'n2';
  urls.a = 'http://evil/';
  await assert.rejects(g.locate(5, ask(5, 'n2')), /could not match tab 5/);
  assert.equal(g.cache.has(5), false);
  await g.shutdown();
});
