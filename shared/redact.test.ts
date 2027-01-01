import test from 'node:test';
import assert from 'node:assert/strict';
import { redactPairs, isSensitiveHeader, isSensitiveParam, redactHeaders, redactUrl } from './redact.ts';

test('redacts exact names case-insensitively and by substring', () => {
  const r = redactHeaders({
    Authorization: 'Bearer abc', COOKIE: 'a=b', 'Set-Cookie': 'x', 'X-Api-Key': 'k', 'X-Foo-Token': 'tttt', 'my-Secret-thing': 's',
    'X-Session-Id': '1', 'X-Authy': 'z', Accept: 'application/json', 'Content-Type': 'text/plain',
  });
  assert.equal(r.Authorization, '<redacted 10 chars>');
  assert.equal(r.COOKIE, '<redacted 3 chars>');
  for (const k of ['Set-Cookie', 'X-Api-Key', 'X-Foo-Token', 'my-Secret-thing', 'X-Session-Id', 'X-Authy']) assert.match(r[k]!, /^<redacted \d+ chars>$/, k);
  assert.equal(r.Accept, 'application/json');
  assert.equal(r['Content-Type'], 'text/plain');
});

test('raw disables redaction; undefined ok', () => {
  assert.equal(redactHeaders({ Authorization: 'x' }, true).Authorization, 'x');
  assert.deepEqual(redactHeaders(undefined), {});
});

test('sensitive header names added', () => {
  const r = redactHeaders({ 'Api-Key': 'a', ApiKey: 'b', 'X-Goog-Api-Key': 'c', 'Sec-WebSocket-Protocol': 'd', 'X-Signature': 'e', 'Keep-Alive': 'timeout=5', 'Access-Control-Allow-Credentials': 'true', 'Key-Id': 'pub' });
  for (const k of ['Api-Key', 'ApiKey', 'X-Goog-Api-Key', 'Sec-WebSocket-Protocol', 'X-Signature']) assert.match(r[k]!, /^<redacted/, k);
  assert.deepEqual([r['Keep-Alive'], r['Access-Control-Allow-Credentials'], r['Key-Id']], ['timeout=5', 'true', 'pub']);
});

test('redactUrl masks sensitive params only, never throws', () => {
  assert.equal(redactUrl('https://a.com/cb?code=abcdefghijkl&x=1&Access_Token=zz#id_token=q'), 'https://a.com/cb?code=<redacted 12 chars>&x=1&Access_Token=<redacted 2 chars>#id_token=<redacted 1 chars>');
  assert.equal(redactUrl('/rel?author=me&sig=ab'), '/rel?author=<redacted 2 chars>&sig=<redacted 2 chars>');
  assert.equal(redactUrl('https://a.com/x?token=t', true), 'https://a.com/x?token=t');
  for (const u of ['', 'not a url', '?%E0=1', 'http://[::1', 'a=b=c&token=']) redactUrl(u);
  assert.equal(redactUrl('?%74oken=abc'), '?%74oken=<redacted 3 chars>');
});

test('redactUrl: nested URL values, userinfo, new names', () => {
  for (const u of ['https://a/?redirect=https://y/?token=abc', 'https://a/?next=https://y/%3Ftoken%3Dabc']) assert.doesNotMatch(redactUrl(u), /abc/, u);
  assert.equal(redactUrl('https://a/?next=https://y/ok&x=1'), 'https://a/?next=https://y/ok&x=1');
  assert.equal(redactUrl('https://user:pw@h.com/p?a=1'), 'https://<redacted>@h.com/p?a=1');
  assert.equal(redactUrl('https://user:pw@h.com/', true), 'https://user:pw@h.com/');
  for (const n of ['pass', 'pin', 'ticket', 'access']) assert.match(redactUrl(`/x?${n}=v`), /redacted/, n);
  assert.equal(redactUrl('/x?passenger=1&pinned=2'), '/x?passenger=1&pinned=2');
});

test('redactHeaders: url-valued headers go through redactUrl, raw skips', () => {
  const h = { Location: 'https://a/cb?code=zzz', Referer: 'https://u:p@a/?token=t', 'Content-Location': '/x?sig=1', Refresh: '0; url=/y?key=k' };
  for (const v of Object.values(redactHeaders(h))) assert.match(v, /redacted/);
  assert.equal(redactHeaders(h, true).Location, h.Location);
});

