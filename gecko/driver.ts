import { ACTION_OPS, CDP_OPS, INSPECT_OPS, limitOpResult, type ExtensionRequest, type LocateRequest, type LocateResult } from '../shared/protocol.ts';
import type { App } from './apps.ts';
import { handleActions } from './actions.ts';
import { handleInspect } from './inspect.ts';
import { handleWatch } from './watch.ts';
import { geckoFor, type Gecko } from './session.ts';

type Ask = (req: Omit<LocateRequest, 'id'>) => Promise<LocateResult>;
const has = (ops: readonly string[], op: string) => ops.includes(op);

// Each of these gets its own step of the move from WebDriver BiDi to the DevTools server; until then they say so.
const NOT_YET = ['click', 'key', 'listeners', 'ax', 'sources', 'source'];
const COVERAGE = 'coverage is not available in Firefox/Zen (no debugger API)';

// Devtools ops of the Gecko host: locate the tab through the extension, then run them over the DevTools server.
export function createDriver({ app, askExtension, gecko = geckoFor(app) }: { app: App; askExtension: Ask; gecko?: Gecko }) {
  return {
    // Throws on failure; the host turns that into { ok: false, error }.
    async handle(req: ExtensionRequest): Promise<unknown> {
      if (has(NOT_YET, req.op)) throw new Error(`${req.op} is not available yet on Zen/Firefox`);
      if (req.op === 'coverage') throw new Error(COVERAGE);
      const loc = await gecko.locate(('tab' in req ? req.tab : 0), (tab) => askExtension({ op: 'locate', tab }));
      const r = req as any;
      if (has(ACTION_OPS, req.op)) return limitOpResult(await handleActions(gecko, r, loc));
      if (has(CDP_OPS, req.op)) return limitOpResult(await handleWatch(gecko, r, loc));
      if (has(INSPECT_OPS, req.op)) return limitOpResult(await handleInspect(gecko, r, loc));
      throw new Error(`unknown op: ${req.op}`);
    },
    shutdown: () => gecko.shutdown(),
  };
}
