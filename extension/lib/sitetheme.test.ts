import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SITE_URL } from '../../shared/constants.ts';
import { isSitePort, trustStorage } from './sitetheme.ts';

const p = (name: string, id: string, url: string) => ({ name, sender: { id, url } });

test('the theme port accepts only the site content script', () => {
  assert.equal(isSitePort(p('site-theme', 'me', SITE_URL + '/docs'), 'me'), true);
  assert.equal(isSitePort(p('other', 'me', SITE_URL + '/'), 'me'), false);
  assert.equal(isSitePort(p('site-theme', 'x', SITE_URL + '/'), 'me'), false);
  assert.equal(isSitePort(p('site-theme', 'me', 'https://evil.example/'), 'me'), false);
});

test('storage.local is closed to content scripts; skipped when unsupported', () => {
  const calls: unknown[] = [];
  trustStorage({ setAccessLevel: async (o) => void calls.push(o) });
  assert.deepEqual(calls, [{ accessLevel: 'TRUSTED_CONTEXTS' }]);
  assert.doesNotThrow(() => trustStorage({}));
});
