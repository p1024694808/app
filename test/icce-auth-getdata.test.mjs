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

test('iOS GetProcessData response includes 16-byte DUID and is 8 bytes longer', () => {
  const duid = fromHex('52A9983631F64B8196A197860DF270D5');
  const without = buildCardGetDataResponse(base);
  const withDuid = buildCardGetDataResponse({ ...base, duid });
  assert.equal(without.length, 162);
  assert.equal(withDuid.length, 170);
  const hex = Buffer.from(withDuid).toString('hex');
  assert.ok(hex.includes('5a10' + '52a9983631f64b8196a197860df270d5'));
});
