import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CaptureEvent } from '../shared/capture.ts';
import { CONSOLE_TEXT_MAX, redactText } from '../shared/consolelog.ts';
import { errMsg } from '../shared/error.ts';
import { isSensitiveParam, mask, redactHeaders, redactPairs, redactUrl, type Headers } from '../shared/redact.ts';

// `da capture`: the events of a tab on disk, as they come, so no ring buffer can lose them.
const DISK_MAX = 4 * 1024 ** 3; // bytes of one capture: one left running must not fill the disk
const KEPT = 20; // ended captures `status` and `stop` still answer for
const ISSUES_MAX = 20;

export type Manifest = {
  schemaVersion: 1; directory: string; browser: string; tabId?: number; url?: string; startedAt: string; endedAt?: string;
  status: 'recording' | 'complete' | 'incomplete'; // complete: every event the browser sent up to `stop` is in events.jsonl
  events: number; bytes: number;
  missing: number; // bodies and headers the browser no longer had; each has a capture.missing event
  issues: string[]; // why it is incomplete
};

// Raw header text, cookies and the base64 copy of a request body: the same things again, in a form that hides their secrets.
const DROP = new Set(['headersText', 'requestHeadersText', 'associatedCookies', 'blockedCookies', 'exemptedCookies', 'postDataEntries']);
const text = (s: string) => (s.length > CONSOLE_TEXT_MAX ? redactPairs(s) : redactText(s)).replace(/\bBearer\s+[\w.~+/-]{16,}=*/gi, (m) => `Bearer ${mask(m.slice(7))}`);

const MEDIA = /^(image|audio|video|font)\/(?!.*(svg|xml|text|json|mpegurl))/i; // left as they are: a match in them would be chance
// Any other base64 may be text, whatever its type says. latin1 keeps every byte, whatever the charset.
const text64 = (b: string) => Buffer.from(text(Buffer.from(b, 'base64').toString('latin1')), 'latin1').toString('base64');

// Protocol events with every secret masked as `da req` and `da console` do. Nothing unmasked reaches the disk; there is no --raw.
export function redactEvent(v: unknown, key = ''): unknown {
  if (typeof v === 'string') return /url(fragment)?$/i.test(key) ? redactUrl(v) : text(v);
  if (!v || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => redactEvent(x, key));
  if (/headers$/i.test(key)) return redactHeaders(v as Headers);
  const o = { ...(v as Record<string, unknown>) };
  if (typeof o.name === 'string' && isSensitiveParam(o.name) && 'value' in o) return { ...o, value: mask(String(o.value)) }; // a logged object's property
  if (o.base64Encoded === true && typeof o.body === 'string') return { ...o, body: MEDIA.test(String(o.mimeType)) ? o.body : text64(o.body) };
  if (o.opcode === 2 && typeof o.payloadData === 'string') return { ...o, payloadData: text64(o.payloadData) }; // a binary WebSocket frame
  for (const [k, x] of Object.entries(o)) {
    if (DROP.has(k)) delete o[k];
    else o[k] = x && (typeof x === 'string' || typeof x === 'object') && isSensitiveParam(k) ? '<redacted>' : redactEvent(x, k);
  }
  return o;
}

type Archive = { key: string; m: Manifest; fd?: number; last: number };

