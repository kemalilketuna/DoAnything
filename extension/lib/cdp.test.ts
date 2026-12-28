import test from 'node:test';
import assert from 'node:assert/strict';
import { handleCdp, holdVisible, initCdp, withSession } from './cdp.ts';
import { startRecording, stopRecording } from './recording.ts';

const event = () => { const fns: any[] = []; return { fns, addListener: (f: any) => void fns.push(f), fire: (...a: any[]) => fns.forEach((f) => f(...a)) }; };
const onDetach = event(), onRemoved = event();
const area = { get: async () => ({}), set: async () => {}, remove: async () => {} };
(globalThis as any).chrome = {
  debugger: { onDetach, onEvent: event(), attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}) },
  tabs: { onRemoved }, storage: { session: area, local: area },
};
initCdp();
const op = (o: string, tab = 1) => handleCdp({ id: 1, op: o, tab } as any, tab);

test('a capture Chrome cut off says why, until the next start; a normal unwatch does not', async () => {
  await op('watch');
  await withSession(1, (s) => startRecording(s, 'trace', {}, { paused: async () => {}, arm: async () => {} }));
  onDetach.fire({ tabId: 1 }, 'canceled_by_user');
  const why = /first \(it was cut off at \d\d:\d\d:\d\d: Chrome's debugging bar was closed \(Cancel\); what it recorded is lost\)$/;
  await assert.rejects(op('console'), why);
  await assert.rejects(withSession(1, (s) => stopRecording(s, 'trace', '1')), why);
  await op('watch');
  await op('unwatch');
  await assert.rejects(op('net'), /first$/);
  onDetach.fire({ tabId: 1 }, 'target_closed'); // nothing was recording
  await assert.rejects(op('net'), /first$/);
});

test('hidden Chrome: every tab is attached with focus emulation, and unwatch leaves both on', async () => {
  const sent: any[] = [], detached: any[] = [];
  const c = (globalThis as any).chrome;
  c.debugger.sendCommand = async (t: any, m: string, p: any) => (sent.push([t.tabId, m, p?.enabled]), {});
  c.debugger.detach = async (t: any) => void detached.push(t.tabId);
  c.windows = { create: async () => ({}) };
  Object.assign(c.tabs, { onCreated: event(), onUpdated: event(), query: async () => [{ id: 71 }] });
  holdVisible();
  c.tabs.onCreated.fns[0]({ id: 72 });
  await new Promise((r) => setTimeout(r, 20));
  const on = (id: number) => sent.filter(([t, m, e]) => t === id && m === 'Emulation.setFocusEmulationEnabled' && e === true).length;
  assert.deepEqual([on(71), on(72)], [1, 1]);
  await op('watch', 72);
  await op('unwatch', 72);
  assert.deepEqual(detached, []);
});
