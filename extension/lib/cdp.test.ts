import test from 'node:test';
import assert from 'node:assert/strict';
import { handleCdp, initCdp, withSession } from './cdp.ts';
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
