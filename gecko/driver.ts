import type { CaptureSink } from '../shared/capture.ts';
import { ACTION_OPS, CDP_OPS, INSPECT_OPS, limitOpResult, type ExtensionRequest } from '../shared/protocol.ts';
import type { App } from './apps.ts';
import { handleActions } from './actions.ts';
import { handleCapture } from './capture.ts';
import { handleDevice } from './device.ts';
import { handleInspect } from './inspect.ts';
import { createRecorder } from './record.ts';
import { handleWatch } from './watch.ts';
import { geckoFor, type Ask, type Gecko } from './session.ts';

const has = (ops: readonly string[], op: string) => ops.includes(op);

// Devtools ops of the Gecko host: locate the tab through the extension, then run them over the DevTools server.
export function createDriver({ app, askExtension, onCapture = () => {}, gecko = geckoFor(app) }: { app: App; askExtension: Ask; onCapture?: CaptureSink; gecko?: Gecko }) {
  let last: Promise<unknown> = Promise.resolve(); // two mode switches at once would leave two modes on
  const recorder = createRecorder(gecko, askExtension);
  return {
    // Throws on failure; the host turns that into { ok: false, error }.
    async handle(req: ExtensionRequest): Promise<unknown> {
      if (req.op === 'device') {
        const job = last.then(() => handleDevice(gecko, req, askExtension));
        last = job.catch(() => {});
        return job;
      }
      if (req.op === 'record' && req.action === 'stop') return limitOpResult(await recorder.stop(req));
      const loc = await gecko.locate(('tab' in req ? req.tab : 0), (tab) => askExtension({ op: 'locate', tab }));
      const r = req as any;
      if (req.op === 'record') return recorder.start(req, loc);
      if (req.op === 'capture') return handleCapture(gecko, req, loc, onCapture);
      if (has(ACTION_OPS, req.op)) return limitOpResult(await handleActions(gecko, r, loc));
      if (has(CDP_OPS, req.op)) return limitOpResult(await handleWatch(gecko, r, loc));
      if (has(INSPECT_OPS, req.op)) return limitOpResult(await handleInspect(gecko, r, loc));
      throw new Error(`unknown op: ${req.op}`);
    },
    shutdown: () => gecko.shutdown(),
  };
}
