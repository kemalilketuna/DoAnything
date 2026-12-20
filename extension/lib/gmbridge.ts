import { connectVia } from '../../shared/gm.ts';
import { errMsg } from '../../shared/error.ts';
import { GM_MAX_BODY } from '../../shared/protocol.ts';
import type { GmFetchReq, GmFetchResult, HostRequest, Without } from '../../shared/protocol.ts';
import type { Status } from '../../shared/registry.ts';
import { isValidId, parseHeader, VALUE_GRANTS } from '../../shared/userscript.ts';
import type { Meta } from '../../shared/userscript.ts';
import { allowKeyed } from './ratelimit.ts';
import { blobUrlFromB64, dispositionFromHeaders, fetchBlobUrl, launchableName } from './gmfetch.ts';

// GM_* API for granted scripts: tokens, values, xhr, download, notifications. Must run synchronously at worker start.
// `getScripts` is the current script list a call is checked against.
// chrome.storage.local key of one script's GM values; only this module reads, writes or drops them.
const GM_VALUES_PREFIX = 'gm:';
// GM_openInTab and GM_notification calls allowed per script per minute.
const UI_MAX_PER_MIN = 10;
// GM_setValue caps: one value, and one script's whole store (the `values` call returns all of it on every tab load).
const VALUE_MAX_BYTES = 1024 * 1024;
const VALUES_MAX_BYTES = 5 * 1024 * 1024;
const VALUES_MAX_KEYS = 1000;
// Remembered tokens, so a big script is not hashed in full on every GM_* call.
const TOKEN_CACHE_MAX = 64;

