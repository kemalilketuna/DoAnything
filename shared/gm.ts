// Tampermonkey's GM_* API for one script. `gmRuntime` runs in the page, in the script's own world: it is stringified
// into the registered code, so it must not reference anything outside its own body.
export type GmResource = { mime: string; b64: string };
export type GmCtx = { id: string; token: string; grants: string[]; info: unknown; resources: Record<string, GmResource>; page: boolean };

// The names a script body sees; the ones not granted are undefined, as in Tampermonkey.
export const GM_NAMES = [
  'GM_info', 'GM_log', 'GM_addStyle', 'GM_addElement', 'GM_setClipboard', 'GM_getResourceText', 'GM_getResourceURL',
  'GM_getValue', 'GM_setValue', 'GM_deleteValue', 'GM_listValues', 'GM_addValueChangeListener', 'GM_removeValueChangeListener', 'GM_openInTab', 'GM_notification',
  'GM_registerMenuCommand', 'GM_unregisterMenuCommand', 'GM_xmlhttpRequest', 'GM_download', 'GM', 'unsafeWindow',
];

export async function gmRuntime(ctx: GmCtx, signal: AbortSignal): Promise<Record<string, unknown>> {
  const has = (...g: string[]) => g.some((x) => ctx.grants.includes(x));
  const rt = (globalThis as any).chrome?.runtime;
  const call = async (op: string, args: Record<string, unknown> = {}): Promise<any> => {
    if (!rt?.sendMessage) throw new Error('DoAnything: this grant needs the extension, and it is not reachable here');
    const r = await rt.sendMessage({ id: ctx.id, token: ctx.token, op, ...args });
    if (!r || 'error' in r) throw new Error(r?.error ?? 'DoAnything: no answer from the extension');
    return r.result;
  };
  const warn = (e: unknown) => console.error('[da]', ctx.id, e);
  const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const toB64 = (u8: Uint8Array) => {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const abs = (u: string) => new URL(u, location.href).href;
  const copy = (v: unknown) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  const hasValues = has('getValue', 'setValue', 'deleteValue', 'listValues', 'addValueChangeListener', 'removeValueChangeListener');
  // null prototype: 'toString' / '__proto__' are plain keys
  const nullMap = (o: object) => Object.assign(Object.create(null), o) as Record<string, unknown>;
  const values = nullMap(hasValues ? await call('values') : {});
  const src = Math.random().toString(36).slice(2); // tells this tab's own sets apart from other tabs' on the port

  const api: Record<string, any> = {};
  api.info = ctx.info;
  api.log = (...a: unknown[]) => console.log(...a);
  api.addStyle = (css: string) => {
    const s = document.createElement('style');
    s.textContent = css;
    (document.head ?? document.documentElement).append(s);
    return s;
  };
  api.addElement = (a: any, b: any, c?: any) => {
    const [parent, tag, attrs] = typeof a === 'string' ? [document.head ?? document.body ?? document.documentElement, a, b] : [a, b, c];
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs ?? {})) k === 'textContent' ? (el.textContent = String(v)) : el.setAttribute(k, String(v));
    parent.append(el);
    return el;
  };
  // shortcut: the page's clipboard needs focus and a recent click; move to an offscreen document if scripts copy from timers.
  api.setClipboard = (data: unknown) => navigator.clipboard.writeText(String(data)).catch(warn);
  const res = (name: string) => (Object.hasOwn(ctx.resources, name) ? ctx.resources[name] : undefined);
  api.getResourceText = (name: string) => (res(name) ? new TextDecoder().decode(bytes(res(name)!.b64)) : null);
  api.getResourceURL = (name: string) => (res(name) ? `data:${res(name)!.mime};base64,${res(name)!.b64}` : null);

  const listeners = new Map<number, { name: string; cb: (...a: unknown[]) => void }>();
  let lid = 0;
  const notify = (k: string, was: unknown, now: unknown, remote: boolean) =>
    listeners.forEach((l) => {
      if (l.name === k) try { l.cb(k, copy(was), copy(now), remote); } catch (e) { warn(e); }
    });
  api.getValue = (k: string, d?: unknown) => (Object.hasOwn(values, k) ? copy(values[k]) : d);
  api.setValue = (k: string, v: unknown) => {
    k = String(k);
    const was = values[k];
    values[k] = copy(v);
    call('set', { key: k, value: values[k], src }).catch(warn);
    notify(k, was, values[k], false);
  };
  api.deleteValue = (k: string) => {
    k = String(k);
    const was = values[k];
    delete values[k];
    call('del', { key: k, src }).catch(warn);
    notify(k, was, undefined, false);
  };
  api.listValues = () => Object.keys(values);
  api.addValueChangeListener = (name: string, cb: (...a: unknown[]) => void) => (listeners.set(++lid, { name: String(name), cb }), lid);
  api.removeValueChangeListener = (id: number) => void listeners.delete(id);

  // Other tabs' changes arrive on a port to the background. If the worker restarts the port drops: reconnect with
  // backoff, re-read the values and fire listeners for what changed meanwhile. Stops when the script is removed.
  if (hasValues && rt?.connect) {
    const remoteSet = (k: string, now: unknown, gone: boolean) => {
      const was = values[k];
      if (gone) delete values[k];
      else values[k] = now;
      notify(k, was, gone ? undefined : now, true);
    };
    let fails = 0;
    const open = async () => {
      if (signal.aborted) return;
      const port = rt.connect({ name: JSON.stringify({ id: ctx.id, token: ctx.token }) });
      port.onMessage.addListener((m: any) => m.src !== src && remoteSet(m.key, m.value, !!m.del));
      let retried = false;
      const retry = () => {
        if (retried) return;
        retried = true;
        // shortcut: gives up after 8 failed reconnects in a row (script off or extension gone); a page reload starts over.
        if (!signal.aborted && ++fails < 8) setTimeout(open, Math.min(30000, 500 * 2 ** fails));
      };
      port.onDisconnect.addListener(retry);
      signal.addEventListener('abort', () => port.disconnect(), { once: true });
      try {
        const fresh = nullMap(await call('values'));
        fails = 0;
        for (const k of new Set([...Object.keys(values), ...Object.keys(fresh)]))
          if (JSON.stringify(values[k]) !== JSON.stringify(fresh[k])) remoteSet(k, fresh[k], !Object.hasOwn(fresh, k));
      } catch {
        port.disconnect();
        retry();
      }
    };
    open();
  }

  api.openInTab = (url: string, o?: boolean | { active?: boolean }) => {
    call('openInTab', { url: abs(url), active: typeof o === 'object' ? !!o.active : !o }).catch(warn);
    return { closed: false };
  };
  api.notification = (d: any, title?: string) => {
    const o = typeof d === 'object' && d ? d : { text: d, title };
    call('notification', { text: String(o.text ?? ''), title: String(o.title ?? (ctx.info as any).script.name) }).catch(warn);
  };

  const menu = new Map<number, { name: string; fn: () => void }>();
  let next = 0;
  api.registerMenuCommand = (name: string, fn: () => void) => (menu.set(++next, { name: String(name), fn }), next);
  api.unregisterMenuCommand = (id: number) => void menu.delete(id);
  // The popup lists and runs commands by executing code in this script's own world, which the page cannot see.
  if (has('registerMenuCommand')) {
    const g = globalThis as any;
    const own = { list: () => [...menu].map(([id, m]) => [id, m.name]), run: (id: number) => menu.get(id)?.fn() };
    g.__daMenu = own;
    signal.addEventListener('abort', () => g.__daMenu === own && delete g.__daMenu);
  }

  api.xmlhttpRequest = (d: any) => {
    let aborted = false, ended = false;
    const rid = Math.random().toString(36).slice(2) + Date.now(); // randomUUID needs a secure context
    const fire = (name: string, resp: unknown) => !aborted && typeof d[name] === 'function' && d[name](resp);
    (async () => {
      const data = d.data;
      let body: { text?: string; b64?: string } | undefined;
      if (data == null) body = undefined;
      else if (typeof data === 'string' || data instanceof URLSearchParams) body = { text: String(data) };
      else if (data instanceof Blob) body = { b64: toB64(new Uint8Array(await data.arrayBuffer())) };
      else if (data instanceof ArrayBuffer) body = { b64: toB64(new Uint8Array(data)) };
      else if (ArrayBuffer.isView(data)) body = { b64: toB64(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)) };
      else throw new Error('GM_xmlhttpRequest: data must be a string, URLSearchParams, Blob or ArrayBuffer');
      const headers = Object.fromEntries(Object.entries(d.headers ?? {}).map(([k, v]) => [k, String(v)]));
      if (aborted) return;
      const r = await call('xhr', { req: { method: String(d.method ?? 'GET'), url: abs(d.url), headers, body, timeout: Number(d.timeout) || 0, anonymous: !!d.anonymous }, rid });
      ended = true;
      const raw = bytes(r.b64);
      const text = new TextDecoder().decode(raw);
      let response: unknown = text;
      if (d.responseType === 'json') try { response = JSON.parse(text); } catch { response = undefined; }
      else if (d.responseType === 'arraybuffer') response = raw.buffer;
      else if (d.responseType === 'blob') response = new Blob([raw], { type: r.mime });
      let responseXML: unknown = null;
      if (d.responseType === 'document') {
        const m = String(r.mime).split(';')[0]!.trim().toLowerCase();
        const xml = /[/+]xml$/.test(m);
        const type = xml ? (['text/xml', 'application/xml', 'application/xhtml+xml', 'image/svg+xml'].includes(m) ? m : 'application/xml') : 'text/html';
        response = new DOMParser().parseFromString(text, type as DOMParserSupportedType);
        if (xml) responseXML = response;
      }
      const resp = { readyState: 4, status: r.status, statusText: r.statusText, finalUrl: r.finalUrl, responseHeaders: r.headers, responseText: text, response, responseXML, context: d.context };
      fire('onreadystatechange', resp);
      fire('onload', resp);
      fire('onloadend', resp);
    })().catch((e) => {
      ended = true;
      const error = String(e?.message ?? e);
      const resp = { readyState: 4, status: 0, statusText: '', finalUrl: d.url, responseHeaders: '', responseText: '', response: null, error, context: d.context };
      if (!fire(/timed out/.test(error) ? 'ontimeout' : 'onerror', resp)) warn(e);
      fire('onloadend', resp);
    });
    return {
      abort: () => {
        if (aborted || ended) return;
        ended = aborted = true;
        call('xhrAbort', { rid }).catch(() => {});
        const resp = { readyState: 4, status: 0, statusText: '', finalUrl: d.url, responseHeaders: '', responseText: '', response: null, context: d.context };
        for (const n of ['onabort', 'onloadend']) typeof d[n] === 'function' && d[n](resp);
      },
    };
  };
  api.download = (a: any, name?: string) => {
    const o = typeof a === 'object' && a ? a : { url: a, name };
    call('download', { url: abs(o.url), name: String(o.name ?? '') }).then(() => o.onload?.(), (e) => (o.onerror ? o.onerror({ error: e.message }) : warn(e)));
  };

  // In its own world `window` is not the page's and Chrome has no safe way across: page variables cannot be seen or set.
  // Say so where it happens (once per name) instead of failing silently; the DOM and window methods still work.
  const ownWindow = () => {
    const told = new Set<PropertyKey>();
    const tell = (k: PropertyKey) => told.has(k) || (told.add(k), console.warn('[da]', ctx.id, `unsafeWindow.${String(k)}: page variables are not visible to a script whose @grant reaches the extension (it runs in its own world)`));
    const bound = new WeakMap<Function, Function>();
    return new Proxy(window, {
      get(t, k) {
        const v = (t as any)[k];
        if (v === undefined && typeof k === 'string') tell(k);
        // window methods need the real window as `this`; constructors (they have a prototype) keep their statics
        if (typeof v !== 'function' || 'prototype' in v) return v;
        if (!bound.has(v)) bound.set(v, v.bind(t));
        return bound.get(v);
      },
      set(t, k, v) {
        tell(k);
        (t as any)[k] = v;
        return true;
      },
    });
  };

  const GM: Record<string, unknown> = { info: ctx.info };
  const asGM: Record<string, string> = { xmlhttpRequest: 'xmlHttpRequest', getResourceURL: 'getResourceUrl' };
  const out: Record<string, unknown> = { GM_info: ctx.info, GM, unsafeWindow: ctx.page ? window : ownWindow() };
  for (const [k, fn] of Object.entries(api)) {
    const granted = k === 'info' || has(k, asGM[k] ?? k);
    if (!granted || typeof fn !== 'function') continue;
    out['GM_' + k] = fn;
    // GM.* is the promise flavour of the same calls.
    GM[asGM[k] ?? k] = k === 'xmlhttpRequest'
      ? (d: any) => {
          let h: any;
          const p: any = new Promise((res, rej) => (h = fn({ ...d, onload: (r: unknown) => (d.onload?.(r), res(r)), onerror: (r: any) => (d.onerror?.(r), rej(r)), onabort: (r: any) => (d.onabort?.(r), rej(r)), ontimeout: (r: any) => (d.ontimeout?.(r), rej(r)) })));
          p.abort = () => h.abort(); // Tampermonkey's promise carries abort too
          return p;
        }
      : async (...a: unknown[]) => fn(...a);
  }
  return out;
}

