import test from 'node:test';
import assert from 'node:assert/strict';
import { createBleTrip } from '../www/ble-trip.mjs';

test('门槛附近波动不解锁，连续增强或已在近区才可解锁', () => {
  const trip = createBleTrip(null, () => {});
  for (const rssi of [-78, -76, -78, -75, -76, -78, -85, -83, -79, -76]) {
    assert.equal(trip.approaching(rssi, -77), false);
  }
  assert.equal(trip.approaching(-75, -77), true);
  trip.attempt('unlock');
  assert.equal(trip.approaching(-62, -77), false);
  trip.reset();
  for (const rssi of [-74, -73]) assert.equal(trip.approaching(rssi, -77), false);
  assert.equal(trip.approaching(-73, -77), true);
});

test('一次靠近只尝试一次，断连、重启和信号跳动都不能解锁第二次', () => {
  let saved;
  const open = () => createBleTrip(saved, (phase) => { saved = phase; });
  let trip = open();
  assert.equal(trip.canUnlock, true);
  trip.attempt('unlock');
  trip = open();
  assert.equal(trip.canUnlock, false);
  assert.equal(trip.canLock(true), true);
  trip.attempt('lock');
  trip = open();
  for (let i = 0; i < 60; i++) {
    trip.observe(i % 2 ? -73 : -88, -85, i * 1000);
    assert.equal(trip.canUnlock, false);
    assert.equal(trip.canLock(true), false);
  }
  trip.missedScan(80000);
  trip.observe(-74, -85, 85000);
  assert.equal(trip.canUnlock, false);
  trip.missedScan(90000);
  trip.missedScan(111000);
  assert.equal(trip.canUnlock, false);
  trip.missedScan(135000);
  assert.equal(trip.canUnlock, true);
  assert.equal(trip.canLock(true), false);
});

test('单独开启落锁仍可工作，持续远离后才允许新一轮', () => {
  const trip = createBleTrip(null, () => {});
  assert.equal(trip.canLock(false), true);
  trip.attempt('lock');
  for (let i = 0; i < 20; i++) trip.observe(-94, -85, i * 1000);
  assert.equal(trip.canUnlock, false);
  trip.observe(-94, -85, 20000);
  assert.equal(trip.canUnlock, true);
});

test('关闭自动落锁时，自动解锁后走远也会重新武装下一轮', () => {
  const trip = createBleTrip(null, () => {});
  trip.attempt('unlock');
  assert.equal(trip.canUnlock, false);
  for (let i = 0; i <= 20; i++) trip.observe(-94, -85, i * 1000);
  assert.equal(trip.canUnlock, true);
});
