import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkListener, checkSocket, parseLsof, type SockInfo } from './listener.ts';

const out = 'p42\ncMacOS\nu501\nn127.0.0.1:9333\nn[::1]:9333\n';

test('parseLsof reads pid, command and addresses', () => {
  assert.deepEqual(parseLsof(out), [{ pid: 42, command: 'MacOS', uid: 501, addrs: ['127.0.0.1:9333', '[::1]:9333'] }]);
  assert.deepEqual(parseLsof(''), []);
});

test('checkListener: match by pid, by binary name, mismatch, wildcard, empty', () => {
  const bin = '/Applications/Zen.app/Contents/MacOS/zen';
  assert.equal(checkListener(out, 9333, 'Zen', bin, [42], 501), undefined);
  assert.equal(checkListener('p9\nczen\nu501\nn127.0.0.1:9333\n', 9333, 'Zen', bin, [], 501), undefined);
  assert.match(checkListener(out, 9333, 'Zen', bin, [], 501)!, /port 9333 is held by "MacOS" \(pid 42\), not Zen/);
  assert.match(checkListener('p9\nczen\nu501\nn*:9333\n', 9333, 'Zen', bin, [], 501)!, /not loopback only/);
  assert.match(checkListener('', 9333, 'Zen', bin, [], 501)!, /cannot tell which process/);
});

test('checkListener: uid must be ours', () => {
  const bin = '/x/zen', z = 'p9\nczen\nu501\nn127.0.0.1:9333\n';
  assert.equal(checkListener(z, 9333, 'Zen', bin, [], 501), undefined);
  assert.match(checkListener(z, 9333, 'Zen', bin, [], 502)!, /held by uid 501 \(pid 9\), not you \(uid 502\)/);
  assert.match(checkListener('p9\nczen\nn127.0.0.1:9333\n', 9333, 'Zen', bin, [], 501)!, /uid unknown/);
  assert.equal(checkListener('p9\nczen\nn127.0.0.1:9333\n', 9333, 'Zen', bin, [], null), undefined);
});

test('checkListener: name match is exact or the lsof 9-char truncation', () => {
  const at = (c: string, bin: string) => checkListener(`p9\nc${c}\nu501\nn127.0.0.1:9333\n`, 9333, 'B', bin, [], 501);
  assert.equal(at('zen', '/x/zen'), undefined);
  assert.equal(at('firefox-b', '/x/firefox-bin'), undefined);
  assert.match(at('z', '/x/zen')!, /held by "z"/);
  assert.match(at('zen-evil', '/x/zen')!, /held by/);
  assert.match(at('firefox', '/x/firefox-bin')!, /held by/);
});

const SOCK = '/h/.doanything/gecko-zen.sock';
const mine: SockInfo = { isSocket: true, uid: 501, dirUid: 501, dirMode: 0o40700 };
const holder = (c: string, u = 501) => `p9\nc${c}\nu${u}\nn${SOCK}\n`;

test('checkSocket: our socket in our private folder, held by the browser', () => {
  const bin = '/x/zen';
  assert.equal(checkSocket(SOCK, mine, holder('zen'), 'Zen', bin, [], 501), undefined);
  assert.equal(checkSocket(SOCK, mine, holder('MacOS'), 'Zen', bin, [9], 501), undefined); // a pid we spawned
  assert.equal(checkSocket(SOCK, mine, '', 'Zen', bin, [], 501), undefined); // lsof could not say: the folder check stands
  assert.match(checkSocket(SOCK, mine, holder('evil'), 'Zen', bin, [], 501)!, /socket \/h\/.doanything\/gecko-zen.sock is held by "evil" \(pid 9\), not Zen/);
  assert.match(checkSocket(SOCK, mine, holder('zen', 0), 'Zen', bin, [], 501)!, /held by uid 0/);
});

test('checkSocket: missing, not a socket, someone else’s, folder open to others', () => {
  const bin = '/x/zen';
  assert.match(checkSocket(SOCK, undefined, '', 'Zen', bin, [], 501)!, /no DevTools socket at/);
  assert.match(checkSocket(SOCK, { ...mine, isSocket: false }, '', 'Zen', bin, [], 501)!, /is not a socket/);
  assert.match(checkSocket(SOCK, { ...mine, uid: 0 }, '', 'Zen', bin, [], 501)!, /belongs to another user/);
  assert.match(checkSocket(SOCK, { ...mine, dirUid: 0 }, '', 'Zen', bin, [], 501)!, /belongs to another user/);
  assert.match(checkSocket(SOCK, { ...mine, dirMode: 0o40755 }, '', 'Zen', bin, [], 501)!, /accessible to other users \(mode 755\); run: chmod 700 \/h\/.doanything/);
  assert.equal(checkSocket(SOCK, { ...mine, uid: 7, dirUid: 7, dirMode: 0o40777 & ~0o77 }, '', 'Zen', bin, [], null), undefined); // no uid (Windows has no socket anyway)
});
