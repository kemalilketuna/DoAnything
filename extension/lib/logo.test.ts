import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The logo files are drawn outside Tailwind, so they must carry the tokens' colours by hand: this keeps them from drifting.
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
const tokens = read('../assets/tokens.css');
const [dark = '', light = ''] = tokens.split(':root[data-theme="light"]');
const logo = (css: string) => ['logo-edge', 'logo', 'logo-ink'].map((k) => css.match(new RegExp(`--color-${k}: (oklch\\([^)]*\\))`))![1]);
const svg = (s: string) => [...s.matchAll(/(?:fill|stroke)="(oklch\([^)]*\))"/g)].map((m) => m[1]);

test('logo.svg and the favicon use the dark theme logo tokens', () => {
  assert.deepEqual(svg(read('../assets/logo.svg')), logo(dark));
  assert.deepEqual(svg(read('../assets/logo-page.svg')), logo(dark));
  assert.equal(read('../../site/public/favicon.svg'), read('../assets/logo.svg'));
});

test('logo-light.svg and the light favicon use the light theme logo tokens', () => {
  assert.deepEqual(svg(read('../assets/logo-light.svg')), logo(light));
  assert.deepEqual(svg(read('../assets/logo-page-light.svg')), logo(light));
  assert.equal(read('../../site/public/favicon-light.svg'), read('../assets/logo-light.svg'));
});
