// `da record`: tells the background what a person does on this page. Registered only while a recording runs (lib/recorder.ts), in every
// frame; the page can neither see it nor send events through it. A tab that is not recorded gets `false` and the listeners go.
// Never sends what was typed: no value, no length, no plain key.
import { redactText } from '../../shared/consolelog.ts';
import type { PageEvent } from '../../shared/record.ts';

type Send = Omit<PageEvent, 't' | 'frame'> & { t?: number };
const CONTROL = 'a,button,input,select,textarea,summary,label,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[onclick]';
const NOT_TEXT = /^(checkbox|radio|file|range|color|date|datetime-local|month|time|week|submit|button|reset|image|hidden)$/;
const KEY = /^(Enter|Escape|Tab|Backspace|Delete|Arrow\w+|Page\w+|Home|End|F\d+| )$/;
const KEY_IN_FIELD = /^(Enter|Escape|Tab)$/; // the others edit the text: that is "type"

const isField = (el: Element): boolean => el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !NOT_TEXT.test(el.type)) || (el instanceof HTMLElement && el.isContentEditable);

// The shortest path that finds only this element; an element in a shadow root follows its host after ">>".
function selector(el: Element): string {
  const root = el.getRootNode();
  if (!(root instanceof Document || root instanceof ShadowRoot)) return el.localName;
  const only = (s: string) => { try { return root.querySelectorAll(s).length === 1; } catch { return false; } };
  let path = '';
  for (let n: Element | null = el, depth = 0; n && depth < 6; n = n.parentElement, depth++) {
    const tag = CSS.escape(n.localName), tail = path && ` > ${path}`;
    const named = [n.id && redactText(n.id) === n.id && `#${CSS.escape(n.id)}`, ...['data-testid', 'name', 'aria-label'].map((a) => { const v = n!.getAttribute(a); return v && v.length <= 60 && redactText(v) === v && `[${a}="${CSS.escape(v)}"]`; })].find((x) => x && only(tag + x));
    const alike = named || !n.parentElement ? [] : [...n.parentElement.children].filter((c) => c.localName === n!.localName);
    path = tag + (named || (alike.length > 1 ? `:nth-of-type(${alike.indexOf(n) + 1})` : '')) + tail;
    if (only(path)) break;
  }
  return root instanceof ShadowRoot ? `${selector(root.host)} >> ${path}` : path;
}

// The name a person sees on the control. Text that somebody may have typed is never read: only a control's own text is, because
// editors such as Monaco show what is typed in plain elements beside a hidden textarea.
function label(el: Element): string | undefined {
  const aria = el.getAttribute('aria-label');
  if (aria) return aria;
  if (el instanceof HTMLInputElement && /^(submit|button|reset)$/.test(el.type)) return el.value;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    const l = el.labels?.[0];
    return (l && !l.querySelector('select,textarea') ? l.textContent : null) || el.getAttribute('placeholder') || undefined;
  }
  const typed = !el.matches(CONTROL) || (el instanceof HTMLElement && el.isContentEditable) || el.closest('[role=textbox]') || el.querySelector('input,textarea,select,[contenteditable],[role=textbox]:not(:empty)');
  const own = typed && !(el instanceof HTMLLabelElement && !el.querySelector('textarea,select,[contenteditable],[role=textbox]')) ? null : el.textContent;
  return (own && own.length <= 200 ? own : null) || el.getAttribute('title') || el.querySelector('img[alt]')?.getAttribute('alt') || undefined;
}

export default defineContentScript({
  matches: ['<all_urls>'],
  registration: 'runtime',
  main() {
    const g = globalThis as { __daRecord?: () => void };
    g.__daRecord?.(); // injected again (a new recording): the old listeners go
    const off = new AbortController();
    const stop = () => (off.abort(), delete g.__daRecord);
    g.__daRecord = stop;
    const send = (e: Send, at?: Event) => {
      // the event's own time, also when a busy page handles it late
      const t = e.t ?? Date.now() - (at ? performance.now() - at.timeStamp : 0);
      try {
        chrome.runtime.sendMessage({ da: 'record', event: { ...e, t } }).then((go) => void (go === false && stop()), stop);
      } catch { stop(); } // the extension was reloaded
    };
    const on = (type: string, fn: (e: any, el: Element) => void) => addEventListener(type, (e) => {
      const el = e.composedPath()[0];
      if (e.isTrusted) fn(e, el instanceof Element ? el : document.documentElement);
    }, { capture: true, passive: true, signal: off.signal });
    const about = (el: Element) => ({ target: selector(el), label: label(el) });
    const click = (kind: PageEvent['kind']) => (e: MouseEvent, el: Element) => send({ kind, ...about(el.closest(CONTROL) ?? el), detail: kind === 'click' && !e.detail ? 'by key' : undefined }, e); // Enter or Space on it, or Enter in its form

    if (self === top) {
      send({ kind: 'page', url: location.href, t: Date.now() - performance.now() });
      addEventListener('load', (e) => send({ kind: 'loaded' }, e), { signal: off.signal });
    } else send({ kind: 'loaded' }); // only to hear whether this tab is recorded: the background keeps the top page's
    on('click', click('click'));
    on('auxclick', (e, el) => e.button === 1 && click('middle-click')(e, el));
    on('contextmenu', click('right-click'));
    on('submit', (e, el) => send({ kind: 'submit', target: selector(el) }, e));
    on('drop', (e, el) => send({ kind: 'drop', ...about(el), detail: e.dataTransfer?.files.length ? `${e.dataTransfer.files.length} files` : undefined }, e));
    on('input', (e, el) => isField(el) && send({ kind: /^insertFrom(Paste|Drop)/.test(e.inputType ?? '') ? 'paste' : 'type', ...about(el) }, e));
    on('change', (e, el) => {
      if (isField(el)) return;
      if (el instanceof HTMLInputElement && /^(checkbox|radio)$/.test(el.type)) send({ kind: 'check', detail: el.checked ? 'on' : 'off', ...about(el) }, e);
      else if (el instanceof HTMLInputElement && el.type === 'file') send({ kind: 'files', detail: `${el.files?.length ?? 0} files`, ...about(el) }, e);
      else send({ kind: 'choose', ...about(el) }, e);
    });
    on('keydown', (e: KeyboardEvent, el) => {
      if (e.isComposing || typeof e.key !== 'string') return; // autofill sends key events without a key
      const combo = (e.ctrlKey || e.metaKey) && !e.altKey && e.key.length === 1; // with Alt it can be a typed character
      if (!combo && !(isField(el) ? KEY_IN_FIELD : KEY).test(e.key)) return;
      const mods = [e.ctrlKey && 'Ctrl', e.metaKey && 'Meta', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean);
      send({ kind: 'key', detail: [...mods, e.key === ' ' ? 'Space' : e.key].join('+'), target: el === document.documentElement || el === document.body ? undefined : selector(el) }, e);
    });
  },
});
