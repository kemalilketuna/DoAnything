import vm from 'node:vm';
import { FIREFOX_EXTENSION_ID } from '../shared/constants.ts';
import type { Rdp, RdpPacket } from './rdp.ts';

// A DevTools server for tests: tab descriptors and console actors that run the evaluated text in a real JS context
// (node:vm), so the evaluation wrapper, promises and thrown errors behave as in a page. Replies and events follow
// the packets recorded in the spike (rdp-notes: listTabs, getTarget, evaluateJSAsync + evaluationResult).
export type FakeTab = { actor: string; url: string; browsingContextID: number; isZombieTab?: boolean; page: Record<string, unknown> };

const grip = (v: any, n: number): any =>
  v === undefined ? { type: 'undefined' } : v === null ? { type: 'null' } : typeof v === 'object' || typeof v === 'function' ? { type: 'object', class: v?.constructor?.name ?? 'Object', actor: `obj${n}` } : v;

export function fakeRdp(tabs: FakeTab[], chrome: Record<string, unknown> = {}, hooks: { navigateTo?: (t: FakeTab, p: any) => unknown; content?: Record<string, unknown>; other?: (to: string, type: string, params: any) => unknown } = {}) {
  const ctxs = new Map<string, vm.Context>(); // console actor -> context
  const ctxOf = (con: string, page: Record<string, unknown>) => ctxs.get(con) ?? (ctxs.set(con, vm.createContext(page)), ctxs.get(con)!);
  const tabByCon = (con: string) => tabs.find((t) => `con:${t.actor}` === con);
  const calls: [string, string, any][] = [];
  const subs: { type: string; fn: (p: RdpPacket) => void }[] = [];
  const longs = new Map<string, string>();
  let results = 0, objs = 0, closed = 0;

  const rdp: Rdp = {
    hello: { from: 'root' },
    async request(to, type, params: any = {}) {
      calls.push([to, type, params]);
      if (to === 'root' && type === 'listTabs') return { from: to, tabs: tabs.map(({ page: _p, ...t }) => ({ title: '', selected: true, ...t })) };
      if (to === 'root' && type === 'getProcess') return { from: to, processDescriptor: { actor: 'pd0' } };
      if (to === 'root' && type === 'listProcesses') return { from: to, processes: [{ actor: 'pd0', id: 0, isParent: true }, { actor: 'pd7', id: 7, isParent: false }] };
      if (to === 'pd7') return { from: to, process: { consoleActor: 'con:content' } };
      if (to === 'pd0') return { from: to, process: { consoleActor: 'con:chrome' } };
      const tab = tabs.find((t) => t.actor === to);
      if (tab && type === 'getTarget') return { from: to, frame: { consoleActor: `con:${to}`, processID: 7, browsingContextID: tab.browsingContextID } };
      if (tab && type === 'navigateTo') { await hooks.navigateTo?.(tab, params); return { from: to }; }
      if (type === 'substring') return { from: to, substring: longs.get(to)!.slice(params.start, params.end) };
      if (type === 'evaluateJSAsync') {
        const resultID = `r${++results}`;
        const ctx = to === 'con:chrome' ? ctxOf(to, chrome) : to === 'con:content' ? ctxOf(to, hooks.content ?? {}) : ctxOf(to, tabByCon(to)?.page ?? {});
        const emit = (packet: RdpPacket) => setImmediate(() => subs.filter((s) => s.type === 'evaluationResult').forEach((s) => s.fn(packet)));
        void (async () => {
          try {
            let v = vm.runInContext(params.text, ctx);
            if (params.mapped?.await) v = await v; // the console actor awaits an async IIFE
            if (typeof v === 'string' && v.length > 10_000) { const actor = `ls${++objs}`; longs.set(actor, v); v = { type: 'longString', length: v.length, initial: v.slice(0, 1000), actor }; } else v = grip(v, ++objs);
            emit({ from: to, type: 'evaluationResult', resultID, hasException: false, result: v });
          } catch (e: any) {
            emit({ from: to, type: 'evaluationResult', resultID, hasException: true, exceptionMessage: `${e?.name}: ${e?.message}` });
          }
        })();
        return { from: to, resultID };
      }
      const o = hooks.other?.(to, type, params);
      if (o !== undefined) return o as RdpPacket;
      throw new Error(`fake rdp: unexpected ${type} to ${to}`);
    },
    oneway() {},
    on(type, fn) { const s = { type, fn }; subs.push(s); return () => void subs.splice(subs.indexOf(s), 1); },
    close() { closed++; },
  };
  return { rdp, calls, ctxOf: (t: FakeTab) => ctxOf(`con:${t.actor}`, t.page), closed: () => closed, types: () => calls.map((c) => c[1]) };
}

// The chrome globals `locate` reads: BrowsingContext -> tab -> SessionStore custom tab value, stored as the sessions API
// does (key `extension:<id>:<key>`, value JSON). `values` maps bcid -> the nonce the extension stored; a bcid in it has a tab.
export function fakeSessionStore(values: Map<number, string | undefined>, id = FIREFOX_EXTENSION_ID) {
  const key = `extension:${id}:doanything.locate`;
  const raw = new Map<string, string>(); // `${bcid}|${encoded key}` -> JSON, the store itself
  const set = (b: number, v: string | undefined) => void (v === undefined ? raw.delete(`${b}|${key}`) : raw.set(`${b}|${key}`, JSON.stringify(v)));
  for (const [b, v] of values) set(b, v);
  const el = (n: number) => ({ id: n, ownerGlobal: { gBrowser: { getTabForBrowser: (e: { id: number }) => e } } });
  return {
    set: (b: number, v: string | undefined) => (values.set(b, v), set(b, v)),
    get: (b: number): string | undefined => { const r = raw.get(`${b}|${key}`); return r === undefined ? undefined : JSON.parse(r); },
    drop: (b: number) => void (values.delete(b), set(b, undefined)), // no browser tab for this context any more
    BrowsingContext: { get: (n: number) => (values.has(n) ? { embedderElement: el(n) } : null) },
    ChromeUtils: { importESModule: () => ({ SessionStore: { getCustomTabValue: (t: { id: number }, k: string) => raw.get(`${t.id}|${k}`) ?? '', deleteCustomTabValue: (t: { id: number }, k: string) => void raw.delete(`${t.id}|${k}`) } }) },
  };
}