test('redactUrl: *_key/*-key, totp, refresh; keyword/monkey/keys/hotkey stay; last @ in userinfo', () => {
  for (const n of ['access_key', 'private_key', 'client-key', 'totp', 'refresh']) assert.match(redactUrl(`/p?${n}=abc`), /<redacted 3 chars>/, n);
  for (const n of ['keyword', 'monkey', 'keys', 'hotkey']) assert.equal(redactUrl(`/p?${n}=abc`), `/p?${n}=abc`, n);
  assert.equal(redactUrl('https://u:p@ss@h/'), 'https://<redacted>@h/');
  assert.equal(redactUrl('//user:pw@host/p'), '//<redacted>@host/p');
  assert.equal(redactUrl('https://h/a@b'), 'https://h/a@b');
});

test('redact: accessKey/licenseKey/passcode/csrf and #state= are secret, ordinary keys are not', () => {
  for (const n of ['accessKey', 'licenseKey', 'passcode', 'csrfToken', 'xsrf', 'apiKey']) assert.ok(isSensitiveParam(n), n);
  for (const n of ['X-Csrf', 'X-XSRF-Token', 'Passcode', 'Access-Key']) assert.ok(isSensitiveHeader(n), n);
  for (const n of ['monkey', 'turkey', 'hotkey', 'keyboard', 'state', 'sortKey']) assert.ok(!isSensitiveParam(n), n);
  assert.match(redactUrl('https://a/cb#state=abc&x=1'), /#state=<redacted 3 chars>&x=1/);
  assert.equal(redactUrl('https://a/?state=open'), 'https://a/?state=open');
});

test('redactPairs: masks secret keys in JSON, form and text; ordinary keys and raw untouched', () => {
  const j = '{"user":"bob","password":"hunter2","nested":{"accessKey":"AKIA1","monkey":"x"},"auth":{"a":1},"n":5}';
  const o = redactPairs(j);
  assert.doesNotMatch(o, /hunter2|AKIA1/);
  assert.match(o, /"user":"bob"/);
  assert.match(o, /"monkey":"x"/);
  assert.match(o, /"auth":\{"a":1\}/);
  assert.equal(redactPairs('name=a&token=abc&page=2'), 'name=a&token=<redacted 3 chars>&page=2');
  assert.equal(redactPairs('name=a&sortKey=k'), 'name=a&sortKey=k');
  assert.equal(redactPairs('login failed password=hunter2 for bob'), 'login failed password=<redacted 7 chars> for bob');
  assert.equal(redactPairs('{"token":"abc', false), '{"token":"abc');
  assert.equal(redactPairs(j, true), j);
});

test('redactUrl: state is masked anywhere in the fragment, not in the query', () => {
  assert.match(redactUrl('https://a/cb#a=1&state=XYZ'), /state=<redacted 3 chars>/);
  assert.equal(redactUrl('https://a/cb?state=XYZ#a=1'), 'https://a/cb?state=XYZ#a=1');
});

test('an access token in the path is masked: in a URL, in a URL inside a param, in text and JSON', () => {
  const u = '/form/1/task/2/access-token/synthetic%2Fvalue/outcome/1';
  assert.equal(redactUrl(u), '/form/1/task/2/access-token/<redacted 17 chars>/outcome/1');
  assert.equal(redactUrl(u, true), u);
  assert.equal(redactUrl('https://a/access_token/abc?x=1'), 'https://a/access_token/<redacted 3 chars>?x=1');
  assert.doesNotMatch(redactUrl(`https://a/?next=${encodeURIComponent(u)}`), /synthetic/);
  assert.equal(redactUrl('/docs/access-token'), '/docs/access-token');
  assert.equal(redactPairs(`loading ${u}`), 'loading /form/1/task/2/access-token/<redacted 17 chars>/outcome/1');
  assert.doesNotMatch(redactPairs('{"u":"\\/access-token\\/abc\\/x"}'), /abc/);
});

test('a secret param whose value holds a token path is masked whole', () => {
  assert.equal(redactUrl('https://a/?token=/access-token/abc/rest&x=1'), 'https://a/?token=<redacted 22 chars>&x=1');
  assert.doesNotMatch(redactUrl('https://a/?next=/access-token/abc/rest'), /abc/);
  assert.equal(redactPairs('token=/access-token/abc/rest'), 'token=<redacted 22 chars>');
  assert.equal(redactPairs('{"token":"/access-token/abc/rest"}'), '{"token":"<redacted 24 chars>"}');
});

test('redactPairs: secret fields of a multipart form, the last one cut off too', () => {
  const part = (name: string, value: string) => `--B\r\nContent-Disposition: form-data; name="${name}"\r\nContent-Type: text/plain\r\n\r\n${value}`;
  assert.equal(redactPairs([part('password', 'two\r\nlines'), part('note', 'hello'), part('token', 'abc')].join('\r\n')),
    [part('password', '<redacted 10 chars>'), part('note', 'hello'), part('token', '<redacted 3 chars>')].join('\r\n'));
});

test('redactPairs: a secret field with lines that look like a boundary (PEM keys) is masked to its real end', () => {
  const pem = '-----BEGIN PRIVATE KEY-----\r\nAAA\r\n-----END PRIVATE KEY-----';
  const o = redactPairs(`--B\r\nContent-Disposition: form-data; name="private_key"\r\n\r\n${pem}\r\n${pem}\r\n--B\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--B--\r\n`);
  assert.equal(o, `--B\r\nContent-Disposition: form-data; name="private_key"\r\n\r\n<redacted ${pem.length * 2 + 2} chars>\r\n--B\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--B--\r\n`);
});

test('redactPairs: a secret field is found after an ordinary one, whatever the delimiter and the first header', () => {
  for (const mark of ['--B', `--${'x'.repeat(300)}`, '-----------------------------12345'])
    for (const first of ['', 'X-Part: 1\r\n', 'Content-Type: text/plain\r\n'])
      for (const nl of ['\r\n', '\n']) {
        const form = (pw: string, tok: string) => [`${mark}\r\n${first}Content-Disposition: form-data; name="note"\r\n\r\na\r\n-- b\r\n--c: d`, `${mark}\r\n${first}Content-Disposition: form-data; name="password"\r\n\r\n${pw}`,
          `${mark}\r\n${first}Content-Disposition: form-data; name=token; filename="t"\r\n\r\n${tok}`, `${mark}\r\nContent-Disposition: form-data; name="secret"\r\n\r\n`, `${mark}--\r\n`].join('\r\n').replaceAll('\r\n', nl);
        assert.equal(redactPairs(form('S3\n--CR\n--x: 3T', 'S3CR3T')), form('<redacted 15 chars>', '<redacted 6 chars>'), JSON.stringify([mark, first, nl]));
      }
  assert.doesNotMatch(redactPairs('Content-Disposition: form-data; name="password"\r\n\r\nS3CR3T\r\n--B--'), /S3CR3T/); // the delimiter is cut off
});

test('redactPairs: a value that ends like the headers of a field does not hide the secret field after it', () => {
  const head = (name: string) => `--B\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n`;
  for (const name of ['password', 'note'])
    for (const nl of ['\r\n', '\n']) {
      const o = redactPairs(`${head(name)}abc\r\nContent-Disposition: form-data; name="x"\r\n${head('token')}S3CR3T\r\n${head('last')}hello\r\n--B--\r\n`.replaceAll('\r\n', nl));
      assert.doesNotMatch(o, /S3CR3T/, name);
      assert.match(o, /name="token"\s+<redacted 6 chars>\r?\n--B\r?\n[^]*hello\r?\n--B--/, name);
    }
  const long = `--${'x'.repeat(500)}\r\n`;
  assert.doesNotMatch(redactPairs(`${long}${head('token').slice(5)}S3CR3T\r\n${long}`), /S3CR3T/);
});

test('redactPairs: text made to be slow is not', () => {
  const head = 'content-disposition: form-data; name="a"';
  for (const s of [`${head}\r\n`.repeat(20_000), head.repeat(20_000), head + '\r\nx'.repeat(300_000), `${head}\r\n\r\nx`.repeat(20_000), `${head}\r\n\r\n` + '\r\n--x'.repeat(200_000), 'content-disposition:' + '; '.repeat(400_000), `--${'-'.repeat(100_000)}\r\n${head.replace('"a"', '"token"')}\r\n\r\n` + '\n-'.repeat(1000) + '-'.repeat(1_000_000), `--B\r\n${head}\r\n\r\nx\r\n`.repeat(20_000), `--B\r\n${head.replace('"a"', '"token"')}\r\n\r\nx\r\n`.repeat(20_000), `${head.replace('"a"', '"token"')}\r\n\r\n`.repeat(20_000)]) {
    const from = performance.now();
    redactPairs(s);
    const ms = performance.now() - from;
    assert.ok(ms < 2000, `${ms} ms for ${JSON.stringify(s.slice(0, 60))}`);
  }
});