export function createCaptures(browser: string, diskMax = DISK_MAX) {
  const all = new Map<string, Archive>();
  const file = (a: Archive, name: string) => path.join(a.m.directory, name);

  function save(a: Archive): void {
    fs.writeFileSync(file(a, 'manifest.tmp'), JSON.stringify(a.m, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(file(a, 'manifest.tmp'), file(a, 'manifest.json'));
  }
  const issue = (a: Archive, why: string) => void (a.m.issues.length < ISSUES_MAX && a.m.issues.push(why));
  // Never throws: it runs on messages of the browser, where an exception ends the host.
  function close(key: string, why?: string): void {
    const a = all.get(key);
    if (a?.fd === undefined) return;
    if (why) issue(a, why);
    try { fs.fsyncSync(a.fd); } catch (e) { issue(a, errMsg(e)); }
    try { fs.closeSync(a.fd); } catch {}
    a.fd = undefined;
    a.m.endedAt = new Date().toISOString();
    a.m.status = a.m.issues.length ? 'incomplete' : 'complete';
    try { save(a); } catch (e) { a.m.status = 'incomplete'; issue(a, `manifest.json: ${errMsg(e)}`); }
    for (const [k, old] of all) if (all.size > KEPT && old.fd === undefined) all.delete(k);
  }
  const latest = (tabId: number) => [...all.values()].findLast((x) => x.m.tabId === tabId);

  return {
    /** A new private folder; an existing one is refused, so no capture overwrites another. */
    start(directory: string): string {
      if (!path.isAbsolute(directory)) throw new Error('the capture folder must be an absolute path');
      fs.mkdirSync(directory, { mode: 0o700 });
      const a: Archive = { key: crypto.randomUUID(), last: 0, m: { schemaVersion: 1, directory, browser, startedAt: new Date().toISOString(), status: 'recording', events: 0, bytes: 0, missing: 0, issues: [] } };
      a.fd = fs.openSync(file(a, 'events.jsonl'), 'ax', 0o600);
      save(a);
      all.set(a.key, a);
      return a.key;
    },
    /** The browser said which tab it is. */
    started(key: string, tab: { tabId: number; url?: string }): Manifest {
      const a = all.get(key)!;
      a.m.tabId = tab.tabId;
      if (tab.url) a.m.url = redactUrl(tab.url);
      save(a);
      return a.m;
    },
    /** `start` failed: an empty folder goes away again, so the same command can be repeated. */
    failed(key: string, why: string): void {
      const a = all.get(key)!;
      close(key, why);
      all.delete(key);
      if (a.m.events > 1) return; // more than its own end: worth keeping
      for (const f of ['events.jsonl', 'manifest.json']) fs.rmSync(file(a, f), { force: true });
      fs.rmdirSync(a.m.directory);
    },
    /** False when this event ended the capture (disk full, a gap): the browser can stop sending. Never throws. */
    append(key: string, e: CaptureEvent): boolean {
      const a = all.get(key);
      if (a?.fd === undefined) return true; // late events of one that has ended
      try {
        if (e.sequence !== a.last + 1) throw new Error(`events ${a.last + 1} to ${Number(e.sequence) - 1} were lost on the way`);
        const line = Buffer.from(JSON.stringify({ sequence: e.sequence, observedAt: e.observedAt, method: e.method, params: redactEvent(e.params) }) + '\n');
        if (a.m.bytes + line.length > diskMax) throw new Error(`the capture reached its limit of ${diskMax} bytes`);
        fs.writeFileSync(a.fd, line); // all of it, at the end of the file
        a.last = e.sequence;
        a.m.events++;
        a.m.bytes += line.length;
      } catch (err) {
        close(key, errMsg(err));
        return false;
      }
      const p = (e.params ?? {}) as { reason?: string; unread?: number; method?: string };
      if (e.method === 'capture.missing') a.m.missing++;
      if (e.method === 'capture.lost') issue(a, `${p.method}: ${p.reason}`);
      if (e.method === 'capture.stopped') {
        a.m.missing += Number(p.unread) || 0;
        close(key, p.reason);
      }
      return true;
    },
    close,
    /** The latest capture of a tab. */
    of: (tabId: number): Manifest | undefined => latest(tabId)?.m,
    closeTab: (tabId: number, why: string): void => close(latest(tabId)?.key ?? '', why),
    tabOf: (key: string): number | undefined => all.get(key)?.m.tabId,
    shutdown(): void {
      for (const key of [...all.keys()]) close(key, 'the connection to the browser ended');
    },
  };
}
