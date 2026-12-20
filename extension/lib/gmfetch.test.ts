import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { test } from 'node:test';
import { GM_MAX_BODY } from '../../shared/protocol.ts';
import { blobUrlFromB64, fetchBlobUrl, dispositionFromHeaders, dispositionName, launchableName, readCapped } from './gmfetch.ts';

test('dispositionName', () => {
  assert.equal(dispositionName(null), '');
  assert.equal(dispositionName('attachment; filename="a b.zip"'), 'a b.zip');
  assert.equal(dispositionName("attachment; filename*=UTF-8''a%20b.zip"), 'a b.zip');
  assert.equal(dispositionName("attachment; filename*=UTF-8''%E0%A4%A"), '');
});

test('launchableName', () => {
  for (const n of ['a.sh', 'A.COMMAND', 'x.exe.', 'setup.pkg', 'a.js', 'a.mobileconfig', 'a.SVG', 'a.settingcontent-ms', 'a.html.', 'a.dll', ...'rdp chm inf xll msc pyw fileloc ocx sys apk ipa crx xpi ps1xml mst appref-ms library-ms scf webloc inetloc desktop terminal command tool workflow url lnk hta reg vbe jse wsf wsh msi msp cpl jar app pkg dmg deb rpm sh'.split(' ').map((e) => `a.${e}`)]) assert.ok(launchableName(n), n);
  for (const n of ['a.zip', 'a.pdf', 'shell', 'a.json']) assert.ok(!launchableName(n), n);
});

test('readCapped', async () => {
  assert.equal(await readCapped(new Response('abcdef'), 4), 'abcd');
  assert.equal(await readCapped(new Response('ab'), 4), 'ab');
});

test('dispositionFromHeaders reads the name out of a raw header block', () => {
  assert.equal(dispositionFromHeaders('content-type: a/b\r\nContent-Disposition: attachment; filename="x y.zip"\r\nx: 1'), 'x y.zip');
  assert.equal(dispositionFromHeaders('content-type: a/b'), '');
});

test('download blobs are octet-stream whatever the server says', async () => {
  const st = globalThis.setTimeout; // the orphan-revoke timer would keep node alive
  globalThis.setTimeout = ((fn: () => void) => st(fn, 0)) as typeof setTimeout;
  assert.equal(resolveObjectURL(blobUrlFromB64(btoa('<html>')))?.type, 'application/octet-stream');
  const f = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html>', { headers: { 'content-type': 'text/html' } });
  try {
    assert.equal(resolveObjectURL((await fetchBlobUrl('https://example.com/x.txt')).url)?.type, 'application/octet-stream');
  } finally {
    globalThis.fetch = f;
    globalThis.setTimeout = st;
  }
});

test('fetchBlobUrl refuses a file over the cap, by header and by streamed size', async () => {
  const f = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('x', { headers: { 'content-length': String(GM_MAX_BODY + 1) } });
    await assert.rejects(fetchBlobUrl('https://example.com/a'), /over \d+ bytes/);
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    // no length, never ends
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            sent++;
            c.enqueue(chunk);
          },
        }),
      );
    await assert.rejects(fetchBlobUrl('https://example.com/b'), /over \d+ bytes/);
    assert.ok(sent <= GM_MAX_BODY / chunk.length + 2, `read ${sent} chunks`);
  } finally {
    globalThis.fetch = f;
  }
});
