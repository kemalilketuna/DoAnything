import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { defaultProfile, removeUserJs, userPrefs, writeUserJs } from './profile.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'da-prof-'));
const ini = (text: string) => { const d = tmp(); fs.writeFileSync(path.join(d, 'profiles.ini'), text); return d; };

test('install section wins over Default=1', () => {
  const d = ini('[Profile0]\nName=a\nIsRelative=1\nPath=a.p\nDefault=1\n\n[Install4F96]\nDefault=b.p\nLocked=1\n');
  assert.equal(defaultProfile(d), path.join(d, 'b.p'));
});

test('legacy Default=1, relative and absolute', () => {
  const d = ini('[Profile0]\nIsRelative=1\nPath=x.p\n\n[Profile1]\nIsRelative=1\nPath=y.p\nDefault=1\n');
  assert.equal(defaultProfile(d), path.join(d, 'y.p'));
  const abs = ini('[Profile0]\nIsRelative=0\nPath=/some/where\nDefault=1\n');
  assert.equal(defaultProfile(abs), '/some/where');
});

test('missing file or no default', () => {
  assert.equal(defaultProfile(tmp()), undefined);
  assert.equal(defaultProfile(ini('[General]\nVersion=2\n')), undefined);
});

test('zen shape: two profiles, install path with spaces', () => {
  const d = ini(
    '[Profile1]\nName=Default (alpha)\nIsRelative=1\nPath=Profiles/zzz.Default (alpha)\n\n' +
      '[Profile0]\nName=Default (release)\nIsRelative=1\nPath=Profiles/xxx.Default (release)\nDefault=1\n\n' +
      '[Install0A1B]\nDefault=Profiles/xxx.Default (release)\nLocked=1\n\n[General]\nStartWithLastProfile=1\nVersion=2\n',
  );
  assert.equal(defaultProfile(d), path.join(d, 'Profiles/xxx.Default (release)'));
});

test('userPrefs', () => {
  assert.deepEqual(userPrefs({ allowUnsigned: false }), {
    'remote.prefs.recommended': false,
    'devtools.debugger.remote-enabled': true,
    'devtools.chrome.enabled': true,
    'devtools.debugger.prompt-connection': false,
  });
  assert.equal(userPrefs({ allowUnsigned: true })['xpinstall.signatures.required'], false);
});

test('user.js: create, update, remove deletes our own file', () => {
  const d = tmp(), f = path.join(d, 'user.js');
  writeUserJs(d, { a: true, b: 'x', c: 1 });
  assert.match(fs.readFileSync(f, 'utf8'), /user_pref\("b", "x"\);/);
  writeUserJs(d, { a: false });
  const t = fs.readFileSync(f, 'utf8');
  assert.equal(t.match(/doanything:start/g)?.length, 1);
  assert.ok(!t.includes('"b"'));
  writeUserJs(d, { a: false });
  assert.equal(fs.readFileSync(f, 'utf8'), t);
  removeUserJs(d);
  assert.ok(!fs.existsSync(f));
  removeUserJs(d); // no file: no-op
});

test('user.js: foreign content kept around the block', () => {
  const d = tmp(), f = path.join(d, 'user.js');
  const mine = 'user_pref("mine", 1);\n// note\n';
  fs.writeFileSync(f, mine);
  writeUserJs(d, { a: true });
  fs.appendFileSync(f, 'user_pref("after", 2);\n');
  writeUserJs(d, { a: false });
  assert.equal(fs.readFileSync(f, 'utf8').startsWith(mine), true);
  removeUserJs(d);
  assert.equal(fs.readFileSync(f, 'utf8'), mine + 'user_pref("after", 2);\n');
});
