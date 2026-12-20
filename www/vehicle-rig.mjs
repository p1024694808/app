import * as THREE from 'three';

// A glTF node with several primitives becomes a Group. Keep its original name
// available when matching child meshes, before they are moved to their pivots.
function nodeNames(mesh) {
  const names = [];
  for (let node = mesh; node; node = node.parent) {
    const name = node.userData.name || node.name;
    if (name) names.push(name);
  }
  return names;
}

export function matchesModelMaterial(rules, material, mesh) {
  return rules?.some(rule => typeof rule === 'string'
    ? rule === material?.name
    : rule.name === material?.name && nodeNames(mesh).some(n => rule.nodes.includes(n)));
}

const corners = ['lf', 'rf', 'lr', 'rr'];
const rear = { lb: 'lr', rb: 'rr' };

function classify(names, config) {
  const matches = list => Array.isArray(list) && names.some(n => list.includes(n));
  if (matches(config.fixed)) return ['fixed'];
  for (const k of corners) {
    if (matches(config.windows?.[k])) return ['window', k];
    if (matches(config.doors?.[k])) return ['door', k];
    if (matches(config.wheels?.[k])) return ['wheel', k];
  }
  for (const part of ['hood', 'trunk', 'sunroof']) {
    if (matches(config[part])) return [part];
  }
  // Trust the door assembly over individual trim labels, which can be wrong.
  const assembly = names.find(n => /^door_(lf|rf|lb|rb|lr|rr)$/i.test(n));
  for (const name of names) {
    const low = name.toLowerCase();
    const suffix = low.match(/(?:^|_)(lf|rf|lr|rr)_(rim|tire|wheel_detail|wheel|door|window)$/);
    if (suffix) return [['door', 'window'].includes(suffix[2]) ? suffix[2] : 'wheel', suffix[1]];
    const prefix = low.match(/^(door|wheel)_(lf|rf|lb|rb|lr|rr)(?:_|$)/);
    if (prefix) {
      const side = prefix[1] === 'door' && assembly ? assembly.slice(-2).toLowerCase() : prefix[2];
      return [prefix[1] === 'door' && /_glass$/.test(low) ? 'window' : prefix[1], rear[side] || side];
    }
    if (/^roof_sky|sunroof/.test(low)) return ['sunroof'];
    if (/(?:^|_)(trunk|tailgate|liftgate|hatch)(?:_|$)/.test(low)) return ['trunk'];
    if (/(?:^|_)(hood|bonnet)(?:_|$)/.test(low)) return ['hood'];
  }
  return [];
}

