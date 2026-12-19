import { checkNavUrl, NAV_TIMEOUT_ERROR, NAV_TIMEOUT_MS, noMatch, waitExpression, waitLimit } from '../shared/page.ts';
import { unknownOp, type ExtensionRequest } from '../shared/protocol.ts';
import { click, key } from './input.ts';
import type { Gecko, Located, Tab } from './session.ts';

type Req = Extract<ExtensionRequest, { op: 'click' | 'key' | 'type' | 'nav' | 'wait' }>;

// 0.5: insertText needs the caret at the end of a contenteditable.
const TYPE = `function(t){this.focus();if(this.isContentEditable){const r=document.createRange();r.selectNodeContents(this);r.collapse(false);const s=getSelection();s.removeAllRanges();s.addRange(r)}document.execCommand('insertText',false,t);return typeof this.value==='string'?this.value:null}`;

async function type(g: Gecko, s: Tab, selector: string, text: string): Promise<unknown> {
  const v = await g.evaluate(s, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? { v: (${TYPE}).call(el, ${JSON.stringify(text)}) } : null; })()`) as { v: string | null } | null;
  if (!v) throw new Error(noMatch(selector));
  return v.v ?? `typed ${text.length} chars`;
}

async function nav(g: Gecko, s: Tab, url: string): Promise<{ url: string; title: string }> {
  checkNavUrl(url);
  try {
    await g.request(s.desc, 'navigateTo', { url, waitForLoad: true }, NAV_TIMEOUT_MS);
  } catch (e) {
    throw /timed out/.test(String((e as Error)?.message)) ? new Error(NAV_TIMEOUT_ERROR) : new Error(`navigation failed: ${(e as Error)?.message ?? e}`);
  }
  return await g.evaluate(s, '({ url: location.href, title: document.title })') as { url: string; title: string };
}

async function wait(g: Gecko, s: Tab, selector: string, ms?: number): Promise<{ found: boolean; ms: number }> {
  const limit = waitLimit(ms);
  return await g.evaluate(s, waitExpression(selector, limit), limit + 3000) as { found: boolean; ms: number };
}

export function handleActions(g: Gecko, req: Req, loc: Located): Promise<unknown> {
  return g.withTab(loc, (s) => {
    switch (req.op) {
      case 'click': return click(g, s, req.selector);
      case 'key': return key(g, s, req.key);
      case 'type': return type(g, s, req.selector, req.text);
      case 'nav': return nav(g, s, req.url);
      case 'wait': return wait(g, s, req.selector, req.ms);
      default: return unknownOp(req);
    }
  });
}
