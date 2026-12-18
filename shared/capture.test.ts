import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCapture, type CaptureEvent } from './capture.ts';

test('finish waits for pending bodies and durable acknowledgements in sequence', async () => {
  const events: CaptureEvent[] = [];
  let body!: () => void;
  const waitBody = new Promise<void>((resolve) => { body = resolve; });
  const capture = createCapture('run', async (_, e) => { events.push(e); });
  capture.push('capture.scope', {});
  capture.track(async () => { await waitBody; capture.push('capture.body', { text: 'full-body' }); });
  let done = false;
  const stopping = capture.finish().then((ack) => { done = true; return ack; });
  await new Promise((r) => setTimeout(r, 5)); assert.equal(done, false);
  body();
  const ack = await stopping;
  assert.equal(ack.lastSequence, 3);
  assert.deepEqual(events.map((e) => e.method), ['capture.scope', 'capture.body', 'capture.stopped']);
});

test('queue overflow and transport failures reject final completion', async () => {
  const overflow = createCapture('run', async () => {}, { eventBytes: 200, queueBytes: 200, tasks: 1 });
  overflow.push('large', { value: 'x'.repeat(1000) });
  await assert.rejects(overflow.finish(), /queue limit/);
  const failed = createCapture('run', async () => { throw new Error('host disconnected'); });
  failed.push('capture.scope', {});
  await assert.rejects(failed.finish(), /host disconnected/);
});

test('body failures become explicit source issues', async () => {
  const events: CaptureEvent[] = [];
  const capture = createCapture('run', async (_, e) => { events.push(e); });
  capture.track(async () => { throw new Error('body evicted'); });
  await capture.finish();
  assert.equal(events[0]?.method, 'capture.issue');
});

test('a burst queues body reads instead of dropping them at the concurrent-reader limit', async () => {
  const events: CaptureEvent[] = [];
  let readers=0, maxReaders=0;
  const capture=createCapture('run',async(_,event)=>{events.push(event);},{eventBytes:1_000_000,queueBytes:10_000_000,tasks:2});
  for(let i=0;i<80;i++)capture.track(async()=>{
    readers++;maxReaders=Math.max(maxReaders,readers);
    await new Promise(resolve=>setTimeout(resolve,1));
    capture.push('capture.body',{requestId:i});readers--;
  });
  await capture.finish();
  assert.equal(maxReaders,2);
  assert.equal(events.filter(e=>e.method==='capture.body').length,80);
  assert.equal(events.filter(e=>e.method==='capture.issue').length,0);
});

test('a stalled body cannot hold record-stop indefinitely or produce a terminal success', async () => {
  const events: CaptureEvent[] = [];
  const capture=createCapture('run',async(_,event)=>{events.push(event);},{eventBytes:10000,queueBytes:10000,tasks:1,stopMs:5});
  capture.track(()=>new Promise(()=>{}));
  await assert.rejects(capture.finish(),/stop deadline/);
  assert.equal(events.some(event=>event.method==='capture.stopped'),false);
});