export function inferModelRig(rig, obj, oriented = false) {
  if (!rig || !obj) return rig;
  const hasDoorIds = rig.doorDefs && Object.values(rig.doorDefs).some(d => d && Array.isArray(d.ids) && d.ids.length);
  if (hasDoorIds || rig.trunkIds?.size || rig.sunroofIds?.size) return rig;
  obj.updateWorldMatrix(true, true);
  const config = rig.mapping || {};
  const entries = [];
  const whole = new THREE.Box3();
  obj.traverse((o) => {
    if (!o.isMesh || !o.geometry || /shadow/i.test(o.name)) return;
    o.geometry.computeBoundingBox();
    if (!o.geometry.boundingBox) return;
    const names = nodeNames(o);
    const bb = o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld);
    entries.push({ id: o.uuid, part: classify(names, config), bb, mesh: o });
    whole.union(bb);
  });
  if (!entries.length || whole.isEmpty()) return rig;
  const keys = corners;
  const doorIds = { lf: [], rf: [], lr: [], rr: [] };
  const doorBox = { lf: new THREE.Box3(), rf: new THREE.Box3(), lr: new THREE.Box3(), rr: new THREE.Box3() };
  const winIds = {};
  const wheelIds = { lf: [], rf: [], lr: [], rr: [] };
  const wheelBox = { lf: new THREE.Box3(), rf: new THREE.Box3(), lr: new THREE.Box3(), rr: new THREE.Box3() };
  const sunIds = [];
  const sunBox = new THREE.Box3();
  const trunkIds = [];
  const trunkBox = new THREE.Box3();
  const hoodIds = [];
  const hoodBox = new THREE.Box3();
  for (const e of entries) {
    const [part, k] = e.part;
    if (part === 'wheel') { wheelIds[k].push(e.id); wheelBox[k].union(e.bb); }
    if (part === 'door' || part === 'window') {
      doorIds[k].push(e.id);
      doorBox[k].union(e.bb);
      if (part === 'window') (winIds[k] ||= []).push(e.id);
    }
    if (part === 'sunroof') { sunIds.push(e.id); sunBox.union(e.bb); }
    if (part === 'trunk') { trunkIds.push(e.id); trunkBox.union(e.bb); }
    if (part === 'hood') { hoodIds.push(e.id); hoodBox.union(e.bb); }
  }
  if (!oriented) {
    const midZ = whole.getCenter(new THREE.Vector3()).z;
    const autoFlip = hoodIds.length ? hoodBox.getCenter(new THREE.Vector3()).z > midZ
      : trunkIds.length ? trunkBox.getCenter(new THREE.Vector3()).z < midZ
      : !wheelBox.lf.isEmpty() && wheelBox.lf.getCenter(new THREE.Vector3()).z > midZ;
    const angle = new Map([['-Z', 0], ['+Z', Math.PI], ['+X', Math.PI / 2], ['-X', -Math.PI / 2]])
      .get(config.front) ?? (autoFlip ? Math.PI : 0);
    if (angle) {
      obj.applyMatrix4(new THREE.Matrix4().makeRotationY(angle));
      return inferModelRig(rig, obj, true);
    }
  }
  // 车轮兜底：节点名读不出轮子时（君越 2025 / 君威 2024 这类纯数字名），用 catalog 的
  // materials.wheels 规则找轮毂网格 → 按 x/z 象限分 4 组 → 把轮心附近的轮胎/细节件一起圈进来。

  if (!keys.some(k => wheelIds[k].length)) {
    const wrules = rig.finishMaterials?.wheels;
    if (Array.isArray(wrules) && wrules.length) {
      const mid = whole.getCenter(new THREE.Vector3());
      const groups = {};
      for (const e of entries) {
        const mats = Array.isArray(e.mesh?.material) ? e.mesh.material : [e.mesh?.material];
        if (!mats.some(m => matchesModelMaterial(wrules, m, e.mesh))) continue;
        if (e.bb.min.x < mid.x && e.bb.max.x > mid.x) continue;
        const c = e.bb.getCenter(new THREE.Vector3());
        const k = (c.x < mid.x ? 'l' : 'r') + (c.z < mid.z ? 'f' : 'r');
        (groups[k] ||= new THREE.Box3()).union(e.bb);
      }
      const hasLeft = Object.keys(groups).some(k => k[0] === 'l');
      const hasRight = Object.keys(groups).some(k => k[0] === 'r');
      // 有的模型（如至境 E7）轮毂网格是「左右合并成一个」，中心在车身中线上，分不出四组 → 放弃兜底
      if (hasLeft && hasRight) {
        for (const [k, gb] of Object.entries(groups)) {
          const c = gb.getCenter(new THREE.Vector3());
          const dim = gb.getSize(new THREE.Vector3());
          const rad = Math.max(0.28, Math.max(dim.x, dim.y, dim.z) * 0.65);
          const names = [];
          for (const e of entries) {
            if (e.bb.getCenter(new THREE.Vector3()).distanceTo(c) > rad) continue;
            if (e.part.length) continue;
            names.push(e.id); wheelBox[k].union(e.bb);
          }
          if (!names.length) continue;
          wheelIds[k] = names;
        }
      }
    }
  }
  const size = whole.getSize(new THREE.Vector3());
  if (!trunkIds.length && !Array.isArray(config.trunk)) {
    // 没点名 tailgate 的模型：取车尾 12% 内、且中心高于整车 55% 高度的部件（避开车尾保险杠/排气）
    const zMin = whole.max.z - size.z * 0.12;
    const yMin = whole.min.y + size.y * 0.55;
    for (const e of entries) {
      if (e.part.length || keys.some(k => wheelIds[k].includes(e.id))) continue;
      const c = e.bb.getCenter(new THREE.Vector3());
      if (c.z < zMin || c.y < yMin) continue;
      trunkIds.push(e.id);
      trunkBox.union(e.bb);
    }
  }
  const doorDefs = {};
  for (const k of keys) {
    if (!doorIds[k].length) continue;
    const b = doorBox[k];
    const x = (b.min.x + b.max.x) / 2;
    const def = { x, z: b.min.z, sign: x < 0 ? -1 : 1, ids: doorIds[k].slice() };
    def.windowIds = winIds[k] || [];
    if (Array.isArray(rig.slidingDoors) && rig.slidingDoors.includes(k)) {
      def.slide = true;
      def.slideDist = Number.isFinite(rig.slideDistance) ? rig.slideDistance : Math.max(0.6, (b.max.z - b.min.z) * 0.72);
    }
    doorDefs[k] = def;
  }
  const wheelDefs = {};
  for (const k of keys) {
    if (!wheelIds[k].length) continue;
    const c = wheelBox[k].getCenter(new THREE.Vector3());
    wheelDefs[k] = { ids: wheelIds[k], pos: [c.x, c.y, c.z] };
  }
  const out = {
    ...rig,
    doorDefs: { ...rig.doorDefs, ...doorDefs },
    wheelDefs: { ...rig.wheelDefs, ...wheelDefs },
    autoLampFlares: true,
  };
  if (sunIds.length) {
    out.sunroofIds = new Set(sunIds);
    out.sunroofBasePos = [0, sunBox.max.y, sunBox.min.z];
  }
  if (trunkIds.length) {
    out.trunkIds = new Set(trunkIds);
    out.trunkPivotPos = [0, trunkBox.max.y, trunkBox.min.z];
  }
  if (hoodIds.length) {
    out.hoodIds = new Set(hoodIds);
    // 机盖铰链在后缘（靠挡风玻璃那侧）：z 取最大，y 取最高
    out.hoodPivotPos = [(hoodBox.min.x + hoodBox.max.x) / 2, hoodBox.max.y, hoodBox.max.z];
    out.hoodBox = [hoodBox.min.x, hoodBox.min.y, hoodBox.min.z, hoodBox.max.x, hoodBox.max.y, hoodBox.max.z];
  }
  return out;
}

