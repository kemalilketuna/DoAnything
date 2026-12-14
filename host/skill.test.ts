import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

// Keeps the skill from drifting: every `da <cmd>` it mentions must be a command in `da help`.
test('every da command in SKILL.md exists in da help', () => {
  const help = execFileSync(process.execPath, [path.join(import.meta.dirname, 'da.ts'), 'help'], { encoding: 'utf8' });
  const known = new Set([...help.matchAll(/^ {2}da ([a-z|-]+)/gm)].flatMap((m) => m[1]!.split('|')));
  const skill = fs.readFileSync(new URL('../skills/doanything/SKILL.md', import.meta.url), 'utf8');
  const used = new Set([...skill.matchAll(/`da ([a-z][a-z-]*)/g)].map((m) => m[1]!));
  assert.ok(known.size > 20 && used.size > 10, 'parsed too few commands; did the help or skill format change?');
  assert.deepEqual([...used].filter((c) => !known.has(c)), []);
});
