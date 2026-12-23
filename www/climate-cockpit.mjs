export function buildClimateSettings({ temperature, fan, mode, rearDefog = false, recirculate = false }) {
  if (!Number.isInteger(temperature) || temperature < 16 || temperature > 30 ||
      !Number.isInteger(fan) || fan < 1 || fan > 6 ||
      !['manual', 'auto', 'defrost'].includes(mode)) {
    throw new RangeError('空调参数超出可选范围');
  }
  const distribution = mode === 'defrost' ? 'COMBI_DEFROST' : 'COMBI_OFF';
  return {
    hvacDriverTemperature: temperature,
    hvacPassengerTemperature: temperature,
    hvacDriverAirDist: distribution,
    hvacPassengerAirDist: distribution,
    hvacSetAutoClimate: mode === 'auto',
    hvacFanSpeed: mode === 'auto' ? 0 : mode === 'defrost' ? 1 : fan,
    hvacAcClimateMode: 'AC_NORM_ACTIVE',
    hvacRecirculateAir: Boolean(recirculate),
    hvacRearDefogOn: Boolean(rearDefog),
  };
}
