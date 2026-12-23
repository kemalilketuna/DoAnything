import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bothOn, BOTH_OFF, userAgentOverride } from './device.ts';

const brands = [{ brand: 'Chromium', version: '159' }];
const full = [{ brand: 'Chromium', version: '159.0.1.2' }];
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

test('user agent and client hints agree: Android, the real major version, Mobile only on the phone', () => {
  for (const mode of ['phone', 'tablet'] as const) {
    const o = userAgentOverride(mode, UA, brands, full);
    assert.match(o.userAgent, /Android.*Chrome\/159\.0\.0\.0 /);
    assert.equal(/ Mobile /.test(o.userAgent), o.userAgentMetadata.mobile);
    assert.equal(o.userAgentMetadata.mobile, mode === 'phone');
    assert.equal(o.userAgentMetadata.platform, 'Android');
    assert.deepEqual(o.userAgentMetadata.brands, brands);
  }
});

test('the page code of `both` parses', () => {
  for (const code of [bothOn(100), BOTH_OFF]) assert.doesNotThrow(() => new Function(code));
});
