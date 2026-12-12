const test = require('node:test');
const assert = require('node:assert/strict');

test('pinching keeps the selected map point under the moving midpoint', async () => {
  const { projectMapPoint, unprojectMapPoint, moveMapCamera } = await import('../www/vehicle-map.mjs');
  const camera = { lat: 31.62, lon: 120.2, zoom: 14 };
  const start = { x: 43, y: -28 };
  const end = { x: 34, y: 15 };
  const center = projectMapPoint(camera.lat, camera.lon, camera.zoom);
  const point = unprojectMapPoint(center.x + start.x, center.y + start.y, camera.zoom);
  const moved = moveMapCamera(camera, start, end, 1.5);
  assert.ok(moved.zoom > camera.zoom);
  const anchor = projectMapPoint(point.lat, point.lon, moved.zoom);
  const movedCenter = projectMapPoint(moved.lat, moved.lon, moved.zoom);
  assert.ok(Math.abs(anchor.x - movedCenter.x - end.x) < 1e-6);
  assert.ok(Math.abs(anchor.y - movedCenter.y - end.y) < 1e-6);
});

test('trip camera fits a winding route and ignores missing or repeated points', async () => {
  const { fitTripCamera, normalizeTrack, projectMapPoint } = await import('../www/vehicle-map.mjs');
  const track = normalizeTrack([
    { LATITUDE: '31.62', LONGITUDE: '120.20' },
    { LATITUDE: '', LONGITUDE: '120.30' },
    { lat: 31.62, lng: 120.20 },
    { lat: 31.79, lng: 120.30 },
    { lat: 31.67, lng: 120.44 },
  ]);
  assert.equal(track.length, 3);
  const view = fitTripCamera(track, 350, 440);
  const center = projectMapPoint(view.lat, view.lon, view.zoom);
  for (const p of track) {
    const px = projectMapPoint(p.lat, p.lon, view.zoom);
    assert.ok(Math.abs(px.x - center.x) <= 175 - 40 + 1e-6);
    assert.ok(Math.abs(px.y - center.y) <= 220 - 40 + 1e-6);
  }
});

test('map navigation uses platform-specific Amap links and a web fallback', async () => {
  const { mapNavigationLinks } = await import('../www/vehicle-map.mjs');
  const gcj = { lat: 31.62, lon: 120.20 };
  const gps = { lat: 31.61, lon: 120.19 };
  for (const [platform, protocol] of [['ios', 'iosamap:'], ['android', 'androidamap:']]) {
    const { app, web } = mapNavigationLinks('amap', platform, gcj, gps);
    const native = new URL(app);
    assert.equal(native.protocol, protocol);
    assert.equal(native.searchParams.get('dev'), '0');
    assert.equal(native.searchParams.get('lon'), '120.2');
    const fallback = new URL(web);
    assert.equal(fallback.host, 'uri.amap.com');
    assert.equal(fallback.searchParams.get('to'), '120.2,31.62,我的爱车');
  }
  assert.equal(new URL(mapNavigationLinks('apple', 'ios', gcj, gps).app).protocol, 'maps:');
});

test('route speed bands share endpoints and leave missing speed in the default blue', async () => {
  const { normalizeTrack, trackColorSegments } = await import('../www/vehicle-map.mjs');
  const points = normalizeTrack([
    { lat: 30, lon: 120 },
    { lat: 31, lon: 121, SPEED: '' },
    { lat: 32, lon: 122, SPEED: '35' },
    { lat: 33, lon: 123, speedKmh: 37 },
    { lat: 34, lon: 124, speed: 90 },
  ]);
  assert.deepEqual(trackColorSegments(points), [
    { color: '#69c9ff', start: 0, end: 1 },
    { color: '#46e0b3', start: 1, end: 3 },
    { color: '#ffc46d', start: 3, end: 4 },
  ]);
});


test('cached zero coordinates cannot become a vehicle map or navigation point', async () => {
  const { vehicleMapPoint } = await import('../www/vehicle-map.mjs');
  assert.equal(vehicleMapPoint({ lat: '0', lon: 0 }), null);
  assert.deepEqual(vehicleMapPoint({ lat: 31, lon: 121 }), { lat: 31, lon: 121 });
});
