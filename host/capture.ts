import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { redactHeaders, redactUrl, isSensitiveHeader, isSensitiveParam } from '../shared/redact.ts';
import { redactText } from '../shared/consolelog.ts';
import type { CaptureEvent } from '../shared/capture.ts';

export const CAPTURE_DISK_MAX = 1024 * 1024 * 1024;
const SECRET = /^(?:authorization|proxy-authorization|cookie|set-cookie|cookies|associatedCookies|blockedCookies|token|access_?token|refresh_?token|id_?token|password|passwd|secret|api_?key|client_?secret)$/i;

// Credentials are never persisted. Bodies/console can contain customer content;
// archives are private local artifacts, not safe-to-publish exports.
export function redactCapture(value: unknown, key = '', depth = 0): unknown {
  if (depth > 64) throw new Error('capture nesting limit exceeded');
  if (SECRET.test(key)) return '<redacted>';
  if (/headers$/i.test(key) && value && typeof value === 'object') {
    if (Array.isArray(value)) return value.map((h) => {
      const text = typeof h?.value === 'string' ? h.value : h?.value?.value;
      if (typeof h?.name !== 'string' || typeof text !== 'string') throw new Error('invalid capture header');
      const out = redactHeaders({ [h.name]: text })[h.name]!;
      return { ...h, value: typeof h.value === 'string' ? out : { type: 'string', value: out } };
    });
    return redactHeaders(value as Record<string, string>);
  }
  if (typeof value === 'string') {
    if (/url$/i.test(key)) return redactUrl(value);
    if (/^(?:body|postData|data)$/i.test(key)) {
      try {
        const parsed = JSON.parse(value), cleaned = redactCapture(parsed, '', depth + 1);
        return JSON.stringify(parsed) === JSON.stringify(cleaned) ? value : JSON.stringify(cleaned);
      } catch (e) {
        if (e instanceof Error && e.message === 'capture nesting limit exceeded') throw e;
      }
      if (/^[^=&\s]+=[^\r\n]*$/.test(value)) {
        const fields = new URLSearchParams(value);
        let changed = false;
        for (const [name] of fields) if (isSensitiveParam(name)) { fields.set(name, '<redacted>'); changed = true; }
        if (changed) return fields.toString();
      }
    }
    return redactText(value).replace(/\bBearer\s+[a-zA-Z0-9._~+\/-]+=*/gi, 'Bearer <redacted>');
  }
  if (Array.isArray(value)) return value.map((v) => redactCapture(v, '', depth + 1));
  if (value && typeof value === 'object') {
    let obj = value as Record<string, unknown>;
    if (obj.base64Encoded === true && typeof obj.body === 'string' && /json|text|xml|javascript|form-urlencoded/i.test(String(obj.mimeType ?? ''))) {
      const bytes = Buffer.from(obj.body, 'base64'), text = bytes.toString('utf8');
      if (Buffer.from(text).equals(bytes)) obj = { ...obj, body: Buffer.from(String(redactCapture(text, 'body', depth + 1))).toString('base64') };
    }
    // BiDi remote values can carry sensitive headers or cookies by name.
    if (typeof obj.name === 'string' && (SECRET.test(obj.name) || (/header/i.test(key) && isSensitiveHeader(obj.name)))) return { name: obj.name, value: '<redacted>' };
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, redactCapture(v, k, depth + 1)]));
  }
  return value;
}

export type CaptureManifest = {
  schemaVersion: 1; captureID: string; browser: string; tabId: number;
  directory: string; startedAt: string; endedAt?: string;
  status: 'recording' | 'complete' | 'incomplete'; events: number; bytes: number;
  lastSequence: number; issues: string[]; maxBytes: number;
  policy: string;
};
type Archive = { manifest: CaptureManifest; fd?: number; lastMethod?: string };

