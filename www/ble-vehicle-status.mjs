// 目标君越的 0302 样本。仅识别日志中实际出现并与官方 App 解码对应的组合。
export function parseBleVehicleStatus(plain) {
  if (plain.length !== 81 || plain[0] !== 3 || plain[1] !== 2
      || plain[2] !== 3 || plain[3] !== 77
      || plain[4] !== 0x56 || plain[5] !== 0x49 || plain[6] !== 0x50 || plain[7] !== 1) return null;
  const driverLock = plain[45];
  const otherLocks = plain[46];
  const ajar = plain[61];
  const otherLock = [0x54, 0x55].includes(otherLocks) ? '已锁' : otherLocks === 0xa8 ? '未锁' : '未验证';
  return {
    locks: [
      driverLock === 1 ? '已锁' : driverLock === 2 ? '未锁' : '未验证',
      otherLock, otherLock, otherLock,
    ],
    doors: [ajar === 0 ? '已关严' : ajar === 8 ? '未关严' : '未验证', '未验证', '未验证', '未验证'],
  };
}
