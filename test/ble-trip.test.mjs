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

test('解锁后冷却期内不允许立刻反手落锁，且 VIP 0302 实车帧解析准确识别锁态、门开闭与通电行车', async () => {
  const { parseVipVehicleStatus } = await import('../www/icce-auth.mjs');
  const trip = createBleTrip(null, () => {});
  trip.attempt('unlock', 10000);
  assert.equal(trip.canLock(true, 13000, 8000), false);
  assert.equal(trip.canLock(true, 18000, 8000), true);

  // 2026-12-18 实车抓包 0302 77 字节 VIP 载荷
  const allLockedOff = parseVipVehicleStatus('56495001959EF64448FFFFFFFF0000000000012E3A3A3939820000000001B6C5C1FFBA000000000000015444920CBE53B40DC3A7520002D8000000000789078906200000000009260000000000');
  assert.equal(allLockedOff.locked, true);
  assert.equal(allLockedOff.powerOn, false);
  assert.equal(allLockedOff.anyDoorOpen, false);
  assert.equal(allLockedOff.windowsOpen, false);

  const lfUnlockedDoorOpen = parseVipVehicleStatus('56495001959EF64448FFFFFFFF0000000000012E3A3A3939820000000001B6C5C1FFBA000000000000025444920CBE53D08DC3A7C40002C0000800000789078906200000000009260000000000');
  assert.equal(lfUnlockedDoorOpen.locked, false);
  assert.equal(lfUnlockedDoorOpen.anyDoorOpen, true);
  assert.equal(lfUnlockedDoorOpen.powerOn, false);

  const ignitionRunWinOpen = parseVipVehicleStatus('56495001959EF64448FFFFFFFF030140000001293A3A3939820000000001B6C5C1FFCA000000000000025450920CBE53BF8DC3A78800033A000000000789078906200000000009260000000000');
  assert.equal(ignitionRunWinOpen.powerOn, true);
  assert.equal(ignitionRunWinOpen.windowsOpen, true);
  assert.equal(ignitionRunWinOpen.remoteStartActive, false);

  const remoteStartLocked = parseVipVehicleStatus('56495001959EF64448FFFFFFFF42C1000000012A3A3A3939820000000001B6C5C1FFCE000000000000015464920CBE53CA0DC3A7CC000290000000000789078906400000000009260000000000');
  assert.equal(remoteStartLocked.locked, true);
  assert.equal(remoteStartLocked.powerOn, false);
  assert.equal(remoteStartLocked.remoteStartActive, true);
  assert.equal(remoteStartLocked.windowsOpen, false);

  const trunkOpen = parseVipVehicleStatus('56495001959EF64448FFFFFFFF0000000000012E3A3A3939820000000001B6C5C1FFCE0000000000000155C4920CBE53C68DC3A7A00002C0000080000789078906400000000009260000000000');
  assert.equal(trunkOpen.trunkOpen, true);
  assert.equal(trunkOpen.anyDoorOpen, true);
});
