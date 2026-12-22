// 蓝牙连接可以重建多次，同一轮靠近和离开各只允许一次自动操作。
export function createBleTrip(saved, save) {
  let phase = ['inside', 'departed'].includes(saved) ? saved : 'approach';
  let farSince = null;
  let lastFar = null;
  let misses = [];
  let readings = [];
  let unlockedAt = 0;

  function clearReadings() {
    readings = [];
    farSince = null;
    lastFar = null;
  }

  function change(next) {
    clearReadings();
    misses = [];
    phase = next;
    save(phase);
  }

  return {
    get phase() { return phase; },
    get canUnlock() { return phase === 'approach'; },
    get unlockedAt() { return unlockedAt; },
    canLock(unlockEnabled, now = 0, minCooldownMs = 0) {
      if (minCooldownMs > 0 && now > 0 && unlockedAt > 0 && now - unlockedAt < minCooldownMs) {
        return false;
      }
      return phase === 'inside' || (!unlockEnabled && phase === 'approach');
    },
    // 在发送之前占用本轮机会，避免未收到确认时重发。
    attempt(action, now = 0) {
      if (action === 'unlock') {
        unlockedAt = now || Date.now();
        change('inside');
      } else {
        unlockedAt = 0;
        change('departed');
      }
    },
    reset() {
      unlockedAt = 0;
      change('approach');
    },
    clearReadings,
    seen() { misses = []; },
    missedScan(now) {
      clearReadings();
      if (phase === 'approach') return;
      const last = misses[misses.length - 1];
      if (now < last || now - last > 60000) misses = [];
      misses.push(now);
      if (misses.length >= 3 && now - misses[0] >= 45000) change('approach');
    },
    // rearmThreshold: 应传入 min(connect, lock)（开启落锁时），确保必须走到落锁线外持续 20s 才重新武装
    observe(rssi, rearmThreshold, now) {
      misses = [];
      if (phase === 'approach') return;
      if (rssi > rearmThreshold - 4) {
        farSince = lastFar = null;
        return;
      }
      if (lastFar === null || now < lastFar || now - lastFar > 3500) farSince = now;
      lastFar = now;
      if (now - farSince >= 20000) change('approach');
    },
    approaching(rssi, threshold) {
      if (phase !== 'approach') return false;
      readings.push(rssi);
      if (readings.length > 7) readings.shift();
      if (readings.length < 3) return false;
      const last = readings.slice(-2);
      if (Math.min(...last) < threshold) return false;
      // 两个连续的较弱读数后明显变强，或刚连上时已经稳定处于近区。
      const earlier = readings.slice(0, -2);
      const rising = earlier.some((v, i) => i > 0 && Math.max(v, earlier[i - 1]) <= threshold - 4);
      return rising || readings.slice(-3).every((v) => v >= threshold + 3);
    },
  };
}
