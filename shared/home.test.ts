import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertPrivateHome } from './home.ts';

test('assertPrivateHome: on Windows the data dir must be inside the user profile', () => {
  const at = (dir: string) => () => assertPrivateHome(dir, 'win32', 'C:\\Users\\Ann', (p) => p);
  assert.doesNotThrow(at('C:\\Users\\Ann\\.doanything'));
  assert.doesNotThrow(at('c:\\users\\ann\\AppData\\Local\\Temp\\da-1'));
  assert.throws(at('D:\\shared\\.doanything'), /outside your user profile/);
  assert.throws(at('C:\\Users\\Anna\\.doanything'), /outside your user profile/);
  assert.doesNotThrow(() => assertPrivateHome('/tmp/x', 'darwin', '/Users/ann', (p) => p));
});
