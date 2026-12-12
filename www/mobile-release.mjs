export function mobileReleaseOptions(platform, hideInterconnect) {
  return { appleMaps: platform !== 'android', androidInterconnect: platform === 'android' && !hideInterconnect };
}
