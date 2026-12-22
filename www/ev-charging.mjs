/**
 * Buick Control — Enterprise EV Charging Telemetry & Dynamic 3D Effects Rig
 *
 * 1. 纯函数解析器：兼容安吉星原生诊断（chargingMetrics / diagnosticResponse）与
 *    iBuick `getVehicleInfoBuickApp` 实车快照（chargeState / soc / totalVoltage / totalCurrent）。
 * 2. 全系别克 & 凯迪拉克新能源真实充电口数据库（支持微蓝6车头快充/右前慢充双口自动切换）。
 * 3. 动态 3D 包围盒 + Raycaster 曲面法线吸附：
 *    - 充电口全息光环精准贴合实车翼子板/车头曲面（距漆面 1.6cm，360° 旋转绝不悬空不穿模）
 *    - 5 股 3D 贝塞尔能量流束从车体包围盒外侧地面平滑涌入插口，绝不穿轮毂/车门
 *    - 底盘 8 模组奥特能电池阵列按实车轴距与轮距动态缩放，开启 depthTest 绝不透穿车身
 *    - 深浅主题自适应混合模式 + 交流翡翠绿 / 直流电光冰蓝双阶动效
 */

function numOrNull(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const s = String(raw).trim();
  if (!s || /^na|null|undefined|--$/i.test(s)) return null;
  const m = s.match(/[-+]?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

/**
 * Resolve real-world OEM charge port location for ALL Buick & Cadillac EV/PHEV models.
 * Coordinate convention in normalized vehicle space:
 * - side: 'left' (-X, driver side) | 'right' (+X, passenger side) | 'front' (-Z, front grille)
 * - zFrac: 0.0 (front bumper) .. 1.0 (rear bumper)
 * - yFrac: 0.0 (ground / tire bottom) .. 1.0 (roof top)
 */
export function resolveVehicleChargePortSpec(modelId = '', modelName = '', tier = 'ac') {
  const key = `${String(modelId || '')} ${String(modelName || '')}`.toLowerCase();
  const isDc = tier === 'dc';

  // 1. 别克 微蓝 6（Velite 6 纯电/插混）：纯电快充口在车头别克徽标处，慢充口/插混口在右前翼子板
  if (/velite[\s-]*6|微蓝\s*6/.test(key)) {
    const isPhevV6 = /phev|插混|混动/.test(key);
    if (isDc && !isPhevV6) {
      return { side: 'front', xFrac: 0.5, zFrac: 0.0, yFrac: 0.44, label: '车头中网快充口' };
    }
    return { side: 'right', xFrac: 1.0, zFrac: 0.25, yFrac: 0.54, label: '右前翼子板充电口' };
  }
  // 别克 微蓝 7（Velite 7 纯电）：左前翼子板
  if (/velite[\s-]*7|微蓝\s*7/.test(key)) {
    return { side: 'left', xFrac: 0.0, zFrac: 0.25, yFrac: 0.54, label: '左前翼子板充电口' };
  }

  // 2. 别克 GL8 陆尊/陆尚 PHEV / GL8 新能源 / 世纪 PHEV：右后翼子板（快慢同口）
  if (/gl8.*(?:phev|新能源|插混|陆尊|陆尚)|buick-gl8-phev|(?:century|世纪).*(?:phev|插混|新能源)/.test(key)) {
    return { side: 'right', xFrac: 1.0, zFrac: 0.80, yFrac: 0.46, label: '右后翼子板充电口' };
  }

  // 3. 凯迪拉克插混：XT5 PHEV 在右后翼子板；CT6 PHEV 在左后翼子板
  if (/xt5.*(?:phev|插混|混动)/.test(key)) {
    return { side: 'right', xFrac: 1.0, zFrac: 0.80, yFrac: 0.55, label: '右后翼子板充电口' };
  }
  if (/ct6.*(?:phev|插混|混动)/.test(key)) {
    return { side: 'left', xFrac: 0.0, zFrac: 0.80, yFrac: 0.54, label: '左后翼子板充电口' };
  }

  // 4. 别克 至境 E7 / 至境 L7 / 至境世家（逍遥架构纯电/增程/插混）：左后翼子板
  if (/electra[\s-]*e7|至境\s*e7/.test(key)) {
    return { side: 'left', xFrac: 0.0, zFrac: 0.79, yFrac: 0.56, label: '左后翼子板充电口' };
  }
  if (/electra[\s-]*l7|至境\s*l7/.test(key)) {
    return { side: 'left', xFrac: 0.0, zFrac: 0.80, yFrac: 0.54, label: '左后翼子板充电口' };
  }
  if (/shijia|至境世家|世家/.test(key)) {
    return { side: 'left', xFrac: 0.0, zFrac: 0.80, yFrac: 0.48, label: '左后翼子板充电口' };
  }

  // 5. 凯迪拉克 凯雷德 IQ（Escalade IQ）：左后翼子板
  if (/escalade[\s-]*iq|凯雷德\s*iq/.test(key)) {
    return { side: 'left', xFrac: 0.0, zFrac: 0.80, yFrac: 0.54, label: '左后翼子板充电口' };
  }

  // 6. 通用奥特能平台纯电全系：别克 E5 / E4，凯迪拉克 IQ 锐歌 / IQ 傲歌 / VISTIQ 凯威德 -> 左前翼子板
  if (/electra[\s-]*e5|别克\s*e5|\be5\b/.test(key)) {
    return { side: 'left', xFrac: 0.0, zFrac: 0.25, yFrac: 0.55, label: '左前翼子板充电口' };
  }
  if (/electra[\s-]*e4|别克\s*e4|\be4\b/.test(key)) {
    return { side: 'left', xFrac: 0.0, zFrac: 0.26, yFrac: 0.54, label: '左前翼子板充电口' };
  }
  if (/lyriq|锐歌/.test(key)) {
    return { side: 'left', xFrac: 0.0, zFrac: 0.25, yFrac: 0.53, label: '左前翼子板充电口' };
  }
  if (/optiq|傲歌/.test(key)) {
    return { side: 'left', xFrac: 0.0, zFrac: 0.25, yFrac: 0.55, label: '左前翼子板充电口' };
  }
  if (/vistiq|凯威德/.test(key)) {
    return { side: 'left', xFrac: 0.0, zFrac: 0.24, yFrac: 0.54, label: '左前翼子板充电口' };
  }

  // 7. 通用兜底：插混/增程默认左后翼子板，纯电/其他默认左前翼子板
  if (/phev|插混|插电|混动|增程|gl8|century|世纪/.test(key)) {
    return { side: 'left', xFrac: 0.0, zFrac: 0.80, yFrac: 0.52, label: '左后翼子板充电口' };
  }
  return { side: 'left', xFrac: 0.0, zFrac: 0.26, yFrac: 0.54, label: '左前翼子板充电口' };
}

/**
 * Normalize EV/PHEV charging status from either:
 * - iBuick `getVehicleInfoBuickApp` item (`chargeState`, `soc`, `totalVoltage`, `totalCurrent`)
 * - OnStar China `normMap` (`EV CHARGE STATE`, `CHARGING STATUS`, `HV BATTERY VOLTAGE`, etc.)
 */
export function parseChargingTelemetry(input = {}) {
  const isMap = input instanceof Map;
  const obj = (!isMap && input && typeof input === 'object') ? input : {};

  const getMapItem = key => (isMap ? input.get(key) || null : null);
  const findMapNum = (keys, min, max) => {
    if (!isMap) return null;
    for (const k of keys) {
      const it = getMapItem(k);
      if (!it) continue;
      const v = numOrNull(it.value ?? it.message);
      if (v != null && v >= min && v <= max) return v;
    }
    return null;
  };
  const findMapText = keys => {
    if (!isMap) return '';
    for (const k of keys) {
      const it = getMapItem(k);
      if (!it) continue;
      const txt = `${it.value ?? ''} ${it.message ?? ''}`.trim();
      if (txt && !/^na|unknown$/i.test(txt)) return txt;
    }
    return '';
  };

  const rawState = obj.chargeState ?? obj.chargingState ?? obj.chargeStatus ?? obj.chargingStatus ??
    findMapText([
      'EV CHARGE STATE',
      'CHARGE STATE',
      'CHARGING STATE',
      'CHARGING STATUS',
      'HV BATTERY CHARGE STATE',
      'EV CHARGING STATUS',
      'BATTERY CHARGING STATUS',
      'CHARGE STATUS',
    ]);
  const plugText = String(
    obj.plugState ?? obj.chargerConnected ??
    findMapText([
      'EV PLUG STATE',
      'PLUG STATE',
      'CHARGER CONNECTION STATUS',
      'CHARGE PORT STATUS',
      'EV PLUG STATUS',
      'CONNECTOR STATUS',
    ]) ?? ''
  ).trim();

  const rawVolt = numOrNull(obj.totalVoltage ?? obj.packVoltageV ?? obj.chargeVoltageV ?? obj.voltage) ??
    findMapNum([
      'HV BATTERY VOLTAGE',
      'HIGH VOLTAGE BATTERY VOLTAGE',
      'TOTAL VOLTAGE',
      'PACK VOLTAGE',
      'EV BATTERY VOLTAGE',
      'CHARGE VOLTAGE',
      'CHARGING VOLTAGE',
    ], 50, 1200);

  const rawCurrSigned = numOrNull(obj.totalCurrent ?? obj.packCurrentA ?? obj.chargeCurrentA ?? obj.current) ??
    findMapNum([
      'HV BATTERY CURRENT',
      'HIGH VOLTAGE BATTERY CURRENT',
      'TOTAL CURRENT',
      'PACK CURRENT',
      'EV BATTERY CURRENT',
      'CHARGE CURRENT',
      'CHARGING CURRENT',
    ], -1500, 1500);

  const explicitPowerKw = numOrNull(obj.chargePowerKw ?? obj.chargingPowerKw ?? obj.powerKw) ??
    findMapNum([
      'CHARGING POWER',
      'CHARGE POWER',
      'EV CHARGE POWER',
      'EV CHARGE RATE',
      'CHARGE RATE',
      'AC CHARGING POWER',
      'DC CHARGING POWER',
    ], 0, 600);

  const voltageV = rawVolt != null && rawVolt >= 50 && rawVolt <= 1200 ? Number(rawVolt.toFixed(1)) : null;
  const currentA = rawCurrSigned != null && Math.abs(rawCurrSigned) <= 1500
    ? Number(Math.abs(rawCurrSigned).toFixed(1))
    : null;

  let powerKw = null;
  let powerEstimated = false;
  if (explicitPowerKw != null && explicitPowerKw >= 0.1 && explicitPowerKw <= 600) {
    powerKw = Number(explicitPowerKw.toFixed(2));
  } else if (voltageV != null && currentA != null && currentA >= 0.3) {
    const calc = (voltageV * currentA) / 1000;
    if (calc >= 0.1 && calc <= 600) {
      powerKw = Number(calc.toFixed(2));
      powerEstimated = true;
    }
  }

  const stateStr = String(rawState ?? '').trim();
  const stateUp = stateStr.toUpperCase();
  const plugUp = plugText.toUpperCase();

  let charging;
  if (typeof obj.charging === 'boolean') {
    charging = obj.charging;
  } else if (stateUp === '1' || /(?:^|\b)(?:CHARGING|ACTIVE|IN_PROGRESS|FAST_CHARG|SLOW_CHARG|AC_CHARG|DC_CHARG)(?:\b|$)|充电中/.test(stateUp)) {
    charging = true;
  } else if (stateUp === '0' || /(?:^|\b)(?:NOT_CHARGING|UNPLUGGED|DISCONNECTED|IDLE|OFF|STOPPED|COMPLETE|COMPLETED|FULL|ABORTED)(?:\b|$)|未充电|已充满/.test(stateUp)) {
    charging = false;
  }

  const pluggedIn = charging === true
    ? true
    : /(?:^|\b)(?:PLUGGED|CONNECTED|TRUE|1|YES|IN)(?:\b|$)|已插枪|已连接/.test(plugUp)
      ? true
      : /(?:^|\b)(?:UNPLUGGED|DISCONNECTED|FALSE|0|NO|OUT)(?:\b|$)|未插枪/.test(plugUp)
        ? false
        : undefined;

  if (charging === undefined && pluggedIn === true && powerKw != null && powerKw >= 0.5) {
    charging = true;
  }

  const soc = numOrNull(obj.soc ?? obj.socPercent ?? obj.batteryPct);
  const full = Boolean(
    /(?:COMPLETE|COMPLETED|FULL|CHARGED|已充满)/.test(stateUp) ||
    (pluggedIn === true && charging === false && soc != null && soc >= 99)
  );

  const isDcText = /(?:^|\b)(?:DC|FAST|SUPER|HIGH_POWER)(?:\b|$)|直流|快充/.test(`${stateUp} ${plugUp}`);
  const tier = charging === true
    ? ((isDcText || (powerKw != null && powerKw >= 20)) ? 'dc' : 'ac')
    : 'ac';

  const hasAnySignal = charging !== undefined || pluggedIn !== undefined || voltageV != null || currentA != null || powerKw != null || full;
  if (!hasAnySignal) return null;

  return {
    charging: charging === true,
    chargingKnown: charging !== undefined,
    pluggedIn: pluggedIn === true,
    full,
    tier,
    voltageV,
    currentA,
    rawCurrentA: rawCurrSigned,
    powerKw,
    powerEstimated,
    chargeStateRaw: stateStr || null,
  };
}

export function isElectrifiedVehicleText(text = '') {
  return /(?:^|[\s\-_/(])(?:ev|phev|iq|e4|e5|e7|l7)(?:$|[\s\-_/)]|\d)|velite|electra|lyriq|optiq|vistiq|escalade[\s-]*iq|celestiq|shijia|微蓝|至境|世家|陆尊|陆尚|锐歌|傲歌|凯威德|插混|插电|增程|混动|纯电|新能源/i.test(String(text || ''));
}

export function normalizeBuickAppSnapshot(item) {
  if (!item || typeof item !== 'object') return null;
  const charge = parseChargingTelemetry(item);
  const soc = numOrNull(item.soc);
  const electricRange = numOrNull(item.electricRange);
  const fuelRange = numOrNull(item.fuelRange);
  const mileageRemaining = numOrNull(item.mileageRemaining);
  // 插混车型优先使用 electricRange + fuelRange，避免把综合续航 mileageRemaining 误当纯电续航导致双倍叠加；
  // 纯电车型（fuelRange 和 electricRange 均为空）回退使用 mileageRemaining。
  const batteryRangeKm = electricRange != null && electricRange >= 0
    ? Math.round(electricRange)
    : (fuelRange == null && mileageRemaining != null && mileageRemaining >= 0 ? Math.round(mileageRemaining) : undefined);
  const fuelRangeKm = fuelRange != null && fuelRange >= 0 ? Math.round(fuelRange) : undefined;
  const odoKm = numOrNull(item.mileage);
  return {
    batteryPct: soc != null ? Math.max(0, Math.min(100, Math.round(soc))) : undefined,
    batteryRangeKm,
    fuelRangeKm,
    odometer: odoKm != null && odoKm >= 0 ? Math.round(odoKm) : undefined,
    charging: charge ? charge.charging : undefined,
    chargePluggedIn: charge ? charge.pluggedIn : undefined,
    chargeFull: charge ? charge.full : undefined,
    chargeTier: charge ? charge.tier : undefined,
    chargeVoltageV: charge?.voltageV ?? undefined,
    chargeCurrentA: charge?.currentA ?? undefined,
    chargePowerKw: charge?.powerKw ?? undefined,
    chargePowerEstimated: charge?.powerEstimated || undefined,
    dataTime: item.timestamp || null,
  };
}

export function formatChargingSummary(charge) {
  if (!charge) return { statusText: '', powerText: '', detailText: '', badgeText: '' };
  const isDc = charge.tier === 'dc';
  if (charge.charging) {
    const modeLabel = isDc ? '直流快充' : '交流慢充';
    const powerText = charge.powerKw != null ? `${charge.powerKw.toFixed(charge.powerKw >= 10 ? 1 : 2)} kW` : (isDc ? '快充中' : '充电中');
    const parts = [];
    if (charge.voltageV != null) parts.push(`${charge.voltageV.toFixed(1)} V`);
    if (charge.currentA != null) parts.push(`${charge.currentA.toFixed(1)} A`);
    const detailText = parts.length ? `${modeLabel} · ${parts.join(' · ')}` : `${modeLabel}中`;
    const badgeText = charge.powerKw != null ? `${modeLabel} ${powerText}` : `${modeLabel}中`;
    return { statusText: isDc ? '快充中' : '充电中', powerText, detailText, badgeText };
  }
  if (charge.full) {
    return { statusText: '已充满', powerText: '已充满', detailText: '充电已完成 · 插枪保温', badgeText: '充电已完成' };
  }
  return { statusText: '', powerText: '', detailText: '', badgeText: '' };
}

/**
 * Build an enterprise-grade 3D EV Charging Visual Effects Rig attached to `root`.
 * Uses actual loaded vehicle Box3 + Raycaster surface snapping so 360° orbit NEVER floats or clips.
 */
export function createChargingRig3D(THREE, root, baseRootY = 0) {
  const group = new THREE.Group();
  group.name = 'evChargingEffectsGroup';
  group.visible = false;
  root.add(group);

  const state3d = {
    time: 0,
    intensity: 0,
    floorY: -baseRootY + 0.008,
    portPos: new THREE.Vector3(-0.96, -baseRootY + 0.84, -1.26),
    portNormal: new THREE.Vector3(-1, 0, 0),
    sourcePos: new THREE.Vector3(-2.15, -baseRootY + 0.04, -1.65),
    modelId: '',
    modelName: '',
    lastTier: 'ac',
    carBox: null,
    carMeshes: [],
    isLight: false,
    carWidth: 1.9,
    carLength: 4.8,
  };

  const colorAcMain = new THREE.Color(0x10b981);
  const colorAcBright = new THREE.Color(0x6ee7b7);
  const colorDcMain = new THREE.Color(0x0ea5e9);
  const colorDcBright = new THREE.Color(0xbae6fd);
  const activeMain = colorAcMain.clone();
  const activeBright = colorAcBright.clone();

  function makeGlowTexture(innerRgba, midRgba) {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const gctx = c.getContext('2d');
    const g = gctx.createRadialGradient(64, 64, 2, 64, 64, 62);
    g.addColorStop(0, innerRgba);
    g.addColorStop(0.35, midRgba);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    gctx.fillStyle = g;
    gctx.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(c);
    tex.needsUpdate = true;
    return tex;
  }
  const glowTex = makeGlowTexture('rgba(255,255,255,1)', 'rgba(255,255,255,0.45)');
  const underFloorTex = makeGlowTexture('rgba(255,255,255,0.82)', 'rgba(255,255,255,0.20)');

  // ---- 1. Charge Port Holographic Ring + Glowing Core (Surface-Normal Aligned) ----
  const portGroup = new THREE.Group();
  portGroup.position.copy(state3d.portPos);
  group.add(portGroup);

  const portOuterMat = new THREE.MeshBasicMaterial({
    color: activeBright,
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
    depthTest: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const portOuterRing = new THREE.Mesh(new THREE.RingGeometry(0.072, 0.098, 48), portOuterMat);
  portGroup.add(portOuterRing);

  const portInnerMat = new THREE.MeshBasicMaterial({
    color: activeMain,
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
    depthTest: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const portInnerRing = new THREE.Mesh(new THREE.RingGeometry(0.036, 0.052, 48), portInnerMat);
  portInnerRing.position.z = 0.008;
  portGroup.add(portInnerRing);

  const portOrbMat = new THREE.SpriteMaterial({
    map: glowTex,
    color: activeBright,
    transparent: true,
    opacity: 0,
    depthTest: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const portOrb = new THREE.Sprite(portOrbMat);
  portOrb.scale.set(0.32, 0.32, 1);
  portOrb.position.z = 0.016;
  portGroup.add(portOrb);

  // ---- 2. Multi-Strand 3D Bezier Energy Ribbons + Particles (Outward-Curving, Zero Clipping) ----
  const ribbonGroup = new THREE.Group();
  group.add(ribbonGroup);

  const ribbonUniforms = {
    uTime: { value: 0 },
    uColorMain: { value: activeMain.clone() },
    uColorBright: { value: activeBright.clone() },
  };

  const ribbonVert = `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `;
  const ribbonFrag = `
    uniform float uTime;
    uniform float uOpacity;
    uniform vec3 uColorMain;
    uniform vec3 uColorBright;
    varying vec2 vUv;
    void main() {
      float edgeFade = smoothstep(0.0, 0.14, vUv.x) * smoothstep(1.0, 0.90, vUv.x);
      float wave1 = pow(max(0.0, sin((vUv.x * 3.4 - uTime * 2.8) * 3.14159)), 6.0);
      float wave2 = pow(max(0.0, sin((vUv.x * 6.0 - uTime * 4.2 + 1.1) * 3.14159)), 8.0) * 0.65;
      float energy = clamp(0.20 + wave1 * 0.95 + wave2 * 0.72, 0.0, 1.0);
      vec3 col = mix(uColorMain, uColorBright, clamp(wave1 + wave2, 0.0, 1.0));
      float alpha = edgeFade * energy * uOpacity;
      if (alpha < 0.01) discard;
      gl_FragColor = vec4(col, alpha);
    }
  `;

  const ribbonSpecs = [
    { spreadT: 0, spreadY: 0, radius: 0.014, weight: 1.0 },
    { spreadT: -0.09, spreadY: 0.06, radius: 0.0075, weight: 0.72 },
    { spreadT: 0.09, spreadY: -0.04, radius: 0.0075, weight: 0.72 },
    { spreadT: -0.15, spreadY: 0.10, radius: 0.0052, weight: 0.52 },
    { spreadT: 0.15, spreadY: 0.08, radius: 0.0052, weight: 0.52 },
  ];
  let curves = [];
  let ribbonMeshes = [];

  function buildRibbons() {
    for (const m of ribbonMeshes) {
      ribbonGroup.remove(m);
      m.geometry.dispose();
      m.material.dispose();
    }
    ribbonMeshes = [];
    curves = [];

    const pEnd = state3d.portPos.clone();
    const outDir = state3d.portNormal.clone().normalize();
    const up = new THREE.Vector3(0, 1, 0);
    const tangent = new THREE.Vector3().crossVectors(up, outDir);
    if (tangent.lengthSq() < 0.01) tangent.set(1, 0, 0);
    tangent.normalize();

    const pStart = state3d.sourcePos.clone();
    for (const sp of ribbonSpecs) {
      const p0 = pStart.clone().addScaledVector(tangent, sp.spreadT * 1.4);
      p0.y = state3d.floorY + 0.025;

      // Control point 1 lifts gracefully off the studio floor OUTSIDE the car
      const p1 = p0.clone().lerp(pEnd, 0.32);
      p1.addScaledVector(outDir, 0.28);
      p1.addScaledVector(tangent, sp.spreadT * 1.2);
      p1.y = state3d.floorY + 0.16 + Math.max(0, sp.spreadY) * 1.4;

      // Control point 2 approaches strictly along the outward fender normal so it NEVER clips body panels!
      const p2 = pEnd.clone()
        .addScaledVector(outDir, 0.34)
        .addScaledVector(tangent, sp.spreadT * 0.45);
      p2.y = pEnd.y - 0.10 + sp.spreadY * 0.7;

      const curve = new THREE.CubicBezierCurve3(p0, p1, p2, pEnd.clone());
      curves.push(curve);

      const geom = new THREE.TubeGeometry(curve, 36, sp.radius, 8, false);
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uTime: ribbonUniforms.uTime,
          uOpacity: { value: 0 },
          uColorMain: ribbonUniforms.uColorMain,
          uColorBright: ribbonUniforms.uColorBright,
        },
        vertexShader: ribbonVert,
        fragmentShader: ribbonFrag,
        transparent: true,
        depthTest: true,
        depthWrite: false,
        blending: state3d.isLight ? THREE.NormalBlending : THREE.AdditiveBlending,
      });
      mat.userData.weight = sp.weight;
      const mesh = new THREE.Mesh(geom, mat);
      mesh.renderOrder = 8;
      ribbonGroup.add(mesh);
      ribbonMeshes.push(mesh);
    }
  }

  // Flowing energy droplets along the 5 curves
  const STREAM_COUNT = 48;
  const streamPositions = new Float32Array(STREAM_COUNT * 3);
  const streamMeta = Array.from({ length: STREAM_COUNT }, (_, i) => ({
    curveIdx: i % ribbonSpecs.length,
    t: Math.random(),
    speed: 0.42 + Math.random() * 0.48,
    jitter: (Math.random() - 0.5) * 0.026,
  }));
  const streamGeom = new THREE.BufferGeometry();
  streamGeom.setAttribute('position', new THREE.BufferAttribute(streamPositions, 3));
  const streamMat = new THREE.PointsMaterial({
    map: glowTex,
    color: activeBright,
    size: 0.11,
    transparent: true,
    opacity: 0,
    depthTest: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const streamPoints = new THREE.Points(streamGeom, streamMat);
  streamPoints.renderOrder = 9;
  group.add(streamPoints);

  // ---- 3. Underbody Ultium Holographic Battery Pack Matrix (Dynamically Sized to Real Wheelbase) ----
  const packGroup = new THREE.Group();
  packGroup.position.set(0, state3d.floorY + 0.09, 0);
  group.add(packGroup);

  const cellMats = [];
  const cellCount = 8;
  const cellGeom = new THREE.BoxGeometry(1.0, 0.036, 0.105);
  for (let i = 0; i < cellCount; i++) {
    const mat = new THREE.MeshBasicMaterial({
      color: activeMain,
      transparent: true,
      opacity: 0,
      depthTest: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const cell = new THREE.Mesh(cellGeom, mat);
    cell.position.set(0, 0, -0.44 + (i / (cellCount - 1)) * 0.88);
    cell.renderOrder = 5;
    packGroup.add(cell);
    cellMats.push(mat);
  }

  // Soft underbody caustic reflection pool on studio floor
  const floorPoolMat = new THREE.MeshBasicMaterial({
    map: underFloorTex,
    color: activeMain,
    transparent: true,
    opacity: 0,
    depthTest: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const floorPool = new THREE.Mesh(new THREE.PlaneGeometry(1.0, 1.0), floorPoolMat);
  floorPool.rotation.x = -Math.PI / 2;
  floorPool.position.set(0, state3d.floorY - 0.002, 0);
  floorPool.renderOrder = 3;
  group.add(floorPool);

  // ---- 4. Studio Floor Concentric Holographic Energy Ripples ----
  const rippleSpecs = [];
  for (let i = 0; i < 3; i++) {
    const mat = new THREE.MeshBasicMaterial({
      color: activeMain,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.97, 1.0, 72), mat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(0, state3d.floorY + 0.003, 0);
    ring.renderOrder = 4;
    group.add(ring);
    rippleSpecs.push({ mesh: ring, mat, offset: i / 3 });
  }

  // ---- 5. Rising Ambient Energy Micro-Sparks Around Lower Body ----
  const SPARK_COUNT = 32;
  const sparkPositions = new Float32Array(SPARK_COUNT * 3);
  const sparkMeta = Array.from({ length: SPARK_COUNT }, () => ({
    angle: Math.random() * Math.PI * 2,
    rMul: 0.56 + Math.random() * 0.16,
    y: Math.random() * 0.95,
    vy: 0.22 + Math.random() * 0.30,
  }));
  const sparkGeom = new THREE.BufferGeometry();
  sparkGeom.setAttribute('position', new THREE.BufferAttribute(sparkPositions, 3));
  const sparkMat = new THREE.PointsMaterial({
    map: glowTex,
    color: activeBright,
    size: 0.07,
    transparent: true,
    opacity: 0,
    depthTest: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const sparkPoints = new THREE.Points(sparkGeom, sparkMat);
  sparkPoints.renderOrder = 7;
  group.add(sparkPoints);

  const raycaster = new THREE.Raycaster();
  const zAxis = new THREE.Vector3(0, 0, 1);

  /**
   * Snap charge port flush to the ACTUAL 3D body mesh surface using Box3 + Raycaster.
   */
  function snapChargePort(tier = state3d.lastTier) {
    state3d.lastTier = tier;
    const box = state3d.carBox;
    const meshes = state3d.carMeshes;
    const spec = resolveVehicleChargePortSpec(state3d.modelId, state3d.modelName, tier);

    // Fallback default box if model hasn't finished mounting yet
    const minX = box ? box.min.x : -0.96;
    const maxX = box ? box.max.x : 0.96;
    const minY = box ? box.min.y : -baseRootY;
    const maxY = box ? box.max.y : -baseRootY + 1.58;
    const minZ = box ? box.min.z : -2.42;
    const maxZ = box ? box.max.z : 2.42;
    const sizeX = Math.max(1.2, maxX - minX);
    const sizeY = Math.max(0.9, maxY - minY);
    const sizeZ = Math.max(2.6, maxZ - minZ);
    const centerX = (minX + maxX) * 0.5;
    const centerZ = (minZ + maxZ) * 0.5;

    state3d.floorY = minY + 0.008;
    state3d.carWidth = sizeX;
    state3d.carLength = sizeZ;

    // Resize underbody Ultium battery pack strictly inside wheelbase & side sills
    packGroup.position.set(centerX, minY + Math.min(0.11, sizeY * 0.07), centerZ + sizeZ * 0.02);
    packGroup.scale.set(sizeX * 0.56, 1, sizeZ * 0.44);

    // Resize floor caustic pool & ripple base
    floorPool.position.set(centerX, state3d.floorY - 0.002, centerZ);
    floorPool.scale.set(sizeX * 1.65, sizeZ * 1.12, 1);
    for (const r of rippleSpecs) {
      r.mesh.position.set(centerX, state3d.floorY + 0.003, centerZ);
    }

    // 1. Check if GLB itself exposes an explicit charge-port / charging-flap mesh
    let explicitPos = null;
    if (Array.isArray(meshes) && meshes.length) {
      const explicitMesh = meshes.find(m => /(?:charge|charging|ev)_?(?:port|flap|lid|cap|cover|door)/i.test(String(m?.name || m?.userData?.name || '')));
      if (explicitMesh) {
        const eb = new THREE.Box3().setFromObject(explicitMesh);
        if (!eb.isEmpty()) {
          const wp = eb.getCenter(new THREE.Vector3());
          explicitPos = root.worldToLocal(wp);
        }
      }
    }

    // 2. Compute target raycast line from OUTSIDE the car inward toward the OEM fender/grille zone
    const targetY = minY + sizeY * spec.yFrac;
    const targetZ = minZ + sizeZ * spec.zFrac;
    const targetX = minX + sizeX * (spec.xFrac ?? 0.5);

    let rayOriginLocal;
    let rayDirLocal;
    let fallbackNormal;
    let fallbackPos;

    if (spec.side === 'front') {
      rayOriginLocal = new THREE.Vector3(targetX, targetY, minZ - 1.2);
      rayDirLocal = new THREE.Vector3(0, 0, 1);
      fallbackNormal = new THREE.Vector3(0, 0, -1);
      fallbackPos = new THREE.Vector3(targetX, targetY, minZ - 0.016);
    } else if (spec.side === 'right') {
      rayOriginLocal = new THREE.Vector3(maxX + 1.2, targetY, targetZ);
      rayDirLocal = new THREE.Vector3(-1, 0, 0);
      fallbackNormal = new THREE.Vector3(1, 0, 0);
      fallbackPos = new THREE.Vector3(maxX + 0.016, targetY, targetZ);
    } else {
      rayOriginLocal = new THREE.Vector3(minX - 1.2, targetY, targetZ);
      rayDirLocal = new THREE.Vector3(1, 0, 0);
      fallbackNormal = new THREE.Vector3(-1, 0, 0);
      fallbackPos = new THREE.Vector3(minX - 0.016, targetY, targetZ);
    }

    let snappedPos = explicitPos ? explicitPos.clone().addScaledVector(fallbackNormal, 0.016) : fallbackPos;
    let snappedNormal = fallbackNormal.clone();

    if (!explicitPos && Array.isArray(meshes) && meshes.length) {
      root.updateWorldMatrix(true, true);
      const bodyCandidates = meshes.filter(m =>
        m && m.isMesh && m.visible &&
        !/shadow|tire|rim|wheel|caliper|disc|brake|plate|glass/i.test(String(m.name || m.userData?.name || ''))
      );
      const rayTargets = bodyCandidates.length ? bodyCandidates : meshes;

      // Cast ray in world space (handling any root rotation/position), then convert back to root local space
      const worldOrigin = root.localToWorld(rayOriginLocal.clone());
      const worldTarget = root.localToWorld(rayOriginLocal.clone().add(rayDirLocal));
      const worldDir = worldTarget.sub(worldOrigin).normalize();
      raycaster.set(worldOrigin, worldDir);
      const hits = raycaster.intersectObjects(rayTargets, false);
      if (hits.length > 0) {
        const hit = hits[0];
        const localHit = root.worldToLocal(hit.point.clone());
        let localNorm = fallbackNormal.clone();
        if (hit.face && hit.object) {
          const worldNorm = hit.face.normal.clone().transformDirection(hit.object.matrixWorld).normalize();
          const invRootQuat = root.getWorldQuaternion(new THREE.Quaternion()).invert();
          localNorm = worldNorm.applyQuaternion(invRootQuat).normalize();
          // Ensure normal points outward toward the ray origin (not inverted)
          if (localNorm.dot(fallbackNormal) < 0.2) {
            localNorm.lerp(fallbackNormal, 0.65).normalize();
          }
        }
        // Sit strictly 1.8cm proud of the real curved body skin (zero z-fighting, zero floating!)
        snappedPos = localHit.addScaledVector(localNorm, 0.018);
        snappedNormal = localNorm;
      }
    }

    state3d.portPos.copy(snappedPos);
    state3d.portNormal.copy(snappedNormal).normalize();

    // Place external ground charger feed well OUTSIDE the vehicle bounding box along the port's outward normal
    const horizOut = new THREE.Vector3(snappedNormal.x, 0, snappedNormal.z);
    if (horizOut.lengthSq() < 0.05) horizOut.copy(fallbackNormal);
    horizOut.normalize();
    const lateralShift = spec.side === 'front' ? 0 : (spec.zFrac < 0.5 ? -0.35 : 0.35);
    state3d.sourcePos.set(
      snappedPos.x + horizOut.x * 1.15,
      state3d.floorY + 0.03,
      snappedPos.z + horizOut.z * 1.15 + lateralShift
    );

    // Orient holographic port ring flush to the exact curved surface normal
    portGroup.position.copy(state3d.portPos);
    portGroup.quaternion.setFromUnitVectors(zAxis, state3d.portNormal);
    buildRibbons();
  }

  function attachToVehicle({ modelId = '', modelName = '', carBox = null, carMeshes = [] } = {}) {
    state3d.modelId = String(modelId || '');
    state3d.modelName = String(modelName || '');
    state3d.carBox = carBox && !carBox.isEmpty() ? carBox.clone() : null;
    state3d.carMeshes = Array.isArray(carMeshes) ? carMeshes : [];
    snapChargePort(state3d.lastTier);
  }

  function setVehicleLayout(modelId = '', modelName = '') {
    state3d.modelId = String(modelId || '');
    if (modelName) state3d.modelName = String(modelName);
    snapChargePort(state3d.lastTier);
  }

  function applyThemeBlending(isLight) {
    if (state3d.isLight === isLight) return;
    state3d.isLight = isLight;
    const blend = isLight ? THREE.NormalBlending : THREE.AdditiveBlending;
    for (const mat of [portOuterMat, portInnerMat, portOrbMat, streamMat, floorPoolMat, sparkMat, ...cellMats, ...rippleSpecs.map(r => r.mat)]) {
      mat.blending = blend;
      mat.needsUpdate = true;
    }
    for (const m of ribbonMeshes) {
      m.material.blending = blend;
      m.material.needsUpdate = true;
    }
  }

  buildRibbons();
  const tmpPt = new THREE.Vector3();

  function update(dt, { active = false, full = false, tier = 'ac', soc = 80, isLight = false, driving = false } = {}) {
    applyThemeBlending(Boolean(isLight));
    const effectiveTier = tier === 'dc' ? 'dc' : 'ac';
    // Dual-port models (e.g. Velite 6 front DC vs right-front AC) automatically re-snap when tier changes!
    if (effectiveTier !== state3d.lastTier) {
      snapChargePort(effectiveTier);
    }

    const showAny = (active || full) && !driving;
    const targetIntensity = showAny ? 1 : 0;
    state3d.intensity += (targetIntensity - state3d.intensity) * Math.min(1, dt * 4.5);

    if (state3d.intensity < 0.01 && !showAny) {
      group.visible = false;
      return;
    }
    group.visible = true;

    const isDc = effectiveTier === 'dc' && active;
    const speedMul = active ? (isDc ? 1.85 : 1.0) : 0.35;
    state3d.time += dt * speedMul;

    const targetMain = isDc ? colorDcMain : colorAcMain;
    const targetBright = isDc ? colorDcBright : colorAcBright;
    activeMain.lerp(targetMain, Math.min(1, dt * 6));
    activeBright.lerp(targetBright, Math.min(1, dt * 6));

    const k = state3d.intensity;
    const themeGain = isLight ? 0.78 : 1.0;

    // 1. Charge Port Ring & Bezier Energy Streams
    const showStream = active && !driving;
    portGroup.visible = showStream;
    ribbonGroup.visible = showStream;
    streamPoints.visible = showStream;

    if (showStream) {
      const breath = 0.74 + 0.26 * Math.sin(state3d.time * 4.8);
      portOuterRing.rotation.z = state3d.time * 1.1;
      portInnerRing.rotation.z = -state3d.time * 1.8;
      portOuterRing.scale.setScalar(0.94 + 0.10 * Math.sin(state3d.time * 3.2));
      portOuterMat.color.copy(activeBright);
      portOuterMat.opacity = 0.86 * breath * k * themeGain;
      portInnerMat.color.copy(activeMain);
      portInnerMat.opacity = 0.76 * breath * k * themeGain;
      portOrbMat.color.copy(activeBright);
      portOrbMat.opacity = 0.86 * breath * k * themeGain;
      const orbS = 0.28 + 0.10 * breath;
      portOrb.scale.set(orbS, orbS, 1);

      ribbonUniforms.uTime.value = state3d.time;
      ribbonUniforms.uColorMain.value.copy(activeMain);
      ribbonUniforms.uColorBright.value.copy(activeBright);
      for (const m of ribbonMeshes) {
        m.material.uniforms.uOpacity.value = 0.90 * m.material.userData.weight * k * themeGain;
      }

      streamMat.color.copy(activeBright);
      streamMat.opacity = 0.88 * k * themeGain;
      const posAttr = streamGeom.attributes.position;
      for (let i = 0; i < STREAM_COUNT; i++) {
        const meta = streamMeta[i];
        meta.t = (meta.t + dt * meta.speed * speedMul * 0.78) % 1;
        const curve = curves[meta.curveIdx];
        if (curve) {
          curve.getPoint(meta.t, tmpPt);
          const wobble = Math.sin(state3d.time * 6 + i) * meta.jitter;
          posAttr.setXYZ(i, tmpPt.x + wobble, tmpPt.y + wobble * 0.6, tmpPt.z);
        }
      }
      posAttr.needsUpdate = true;
    }

    // 2. Underbody Ultium 8-Module Battery Pack
    const safeSoc = Number.isFinite(Number(soc)) ? Math.max(0, Math.min(100, Number(soc))) : 80;
    const litCells = Math.max(1, Math.round((safeSoc / 100) * cellCount));
    for (let i = 0; i < cellCount; i++) {
      const lit = i < litCells;
      const wave = active ? (0.55 + 0.45 * Math.sin(state3d.time * 3.8 - i * 0.65)) : 0.65;
      cellMats[i].color.copy(activeMain).lerp(activeBright, lit && active ? wave * 0.42 : 0);
      cellMats[i].opacity = (lit ? (0.30 + 0.32 * wave) : 0.05) * k * (isLight ? 0.56 : 0.90);
    }

    // 3. Studio Floor Caustic Pool & Concentric Ripples
    const poolPulse = 0.78 + 0.22 * Math.sin(state3d.time * 2.4);
    floorPoolMat.color.copy(activeMain);
    floorPoolMat.opacity = (active ? 0.42 : 0.20) * poolPulse * k * (isLight ? 0.45 : 1.0);

    const baseRx = state3d.carWidth * 0.72;
    const baseRz = state3d.carLength * 0.54;
    for (const r of rippleSpecs) {
      const phase = (state3d.time * 0.36 + r.offset) % 1;
      const sc = 0.92 + phase * 0.72;
      r.mesh.scale.set(baseRx * sc, baseRz * sc, 1);
      r.mat.color.copy(activeMain).lerp(activeBright, 0.35);
      const fade = Math.sin(phase * Math.PI) * (1 - phase * 0.55);
      r.mat.opacity = fade * (active ? 0.58 : 0.24) * k * (isLight ? 0.58 : 1.0);
    }

    // 4. Rising Ambient Micro-Sparks Strictly Around Vehicle Perimeter
    sparkMat.color.copy(activeBright);
    sparkMat.opacity = (active ? 0.68 : 0.22) * k * themeGain;
    const sAttr = sparkGeom.attributes.position;
    const halfW = state3d.carWidth * 0.5;
    const halfL = state3d.carLength * 0.5;
    for (let i = 0; i < SPARK_COUNT; i++) {
      const sp = sparkMeta[i];
      sp.y += dt * sp.vy * speedMul;
      if (sp.y > 1.15) sp.y = 0.02;
      sAttr.setXYZ(
        i,
        Math.cos(sp.angle) * halfW * (1 + sp.rMul * 0.65),
        state3d.floorY + sp.y,
        Math.sin(sp.angle) * halfL * (1 + sp.rMul * 0.35)
      );
    }
    sAttr.needsUpdate = true;
  }

  return {
    group,
    attachToVehicle,
    setVehicleLayout,
    update,
  };
}
