import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bothOn, BOTH_OFF, geckoUserAgent, userAgentOverride } from './device.ts';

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

test('Firefox for Android user agent, with the real version', () => {
  const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:162.0) Gecko/20100101 Firefox/162.0';
  assert.equal(geckoUserAgent('phone', ua), 'Mozilla/5.0 (Android 15; Mobile; rv:162.0) Gecko/162.0 Firefox/162.0');
  assert.match(geckoUserAgent('tablet', ua), /; Tablet; rv:162\.0\)/);
});

test('`both` is the phone to the site', () => {
  assert.deepEqual(userAgentOverride('both', UA, brands, full), userAgentOverride('phone', UA, brands, full));
  assert.equal(geckoUserAgent('both', 'rv:162.0'), geckoUserAgent('phone', 'rv:162.0'));
});

test('the page code of `both` parses', () => {
  for (const code of [bothOn(100), BOTH_OFF]) assert.doesNotThrow(() => new Function(code));
});
