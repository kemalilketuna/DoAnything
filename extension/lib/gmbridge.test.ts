import assert from 'node:assert/strict';
import { test } from 'node:test';

const mem: Record<string, unknown> = {};
let onConnect: (p: any) => Promise<void>;
let onMsg: (m: any, s: any, r: (x: any) => void) => void;
(globalThis as any).chrome = {
  storage: { local: { get: async (k: string) => (k in mem ? { [k]: mem[k] } : {}), set: async (o: any) => void Object.assign(mem, o), remove: async () => {} } },
  runtime: { onUserScriptConnect: { addListener: (f: any) => (onConnect = f) }, onUserScriptMessage: { addListener: (f: any) => (onMsg = f) } },
  downloads: { onChanged: { addListener() {} } },
};
const { initGmBridge } = await import('./gmbridge.ts');

const hdr = (n: string) => `// ==UserScript==\n// @name ${n}\n// @match https://a.example/*\n// @grant GM_setValue\n// ==/UserScript==\n`;
const mk = (code: string) => [{ id: 'abc', enabled: true, code }] as any;
let scripts = mk(hdr('v1'));
const gm = initGmBridge(async () => scripts, async () => null, () => false);
const call = (m: any) => new Promise<any>((ok) => onMsg(m, {}, ok));
const port = (name: string) => {
  const p: any = { name, disconnected: false, onDisconnect: { addListener() {} }, postMessage() {}, disconnect() { p.disconnected = true; } };
  return p;
};

test('a save invalidates the old code\'s token and cuts its value port; the new code\'s token works; same code, same token', async () => {
  const t1 = await gm.tokenFor('abc', scripts[0].code);
  assert.equal(t1, await gm.tokenFor('abc', scripts[0].code)); // a restarted worker derives the same token
  assert.equal((await call({ id: 'abc', token: t1, op: 'values' })).error, undefined);
  const p = port(JSON.stringify({ id: 'abc', token: t1 }));
  await onConnect(p);
  assert.equal(p.disconnected, false);
  await gm.revalidate(scripts);
  assert.equal(p.disconnected, false); // nothing changed

  scripts = mk(hdr('v2'));
  const t2 = await gm.tokenFor('abc', scripts[0].code);
  assert.notEqual(t1, t2);
  await gm.revalidate(scripts);
  assert.equal(p.disconnected, true);
  assert.equal((await call({ id: 'abc', token: t1, op: 'values' })).error, 'not allowed');
  assert.equal((await call({ id: 'abc', token: t2, op: 'values' })).error, undefined);
  const old = port(JSON.stringify({ id: 'abc', token: t1 }));
  await onConnect(old);
  assert.equal(old.disconnected, true);
});

test('GM_setValue caps: one value, key count, total; existing keys can still shrink', async () => {
  scripts = mk(hdr('v3'));
  const t = await gm.tokenFor('abc', scripts[0].code);
  const set = (key: string, value: unknown) => call({ id: 'abc', token: t, op: 'set', key, value });
  assert.match((await set('big', 'x'.repeat(1024 * 1024))).error, /value is over/);
  for (let i = 0; i < 5; i++) assert.equal((await set('k' + i, 'x'.repeat(1000 * 1000))).error, undefined);
  const r = await set('k5', 'x'.repeat(1000 * 1000));
  assert.match(r.error, /would pass/);
  assert.equal(Object.keys((await call({ id: 'abc', token: t, op: 'values' })).result).includes('k5'), false); // rolled back
  assert.equal((await set('k0', 'small')).error, undefined);
  for (let i = 0; i < 1000; i++) mem['gm:abc'] = Object.assign(mem['gm:abc'] as object, { ['n' + i]: 1 });
  assert.match((await set('one-more', 1)).error, /more than 1000/);
  assert.equal((await set('n1', 2)).error, undefined); // an existing key may still be overwritten
});

test('tokenFor memoizes per id and code, and stays bounded', async () => {
  const a = await gm.tokenFor('abc', 'code1');
  assert.equal(a, await gm.tokenFor('abc', 'code1'));
  assert.notEqual(a, await gm.tokenFor('abc', 'code2'));
  for (let i = 0; i < 200; i++) await gm.tokenFor('id' + i, 'c');
  assert.equal(await gm.tokenFor('abc', 'code1'), a);
});
