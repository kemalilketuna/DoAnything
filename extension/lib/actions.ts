import { keyEvents } from '../../shared/keys.ts';
import { checkNavUrl, clickedAt, covered, HIT, NAV_TIMEOUT_ERROR, NAV_TIMEOUT_MS, noBox, waitExpression, waitLimit } from '../../shared/page.ts';
import { ACTION_OPS, unknownOp } from '../../shared/protocol.ts';
import type { ExtensionRequest } from '../../shared/protocol.ts';
import { evaluate, keepVisible, nodeOf, withSession } from './cdp.ts';
import type { CdpSession } from './cdp.ts';

type Req = Extract<ExtensionRequest, { op: (typeof ACTION_OPS)[number] }>;

const GROUP = 'da-actions';

// Chrome silently drops input until a page has drawn its first frame, and a tab opened in the background draws none until it is
// emulated as focused. The timeout is for a page that draws nothing.
const DRAWN = 'new Promise((r) => { setTimeout(r, 1000); requestAnimationFrame(() => requestAnimationFrame(r)); }).then(() => 1)';

// Background tabs may report themselves unfocused; emulate focus for the action and restore after.
async function focused<T>(s: CdpSession, fn: () => Promise<T>): Promise<T> {
  await s.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  try {
    await evaluate(s, DRAWN).catch(() => {});
    return await fn();
  } finally {
    await s.send('Emulation.setFocusEmulationEnabled', { enabled: keepVisible }).catch(() => {});
  }
}

async function click(s: CdpSession, selector: string): Promise<string> {
  try {
    const nodeId = await nodeOf(s, selector);
    await s.send('DOM.scrollIntoViewIfNeeded', { nodeId }).catch(() => {}); // fails for nodes without a box; reported below
    const { quads } = await s.send<{ quads: number[][] }>('DOM.getContentQuads', { nodeId }).catch(() => ({ quads: [] as number[][] }));
    const q = quads.find((x) => x.length === 8);
    if (!q) throw new Error(noBox(selector));
    const x = (q[0]! + q[2]! + q[4]! + q[6]!) / 4;
    const y = (q[1]! + q[3]! + q[5]! + q[7]!) / 4;
    const { object } = await s.send('DOM.resolveNode', { nodeId, objectGroup: GROUP });
    const hit = (await s.send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: HIT, arguments: [{ value: x }, { value: y }], returnByValue: true })).result.value;
    if (hit) throw new Error(covered(selector, x, y, hit));
    await focused(s, async () => {
      const m = { x, y, button: 'left', buttons: 1, clickCount: 1 };
      await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...m });
      await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...m, buttons: 0 });
    });
    return clickedAt(selector, x, y);
  } finally {
    await s.send('Runtime.releaseObjectGroup', { objectGroup: GROUP }).catch(() => {});
  }
}

async function type(s: CdpSession, selector: string, text: string): Promise<unknown> {
  try {
    const nodeId = await nodeOf(s, selector);
    await focused(s, async () => {
      await s.send('DOM.focus', { nodeId });
      await s.send('Input.insertText', { text });
    });
    const { object } = await s.send('DOM.resolveNode', { nodeId, objectGroup: GROUP });
    const r = await s.send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: 'function(){return typeof this.value==="string"?this.value:null}', returnByValue: true });
    return r.result.value ?? `typed ${text.length} chars`;
  } finally {
    await s.send('Runtime.releaseObjectGroup', { objectGroup: GROUP }).catch(() => {});
  }
}

async function key(s: CdpSession, name: string): Promise<string> {
  const events = keyEvents(name); // validates before touching the page
  await focused(s, async () => {
    for (const e of events) await s.send('Input.dispatchKeyEvent', e);
  });
  return `pressed ${name}`;
}

async function nav(s: CdpSession, url: string): Promise<{ url: string; title: string }> {
  checkNavUrl(url);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  await s.send('Page.enable');
  try {
    const loaded = new Promise<void>((resolve, reject) => {
      stop = s.listen((m) => m === 'Page.loadEventFired' && resolve());
      timer = setTimeout(() => reject(new Error(NAV_TIMEOUT_ERROR)), NAV_TIMEOUT_MS);
    });
    loaded.catch(() => {}); // avoid an unhandled rejection when we bail out early
    const r = await s.send('Page.navigate', { url });
    if (r.errorText) throw new Error(`navigation failed: ${r.errorText}`);
    if (r.loaderId) await loaded; // no loaderId = same-document navigation, no load event
    return await evaluate(s, '({url:location.href,title:document.title})');
  } finally {
    clearTimeout(timer);
    stop?.();
    if (s.device !== 'both') await s.send('Page.disable').catch(() => {}); // `both` listens for the page going away
  }
}

async function wait(s: CdpSession, selector: string, ms?: number): Promise<{ found: boolean; ms: number }> {
  const limit = waitLimit(ms);
  return evaluate(s, waitExpression(selector, limit));
}

export async function handleActions(req: Req, tabId: number): Promise<unknown> {
  return withSession(tabId, (s) => {
    switch (req.op) {
      case 'click': return click(s, req.selector);
      case 'type': return type(s, req.selector, req.text);
      case 'key': return key(s, req.key);
      case 'nav': return nav(s, req.url);
      case 'wait': return wait(s, req.selector, req.ms);
      default: return unknownOp(req);
    }
  });
}