// This machine or its network, by name or literal address.
// Takes a URL's hostname (already canonical: numeric IPv4 forms are dotted, IPv6 compressed). By name only: a public
// name that resolves to a private address is not caught here: the host checks resolved IPs (@require downloads, and GM requests allowed only by `*`).
export function isLocalHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  return h.includes(':')
    ? /^(::|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|fe[c-f][0-9a-f]:|ff[0-9a-f]{2}:|2002:|2001:(0:|:)|2001:db8:|64:ff9b:)/.test(h) // ::1, v4-mapped/compatible, ULA, link-local/site-local, multicast, 6to4, Teredo, documentation, NAT64
    : h === '' || /^(localhost$|.*\.localhost$|.*\.local$|.*\.internal$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.|192\.0\.[02]\.|192\.88\.99\.|198\.1[89]\.|198\.51\.100\.|203\.0\.113\.|2(2[4-9]|[34]\d|5[0-5])\.)/.test(h);
}

// How may a script with these @connect lines reach `host` from a page on `pageHost`? 'direct': its own site, or a
// listed host and its subdomains (fetched in the extension, with cookies). 'host': only because of `*`, any host except
// local ones: the native host fetches it and checks the resolved address. null: not at all (local ones must be listed by name).
// Intranet names (single-label, .lan, .home.arpa, ...) count as local here only; assets.ts feeds isLocalHost resolved IPs.
export const intranetName = (h: string) => /^[^.:]+$/.test(h) || /\.(lan|home\.arpa|corp|intranet|home|localdomain|box|private|test|example|invalid|localnet)$/.test(h);
export function connectVia(connects: string[], host: string, pageHost: string): 'direct' | 'host' | null {
  // host and pageHost are URL `.host` (with port): own-site is exact; @connect names match the hostname on any port.
  host = host.toLowerCase();
  if (host === pageHost.toLowerCase()) return 'direct';
  host = host.replace(/:\d+$/, '');
  if (connects.some((c) => c !== '*' && c !== 'self' && (host === c || host.endsWith('.' + c)))) return 'direct';
  return connects.includes('*') && !isLocalHost(host) && !intranetName(host.replace(/\.+$/, '')) ? 'host' : null;
}
