import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { EXTENSION_OPS } from '../shared/protocol.ts';

const help = execFileSync(process.execPath, [path.join(import.meta.dirname, 'da.ts'), 'help'], { encoding: 'utf8' });
const known = new Set([...help.matchAll(/^ {2}da ([a-z|-]+)/gm)].flatMap((m) => m[1]!.split('|')));

// Keeps the skill from drifting: it names exactly the commands in `da help`. A span like
// `da tabs | open <url> | enable|disable|rm <id>` names tabs, open, enable, disable and rm.
test('SKILL.md names every da command in da help, and no other', () => {
  const skill = fs.readFileSync(new URL('../skills/doanything/SKILL.md', import.meta.url), 'utf8');
  const used = new Set(
    [...skill.matchAll(/`da ([^`]+)`/g)]
      .flatMap((m) => m[1]!.split(' | ').map((part) => part.trim().split(/\s/)[0]!))
      .flatMap((w) => w.split('|'))
      .filter((w) => /^[a-z][a-z-]*$/.test(w)),
  );
  assert.ok(known.size > 20, 'parsed too few commands; did the help format change?');
  assert.deepEqual([...used].filter((c) => !known.has(c)), [], 'in SKILL.md but not in da help');
  assert.deepEqual([...known].filter((c) => !used.has(c)), [], 'in da help but not in SKILL.md');
});

test('every op the extension answers has a da command', () => {
  assert.deepEqual(EXTENSION_OPS.filter((op) => op !== 'status' && !known.has(op)), []); // status: da doctor reads it
});
