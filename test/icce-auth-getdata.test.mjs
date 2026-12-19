import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCardGetDataResponse, fromHex } from '../www/icce-auth.mjs';

const base = {
  vkId: fromHex('1d9eb49bb41cd027'),
  cardRnd: new Uint8Array(8),
  vk: new Uint8Array(256),
  atc: fromHex('00000001'),
  readerRnd: new Uint8Array(8),
  k2: new Uint8Array(16),
  iv: new Uint8Array(16),
};

test('iOS GetProcessData keeps 5A 8 zeros and extends 9F3B vkId to 16 bytes', () => {
  const ios = buildCardGetDataResponse({ ...base, iosVkId16: true });
  const android = buildCardGetDataResponse(base);
  assert.equal(ios.length, 170);
  assert.equal(android.length, 162);
  const iosHex = Buffer.from(ios).toString('hex');
  const androidHex = Buffer.from(android).toString('hex');
  assert.ok(iosHex.includes('5a080000000000000000'));
  assert.ok(iosHex.includes('9f3b101d9eb49bb41cd027ffffffffffffffff'));
  assert.ok(!iosHex.includes('5a10'));
  assert.ok(androidHex.includes('9f3b081d9eb49bb41cd027'));
});
