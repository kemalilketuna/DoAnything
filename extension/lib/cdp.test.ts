import test from 'node:test';
import assert from 'node:assert/strict';
import { focused, handleCdp, initCdp, setAwake, withSession } from './cdp.ts';
import { startRecording, stopRecording } from './recording.ts';

const event = () => { const fns: any[] = []; return { fns, addListener: (f: any) => void fns.push(f), fire: (...a: any[]) => fns.forEach((f) => f(...a)) }; };
const onDetach = event(), onRemoved = event();
const kept: Record<string, unknown> = {};
const area = { get: async () => ({ ...kept }), set: async (o: object) => void Object.assign(kept, o), remove: async (k: string) => void delete kept[k] };
const focus: boolean[] = [];
let attached = false;
(globalThis as any).chrome = {
  debugger: { onDetach, onEvent: event(), attach: async () => void (attached = true), detach: async () => void (attached = false),
    sendCommand: async (_: unknown, m: string, p: any) => (m === 'Emulation.setFocusEmulationEnabled' && focus.push(p.enabled), {}) },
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

test('awake holds the focus emulation and the attach through actions and unwatch, until off or Cancel', async () => {
  focus.length = 0;
  await setAwake(2, true);
  await withSession(2, (s) => focused(s, async () => {}));
  await op('watch', 2);
  await op('unwatch', 2);
  assert.deepEqual([focus.includes(false), attached, kept], [false, true, { 'awake:2': true }]);
  await op('watch', 2);
  await setAwake(2, false);
  assert.deepEqual([focus.at(-1), attached, kept], [false, true, {}], 'the watch goes on');
  await op('unwatch', 2);
  assert.equal(attached, false);

  await setAwake(2, true);
  onDetach.fire({ tabId: 2 }, 'canceled_by_user');
  await new Promise((r) => setTimeout(r));
  assert.deepEqual(kept, {});
  focus.length = 0;
  assert.equal(await setAwake(2, false), 'off');
  assert.deepEqual(focus, [], 'off when not on does nothing');
});