export function createCaptureStore() {
  const archives = new Map<string, Archive>();
  const byTab = new Map<number, string>();
  function save(a: Archive) {
    const file = path.join(a.manifest.directory, 'manifest.json');
    const tmp = file + '.tmp';
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(a.manifest, null, 2) + '\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    if (process.platform !== 'win32') {
      const directory = fs.openSync(a.manifest.directory, 'r');
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
  }
  function get(captureID: string) {
    const a = archives.get(captureID);
    if (!a) throw new Error('unknown capture ID');
    return a;
  }
  function issue(captureID: string, reason: string) {
    const a = get(captureID);
    if (a.manifest.issues.length < 100) a.manifest.issues.push(reason);
    a.manifest.status = 'incomplete';
    save(a);
  }
  function start(directory: string, browser: string, tabId: number, maxBytes = CAPTURE_DISK_MAX) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 16 * CAPTURE_DISK_MAX) throw new Error('capture max-bytes must be 1024..17179869184');
    const active = byTab.get(tabId);
    if (active && get(active).fd !== undefined) throw new Error('this tab already has a recording');
    if ([...archives.values()].filter((a) => a.fd !== undefined).length >= 12) throw new Error('too many active recordings');
    directory = path.resolve(directory);
    fs.mkdirSync(directory, { mode: 0o700 }); // Never reuse/overwrite a previous capture.
    const fd = fs.openSync(path.join(directory, 'events.jsonl'), 'wx', 0o600);
    const a: Archive = { fd, manifest: {
      schemaVersion: 1, captureID: randomUUID(), browser, tabId, directory,
      startedAt: new Date().toISOString(), status: 'recording', events: 0, bytes: 0, lastSequence: 0, issues: [], maxBytes,
      policy: 'credential-redacted; local private evidence; complete refers to the declared capture scope, not all browser activity',
    } };
    archives.set(a.manifest.captureID, a);
    byTab.set(tabId, a.manifest.captureID);
    try { save(a); } catch (e) { fs.closeSync(fd); a.fd = undefined; throw e; }
    // Keep only a bounded number of closed receipts in memory; files are retained.
    if (archives.size > 100) for (const [id, old] of archives) {
      if (old.fd === undefined) { archives.delete(id); if (byTab.get(old.manifest.tabId) === id) byTab.delete(old.manifest.tabId); break; }
    }
    return { ...a.manifest };
  }
  function append(captureID: string, event: CaptureEvent) {
    const a = get(captureID), m = a.manifest;
    if (a.fd === undefined) throw new Error('capture is closed');
    try {
      if (!event || event.sequence !== m.lastSequence + 1 || typeof event.method !== 'string' || typeof event.observedAt !== 'string') throw new Error('capture sequence gap or invalid event');
      const line = Buffer.from(JSON.stringify({ ...redactCapture(event) as object, persistedAt: new Date().toISOString() }) + '\n');
      if (line.length > 32 * 1024 * 1024 || m.bytes + line.length > m.maxBytes) throw new Error('capture disk/event limit reached');
      let offset = 0;
      while (offset < line.length) {
        const n = fs.writeSync(a.fd, line, offset);
        if (!n) throw new Error('capture write did not advance');
        offset += n;
      }
      fs.fsyncSync(a.fd); // ACK means the event is on disk, not just queued.
      m.bytes += line.length; m.events++; m.lastSequence = event.sequence;
      a.lastMethod = event.method;
      if (event.method === 'capture.issue') issue(captureID, String((event.params as { reason?: string })?.reason ?? 'capture source reported incomplete evidence'));
      return { lastSequence: m.lastSequence };
    } catch (e) {
      try { issue(captureID, e instanceof Error ? e.message : 'capture write failed'); } catch {}
      throw e;
    }
  }
  function finish(captureID: string, lastSequence?: number, reason?: string) {
    const a = get(captureID), m = a.manifest;
    if (a.fd === undefined) return { ...m };
    if (reason) issue(captureID, reason);
    if (lastSequence === undefined || lastSequence !== m.lastSequence) issue(captureID, 'missing or mismatched final capture acknowledgement');
    if (a.lastMethod !== 'capture.stopped') issue(captureID, 'capture source did not send a terminal event');
    fs.fsyncSync(a.fd); fs.closeSync(a.fd); a.fd = undefined;
    m.endedAt = new Date().toISOString();
    m.status = m.issues.length ? 'incomplete' : 'complete';
    save(a);
    return { ...m };
  }
  return {
    start, append, finish, issue,
    forTab(tabId: number) { const id = byTab.get(tabId); return id ? { ...get(id).manifest } : null; },
    shutdown() { for (const [id, a] of archives) if (a.fd !== undefined) { try { finish(id, undefined, 'native host stopped before capture completion'); } catch {} } },
  };
}