// Some exporters combine the front and rear plate in one mesh with atlas UVs.
// Use the two sets of vertices as separate anchors in baked vehicle space.
export function collectPlateAnchors(geometry, anchors) {
  const point = new THREE.Vector3();
  const positions = geometry.getAttribute('position');
  for (let i = 0; i < positions.count; i++) {
    point.fromBufferAttribute(positions, i);
    const side = point.z < 0 ? 'front' : 'rear';
    (anchors[side] ||= new THREE.Box3()).expandByPoint(point);
  }
}

export function mountPlate(side, bounds, anchor, root, trunk, override) {
  const front = side === 'front';
  const size = bounds.getSize(new THREE.Vector3());
  const center = (anchor || bounds).getCenter(new THREE.Vector3());
  const surface = anchor || bounds;
  const height = anchor ? center.y : bounds.min.y + size.y * (front ? 0.30 : 0.50);
  const z = front ? surface.min.z - 0.005 : surface.max.z + 0.005;
  const width = anchor ? THREE.MathUtils.clamp(anchor.max.x - anchor.min.x, 0.4, 0.52) : 0.44;
  const plate = new THREE.Mesh(new THREE.PlaneGeometry(width, width * 0.318),
    new THREE.MeshStandardMaterial({ roughness: 0.4, metalness: 0.15, side: THREE.DoubleSide }));
  // Same top-left texture origin as glTF. Rotation already orients U correctly.
  const uv = plate.geometry.attributes.uv;
  for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
  plate.rotation.y = front ? Math.PI : 0;
  if (Array.isArray(override) && override.length === 3 && override.every(Number.isFinite)) {
    plate.position.set(...override);
  } else {
    plate.position.set(center.x, height, z);
  }
  if (!front) plate.position.sub(trunk.position);
  (front ? root : trunk).add(plate);
  return plate;
}

function dequantizeVecAttribute(geometry, name, itemSize) {
  const attr = geometry.getAttribute(name);
  if (!attr) return;
  if (attr.array instanceof Float32Array && !attr.normalized && !attr.isInterleavedBufferAttribute) return;
  const out = new Float32Array(attr.count * itemSize);
  for (let i = 0; i < attr.count; i++) {
    out[i * itemSize] = attr.getX(i);
    if (itemSize > 1) out[i * itemSize + 1] = attr.getY(i);
    if (itemSize > 2) out[i * itemSize + 2] = attr.getZ(i);
    if (itemSize > 3) out[i * itemSize + 3] = attr.getW(i);
  }
  geometry.setAttribute(name, new THREE.BufferAttribute(out, itemSize, false));
}

export function bakeWorldGeometry(geometry, matrixWorld) {
  const baked = geometry.clone();
  dequantizeVecAttribute(baked, 'position', 3);
  dequantizeVecAttribute(baked, 'normal', 3);
  dequantizeVecAttribute(baked, 'tangent', 4);
  baked.applyMatrix4(matrixWorld);
  // Three normally flips the front face for negative-scale objects. Once
  // transforms are baked and reset, preserve winding and tangent handedness.
  if (matrixWorld.determinant() < 0) {
    if (!baked.index) baked.setIndex(Array.from({ length: baked.attributes.position.count }, (_, i) => i));
    const indices = baked.index.array;
    for (let i = 0; i < indices.length; i += 3) {
      const second = indices[i + 1];
      indices[i + 1] = indices[i + 2];
      indices[i + 2] = second;
    }
    const tangent = baked.attributes.tangent;
    if (tangent) {
      for (let i = 0; i < tangent.count; i++) tangent.setW(i, -tangent.getW(i));
    }
  }
  return baked;
}
