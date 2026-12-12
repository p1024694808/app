const TILE_SIZE = 256;
const MAX_LATITUDE = 85.05112878;

export function projectMapPoint(lat, lon, zoom) {
  const scale = TILE_SIZE * 2 ** zoom;
  const sinLat = Math.sin(Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, lat)) * Math.PI / 180);
  return {
    x: (lon + 180) / 360 * scale,
    y: (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale,
  };
}

export function unprojectMapPoint(x, y, zoom) {
  const scale = TILE_SIZE * 2 ** zoom;
  const limitedY = Math.max(0, Math.min(scale, y));
  return {
    lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * limitedY / scale))) * 180 / Math.PI,
    lon: x / scale * 360 - 180,
  };
}

export function longitudeNear(lon, reference) {
  return lon + 360 * Math.round((reference - lon) / 360);
}

export function moveMapCamera(camera, from, to, zoomFactor = 1) {
  const zoom = Math.max(2, Math.min(19, camera.zoom + Math.log2(zoomFactor)));
  const point = projectMapPoint(camera.lat, camera.lon, camera.zoom);
  const scale = 2 ** (zoom - camera.zoom);
  return {
    ...unprojectMapPoint((point.x + from.x) * scale - to.x, (point.y + from.y) * scale - to.y, zoom),
    zoom,
  };
}

export function normalizeTrack(rawPoints) {
  const points = [];
  for (const row of Array.isArray(rawPoints) ? rawPoints : []) {
    const rawLat = row?.LATITUDE ?? row?.latitude ?? row?.lat;
    const rawLon = row?.LONGITUDE ?? row?.longitude ?? row?.lon ?? row?.lng;
    if (rawLat == null || rawLon == null || String(rawLat).trim() === '' || String(rawLon).trim() === '') continue;
    const lat = Number(rawLat);
    const lon = Number(rawLon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const last = points[points.length - 1];
    if (last?.lat !== lat || last?.lon !== lon) {
      const point = { lat, lon };
      const rawSpeed = row.SPEED ?? row.speed ?? row.speedKmh;
      const speed = Number(rawSpeed);
      if (rawSpeed != null && String(rawSpeed).trim() && Number.isFinite(speed) && speed >= 0) point.speed = speed;
      points.push(point);
    }
  }
  return points;
}

export function trackColorSegments(points) {
  const segments = [];
  for (let i = 1; i < points.length; i++) {
    const speed = points[i].speed ?? points[i - 1].speed;
    let color = '#69c9ff';
    if (speed != null && speed < 40) color = '#46e0b3';
    else if (speed >= 110) color = '#ff8294';
    else if (speed >= 80) color = '#ffc46d';
    const last = segments[segments.length - 1];
    if (last?.color === color) last.end = i;
    else segments.push({ color, start: i - 1, end: i });
  }
  return segments;
}

export function fitTripCamera(points, width, height) {
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
  for (const point of points) {
    const px = projectMapPoint(point.lat, longitudeNear(point.lon, points[0].lon), 0);
    xMin = Math.min(xMin, px.x);
    xMax = Math.max(xMax, px.x);
    yMin = Math.min(yMin, px.y);
    yMax = Math.max(yMax, px.y);
  }
  const zoom = Math.max(2, Math.min(17, Math.log2(Math.min(
    Math.max(1, width - 80) / Math.max(xMax - xMin, 1e-9),
    Math.max(1, height - 80) / Math.max(yMax - yMin, 1e-9),
  ))));
  return { ...unprojectMapPoint((xMin + xMax) / 2, (yMin + yMax) / 2, 0), zoom };
}

export function vehicleMapPoint(raw) {
  const [point] = normalizeTrack([raw]);
  if (!point || (point.lat === 0 && point.lon === 0)) return null;
  return point;
}

export function mapNavigationLinks(provider, platform, gcj, gps) {
  if (provider === 'apple') {
    const query = new URLSearchParams({ daddr: gps.lat + ',' + gps.lon, dirflg: 'd' });
    return { app: platform === 'ios' ? 'maps://?' + query : null, web: 'https://maps.apple.com/?' + query };
  }
  const app = { ios: 'iosamap', android: 'androidamap' }[platform];
  const nativeQuery = new URLSearchParams({
    sourceApplication: 'buick-control', poiname: '我的爱车', lat: gcj.lat, lon: gcj.lon, dev: '0', style: '0',
  });
  const webQuery = new URLSearchParams({
    to: gcj.lon + ',' + gcj.lat + ',我的爱车', mode: 'car', coordinate: 'gaode', callnative: '0', src: 'buick-control',
  });
  return { app: app ? app + '://navi?' + nativeQuery : null, web: 'https://uri.amap.com/navigation?' + webQuery };
}

