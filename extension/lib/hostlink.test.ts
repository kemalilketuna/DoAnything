import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { createHostLink } from './hostlink.ts';

function setup(onMessage: (m: any) => boolean = () => false) {
  const ports: ReturnType<typeof fakePort>[] = [];
  const events: string[] = [];
  const fakePort = () => {
    const msg: Array<(m: any) => void> = [];
    const dis: Array<() => void> = [];
    return {
      sent: [] as any[],
      postMessage(m: any) {
        this.sent.push(m);
      },
      onMessage: { addListener: (f: (m: any) => void) => void msg.push(f) },
      onDisconnect: { addListener: (f: () => void) => void dis.push(f) },
      recv: (m: any) => msg.forEach((f) => f(m)),
      drop: () => dis.forEach((f) => f()),
    };
  };
  const link = createHostLink({
    connect: () => {
      const p = fakePort();
      ports.push(p);
      return p as any;
    },
    onMessage,
    onOpen: () => void events.push('open'),
    onUp: () => void events.push('up'),
    onDown: (r) => void events.push('down:' + r),
  });
  return { link, ports, events };
}

test('request resolves on the matching id and rejects on a host error', async () => {
  const { link, ports } = setup();
  link.connect();
  const a = link.request({ op: 'import' });
  const b = link.request({ op: 'import' });
  assert.deepEqual(ports[0]!.sent, [{ id: 1, op: 'import' }, { id: 2, op: 'import' }]);
  ports[0]!.recv({ id: 2, ok: false, error: 'nope' });
  ports[0]!.recv({ id: 1, ok: true, result: 7 });
  assert.equal(await a, 7);
  await assert.rejects(b, /nope/);
});

test('not connected, and the first message marks the host as up once', async () => {
  const { link, ports, events } = setup();
  await assert.rejects(link.request({ op: 'import' }), /host not connected/);
  link.connect();
  ports[0]!.recv({ x: 1 });
  ports[0]!.recv({ x: 2 });
  assert.deepEqual(events, ['open', 'up']);
});

test('messages the owner consumes do not settle requests', async () => {
  const { link, ports } = setup((m) => m.op === 'scripts');
  link.connect();
  const r = link.request({ op: 'import' });
  ports[0]!.recv({ op: 'scripts', id: 1 });
  ports[0]!.recv({ id: 1, ok: true, result: 'y' });
  assert.equal(await r, 'y');
});

test('request times out', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { link } = setup();
    link.connect();
    const r = link.request({ op: 'import' }, 50);
    mock.timers.tick(50);
    await assert.rejects(r, /host request timed out/);
  } finally {
    mock.timers.reset();
  }
});

test('disconnect rejects every pending request, reports down, and schedules a doubling reconnect', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { link, ports, events } = setup();
    link.connect();
    const r = link.request({ op: 'import' });
    ports[0]!.drop();
    await assert.rejects(r, /host disconnected/);
    assert.deepEqual(events, ['open', 'down:host disconnected']);
    assert.equal(link.isOpen, false);
    mock.timers.tick(999);
    assert.equal(ports.length, 1);
    mock.timers.tick(1);
    assert.equal(ports.length, 2);
    ports[1]!.drop();
    mock.timers.tick(1999);
    assert.equal(ports.length, 2);
    mock.timers.tick(1);
    assert.equal(ports.length, 3);
  } finally {
    mock.timers.reset();
  }
});

test('a stale port disconnecting is ignored', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { link, ports, events } = setup();
    link.connect();
    ports[0]!.drop();
    mock.timers.tick(1000);
    const before = events.length;
    ports[0]!.drop(); // the old port again: the link now owns ports[1]
    assert.equal(events.length, before);
    assert.equal(link.isOpen, true);
  } finally {
    mock.timers.reset();
  }
});

test('connect throwing counts as down', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const events: string[] = [];
    const link = createHostLink({ connect: () => { throw new Error('boom'); }, onMessage: () => false, onOpen() {}, onUp() {}, onDown: (r) => void events.push(r) });
    link.connect();
    assert.deepEqual(events, ['boom']);
  } finally {
    mock.timers.reset();
  }
});
