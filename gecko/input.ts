import { keySpec } from '../shared/keys.ts';
import { clickedAt, covered, HIT, noBox, noMatch } from '../shared/page.ts';
import { finite } from './eval.ts';
import type { Gecko, Tab } from './session.ts';

// Trusted input without an OS event: chrome code in the content process of the tab's top frame hands events to the
// presShell (isTrusted, default actions run, works with the window inactive). There is no hit test, so click checks
// noMatch/noBox/covered itself first. Never dispatchEvent.
const RECT = `function(){this.scrollIntoView({block:'center',inline:'center'});const r=this.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,w:r.width,h:r.height}}`;
const send = (ev: string) => `w.windowUtils.dispatchDOMEventViaPresShellForTesting(el, ${ev})`;

export async function click(g: Gecko, s: Tab, selector: string): Promise<string> {
  const sel = JSON.stringify(selector);
  const box = await g.evaluate(s, `(() => { const el = document.querySelector(${sel}); if (!el) return null; const b = (${RECT}).call(el); b.hit = b.w > 0 && b.h > 0 ? (${HIT}).call(el, b.x, b.y) : ''; return b; })()`) as { x: number; y: number; w: number; h: number; hit: string } | null;
  if (!box) throw new Error(noMatch(selector));
  const [x, y, bw, bh] = [box.x, box.y, box.w, box.h].map(finite) as [number, number, number, number]; // page-made: validated before it reaches chrome code
  if (!(bw > 0 && bh > 0)) throw new Error(noBox(selector));
  if (box.hit) throw new Error(covered(selector, x, y, String(box.hit)));
  // pointerdown, mousedown, pointerup, mouseup: the browser synthesizes the click itself (sending one doubles it)
  const found = await g.content(s, `
    const el = w.document.querySelector(${sel}); if (!el) return false;
    const o = { bubbles: true, cancelable: true, composed: true, view: w, clientX: ${x}, clientY: ${y}, button: 0, detail: 1 };
    const P = { pointerId: 1, pointerType: 'mouse', isPrimary: true };
    ${send("new w.PointerEvent('pointerdown', { ...o, ...P, buttons: 1 })")};
    ${send("new w.MouseEvent('mousedown', { ...o, buttons: 1 })")};
    ${send("new w.PointerEvent('pointerup', { ...o, ...P })")};
    ${send("new w.MouseEvent('mouseup', o)")};
    return true;`);
  if (!found) throw new Error(noMatch(selector));
  return clickedAt(selector, x, y);
}

// What a key does after keydown, as Firefox does it: printable keys and Enter get a keypress that pages can see; the editing
// keys run their editor command (beforeinput/input, no page-visible keypress); Tab moves focus; the rest (arrows, ...) get a
// keypress that only the browser's own handlers see (dispatchEventToChromeOnly). Nothing here shows a page a keypress that
// real Firefox would not.
const AFTER_KEYDOWN: Record<string, string> = {
  Backspace: "d.execCommand('delete')",
  Delete: "d.execCommand('forwardDelete')",
  Tab: 'Services.focus.moveFocus(v, null, Services.focus.MOVEFOCUS_FORWARD, Services.focus.FLAG_BYKEY)',
};

// The body of one key press in window `w`. An OOP iframe holding the focus answers {frame: its browsing context id}.
const press = (name: string): string => {
  const k = keySpec(name);
  const text = [...k.key].length === 1;
  const init = (ty: string) => JSON.stringify({ bubbles: true, cancelable: true, composed: true, key: k.key, code: k.code, keyCode: ty === 'keypress' && text ? 0 : k.vk, charCode: ty === 'keypress' && text ? k.key.codePointAt(0) : 0 });
  const down = text || k.key === 'Enter' ? `fire(el, 'keypress', ${init('keypress')})` : AFTER_KEYDOWN[k.key] ?? `v.windowUtils.dispatchEventToChromeOnly(el, new v.KeyboardEvent('keypress', { ...${init('keypress')}, view: v }))`;
  return `
    let d = w.document, el = d.activeElement || d.body;
    while (el && /^i?frame$/i.test(el.localName)) { // same-process iframes: the focus is in the innermost document
      if (!el.contentDocument) { const id = el.browsingContext?.id; if (id === undefined) throw new Error('the focus is inside a frame key cannot reach'); return { frame: id }; }
      d = el.contentDocument; el = d.activeElement || d.body;
    }
    const v = d.defaultView;
    const fire = (t, ty, init) => v.windowUtils.dispatchDOMEventViaPresShellForTesting(t, new v.KeyboardEvent(ty, { ...init, view: v }));
    if (fire(el, 'keydown', ${init('keydown')})) ${down};
    fire(d.activeElement || d.body, 'keyup', ${init('keyup')});
    return {};`;
};

export async function key(g: Gecko, s: Tab, name: string): Promise<string> {
  const body = press(name); // validates the name before touching the page
  let frame: number | undefined;
  for (let depth = 0; depth < 8; depth++) {
    const r = await g.content(s, body, frame) as { frame?: number };
    if (r.frame === undefined) return `pressed ${name}`;
    frame = finite(r.frame); // the focus is in this out-of-process frame: continue in its process
  }
  throw new Error('the focus is nested too deep in iframes');
}