export function initGmBridge(getScripts: () => Promise<Status['scripts']>, hostRequest: (msg: Without<HostRequest, 'id'>, ms?: number) => Promise<unknown>, hostUp: () => boolean) {
  const uiTimes = new Map<string, number[]>();
  // ---- GM tokens: a script proves which script and which saved code it is with HMAC(secret, id + code), baked into its own world's code ----
  let secret: Promise<CryptoKey> | undefined;
  const key = () =>
    (secret ??= (async () => {
      let raw = (await chrome.storage.local.get('gmSecret')).gmSecret as string | undefined;
      if (!raw) await chrome.storage.local.set({ gmSecret: (raw = crypto.randomUUID() + crypto.randomUUID()) });
      return crypto.subtle.importKey('raw', new TextEncoder().encode(raw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    })());
  // Bound to the code: any save changes it, so an old instance's token stops working. Derived from stored state, so a restarted worker accepts the current code's token.
  const tokens = new Map<string, { code: string; token: string }>();
  async function tokenFor(id: string, code: string): Promise<string> {
    const hit = tokens.get(id);
    if (hit?.code === code) return hit.token;
    const token = await hmac(id, code);
    tokens.delete(id);
    tokens.set(id, { code, token });
    if (tokens.size > TOKEN_CACHE_MAX) tokens.delete(tokens.keys().next().value!);
    return token;
  }
  async function hmac(id: string, code: string): Promise<string> {
    const sig = await crypto.subtle.sign('HMAC', await key(), new TextEncoder().encode(`${id}\0${code}`));
    return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }


  // ---- GM_* calls from granted scripts (each in its own world, proving itself with its token) ----
  async function grantedMeta(m: any): Promise<Meta> {
    if (typeof m?.id !== 'string' || !isValidId(m.id) || typeof m.token !== 'string') throw new Error('not allowed');
    const s = (await getScripts()).find((x) => x.id === m.id && x.enabled && !x.error);
    if (s && m.token !== (await tokenFor(s.id, s.code))) throw new Error('not allowed');
    const p = s && parseHeader(s.code);
    if (!p?.ok) throw new Error('script is off or gone');
    return p.meta;
  }
  const httpUrl = (u: unknown) => {
    const url = new URL(String(u));
    if (!/^https?:$/.test(url.protocol)) throw new Error(`only http(s) URLs: ${url.protocol}`);
    return url;
  };
  const pageHost = (sender: chrome.runtime.MessageSender) => {
    try {
      return new URL(sender.url ?? sender.tab?.url ?? '').host;
    } catch {
      return '';
    }
  };
  const reach = (meta: Meta, url: URL, sender: chrome.runtime.MessageSender) => {
    const via = connectVia(meta.connects, url.host, pageHost(sender));
    if (!via) throw new Error(`@connect does not allow ${url.host}; add // @connect ${url.hostname}`);
    return via;
  };
  // A request allowed only by `*` is made by the native host (it checks the address it connects to; no cookies).
  // The body comes back in pieces under the native message cap; the pieces' base64 strings just concatenate.
  async function viaHost(req: GmFetchReq, ac: AbortController) {
    const key = crypto.randomUUID();
    if (!hostUp()) throw new Error('@connect * needs da (the native host) running; start it or name the hosts in @connect');
    const stop = new Promise<never>((_, no) => ac.signal.addEventListener('abort', () => (void hostRequest({ op: 'gmabort', key }).catch(() => {}), no(ac.signal.reason)), { once: true }));
    const ask = (msg: Without<Extract<HostRequest, { key: string }>, 'id' | 'key'>, ms?: number) => Promise.race([hostRequest({ key, ...msg }, ms), stop]);
    const r = (await ask({ op: 'gmfetch', req }, 130_000)) as GmFetchResult;
    let b64 = '';
    for (let n = 0; n < r.chunks; n++) b64 += (await ask({ op: 'gmchunk', n })) as string;
    return { status: r.status, statusText: r.statusText, finalUrl: r.finalUrl, headers: r.headers, mime: r.mime, b64 };
  }
  let valueChain: Promise<unknown> = Promise.resolve();
  const editValues = (id: string, fn: (v: Record<string, unknown>) => void) => {
    const job = valueChain.then(async () => {
      const k = GM_VALUES_PREFIX + id;
      const v = Object.assign(Object.create(null), (await chrome.storage.local.get(k))[k]) as Record<string, unknown>; // null prototype so '__proto__' is a plain key
      fn(v);
      await chrome.storage.local.set({ [k]: v });
    });
    valueChain = job.catch(() => {}); // one failed write (storage full) must not fail every later one
    return job;
  };
  // A deleted script's stored values go with it (a disabled one keeps them); on the same queue as the writes.
  const dropValues = (id: string) => {
    const job = valueChain.then(() => chrome.storage.local.remove(GM_VALUES_PREFIX + id));
    valueChain = job.catch(() => {});
    return job;
  };
  // Open value ports per script id; a port is stored only after the same id+token check as a GM call.
  const valuePorts = new Map<string, Set<chrome.runtime.Port>>();
  const portToken = new Map<chrome.runtime.Port, string>();
  // After a save: ports whose token no longer matches the script's code are cut, so an old instance hears no new values.
  async function revalidate(scripts: Status['scripts']) {
    for (const [id, ports] of valuePorts)
      for (const p of ports) {
        const s = scripts.find((x) => x.id === id);
        if (s && portToken.get(p) === (await tokenFor(id, s.code))) continue;
        ports.delete(p);
        portToken.delete(p);
        p.disconnect();
      }
  }
  const onUserScriptConnect = async (port: chrome.runtime.Port) => {
    let gone = false;
    let id = '';
    port.onDisconnect.addListener(() => ((gone = true), valuePorts.get(id)?.delete(port), portToken.delete(port)));
    try {
      const m = JSON.parse(port.name);
      const meta = await grantedMeta(m);
      if (!VALUE_GRANTS.some((g) => meta.grants.includes(g))) throw new Error('no value grant');
      id = m.id;
      if (!gone) {
        valuePorts.set(id, (valuePorts.get(id) ?? new Set()).add(port));
        portToken.set(port, m.token);
      }
    } catch {
      port.disconnect();
    }
  };
  // A port that died before its onDisconnect ran throws here; the value is already saved, so just drop it.
  const broadcast = (id: string, msg: unknown) =>
    valuePorts.get(id)?.forEach((p) => {
      try {
        p.postMessage(msg);
      } catch {
        valuePorts.get(id)?.delete(p);
      }
    });
  const b64 = (u8: Uint8Array) => {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
    return btoa(s);
  };

  const safeDecode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  // GM_download fetches in the offscreen document (see entrypoints/offscreen), which hands back a blob URL.
  // Gecko has no offscreen document: its event page has a DOM and fetches itself.
  let creating: Promise<void> | null = null;
  // `host` set: the bytes came from the native host (@connect * only), so the document just makes the blob.
  async function offscreenFetch(href: string, host?: { b64: string; mime: string; headers: string }): Promise<{ url: string; name: string }> {
    const name = host ? dispositionFromHeaders(host.headers) : '';
    if (import.meta.env.FIREFOX) return host ? { url: blobUrlFromB64(host.b64), name } : fetchBlobUrl(href);
    // Looked up each time: Chrome may have closed the document, and a restarted worker has no memory of it.
    if (!(await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] })).length)
      await (creating ??= chrome.offscreen
        .createDocument({ url: '/offscreen.html', reasons: [chrome.offscreen.Reason.BLOBS], justification: 'Save GM_download files fetched without following redirects' })
        .finally(() => (creating = null)));
    const r = await chrome.runtime.sendMessage(host ? { op: 'offscreen:blob', b64: host.b64 } : { op: 'offscreen:fetch', url: href });
    if (!r || r.error) throw new Error(r?.error ?? 'the offscreen document did not answer');
    return host ? { url: r.url, name } : r;
  }
  const revokeBlob = (url: string) => (import.meta.env.FIREFOX ? URL.revokeObjectURL(url) : void chrome.runtime.sendMessage({ op: 'offscreen:revoke', url }).catch(() => {}));
  // A blob is read while the download runs, which can wait on a Save As dialog: free it only once the download ends.
  chrome.downloads.onChanged.addListener(async (d) => {
    if (d.state?.current !== 'complete' && d.state?.current !== 'interrupted') return;
    const [item] = await chrome.downloads.search({ id: d.id });
    if (item?.url.startsWith('blob:' + chrome.runtime.getURL(''))) revokeBlob(item.url);
  });

  // In-flight GM_xmlhttpRequest calls by script id + caller's request id, so a script can only abort its own.
  const inflight = new Map<string, AbortController>();
  async function gm(m: any, sender: chrome.runtime.MessageSender): Promise<unknown> {
    const meta = await grantedMeta(m);
    const need = (...g: string[]) => {
      if (!g.some((x) => meta.grants.includes(x))) throw new Error(`add // @grant GM_${g[0]}`);
    };
    if ((m.op === 'openInTab' || m.op === 'notification') && !allowKeyed(uiTimes, m.id, Date.now(), UI_MAX_PER_MIN)) throw new Error(`GM_${m.op}: more than ${UI_MAX_PER_MIN} per minute, refused`);
    switch (m.op) {
      case 'values':
        need(...VALUE_GRANTS); // gmRuntime asks for values whenever it has any of these, listeners included
        return (await chrome.storage.local.get(GM_VALUES_PREFIX + m.id))[GM_VALUES_PREFIX + m.id] ?? {};
      case 'set':
        need('setValue');
        await editValues(m.id, (v) => {
          const k = String(m.key);
          const size = (x: unknown) => JSON.stringify(x === undefined ? null : x).length; // chars: close enough to bytes for a cap
          if (size(m.value) > VALUE_MAX_BYTES) throw new Error(`GM_setValue: value is over ${VALUE_MAX_BYTES} bytes`);
          if (!(k in v) && Object.keys(v).length >= VALUES_MAX_KEYS) throw new Error(`GM_setValue: more than ${VALUES_MAX_KEYS} values stored`);
          v[k] = m.value; // v is a copy: a throw here writes nothing
          if (size(v) > VALUES_MAX_BYTES) throw new Error(`GM_setValue: stored values would pass ${VALUES_MAX_BYTES} bytes`);
        });
        return void broadcast(m.id, { key: String(m.key), value: m.value, src: m.src });
      case 'del':
        need('deleteValue');
        await editValues(m.id, (v) => void delete v[String(m.key)]);
        return void broadcast(m.id, { key: String(m.key), del: true, src: m.src });
      case 'openInTab': {
        need('openInTab');
        const t = sender.tab;
        return void (await chrome.tabs.create({ url: httpUrl(m.url).href, active: !!m.active, ...(t?.id != null ? { openerTabId: t.id, index: t.index + 1, windowId: t.windowId } : {}) }));
      }
      case 'notification':
        need('notification');
        return void (await chrome.notifications.create({ type: 'basic', iconUrl: chrome.runtime.getURL('/icon-128.png'), title: String(m.title).slice(0, 200), message: String(m.text).slice(0, 1000) }));
      case 'download': {
        need('download');
        const url = httpUrl(m.url);
        const via = reach(meta, url, sender);
        let blob;
        if (via === 'host') {
          // No cookies, private addresses refused, redirects not followed, size capped: all in the host's gmfetch.
          const r = await viaHost({ method: 'GET', url: url.href, headers: [], timeout: 0 }, new AbortController());
          if (r.status < 200 || r.status > 299) throw new Error(`HTTP ${r.status}`);
          blob = await offscreenFetch(url.href, r);
        } else blob = await offscreenFetch(url.href);
        // A bare file name: the downloads API refuses paths that climb out of the folder anyway. A blob URL has no
        // name of its own: the script's, else the server's, else the URL's last path segment.
        const name = String(m.name || blob.name || safeDecode(url.pathname.split('/').pop() ?? ''));
        const filename = [...(name.split(/[\\/]/).pop()!.replace(/^\.+/, '').replace(/[<>:"|?*\x00-\x1f]/g, '_') || 'download')].slice(0, 150).join('');
        if (launchableName(filename)) {
          revokeBlob(blob.url);
          throw new Error(`GM_download will not save ${filename}: executable and launchable file types are refused`);
        }
        try {
          return void (await chrome.downloads.download({ url: blob.url, filename }));
        } catch (e) {
          revokeBlob(blob.url);
          throw e;
        }
      }
      case 'xhrAbort':
        need('xmlhttpRequest', 'xmlHttpRequest');
        return void inflight.get(`${m.id}\0${String(m.rid)}`)?.abort(new Error('aborted'));
      case 'xhr': {
        need('xmlhttpRequest', 'xmlHttpRequest');
        const q = m.req ?? {};
        const url = httpUrl(q.url);
        const via = reach(meta, url, sender);
        const ac = new AbortController();
        const key = `${m.id}\0${String(m.rid)}`;
        inflight.set(key, ac);
        const timer = q.timeout > 0 ? setTimeout(() => ac.abort(new Error('timed out')), Math.min(q.timeout, 120_000)) : undefined;
        try {
          if (via === 'host')
            return await viaHost({ method: String(q.method || 'GET'), url: url.href, headers: Object.entries((q.headers ?? {}) as Record<string, unknown>).map(([k, v]) => [String(k), String(v)]), body: q.body, timeout: Number(q.timeout) || 0 }, ac);
          const body = q.body?.b64 != null ? Uint8Array.from(atob(q.body.b64), (c) => c.charCodeAt(0)) : q.body?.text;
          const headers = Object.entries((q.headers ?? {}) as Record<string, unknown>).map(([k, v]) => [String(k), String(v)] as [string, string]);
          // A redirect would carry the request, cookies and all, to a host never checked (a worker cannot read where it
          // points), so none is followed: the script gets an error and requests the final URL itself.
          const r = await fetch(url, { method: String(q.method || 'GET'), headers, body, credentials: q.anonymous ? 'omit' : 'include', signal: ac.signal, redirect: 'error' }).catch((e) => {
            throw ac.signal.aborted ? e : new Error(`request failed (redirects are not followed): ${errMsg(e)}`);
          });
          // read in pieces and stop past GM_MAX_BODY, so a huge answer never sits whole in the worker's memory
          const parts: Uint8Array<ArrayBuffer>[] = [];
          let n = 0;
          for (const rd = r.body?.getReader(); rd; ) {
            const { done, value } = await rd.read();
            if (done) break;
            if ((n += value.length) > GM_MAX_BODY) {
              void rd.cancel().catch(() => {});
              throw new Error(`response is over ${GM_MAX_BODY} bytes`);
            }
            parts.push(value);
          }
          const buf = new Uint8Array(await new Blob(parts).arrayBuffer());
          return { status: r.status, statusText: r.statusText, finalUrl: r.url, headers: [...r.headers].map(([k, v]) => `${k}: ${v}`).join('\r\n'), mime: r.headers.get('content-type') ?? '', b64: b64(buf) };
        } catch (e) {
          throw ac.signal.aborted ? ac.signal.reason : e;
        } finally {
          clearTimeout(timer);
          if (inflight.get(key) === ac) inflight.delete(key);
        }
      }
    }
    throw new Error(`unknown GM call: ${m.op}`);
  }
  const onUserScriptMessage = (m: any, sender: chrome.runtime.MessageSender, reply: (r: unknown) => void) => {
    gm(m, sender).then(
      (result) => reply({ result }),
      (e) => reply({ error: errMsg(e) }),
    );
    return true;
  };
  // Gecko has no onUserScript* events until the optional userScripts permission is granted.
  let listening = false;
  function listenUserScripts(): boolean {
    if (!listening && chrome.runtime.onUserScriptMessage) {
      chrome.runtime.onUserScriptConnect.addListener(onUserScriptConnect);
      chrome.runtime.onUserScriptMessage.addListener(onUserScriptMessage);
      listening = true;
    }
    return listening;
  }
  listenUserScripts();
  return { tokenFor, listenUserScripts, dropValues, revalidate };
}
