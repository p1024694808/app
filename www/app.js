import { buildClimateSettings } from './climate-cockpit.mjs';
import vehicleDefaults from './vehicle-defaults.json';
import { selectCatalogModel, preferredModelId } from './vehicle-catalog.mjs';
import { bakeWorldGeometry, inferModelRig, matchesModelMaterial, collectPlateAnchors, mountPlate } from './vehicle-rig.mjs';
import { configureStartupMotion } from './startup-motion.js';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { createOnStarPasswordProof, gcj02ToWgs84, hasNativeOnStarHttp, nativeOnStarClient as rawNativeOnStarClient } from './onstarChinaNative.js';
import { createOnStarRecoveryClient } from './onstar-recovery.js';
import { nativeVehicleWidget, mergeWidgetSnapshot, publishWidgetSnapshot, widgetVehicleAction } from './vehicle-widget.mjs';
import { renderWidgetVehicle } from './vehicle-widget-art.mjs';
import { mobileReleaseOptions } from './mobile-release.mjs';
import { createAppLicense, gateNativeRequests, isLicenseError } from './license.js';
import { createOtaUpdater, markOtaBootSuccess, getActiveVersion } from './ota.js';
import { fetchCloudModelCatalog, fetchOrLoadCloudModelGlb, getCloudModelRevision, hasCachedModelGlb } from './modelStore.js';
import { createVehicleFraming } from './vehicle-framing.js';
import { mountAndroidInterconnect } from './android-interconnect.js';
import { mountDigitalKey } from './digital-key.js';
import { mountBleScenes } from './ble-scenes.js';
import { mountLeaderboard, getOwnerAvatar, saveOwnerAvatar } from './leaderboard.mjs';
import { createChargingRig3D, formatChargingSummary, normalizeBuickAppSnapshot, isElectrifiedVehicleText } from './ev-charging.mjs';
import { fitTripCamera, longitudeNear, mapNavigationLinks, moveMapCamera, normalizeTrack, projectMapPoint, trackColorSegments, vehicleMapPoint } from './vehicle-map.mjs';
import { estimateDays, fuelArchive, phoneRegion, readQuote } from './fuel-local.mjs';
import { dailyFuelEntry, estimateFallbackFuelRange, fuelNumber, fuelTripsFromPage, mergeDailyFuel, summarizeFuelPeriod } from './fuel-report.mjs';
import { escHtml } from './shared-utils.mjs';
import { featureSupported, hasAnyFeature, loadFeatureCache, saveFeatureCache, clearFeatureCache } from './vehicle-features.js';
import { DONATION_QR } from './donation-qr-data.js';

let getLicenseVin = () => '';
let latestNativeProfile = null;
let editingOnStarLogin = false;
let vehicleSwitching = false;
let passwordLoginBusy = false;
let nativeTelemetryRequests = 0;
const appLicense = createAppLicense({
  getVin: () => getLicenseVin(),
});
const onStarRecovery = createOnStarRecoveryClient({ license: appLicense });
const nativeOnStarClient = gateNativeRequests(rawNativeOnStarClient, () => appLicense.verify(false));
const THEME_STORAGE_KEY = 'buick_showroom_theme_v1';
let initialTheme = 'dark';
try {
  if (localStorage.getItem(THEME_STORAGE_KEY) === 'light') initialTheme = 'light';
} catch {}
document.documentElement.dataset.theme = initialTheme;

// ---------- DOM References ----------
const carTitleEl = document.querySelector('#carTitle');
const homeNameModal = document.querySelector('#homeNameModal');
const homeNameForm = document.querySelector('#homeNameForm');
const homeNameInput = document.querySelector('#homeNameInput');
const HOME_NAME_STORAGE_KEY = 'buick_home_vehicle_name_v1';
let defaultHomeName = carTitleEl?.textContent || '君越艾维亚';
let customHomeName = '';
try { customHomeName = localStorage.getItem(HOME_NAME_STORAGE_KEY)?.trim() || ''; } catch {}

const stage = document.querySelector('#stage');
const stageWrap = document.querySelector('#stageWrap');
const hotspotLayer = document.querySelector('#hotspotLayer');
const openGarageBtn = document.querySelector('#openGarageBtn');
const modelSwitchLabel = document.querySelector('#modelSwitchLabel');
const garageModal = document.querySelector('#garageModal');
const garageDialogHeader = garageModal?.querySelector('.garage-dialog-header');
const closeGarageBtn = document.querySelector('#closeGarageBtn');
const garageModelList = document.querySelector('#garageModelList');
const garageSearch = document.querySelector('#garageSearch');
const garagePickerPage = document.querySelector('#garagePickerPage');
const garagePreviewPage = document.querySelector('#garagePreviewPage');
const garageStageSlot = document.querySelector('#garageStageSlot');
const garageColorToggle = document.querySelector('#garageColorToggle');
const garageColorEditor = document.querySelector('#garageColorEditor');
const garageColorHex = document.querySelector('#garageColorHex');
const garageColorChannels = Array.from(garageColorEditor?.querySelectorAll('input[type="range"]') || []);
const garagePlateSub = document.querySelector('#garagePlateSub');
const garageOpenPlateBtn = document.querySelector('#garageOpenPlateBtn');
const plateModal = document.querySelector('#plateModal');
const closePlateBtn = document.querySelector('#closePlateBtn');
const plateLivePreview = document.querySelector('#plateLivePreview');
const plateTextInput = document.querySelector('#plateTextInput');
const plateProvGrid = document.querySelector('#plateProvGrid');
const resetPlateBtn = document.querySelector('#resetPlateBtn');
const savePlateBtn = document.querySelector('#savePlateBtn');
const mePlateText = document.querySelector('#mePlateText');
const meEditPlateBtn = document.querySelector('#meEditPlateBtn');
const cabinTopBtn = document.querySelector('#cabinTopBtn');
const cabinFloatBar = document.querySelector('#cabinFloatBar');
const cabinExitBtn = document.querySelector('#cabinExitBtn');
const cabinSunroofBtn = document.querySelector('#cabinSunroofBtn');
const statusEl = document.querySelector('#status');
const loadingOverlay = document.querySelector('#loadingOverlay');
const modelLoadPlaceholder = document.querySelector('#modelLoadPlaceholder');
const modelLoadStatus = document.querySelector('#modelLoadStatus');
const retryModelLoadBtn = document.querySelector('#retryModelLoadBtn');
const introOverlay = document.querySelector('#introOverlay');
const syncBanner = document.querySelector('#syncBanner');
const syncDot = document.querySelector('#syncDot');
const syncMsg = document.querySelector('#syncMsg');
const syncTime = document.querySelector('#syncTime');
const toastEl = document.querySelector('#toast');
const spinBtn = document.querySelector('#spinBtn');
const sceneBtn = document.querySelector('#sceneBtn');
const sceneDescSub = document.querySelector('#sceneDescSub');
const diyBgLayer = document.querySelector('#diyBgLayer');
const uploadDiyBgBtn = document.querySelector('#uploadDiyBgBtn');
const resetDiyBgBtn = document.querySelector('#resetDiyBgBtn');
const diyBgInput = document.querySelector('#diyBgInput');
const gpsSpeedBtn = document.querySelector('#gpsSpeedBtn');
// [GPS_SPEED_SIM_START]
const gpsSimToggleBtn = document.querySelector('#gpsSimToggleBtn');
const gpsSimPanel = document.querySelector('#gpsSimPanel');
const gpsSimSlider = document.querySelector('#gpsSimSlider');
const gpsSimSpeedText = document.querySelector('#gpsSimSpeedText');
const gpsSimCloseBtn = document.querySelector('#gpsSimCloseBtn');
// [GPS_SPEED_SIM_END]
const speedHud = document.querySelector('#speedHud');
const speedHudVal = document.querySelector('#speedHudVal');
const speedHudMeta = document.querySelector('#speedHudMeta');
const actionLogEl = document.querySelector('#actionLog');
const actionLogCount = document.querySelector('#actionLogCount');
const clearLogBtn = document.querySelector('#clearLogBtn');
const diagDoorSummary = document.querySelector('#diagDoorSummary');

// ---------- Opening Video & Vehicle Arrival ----------
const startupMotion = configureStartupMotion(document.querySelector('#startupOpeningVideo'));
const introAnim = {
  started: false,
  played: false,
  active: false,
  done: false,
  elapsedMs: 0,
  startZ: 8,
  prevZ: 8,
  fov: 26,
};

function showBootShowroom() {
  document.documentElement.classList.remove('boot-dark');
  applyShowroomTheme();
  rimLight.intensity = 0.95;
  fillLight.intensity = 0.24;
  if (state.activeView === 'home') {
    camera.position.copy(cameraViews.home.pos);
    controls.target.copy(cameraViews.home.target);
    controls.update();
  }
  worldEnvGroup.visible = state.sceneMode !== 'studio' && state.activeView !== 'top';
}

// The homepage, health view and garage preview share the same scene.
function finishVehicleArrival() {
  if (!introAnim.active) return;
  introAnim.active = false;
  introAnim.done = true;
  introAnim.played = true;
  root.position.z = 0;
  controls.autoRotate = state.autoRotate && !state.inCabin && state.activeView !== 'top';
  renderer.shadowMap.needsUpdate = true;
  renderedLights = null;
}

function finishBootShowroomReveal() {
  introAnim.active = false;
  introAnim.done = true;
  root.position.z = 0;
  controls.autoRotate = state.autoRotate && !state.inCabin && state.activeView !== 'top';
  renderer.shadowMap.needsUpdate = true;
  showBootShowroom();
  enforceStartupLicenseGate();
}

function startVehicleArrival() {
  introAnim.played = true;
  introAnim.active = true;
  introAnim.done = false;
  introAnim.elapsedMs = 0;
  introAnim.prevZ = introAnim.startZ;
  controls.autoRotate = false;
  root.position.z = 0;
  showBootShowroom();
  introAnim.fov = vehicleFraming.fitFov(camera, preferredCameraFov, framingDistance - controls.getDistance());
  root.position.z = introAnim.startZ;
}

async function startIntroReveal() {
  await startupMotion.opening;
  if (introAnim.started) return;
  introAnim.started = true;
  finishBootShowroomReveal();
  if (introOverlay) {
    introOverlay.classList.add('reveal');
    setTimeout(() => { introOverlay.hidden = true; }, 350);
  }
}

// Release the startup overlay even when the cached model cannot finish loading.
setTimeout(() => { void startIntroReveal(); }, 9500);

// ---------- App & Vehicle State ----------
let confirmedControlHighlights = {};
const state = {
  ready: false,
  theme: initialTheme,
  sceneMode: 'studio', // 'studio' | 'city' | 'snow' | 'desert'
  soundEnabled: true,
  autoRotate: true,
  locked: true,
  engineOn: false,
  lightsOn: false,
  windowsOpen: false,
  sunroofOpen: false,
  trunkOpen: false,
  hoodOpen: false,
  mirrorsFolded: true,
  hornActive: false,
  hornStartedAt: 0,
  signalPulseUntil: 0,
  signalPulsePeriod: 360,
  doors: { lf: false, rf: false, lr: false, rr: false },
  doorWindows: { lf: false, rf: false, lr: false, rr: false },
  // 3D Interactive Hotspots, Tap-for-TPMS & Interior Cabin View
  pinMode: 'off', // 'off' | 'doors' | 'windows'
  dragRevealUntil: 0,
  winAnimFadeUntil: 0,
  showTpms: false,
  inCabin: false,
  activeView: 'home',
  lastTires: { lf: null, rf: null, lr: null, rr: null },
  lastTireStatus: { lf: '', rf: '', lr: '', rr: '' },
  // Driving & Wind-Tunnel Aerodynamics state
  driveMode: 'off', // 'off' | 'gps_sim' | 'gps' | 'telemetry'
  chargingDemo: 'off', // 'off' | 'ac' | 'dc'
  simSpeedKmh: 0,
  targetSpeedKmh: 0,
  currentSpeedKmh: 0,
  gpsWatching: false,
  gpsAccuracyM: null,
  lastOdometer: null,
  telemetryDriving: false,
  telemetryDriveUntil: 0,
};

// ---------- Real Vehicle Status (home/control UI source of truth; 3D demo state stays separate) ----------
const realVehicleStatus = {
  locked: null,
  windowsOpen: null,
  trunkOpen: null,
  engineOn: null,
  sunroofOpen: null,
  hornActive: null,
  doors: { lf: null, rf: null, lr: null, rr: null },
  doorWindows: { lf: null, rf: null, lr: null, rr: null },
  updatedAt: 0,
  source: '',
};

function resetRealVehicleStatus() {
  realVehicleStatus.locked = null;
  realVehicleStatus.windowsOpen = null;
  realVehicleStatus.trunkOpen = null;
  realVehicleStatus.engineOn = null;
  realVehicleStatus.sunroofOpen = null;
  realVehicleStatus.hornActive = null;
  realVehicleStatus.doors = { lf: null, rf: null, lr: null, rr: null };
  realVehicleStatus.doorWindows = { lf: null, rf: null, lr: null, rr: null };
  realVehicleStatus.updatedAt = 0;
  realVehicleStatus.source = '';
  confirmedControlHighlights = {};
}

function realDoorOpenState() {
  const states = Object.values(realVehicleStatus.doors);
  if (states.some(value => value === true)) return true;
  if (states.length && states.every(value => value === false)) return false;
  return null;
}

function realWindowOpenState() {
  if (typeof realVehicleStatus.windowsOpen === 'boolean') return realVehicleStatus.windowsOpen;
  const states = Object.values(realVehicleStatus.doorWindows);
  if (states.some(value => value === true)) return true;
  if (states.length && states.every(value => value === false)) return false;
  return null;
}

function syncRealControlHighlights() {
  confirmedControlHighlights = {
    unlocked: realVehicleStatus.locked === false,
    windows: realWindowOpenState() === true,
    trunk: realVehicleStatus.trunkOpen === true,
    engine: realVehicleStatus.engineOn === true,
    sunroof: realVehicleStatus.sunroofOpen === true,
    horn: realVehicleStatus.hornActive === true,
  };
}

function applyRealVehicleStatus(data, source = 'telemetry') {
  if (!data || typeof data !== 'object') return;
  let changed = false;
  const setBoolean = (key, value) => {
    if (typeof value !== 'boolean') return;
    if (realVehicleStatus[key] !== value) changed = true;
    realVehicleStatus[key] = value;
  };

  setBoolean('locked', data.locked);
  setBoolean('trunkOpen', data.trunkOpen);
  setBoolean('engineOn', data.engineOn);
  setBoolean('sunroofOpen', data.sunroofOpen);
  setBoolean('hornActive', data.hornActive);

  if (data.doors && typeof data.doors === 'object') {
    for (const key of ['lf', 'rf', 'lr', 'rr']) {
      if (typeof data.doors[key] !== 'boolean') continue;
      if (realVehicleStatus.doors[key] !== data.doors[key]) changed = true;
      realVehicleStatus.doors[key] = data.doors[key];
    }
  }

  let appliedWindowMap = false;
  if (data.windows && typeof data.windows === 'object') {
    for (const key of ['lf', 'rf', 'lr', 'rr']) {
      if (typeof data.windows[key] !== 'boolean') continue;
      appliedWindowMap = true;
      if (realVehicleStatus.doorWindows[key] !== data.windows[key]) changed = true;
      realVehicleStatus.doorWindows[key] = data.windows[key];
    }
  }
  if (appliedWindowMap) {
    const nextOpen = Object.values(realVehicleStatus.doorWindows).some(value => value === true);
    if (realVehicleStatus.windowsOpen !== nextOpen) changed = true;
    realVehicleStatus.windowsOpen = nextOpen;
  } else if (typeof data.windowsOpen === 'boolean') {
    if (realVehicleStatus.windowsOpen !== data.windowsOpen) changed = true;
    realVehicleStatus.windowsOpen = data.windowsOpen;
  }

  if (changed) {
    realVehicleStatus.updatedAt = Date.now();
    realVehicleStatus.source = source;
    syncRealControlHighlights();
  }
}

// ---------- Audio Feedback (Optional Dual-Tone Horn) ----------
let audioCtx = null;
function playCarHorn(beeps = 2) {
  if (!state.soundEnabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioCtx) audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const now = audioCtx.currentTime;
    for (let i = 0; i < beeps; i++) {
      const t0 = now + i * 0.38;
      const gain = audioCtx.createGain();
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.045, t0 + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.24);
      gain.connect(audioCtx.destination);
      [415, 515].forEach(freq => {
        const osc = audioCtx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(freq, t0);
        const filter = audioCtx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(1100, t0);
        osc.connect(filter);
        filter.connect(gain);
        osc.start(t0);
        osc.stop(t0 + 0.26);
      });
    }
  } catch (e) {
    // Ignore autoplay restriction silently
  }
}

let toastTimer = null;
function showToast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

// ---------- Persistent Command History Log (Stored in localStorage) ----------
const ACTION_LOG_STORAGE_KEY = 'buick_onstar_action_log_v1';
let actionLogs = [];
try {
  const savedLogs = JSON.parse(localStorage.getItem(ACTION_LOG_STORAGE_KEY) || '[]');
  if (Array.isArray(savedLogs)) actionLogs = savedLogs.slice(0, 50);
} catch (e) {}

function renderActionLogs() {
  if (!actionLogEl) return;
  if (actionLogCount) actionLogCount.textContent = `(${actionLogs.length})`;
  if (actionLogs.length === 0) {
    actionLogEl.innerHTML = '<div class="log-item"><div class="log-main"><span class="log-tag info">系统</span><span>暂无车控指令记录</span></div><span class="log-time">--</span></div>';
    return;
  }
  const tagMap = { ok: ['成功', 'ok'], err: ['失败', 'err'], info: ['记录', 'info'] };
  actionLogEl.innerHTML = actionLogs
    .map(item => {
      const [label, cls] = tagMap[item.level] || tagMap.info;
      const safeText = String(item.text || '').replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
      return `<div class="log-item"><div class="log-main"><span class="log-tag ${cls}">${label}</span><span>${safeText}</span></div><span class="log-time">${item.time || ''}</span></div>`;
    })
    .join('');
}
renderActionLogs();

function addActionLog(text, level = 'info') {
  const now = new Date();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const timeStr = `${mm}-${dd} ${hh}:${mi}:${ss}`;
  actionLogs.unshift({ text, level, time: timeStr });
  if (actionLogs.length > 50) actionLogs.length = 50;
  try {
    localStorage.setItem(ACTION_LOG_STORAGE_KEY, JSON.stringify(actionLogs));
  } catch (e) {}
  renderActionLogs();
  if (syncTime) syncTime.textContent = `${hh}:${mi}:${ss}`;
}

clearLogBtn?.addEventListener('click', () => {
  actionLogs = [];
  try {
    localStorage.setItem(ACTION_LOG_STORAGE_KEY, '[]');
  } catch (e) {}
  renderActionLogs();
  showToast('已清空车控指令记录');
});

// ---------- Three.js Scene & Renderer (Seamless Alpha + Telephoto + 2.5x Supersampling) ----------
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(26, 1, 0.05, 120);
let preferredCameraFov = camera.fov;
const cameraViews = {
  home: { pos: new THREE.Vector3(-5.35, 1.78, -6.15), target: new THREE.Vector3(0, 0.56, 0.06) },
  front: { pos: new THREE.Vector3(-4.45, 1.54, -6.45), target: new THREE.Vector3(0, 0.55, -0.22) },
  side: { pos: new THREE.Vector3(-7.65, 1.62, -0.05), target: new THREE.Vector3(0, 0.58, 0.18) },
  rear: { pos: new THREE.Vector3(4.85, 1.92, 6.25), target: new THREE.Vector3(0, 0.62, 0.42) },
  // Pure straight-vertical overhead view (camera +Z behind target so car nose -Z points STRAIGHT UP!)
  top: { pos: new THREE.Vector3(0.0, 8.4, 0.44), target: new THREE.Vector3(0, 0.50, 0.08), fov: 35 },
  // Immersive 360° Interior Cabin View
  cabin: { pos: new THREE.Vector3(0.0, 1.07, 0.56), target: new THREE.Vector3(-0.08, 0.87, -0.55), fov: 64 },
};
camera.position.copy(cameraViews.home.pos);
let framingDistance = cameraViews.home.pos.distanceTo(cameraViews.home.target);

const RENDER_QUALITY_KEY = 'buick_render_quality_v1';
const RENDER_QUALITY_PRESETS = {
  standard: { label: '标准画质', desc: '均衡省电 · 2x 渲染', maxDpr: 2.0, plateScale: 1.5, atlasMinWidth: 2048, maxAnisotropy: 8 },
  ultra: { label: '超清画质', desc: '原生锐化 · 高清车牌', maxDpr: 3.0, plateScale: 2.0, atlasMinWidth: 4096, maxAnisotropy: 16 },
};
let renderQualityMode = 'ultra';
try {
  const savedQuality = localStorage.getItem(RENDER_QUALITY_KEY);
  if (savedQuality && RENDER_QUALITY_PRESETS[savedQuality]) renderQualityMode = savedQuality;
} catch {}
function getRenderQualityPreset() {
  return RENDER_QUALITY_PRESETS[renderQualityMode] || RENDER_QUALITY_PRESETS.ultra;
}
const CLARITY_TEX_SLOTS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'clearcoatNormalMap', 'aoMap'];
function enhanceMaterialClarity(material, preset = getRenderQualityPreset()) {
  if (!material) return material;
  const maxAniso = Math.min(renderer.capabilities.getMaxAnisotropy() || 4, preset.maxAnisotropy);
  const mats = Array.isArray(material) ? material : [material];
  for (const m of mats) {
    if (!m) continue;
    for (const slot of CLARITY_TEX_SLOTS) {
      const tex = m[slot];
      if (!tex || !tex.isTexture) continue;
      tex.anisotropy = maxAniso;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.needsUpdate = true;
    }
  }
  return material;
}
function applyRenderQuality(mode, save = true) {
  const next = RENDER_QUALITY_PRESETS[mode] ? mode : 'ultra';
  renderQualityMode = next;
  if (save) {
    try { localStorage.setItem(RENDER_QUALITY_KEY, next); } catch {}
  }
  const preset = getRenderQualityPreset();
  resize();
  for (const mesh of mountedCarMeshes) {
    enhanceMaterialClarity(mesh.material, preset);
  }
  if (plateMaterials.length && currentPlateCfg) {
    applyCustomPlate(currentPlateCfg, false);
  }
  const labelEl = document.querySelector('#meQualityLabel');
  if (labelEl) labelEl.textContent = preset.label;
  renderer.shadowMap.needsUpdate = true;
}
window.BuickRenderQuality = {
  get: () => renderQualityMode,
  presets: RENDER_QUALITY_PRESETS,
  set: mode => applyRenderQuality(mode, true),
};

const renderer = new THREE.WebGLRenderer({
  antialias: true,
  alpha: true,
  powerPreference: 'high-performance',
});
renderer.setClearColor(0x000000, 0);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
// On-demand shadow updates save a full 1.1M-line shadow pass every frame on iPhone!
renderer.shadowMap.autoUpdate = false;
renderer.shadowMap.needsUpdate = true;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.96;
renderer.outputColorSpace = THREE.SRGBColorSpace;
stage.append(renderer.domElement);

// ---------- High-Contrast Automotive Photography Studio Softbox HDRI ----------
function createSoftboxTexture(coreHex, edgeHex) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');
  const grad = ctx.createRadialGradient(128, 128, 12, 128, 128, 128);
  grad.addColorStop(0, coreHex);
  grad.addColorStop(0.55, edgeHex);
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const softboxTexCool = createSoftboxTexture('#ffffff', 'rgba(205, 228, 255, 0.65)');
const softboxTexWarm = createSoftboxTexture('#fff8ef', 'rgba(255, 232, 206, 0.55)');

function buildAutomotiveStudioEnv(theme) {
  const envScene = new THREE.Scene();
  const isLight = theme === 'light';
  // Keep studio surround dark (negative fill flags) even in light theme so black lacquer stays ink-black & crisp!
  envScene.background = new THREE.Color(isLight ? 0x161c28 : 0x030407);

  const addRibbon = (w, h, color, intensity, pos, rot, tex) => {
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color).multiplyScalar(intensity),
      map: tex || null,
      transparent: Boolean(tex),
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
    mesh.position.set(...pos);
    mesh.rotation.set(...rot);
    envScene.add(mesh);
  };

  // Razor-sharp elongated overhead twin softbox blades (defines the hood, roof & shoulder line!)
  addRibbon(15, 1.05, 0xffffff, isLight ? 5.2 : 5.6, [0, 5.8, -1.5], [Math.PI / 2, 0, 0], softboxTexCool);
  addRibbon(15, 0.95, 0xe8f3ff, isLight ? 4.2 : 4.4, [0, 5.7, 2.1], [Math.PI / 2, 0, 0], softboxTexCool);

  // Narrow crisp horizon shoulder reflections on both flanks (sculpts body creases!)
  addRibbon(13, 0.72, 0xd8ecff, isLight ? 3.6 : 4.0, [-6.6, 2.15, 0], [0, Math.PI / 2, 0], softboxTexCool);
  addRibbon(13, 0.72, 0xfff0dc, isLight ? 3.1 : 3.2, [6.6, 2.05, 0], [0, -Math.PI / 2, 0], softboxTexWarm);

  // Subtle low rim accent for chrome grille, emblem & machined wheel spokes
  addRibbon(7.2, 0.85, 0xf2f7ff, isLight ? 3.0 : 3.2, [0, 1.75, -7.8], [0, 0, 0], softboxTexCool);
  addRibbon(7.2, 0.85, 0xdceaff, isLight ? 2.6 : 2.8, [0, 1.95, 7.8], [0, Math.PI, 0], softboxTexCool);

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const envTex = pmrem.fromScene(envScene, 0.018).texture;
  pmrem.dispose();
  return envTex;
}

const envTextures = {
  dark: buildAutomotiveStudioEnv('dark'),
  light: buildAutomotiveStudioEnv('light'),
};
scene.environment = envTextures[state.theme];
scene.environmentIntensity = 1.0;

// Sculpted Studio Lighting (controlled low diffuse so dark paint never washes out!)
const hemiLight = new THREE.HemisphereLight(0xdceaff, 0x0c1018, 0.28);
scene.add(hemiLight);

const keyLight = new THREE.DirectionalLight(0xfff8f0, 1.35);
keyLight.position.set(-4.5, 8.2, -5.2);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(1024, 1024);
keyLight.shadow.camera.near = 1;
keyLight.shadow.camera.far = 22;
keyLight.shadow.camera.left = -3.4;
keyLight.shadow.camera.right = 3.4;
keyLight.shadow.camera.top = 3.4;
keyLight.shadow.camera.bottom = -3.4;
keyLight.shadow.bias = -0.0005;
keyLight.shadow.normalBias = 0.025;
scene.add(keyLight);

const rimLight = new THREE.DirectionalLight(0xaad0ff, 0.95);
rimLight.position.set(4.8, 3.8, 5.6);
scene.add(rimLight);

const fillLight = new THREE.DirectionalLight(0xd0e3ff, 0.24);
fillLight.position.set(5.0, 2.0, -3.5);
scene.add(fillLight);

// Cabin Interior Ambient Glow (lights up on remote start / door open)
const cabinLight = new THREE.PointLight(0x7cc4ff, 0, 2.5, 2);
cabinLight.position.set(0, 0.92, 0.05);
scene.add(cabinLight);

// OrbitControls (desktop mouse + damping/autoRotate) + Dedicated Native iOS Touch Controls
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.copy(cameraViews.home.target);
controls.enableDamping = true;
controls.dampingFactor = 0.065;
controls.enablePan = false;
controls.enableRotate = true;
controls.enableZoom = true;
controls.touches = {
  ONE: THREE.TOUCH.ROTATE,
  TWO: THREE.TOUCH.DOLLY_PAN,
};
controls.minDistance = 4.2;
controls.maxDistance = 9.4;
controls.minPolarAngle = 0.22;
controls.maxPolarAngle = Math.PI * 0.482;
controls.autoRotateSpeed = 0.68;

function getResponsiveExteriorFov() {
  return THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(13.2)) * Math.max(1, 1.28 / Math.max(camera.aspect, 0.5))));
}

let cameraTween = null;
function flyCameraTo(viewName, duration = 740) {
  const preset = cameraViews[viewName];
  if (!preset) return;
  finishVehicleArrival();
  framingDistance = preset.pos.distanceTo(preset.target);
  state.activeView = viewName;
  state.inCabin = viewName === 'cabin';
  document.documentElement.setAttribute('data-view', viewName);
  const targetFov = preset.fov || getResponsiveExteriorFov();
  cameraTween = {
    startPos: camera.position.clone(),
    endPos: preset.pos.clone(),
    startTarget: controls.target.clone(),
    endTarget: preset.target.clone(),
    startFov: camera.fov,
    endFov: targetFov,
    startTime: performance.now(),
    duration,
  };
  if (state.inCabin) {
    controls.autoRotate = false;
    controls.minDistance = 0.05;
    controls.maxDistance = 1.15;
    controls.minPolarAngle = 0.18;
    controls.maxPolarAngle = Math.PI * 0.72;
  } else {
    controls.minDistance = 4.2;
    controls.maxDistance = viewName === 'top' ? 11.2 : 9.4;
    controls.minPolarAngle = viewName === 'top' ? 0.03 : 0.22;
    controls.maxPolarAngle = Math.PI * 0.482;
    if (viewName === 'top') {
      controls.autoRotate = false;
    } else if (state.ready && state.autoRotate) {
      controls.autoRotate = true;
    }
  }
  syncUIState();
}
controls.addEventListener('start', () => {
  cameraTween = null;
  if (!state.inCabin && !state.showTpms && introAnim.done) {
    state.dragRevealUntil = performance.now() + 5000;
  }
});

// Dedicated iOS/Mobile Touch Controller:
// - Prevents iOS WKWebView stale PointerEvent bug (which causes 1-finger drag to zoom & freezes autoRotate)
// - Strictly 1-finger drag = rotate car, 2-finger pinch = zoom in/out
const touchSpherical = new THREE.Spherical();
const touchOffset = new THREE.Vector3();
let touchMode = 'none'; // 'none' | 'rotate' | 'zoom'
let lastTouchX = 0;
let lastTouchY = 0;
let lastPinchDist = 0;
let touchVelTheta = 0;
let touchVelPhi = 0;

function applyCameraSphericalDelta(dTheta, dPhi, radiusScale = 1) {
  touchOffset.copy(camera.position).sub(controls.target);
  touchSpherical.setFromVector3(touchOffset);
  touchSpherical.theta += dTheta;
  touchSpherical.phi = THREE.MathUtils.clamp(
    touchSpherical.phi + dPhi,
    controls.minPolarAngle,
    controls.maxPolarAngle
  );
  if (radiusScale !== 1) {
    touchSpherical.radius = THREE.MathUtils.clamp(
      touchSpherical.radius * radiusScale,
      controls.minDistance,
      controls.maxDistance
    );
  }
  touchSpherical.makeSafe();
  touchOffset.setFromSpherical(touchSpherical);
  camera.position.copy(controls.target).add(touchOffset);
  camera.lookAt(controls.target);
}

// Intercept touch PointerEvents on capture phase so OrbitControls never accumulates zombie touch pointers on iOS
for (const evtName of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
  renderer.domElement.addEventListener(
    evtName,
    e => {
      if (e.pointerType === 'touch') {
        e.stopImmediatePropagation();
      }
    },
    true
  );
}

let touchStartInfo = null;
renderer.domElement.addEventListener(
  'touchstart',
  e => {
    e.preventDefault();
    cameraTween = null;
    controls.autoRotate = false;
    touchVelTheta = 0;
    touchVelPhi = 0;
    if (e.touches.length === 1) {
      touchMode = 'rotate';
      lastTouchX = e.touches[0].clientX;
      lastTouchY = e.touches[0].clientY;
      touchStartInfo = { x: lastTouchX, y: lastTouchY, t: performance.now(), moved: false };
      lastPinchDist = 0;
    } else if (e.touches.length >= 2) {
      touchMode = 'zoom';
      touchStartInfo = null;
      const dx = e.touches[1].clientX - e.touches[0].clientX;
      const dy = e.touches[1].clientY - e.touches[0].clientY;
      lastPinchDist = Math.hypot(dx, dy);
    }
  },
  { passive: false }
);

renderer.domElement.addEventListener(
  'touchmove',
  e => {
    e.preventDefault();
    if (e.touches.length === 1) {
      const t = e.touches[0];
      if (touchMode !== 'rotate') {
        touchMode = 'rotate';
        lastTouchX = t.clientX;
        lastTouchY = t.clientY;
        return;
      }
      const dx = t.clientX - lastTouchX;
      const dy = t.clientY - lastTouchY;
      lastTouchX = t.clientX;
      lastTouchY = t.clientY;
      if (touchStartInfo && Math.hypot(t.clientX - touchStartInfo.x, t.clientY - touchStartInfo.y) > 8) {
        touchStartInfo.moved = true;
        if (!state.inCabin && !state.showTpms && introAnim.done) {
          state.dragRevealUntil = performance.now() + 5000;
        }
      }
      const w = Math.max(stage.clientWidth, 320);
      const h = Math.max(stage.clientHeight, 320);
      const dTheta = -(dx / w) * Math.PI * 1.55;
      const dPhi = -(dy / h) * Math.PI * 1.05;
      applyCameraSphericalDelta(dTheta, dPhi, 1);
      touchVelTheta = dTheta * 0.65;
      touchVelPhi = dPhi * 0.65;
    } else if (e.touches.length >= 2) {
      const dx = e.touches[1].clientX - e.touches[0].clientX;
      const dy = e.touches[1].clientY - e.touches[0].clientY;
      const dist = Math.hypot(dx, dy);
      if (touchMode !== 'zoom' || !lastPinchDist) {
        touchMode = 'zoom';
        lastPinchDist = dist;
        return;
      }
      const scale = lastPinchDist / Math.max(dist, 1);
      lastPinchDist = dist;
      applyCameraSphericalDelta(0, 0, scale);
    }
  },
  { passive: false }
);

function handleTouchEndOrCancel(e) {
  if (e.touches.length === 0) {
    if (touchStartInfo && !touchStartInfo.moved && performance.now() - touchStartInfo.t <= 360) {
      handleStageBodyTap(touchStartInfo.x, touchStartInfo.y);
    }
    touchStartInfo = null;
    touchMode = 'none';
    lastPinchDist = 0;
    if (state.ready && state.autoRotate && !state.inCabin && state.activeView !== 'top') {
      controls.autoRotate = true;
    }
  } else if (e.touches.length === 1) {
    touchMode = 'rotate';
    lastTouchX = e.touches[0].clientX;
    lastTouchY = e.touches[0].clientY;
    lastPinchDist = 0;
  }
}
renderer.domElement.addEventListener('touchend', handleTouchEndOrCancel, { passive: true });
renderer.domElement.addEventListener('touchcancel', handleTouchEndOrCancel, { passive: true });

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    touchMode = 'none';
    touchVelTheta = 0;
    touchVelPhi = 0;
    if (state.ready) {
      controls.autoRotate = state.autoRotate;
    }
  }
});

// Root Vehicle Group (starts back at z=+4.8 for drive-in intro animation)
const root = new THREE.Group();
const vehicleFraming = createVehicleFraming(root);
const baseRootY = 0.665;
root.position.set(0, baseRootY, introAnim.startZ);
scene.add(root);

// ---------- Seamless Radial Reflection Floor (Zero Hard Edge, GPU-Optimized) ----------
const reflectionSize = 384;
const reflectionOpacityUniform = { value: 0.2 };
const reflectionShader = {
  uniforms: THREE.UniformsUtils.merge([
    Reflector.ReflectorShader.uniforms,
    { uOpacity: reflectionOpacityUniform },
  ]),
  vertexShader: `
    varying vec2 vGroundPos;
    ${Reflector.ReflectorShader.vertexShader.replace(
      /void main\s*\(\s*\)\s*\{/,
      '$&\n vGroundPos = position.xy;'
    )}
  `,
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform float uOpacity;
    varying vec4 vUv;
    varying vec2 vGroundPos;
    void main() {
      vec2 uv = vUv.xy / vUv.w;
      vec2 blur = vec2(2.6 / ${reflectionSize}.0, 3.8 / ${reflectionSize}.0);
      vec3 col = texture2D(tDiffuse, uv).rgb * 0.36;
      col += texture2D(tDiffuse, uv + vec2(blur.x, 0.0)).rgb * 0.16;
      col += texture2D(tDiffuse, uv - vec2(blur.x, 0.0)).rgb * 0.16;
      col += texture2D(tDiffuse, uv + vec2(0.0, blur.y)).rgb * 0.16;
      col += texture2D(tDiffuse, uv - vec2(0.0, blur.y)).rgb * 0.16;
      float dist = length(vGroundPos * vec2(1.15, 0.72));
      float fade = 1.0 - smoothstep(1.6, 4.4, dist);
      float lum = dot(col, vec3(0.299, 0.587, 0.114));
      float alpha = fade * uOpacity * smoothstep(0.02, 0.22, lum);
      gl_FragColor = vec4(col, alpha);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }
  `,
};
const floorReflector = new Reflector(new THREE.CircleGeometry(6.5, 64), {
  textureWidth: reflectionSize,
  textureHeight: reflectionSize,
  shader: reflectionShader,
});
floorReflector.rotation.x = -Math.PI / 2;
floorReflector.position.y = -0.008;
floorReflector.material.transparent = true;
floorReflector.material.depthWrite = false;
floorReflector.renderOrder = 1;
scene.add(floorReflector);

// ---------- Multi-Layer Physically Grounded Contact Shadow ----------
function createGroundedShadowTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d');

  // 1. Soft studio ambient penumbra
  const outer = ctx.createRadialGradient(256, 256, 30, 256, 256, 245);
  outer.addColorStop(0, 'rgba(4, 7, 14, 0.72)');
  outer.addColorStop(0.55, 'rgba(6, 10, 18, 0.34)');
  outer.addColorStop(0.82, 'rgba(6, 10, 18, 0.08)');
  outer.addColorStop(1, 'rgba(6, 10, 18, 0)');
  ctx.fillStyle = outer;
  ctx.fillRect(0, 0, 512, 512);

  // 2. Crisp under-chassis core shadow
  ctx.save();
  ctx.translate(256, 258);
  ctx.scale(0.62, 1.0);
  const core = ctx.createRadialGradient(0, 0, 20, 0, 0, 210);
  core.addColorStop(0, 'rgba(0, 0, 0, 0.88)');
  core.addColorStop(0.7, 'rgba(0, 0, 0, 0.62)');
  core.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = core;
  ctx.beginPath();
  ctx.arc(0, 0, 210, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 3. Four tight tire contact patches aligned to wheel footprints
  // Plane width 3.2 (x: -1.6..1.6), height 6.0 (z: -3.0..3.0)
  // Wheels at x = ±0.78, z = -1.32 (front) and +1.46 (rear)
  const wheelCoords = [
    [-0.78, -1.32],
    [0.78, -1.32],
    [-0.78, 1.46],
    [0.78, 1.46],
  ];
  for (const [wx, wz] of wheelCoords) {
    const px = ((wx + 1.6) / 3.2) * 512;
    const py = ((wz + 3.0) / 6.0) * 512;
    ctx.save();
    ctx.translate(px, py);
    ctx.scale(0.55, 1.15);
    const wg = ctx.createRadialGradient(0, 0, 4, 0, 0, 42);
    wg.addColorStop(0, 'rgba(0, 0, 0, 0.96)');
    wg.addColorStop(0.55, 'rgba(0, 0, 0, 0.58)');
    wg.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = wg;
    ctx.beginPath();
    ctx.arc(0, 0, 42, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.anisotropy = 4;
  return tex;
}

const shadowMat = new THREE.MeshBasicMaterial({
  map: createGroundedShadowTexture(),
  transparent: true,
  opacity: 0.95,
  depthWrite: false,
});
const contactShadow = new THREE.Mesh(new THREE.PlaneGeometry(3.2, 6.0), shadowMat);
contactShadow.rotation.x = -Math.PI / 2;
// Attached to root so the tire shadow stays 100% glued directly under the moving car during drive-in!
contactShadow.position.set(0, -baseRootY - 0.002, 0);
contactShadow.renderOrder = 2;
root.add(contactShadow);

// ---------- 3D Sound Wave Ripples (闪灯鸣笛) ----------
const hornRippleGroup = new THREE.Group();
hornRippleGroup.position.y = 0.008;
scene.add(hornRippleGroup);
const hornRings = [];
for (let i = 0; i < 3; i++) {
  const mat = new THREE.MeshBasicMaterial({
    color: 0x4da3ff,
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const ring = new THREE.Mesh(new THREE.RingGeometry(1.15, 1.24, 64), mat);
  ring.rotation.x = -Math.PI / 2;
  ring.visible = false;
  hornRippleGroup.add(ring);
  hornRings.push({ mesh: ring, mat, phaseOffset: i / 3 });
}

// ---------- Soft Feathered Dual Headlight Ground Beams (56px Pure-Zero Margin on All 4 Sides — Zero Clip Ever!) ----------
const headlightGlowCanvas = document.createElement('canvas');
headlightGlowCanvas.width = headlightGlowCanvas.height = 256;
const hctx = headlightGlowCanvas.getContext('2d');
hctx.clearRect(0, 0, 256, 256);
for (const bx of [94, 162]) {
  hctx.save();
  hctx.translate(bx, 128);
  hctx.scale(0.75, 1.12);
  const g = hctx.createRadialGradient(0, 0, 2, 0, 0, 62);
  g.addColorStop(0, 'rgba(225, 240, 255, 0.44)');
  g.addColorStop(0.40, 'rgba(170, 208, 255, 0.16)');
  g.addColorStop(0.78, 'rgba(120, 170, 240, 0.03)');
  g.addColorStop(1, 'rgba(120, 170, 240, 0)');
  hctx.fillStyle = g;
  hctx.beginPath();
  hctx.arc(0, 0, 62, 0, Math.PI * 2);
  hctx.fill();
  hctx.restore();
}
const headlightPoolMat = new THREE.MeshBasicMaterial({
  map: new THREE.CanvasTexture(headlightGlowCanvas),
  transparent: true,
  opacity: 0,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
});
const headlightPool = new THREE.Mesh(new THREE.PlaneGeometry(2.1, 1.65), headlightPoolMat);
headlightPool.rotation.x = -Math.PI / 2;
// Compactly tucked right under the front bumper so 100% stays well inside the canvas with zero edge clipping!
headlightPool.position.set(0, -baseRootY + 0.004, -2.52);
headlightPool.renderOrder = 3;
root.add(headlightPool);

// ---------- 3D Natural Air Wind-Tunnel Streamlines & Misty Air Ground Streaks ----------
const chargingRig = createChargingRig3D(THREE, root, baseRootY);
const aeroGroup = new THREE.Group();
aeroGroup.visible = false;
root.add(aeroGroup);

const aeroUniforms = {
  uTime: { value: 0 },
  uIntensity: { value: 0 },
  uColorCore: { value: new THREE.Color(0xffffff) },
  uColorGlow: { value: new THREE.Color(0xcbd5e1) },
};

function createAeroStreamMaterial(phaseOffset, freq = 2.4, opacityScale = 1.0) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: aeroUniforms.uTime,
      uIntensity: aeroUniforms.uIntensity,
      uColorCore: aeroUniforms.uColorCore,
      uColorGlow: aeroUniforms.uColorGlow,
      uPhase: { value: phaseOffset },
      uFreq: { value: freq },
      uOpacityScale: { value: opacityScale },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform float uIntensity;
      uniform vec3 uColorCore;
      uniform vec3 uColorGlow;
      uniform float uPhase;
      uniform float uFreq;
      uniform float uOpacityScale;
      varying vec2 vUv;
      void main() {
        // Soft natural wind-tunnel smoke envelope: fade in at front nose, diffuse softly into rear wake
        float env = smoothstep(0.0, 0.16, vUv.x) * (1.0 - smoothstep(0.72, 1.0, vUv.x));
        // Primary smooth laminar air packet + subtle secondary wispy air shimmer
        float flow1 = fract(vUv.x * uFreq - uTime + uPhase);
        float flow2 = fract(vUv.x * (uFreq * 1.7) - uTime * 1.35 + uPhase * 2.1);
        float wisp1 = smoothstep(0.12, 0.62, flow1) * (1.0 - smoothstep(0.76, 1.0, flow1));
        float wisp2 = smoothstep(0.25, 0.68, flow2) * (1.0 - smoothstep(0.82, 1.0, flow2));
        float mist = wisp1 * 0.72 + wisp2 * 0.28;
        float core = pow(wisp1, 2.0);
        // Natural translucent air mist (white-silver smoke, never neon blue)
        float baseAir = 0.09;
        vec3 col = mix(uColorGlow, uColorCore, core * 0.78);
        float alpha = env * (baseAir + mist * 0.56) * uIntensity * uOpacityScale;
        gl_FragColor = vec4(col, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
    side: THREE.DoubleSide,
  });
}

// Sculpted aerodynamic streamline paths hugging the exact Buick LaCrosse silhouette (measured from 1.obj)
const aeroPathDefs = [
  // 5 overhead streamlines (center + twin inner + twin outer hood/windshield/roof/fastback)
  {
    radius: 0.011, phase: 0.0, freq: 2.3, opacity: 0.95,
    pts: [
      [0.0, -0.02, -3.55], [0.0, 0.06, -2.65], [0.0, 0.21, -2.18], [0.0, 0.29, -1.55],
      [0.0, 0.36, -1.00], [0.0, 0.56, -0.62], [0.0, 0.71, -0.25], [0.0, 0.76, 0.35],
      [0.0, 0.75, 0.98], [0.0, 0.64, 1.50], [0.0, 0.49, 2.02], [0.0, 0.44, 2.55], [0.0, 0.39, 3.65],
    ],
  },
  ...[-1, 1].map((side, idx) => ({
    radius: 0.0095, phase: 0.27 + idx * 0.18, freq: 2.5, opacity: 0.88,
    pts: [
      [side * 0.28, -0.02, -3.50], [side * 0.28, 0.06, -2.62], [side * 0.28, 0.20, -2.14], [side * 0.28, 0.28, -1.50],
      [side * 0.29, 0.35, -0.96], [side * 0.30, 0.55, -0.60], [side * 0.30, 0.69, -0.22], [side * 0.30, 0.74, 0.35],
      [side * 0.30, 0.73, 0.96], [side * 0.29, 0.62, 1.48], [side * 0.29, 0.48, 2.02], [side * 0.28, 0.43, 2.55], [side * 0.26, 0.38, 3.60],
    ],
  })),
  ...[-1, 1].map((side, idx) => ({
    radius: 0.0085, phase: 0.54 + idx * 0.19, freq: 2.2, opacity: 0.80,
    pts: [
      [side * 0.56, -0.04, -3.40], [side * 0.56, 0.04, -2.55], [side * 0.57, 0.18, -2.06], [side * 0.58, 0.26, -1.42],
      [side * 0.58, 0.33, -0.90], [side * 0.56, 0.50, -0.54], [side * 0.55, 0.64, -0.18], [side * 0.55, 0.69, 0.38],
      [side * 0.55, 0.67, 0.96], [side * 0.56, 0.56, 1.48], [side * 0.57, 0.45, 2.02], [side * 0.55, 0.41, 2.55], [side * 0.48, 0.35, 3.55],
    ],
  })),
  // 2 upper sculpted shoulder flank ribbons
  ...[-1, 1].map((side, idx) => ({
    radius: 0.0085, phase: 0.14 + idx * 0.31, freq: 2.6, opacity: 0.82,
    pts: [
      [side * 0.68, -0.06, -3.35], [side * 0.86, 0.02, -2.35], [side * 0.97, 0.11, -1.55],
      [side * 1.05, 0.20, -0.70], [side * 0.99, 0.22, 0.15], [side * 0.99, 0.24, 1.15],
      [side * 0.97, 0.26, 1.98], [side * 0.88, 0.24, 2.62], [side * 0.72, 0.22, 3.55],
    ],
  })),
  // 2 lower air-curtain / rocker-panel ribbons
  ...[-1, 1].map((side, idx) => ({
    radius: 0.0075, phase: 0.42 + idx * 0.37, freq: 2.8, opacity: 0.72,
    pts: [
      [side * 0.76, -0.34, -3.25], [side * 0.96, -0.30, -2.10], [side * 1.01, -0.26, -1.15],
      [side * 0.98, -0.25, 0.05], [side * 1.01, -0.24, 1.25], [side * 0.96, -0.21, 2.25],
      [side * 0.80, -0.17, 3.40],
    ],
  })),
];

for (const def of aeroPathDefs) {
  const curve = new THREE.CatmullRomCurve3(def.pts.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
  const geo = new THREE.TubeGeometry(curve, 64, def.radius, 6, false);
  const mat = createAeroStreamMaterial(def.phase, def.freq, def.opacity);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = 4;
  aeroGroup.add(mesh);
}

// High-speed studio road light streaks racing backward under the vehicle
const roadStreakGroup = new THREE.Group();
roadStreakGroup.position.y = 0.006;
roadStreakGroup.visible = false;
scene.add(roadStreakGroup);
const roadStreaks = [];
const roadStreakBaseGeo = new THREE.PlaneGeometry(0.032, 1.15);
for (let i = 0; i < 18; i++) {
  const laneSide = i % 2 === 0 ? -1 : 1;
  const xOff = laneSide * (0.55 + ((i * 0.37) % 1.45));
  const zInit = -4.2 + ((i / 18) * 8.4);
  const mat = new THREE.MeshBasicMaterial({
    color: i % 3 === 0 ? 0xf8fafc : 0xcbd5e1,
    transparent: true,
    opacity: 0,
    blending: THREE.NormalBlending,
    depthWrite: false,
  });
  const m = new THREE.Mesh(roadStreakBaseGeo, mat);
  m.rotation.x = -Math.PI / 2;
  m.position.set(xOff, 0, zInit);
  m.scale.set(1, 0.65 + (i % 4) * 0.32, 1);
  m.renderOrder = 3;
  roadStreakGroup.add(m);
  roadStreaks.push({ mesh: m, mat, baseOpacity: 0.24 + (i % 3) * 0.12 });
}

// ---------- Realistic 2-Layer Automotive Clearcoat Lacquer ----------
const paint = new THREE.MeshPhysicalMaterial({
  color: 0x05070b,
  metalness: 0.56,
  roughness: 0.16,
  clearcoat: 1.0,
  clearcoatRoughness: 0.018,
  ior: 1.56,
  reflectivity: 1.0,
  envMapIntensity: 2.35,
  side: THREE.DoubleSide,
});


// ---------- Real 3D Dashboard Vent Volumetric Airflow (Three.js Ribbons + Mist Particles) ----------
const cabinAirflow3D = (() => {
  const group = new THREE.Group();
  group.visible = false;
  group.renderOrder = 20;
  scene.add(group);

  // Soft longitudinal mist ribbon texture (fades at both ends, bright core)
  const ribCanvas = document.createElement('canvas');
  ribCanvas.width = 256; ribCanvas.height = 64;
  const rctx = ribCanvas.getContext('2d');
  const grad = rctx.createLinearGradient(0, 0, 256, 0);
  grad.addColorStop(0.0, 'rgba(255,255,255,0)');
  grad.addColorStop(0.18, 'rgba(255,255,255,0.65)');
  grad.addColorStop(0.5, 'rgba(255,255,255,0.95)');
  grad.addColorStop(0.82, 'rgba(255,255,255,0.45)');
  grad.addColorStop(1.0, 'rgba(255,255,255,0)');
  rctx.fillStyle = grad;
  rctx.fillRect(0, 0, 256, 64);
  const vGrad = rctx.createLinearGradient(0, 0, 0, 64);
  vGrad.addColorStop(0.0, 'rgba(0,0,0,1)');
  vGrad.addColorStop(0.35, 'rgba(0,0,0,0)');
  vGrad.addColorStop(0.65, 'rgba(0,0,0,0)');
  vGrad.addColorStop(1.0, 'rgba(0,0,0,1)');
  rctx.globalCompositeOperation = 'destination-out';
  rctx.fillStyle = vGrad;
  rctx.fillRect(0, 0, 256, 64);
  const ribbonTex = new THREE.CanvasTexture(ribCanvas);
  ribbonTex.wrapS = THREE.RepeatWrapping;
  ribbonTex.wrapT = THREE.ClampToEdgeWrapping;
  ribbonTex.repeat.set(1.6, 1);

  // Soft radial mist particle sprite
  const ptCanvas = document.createElement('canvas');
  ptCanvas.width = 64; ptCanvas.height = 64;
  const pctx = ptCanvas.getContext('2d');
  const pGrad = pctx.createRadialGradient(32, 32, 2, 32, 32, 30);
  pGrad.addColorStop(0, 'rgba(255,255,255,0.95)');
  pGrad.addColorStop(0.45, 'rgba(255,255,255,0.4)');
  pGrad.addColorStop(1, 'rgba(255,255,255,0)');
  pctx.fillStyle = pGrad;
  pctx.fillRect(0, 0, 64, 64);
  const particleTex = new THREE.CanvasTexture(ptCanvas);

  const ribbonMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    map: ribbonTex,
    transparent: true,
    opacity: 0.42,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  // 4 front dashboard vents (left, center-left, center-right, right)
  const dashVents = [
    { x: -0.52, y: 0.85, z: -0.62, dx: -0.10, dy: 0.05 },
    { x: -0.15, y: 0.86, z: -0.66, dx: -0.04, dy: 0.04 },
    { x:  0.15, y: 0.86, z: -0.66, dx:  0.04, dy: 0.04 },
    { x:  0.52, y: 0.85, z: -0.62, dx:  0.10, dy: 0.05 },
  ];
  const defrostVents = [
    { x: -0.40, y: 0.94, z: -0.78, dx: -0.04, dy: 0.34 },
    { x: -0.14, y: 0.95, z: -0.80, dx: -0.01, dy: 0.36 },
    { x:  0.14, y: 0.95, z: -0.80, dx:  0.01, dy: 0.36 },
    { x:  0.40, y: 0.94, z: -0.78, dx:  0.04, dy: 0.34 },
  ];

  const dashGroup = new THREE.Group();
  const defrostGroup = new THREE.Group();
  group.add(dashGroup, defrostGroup);

  const buildStreams = (parent, vents, isDefrost) => {
    vents.forEach((v, vi) => {
      for (let s = 0; s < 3; s++) {
        const spread = (s - 1) * 0.045;
        const pts = [];
        for (let i = 0; i <= 10; i++) {
          const t = i / 10;
          const wave = Math.sin(t * Math.PI * 2.2 + vi * 1.1 + s * 1.7) * 0.022 * t;
          if (isDefrost) {
            pts.push(new THREE.Vector3(
              v.x + spread * (1 + t * 1.4) + v.dx * t + wave,
              v.y + v.dy * t,
              v.z + 0.34 * t
            ));
          } else {
            pts.push(new THREE.Vector3(
              v.x + spread * (1 + t * 1.8) + v.dx * t + wave,
              v.y + v.dy * Math.sin(t * Math.PI) + (s - 1) * 0.025 * t,
              v.z + 0.92 * t
            ));
          }
        }
        const curve = new THREE.CatmullRomCurve3(pts);
        const radius = isDefrost ? 0.014 : 0.016;
        const geo = new THREE.TubeGeometry(curve, 24, radius, 6, false);
        const mesh = new THREE.Mesh(geo, ribbonMat);
        mesh.userData.phase = vi * 0.7 + s * 1.3;
        parent.add(mesh);
      }
    });
  };
  buildStreams(dashGroup, dashVents, false);
  buildStreams(defrostGroup, defrostVents, true);

  // 120 3D drifting mist particles emerging from the active vents
  const PCOUNT = 120;
  const pPos = new Float32Array(PCOUNT * 3);
  const pLife = new Float32Array(PCOUNT);
  const pVent = new Uint8Array(PCOUNT);
  const pSpreadX = new Float32Array(PCOUNT);
  const pSpreadY = new Float32Array(PCOUNT);
  for (let i = 0; i < PCOUNT; i++) {
    pLife[i] = Math.random();
    pVent[i] = i % 4;
    pSpreadX[i] = (Math.random() - 0.5) * 0.16;
    pSpreadY[i] = (Math.random() - 0.5) * 0.12;
  }
  const pGeo = new THREE.BufferGeometry();
  pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
  const pMat = new THREE.PointsMaterial({
    color: 0x7dd3fc,
    map: particleTex,
    size: 0.075,
    transparent: true,
    opacity: 0.55,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const points = new THREE.Points(pGeo, pMat);
  group.add(points);

  let active = false;
  let fanLevel = 3;
  let defrostMode = false;
  let elapsed = 0;

  return {
    setState({ visible, temperature = 24, fan = 3, mode = 'manual' }) {
      active = Boolean(visible);
      group.visible = active;
      if (!active) return;
      defrostMode = mode === 'defrost';
      fanLevel = mode === 'auto' ? 3 : defrostMode ? 3 : Math.max(1, Math.min(6, Number(fan) || 3));
      const hex = temperature < 24 ? 0x38bdf8 : temperature > 24 ? 0xfb923c : 0x93c5fd;
      ribbonMat.color.setHex(hex);
      pMat.color.setHex(temperature < 24 ? 0x7dd3fc : temperature > 24 ? 0xfdba74 : 0xbfdbfe);
      ribbonMat.opacity = 0.18 + fanLevel * 0.065;
      pMat.opacity = 0.25 + fanLevel * 0.085;
      pMat.size = 0.052 + fanLevel * 0.008;
      dashGroup.visible = !defrostMode;
      defrostGroup.visible = defrostMode;
    },
    update(dt) {
      if (!active) return;
      const safeDt = Math.min(0.05, Math.max(0.001, dt || 0.016));
      const speed = 0.55 + fanLevel * 0.38;
      elapsed += safeDt * speed;
      ribbonTex.offset.x = -(elapsed * 1.35) % 1;
      const vents = defrostMode ? defrostVents : dashVents;
      const posAttr = pGeo.attributes.position;
      for (let i = 0; i < PCOUNT; i++) {
        let t = pLife[i] + safeDt * speed * (0.65 + (i % 5) * 0.1);
        if (t > 1) t -= 1;
        pLife[i] = t;
        const v = vents[pVent[i]];
        const sway = Math.sin(elapsed * 2.4 + i) * 0.025 * t;
        if (defrostMode) {
          posAttr.setXYZ(
            i,
            v.x + pSpreadX[i] * (0.4 + t) + v.dx * t + sway,
            v.y + v.dy * t,
            v.z + 0.35 * t
          );
        } else {
          posAttr.setXYZ(
            i,
            v.x + pSpreadX[i] * (0.35 + t * 1.5) + v.dx * t + sway,
            v.y + pSpreadY[i] * (0.35 + t * 1.3) + v.dy * Math.sin(t * Math.PI),
            v.z + 0.95 * t
          );
        }
      }
      posAttr.needsUpdate = true;
    },
  };
})();

const frontDRLGroup = new THREE.Group();
frontDRLGroup.visible = false;
root.add(frontDRLGroup);

const rearFenderTailGroup = new THREE.Group();
rearFenderTailGroup.visible = false;
root.add(rearFenderTailGroup);

const trunkPivot = new THREE.Group();
trunkPivot.position.set(0, 0.37, 2.02);
root.add(trunkPivot);

const rearTrunkTailGroup = new THREE.Group();
rearTrunkTailGroup.visible = false;
trunkPivot.add(rearTrunkTailGroup);

const stripMaterial = new THREE.MeshBasicMaterial({ color: 0xf4faff, toneMapped: false, transparent: true, opacity: 1 });
const haloMaterial = new THREE.MeshBasicMaterial({
  color: 0x7ac2ff,
  transparent: true,
  opacity: 0.24,
  blending: THREE.AdditiveBlending,
  depthWrite: false,
});

// Authentic 2025 Buick LaCrosse Headlights (Exact Match to Real Vehicle Video: Sweeping Outer->Inner Razor DRL + 3-Tier Matrix LED Stack + Real Optical Flare Sprites!)
const lensEdgeOuterToInner = [
  [0.793, 0.101, -1.780],
  [0.72, 0.093, -1.910],
  [0.64, 0.081, -2.003],
  [0.57, 0.066, -2.114],
  [0.50, 0.048, -2.171],
  [0.43, 0.036, -2.206],
];
const matrixPodGeoTop = new THREE.BoxGeometry(0.066, 0.028, 0.024);
const matrixPodGeoMid = new THREE.BoxGeometry(0.056, 0.026, 0.022);
const matrixPodGeoBot = new THREE.BoxGeometry(0.046, 0.022, 0.020);
// Separate materials per tier (bottom -> middle -> top) + animated drawRange on upper DRL tubes!
const drlTierMats = [0, 1, 2].map(() => new THREE.MeshBasicMaterial({ color: 0xf4faff, toneMapped: false, transparent: true, opacity: 1 }));
const drlTierHaloMats = [0, 1, 2].map(() => new THREE.MeshBasicMaterial({
  color: 0xd8ecff,
  transparent: true,
  opacity: 0.34,
  blending: THREE.AdditiveBlending,
  depthWrite: false,
}));
const drlUpperTubeGeos = [];
const drlOpticalFlares = [];

// Photorealistic soft radial automotive headlight optical flare texture
const flareCanvas = document.createElement('canvas');
flareCanvas.width = flareCanvas.height = 128;
const fctx = flareCanvas.getContext('2d');
const fgrad = fctx.createRadialGradient(64, 64, 2, 64, 64, 62);
fgrad.addColorStop(0, 'rgba(255, 255, 255, 0.95)');
fgrad.addColorStop(0.22, 'rgba(225, 242, 255, 0.55)');
fgrad.addColorStop(0.55, 'rgba(155, 200, 255, 0.16)');
fgrad.addColorStop(1, 'rgba(120, 175, 255, 0)');
fctx.fillStyle = fgrad;
fctx.fillRect(0, 0, 128, 128);
const headlightFlareTex = new THREE.CanvasTexture(flareCanvas);

for (const side of [-1, 1]) {
  // Upper razor-sharp swept-back wing-blade DRL (ordered outer->inner for real flowing sweep drawRange!)
  const upperPath = new THREE.CatmullRomCurve3(lensEdgeOuterToInner.map(([x, y, z]) => new THREE.Vector3(side * x, y + 0.004, z - 0.009)));
  const coreGeo = new THREE.TubeGeometry(upperPath, 32, 0.0115, 8);
  const haloGeo = new THREE.TubeGeometry(upperPath, 32, 0.026, 8);
  drlUpperTubeGeos.push(coreGeo, haloGeo);
  frontDRLGroup.add(new THREE.Mesh(coreGeo, stripMaterial));
  frontDRLGroup.add(new THREE.Mesh(haloGeo, haloMaterial));
  // Compact 3-tier vertical Matrix LED projector stack (index 0=bottom, 1=middle, 2=top)
  const tiers = [
    { idx: 0, geo: matrixPodGeoBot, pos: [0.726, -0.070, -1.992] },
    { idx: 1, geo: matrixPodGeoMid, pos: [0.736, -0.026, -1.968] },
    { idx: 2, geo: matrixPodGeoTop, pos: [0.742, 0.020, -1.945] },
  ];
  for (const tier of tiers) {
    const pod = new THREE.Mesh(tier.geo, drlTierMats[tier.idx]);
    pod.position.set(side * tier.pos[0], tier.pos[1], tier.pos[2]);
    pod.rotation.y = side * -0.44;
    frontDRLGroup.add(pod);
    const glow = new THREE.Mesh(tier.geo, drlTierHaloMats[tier.idx]);
    glow.position.copy(pod.position);
    glow.rotation.copy(pod.rotation);
    glow.scale.set(1.5, 1.6, 1.4);
    frontDRLGroup.add(glow);
  }
  // Soft camera lens optical bloom sprite on each headlight cluster
  const flareMat = new THREE.SpriteMaterial({
    map: headlightFlareTex,
    color: 0xeef7ff,
    transparent: true,
    opacity: 0.55,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const flare = new THREE.Sprite(flareMat);
  flare.position.set(side * 0.72, 0.02, -1.98);
  flare.scale.set(0.52, 0.36, 1);
  frontDRLGroup.add(flare);
  drlOpticalFlares.push(flareMat);
}

// Split rear贯穿尾灯: outer fender tips stay on body, center bar lifts with trunk!
const rearStripMat = new THREE.MeshBasicMaterial({ color: 0xff3630, toneMapped: false });
const rearHaloMat = new THREE.MeshBasicMaterial({
  color: 0xff2b26,
  transparent: true,
  opacity: 0.28,
  blending: THREE.AdditiveBlending,
  depthWrite: false,
});
for (const side of [-1, 1]) {
  const tipPath = new THREE.CatmullRomCurve3([
    new THREE.Vector3(side * 0.78, 0.223, 2.313),
    new THREE.Vector3(side * 0.72, 0.223, 2.340),
    new THREE.Vector3(side * 0.655, 0.223, 2.362),
  ]);
  rearFenderTailGroup.add(new THREE.Mesh(new THREE.TubeGeometry(tipPath, 12, 0.008, 6), rearStripMat));
  rearFenderTailGroup.add(new THREE.Mesh(new THREE.TubeGeometry(tipPath, 12, 0.018, 6), rearHaloMat));
}
const rearCenterPts = [
  [-0.64, 2.365],
  [-0.52, 2.388],
  [-0.28, 2.418],
  [0, 2.431],
  [0.28, 2.418],
  [0.52, 2.388],
  [0.64, 2.365],
];
const rearCenterPath = new THREE.CatmullRomCurve3(
  rearCenterPts.map(([x, z]) => new THREE.Vector3(x, 0.223 - trunkPivot.position.y, z - trunkPivot.position.z))
);
rearTrunkTailGroup.add(new THREE.Mesh(new THREE.TubeGeometry(rearCenterPath, 36, 0.0085, 6), rearStripMat));
rearTrunkTailGroup.add(new THREE.Mesh(new THREE.TubeGeometry(rearCenterPath, 36, 0.019, 6), rearHaloMat));

// Amber turn-signal / hazard pulse indicators
const signalMat = new THREE.MeshBasicMaterial({
  color: 0xffa619,
  transparent: true,
  opacity: 0,
  toneMapped: false,
  blending: THREE.AdditiveBlending,
  depthWrite: false,
});
const signalGroup = new THREE.Group();
root.add(signalGroup);
for (const side of [-1, 1]) {
  const frontSig = new THREE.Mesh(new THREE.SphereGeometry(0.055, 12, 12), signalMat);
  frontSig.scale.set(1.5, 0.5, 0.8);
  frontSig.position.set(side * 0.74, 0.095, -1.90);
  signalGroup.add(frontSig);

  const rearSig = new THREE.Mesh(new THREE.SphereGeometry(0.055, 12, 12), signalMat);
  rearSig.scale.set(1.5, 0.45, 0.7);
  rearSig.position.set(side * 0.74, 0.215, 2.33);
  signalGroup.add(rearSig);
}

// ---------- Multi-Model Mechanical Rigging Definitions ----------
// ---------- 通用默认 rig（不写死任何车型；部件由 inferModelRig 按节点名 / 几何自动推） ----------
const DEFAULT_RIG = {
  id: '',
  source: 'cloud-glb',
  assetPreview: true,
  useOriginalNodeNames: true,
  useAssetMaterials: true,
  customLightBars: false,
  glassMat: 'glass',
  hoodPivotPos: [0, 0, 0],
  trunkPivotPos: [0, 0, 0],
  sunroofBasePos: [0, 0, 0],
  doorDefs: {
    lf: { x: 0, z: 0, sign: -1, ids: [], mirrorIds: [], mirrorPivot: null },
    rf: { x: 0, z: 0, sign: 1, ids: [], mirrorIds: [], mirrorPivot: null },
    lr: { x: 0, z: 0, sign: -1, ids: [], mirrorIds: [], mirrorPivot: null },
    rr: { x: 0, z: 0, sign: 1, ids: [], mirrorIds: [], mirrorPivot: null },
  },
  wheelDefs: {
    lf: { ids: [], pos: [0, 0, 0] },
    rf: { ids: [], pos: [0, 0, 0] },
    lr: { ids: [], pos: [0, 0, 0] },
    rr: { ids: [], pos: [0, 0, 0] },
  },
  trunkIds: new Set(),
  hoodIds: new Set(),
  sunroofIds: new Set(),
  clearLensIds: new Set(),
  mirrorLensIds: new Set(),
  finishMaterials: {},
  lights: { front: [], rear: [] },
};
function materialProfile(profile) {
  if (!profile || typeof profile.paintMat !== 'string' || typeof profile.wheelPrefix !== 'string') return {};
  return {
    useAssetMaterials: false,
    paintMat: profile.paintMat,
    tireMat: profile.tireMat,
    rimMat: profile.rimMat,
    glossMat: profile.glossMat,
    interiorExtra: profile.interiorExtra,
    wheelPrefix: profile.wheelPrefix,
    clearLensIds: new Set(Array.isArray(profile.clearLensIds) ? profile.clearLensIds : []),
    mirrorLensIds: new Set(Array.isArray(profile.mirrorLensIds) ? profile.mirrorLensIds : []),
    customLightBars: profile.customLightBars === true,
  };
}
let MODEL_RIGS = Object.create(null);
let activeRig = DEFAULT_RIG;
const doorDefs = activeRig.doorDefs;
const trunkIds = activeRig.trunkIds;
const hoodIds = activeRig.hoodIds;
const sunroofIds = activeRig.sunroofIds;
const clearLensIds = activeRig.clearLensIds;
const mirrorLensIds = activeRig.mirrorLensIds;

// Engine Hood Pivot (hinged near windshield cowl so front nose lifts smoothly upward)
const hoodPivot = new THREE.Group();
hoodPivot.position.set(0, 0.25, -1.01);
root.add(hoodPivot);

// Sculpted Engine Bay Cover (visible only when hood opens so interior isn't hollow)
const engineBayGroup = new THREE.Group();
engineBayGroup.visible = false;
root.add(engineBayGroup);
const bayBaseMat = new THREE.MeshStandardMaterial({ color: 0x0b0e14, roughness: 0.82, metalness: 0.25 });
const bayCoverMat = new THREE.MeshStandardMaterial({ color: 0x1e2532, roughness: 0.42, metalness: 0.52 });
const bayAccentMat = new THREE.MeshStandardMaterial({ color: 0x9aa6ba, roughness: 0.26, metalness: 0.85 });
const bayBase = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.14, 0.82), bayBaseMat);
bayBase.position.set(0, -0.02, -1.52);
engineBayGroup.add(bayBase);
const engineCover = new THREE.Mesh(new THREE.BoxGeometry(0.66, 0.12, 0.52), bayCoverMat);
engineCover.position.set(0, 0.08, -1.48);
engineBayGroup.add(engineCover);
const intakeBar = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.03, 0.10), bayAccentMat);
intakeBar.position.set(0, 0.145, -1.38);
engineBayGroup.add(intakeBar);
for (const side of [-1, 1]) {
  const strut = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.56, 8), bayAccentMat);
  strut.position.set(side * 0.56, 0.18, -1.45);
  strut.rotation.x = 0.42;
  engineBayGroup.add(strut);
}

// ---------- Realistic Dynamic 3D World Environments (Real CC0 GLB Models + Poly Haven PBR Roads) ----------
// Hidden during pitch-black drive-in intro, revealed smoothly once car halts in showroom
const worldEnvGroup = new THREE.Group();
worldEnvGroup.visible = false;
scene.add(worldEnvGroup);

const texLoader = new THREE.TextureLoader().setPath('./assets/scenes/');

function createSoftParticleTex(innerColor, outerColor) {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
  g.addColorStop(0, innerColor);
  g.addColorStop(0.55, outerColor);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// Silky smoothstep radial alpha fade map so 3D ground discs dissolve organically into dark obsidian / DIY backgrounds with ZERO hard border!
function createRadialFadeAlphaMap(innerStop = 0.22, outerStop = 0.88) {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const data = img.data;
  const half = size * 0.5;
  for (let y = 0; y < size; y++) {
    const dy = (y + 0.5 - half) / half;
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5 - half) / half;
      const r = Math.hypot(dx, dy);
      let a = 1;
      if (r >= outerStop) {
        a = 0;
      } else if (r > innerStop) {
        const t = (r - innerStop) / (outerStop - innerStop);
        // Smooth cubic + quadratic falloff for ultra-soft zero-seam dissolve
        const smooth = 1 - (t * t * (3 - 2 * t));
        a = smooth * smooth;
      }
      const v = Math.round(a * 255);
      const idx = (y * size + x) * 4;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const alphaTex = new THREE.CanvasTexture(c);
  alphaTex.channel = 1; // Use static un-tiled uv1 so scrolling map.offset never moves the circular edge fade!
  return alphaTex;
}
const radialGroundAlpha = createRadialFadeAlphaMap(0.22, 0.88);

function withStaticAlphaUv1(geo) {
  geo.setAttribute('uv1', geo.attributes.uv.clone());
  return geo;
}

// Clean Chinese City Highway Road Markings Canvas Texture (Double-Yellow Center + Dashed Lane Lines + Subtle Arrows, NO Harsh Sidewalks!)
function createCityRoadOverlayTexture() {
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 1024;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 1024, 1024);

  // Crisp double-yellow center divider line (classic Chinese avenue)
  ctx.fillStyle = 'rgba(236, 178, 38, 0.88)';
  ctx.fillRect(496, 0, 10, 1024);
  ctx.fillRect(518, 0, 10, 1024);

  // Subtle white edge guide lines
  ctx.fillStyle = 'rgba(226, 236, 248, 0.55)';
  ctx.fillRect(148, 0, 7, 1024);
  ctx.fillRect(869, 0, 7, 1024);

  // White dashed lane dividers
  ctx.fillStyle = 'rgba(234, 242, 252, 0.78)';
  for (let y = 30; y < 1024; y += 160) {
    ctx.fillRect(326, y, 8, 84);
    ctx.fillRect(690, y, 8, 84);
  }

  // Painted straight & left-turn road arrows
  const drawArrow = (cx, cy, turnLeft) => {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.fillStyle = 'rgba(232, 240, 250, 0.72)';
    ctx.fillRect(-5, -34, 10, 80);
    ctx.beginPath();
    ctx.moveTo(0, -60);
    ctx.lineTo(-17, -30);
    ctx.lineTo(17, -30);
    ctx.closePath();
    ctx.fill();
    if (turnLeft) {
      ctx.fillRect(-32, -8, 28, 10);
      ctx.beginPath();
      ctx.moveTo(-46, -3);
      ctx.lineTo(-27, -15);
      ctx.lineTo(-27, 9);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  };
  drawArrow(238, 270, false);
  drawArrow(414, 740, true);
  drawArrow(606, 270, false);
  drawArrow(780, 740, false);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 2.2);
  tex.anisotropy = 4;
  return tex;
}

// Shared helper to load seamless tiling Poly Haven PBR ground texture
function loadPbrGroundTex(filename, repeatX, repeatY) {
  const tex = texLoader.load(filename);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = 4;
  return tex;
}

// --- 1. CITY ROAD GROUND SCENE (Pure Seamless Feathered Asphalt Highway + Lane Markings, Zero Clutter!) ---
const cityEnvGroup = new THREE.Group();
cityEnvGroup.visible = false;
worldEnvGroup.add(cityEnvGroup);

const cityAsphaltTex = loadPbrGroundTex('asphalt_diff.jpg', 3.4, 3.4);
const cityGroundMat = new THREE.MeshStandardMaterial({
  map: cityAsphaltTex,
  alphaMap: radialGroundAlpha,
  transparent: true,
  depthWrite: false,
  roughness: 0.84,
  metalness: 0.04,
  color: 0x5c6678,
});
const cityGroundMesh = new THREE.Mesh(withStaticAlphaUv1(new THREE.CircleGeometry(6.2, 64)), cityGroundMat);
cityGroundMesh.rotation.x = -Math.PI / 2;
cityGroundMesh.position.y = -0.006;
cityEnvGroup.add(cityGroundMesh);

const cityRoadOverlayTex = createCityRoadOverlayTexture();
const cityRoadMarkMesh = new THREE.Mesh(
  withStaticAlphaUv1(new THREE.PlaneGeometry(7.2, 12.2)),
  new THREE.MeshBasicMaterial({
    map: cityRoadOverlayTex,
    alphaMap: radialGroundAlpha,
    transparent: true,
    opacity: 0.80,
    depthWrite: false,
  })
);
cityRoadMarkMesh.rotation.x = -Math.PI / 2;
cityRoadMarkMesh.position.y = 0.002;
cityEnvGroup.add(cityRoadMarkMesh);

// --- 2. SNOW GROUND SCENE (Pure Seamless Feathered Poly Haven Snow + Snow-Dusted Track + Soft Snowfall) ---
const snowEnvGroup = new THREE.Group();
snowEnvGroup.visible = false;
worldEnvGroup.add(snowEnvGroup);

const snowGroundTex = loadPbrGroundTex('snow_diff.jpg', 3.4, 3.4);
const snowGroundMat = new THREE.MeshStandardMaterial({
  map: snowGroundTex,
  alphaMap: radialGroundAlpha,
  transparent: true,
  depthWrite: false,
  roughness: 0.86,
  metalness: 0.02,
  color: 0x9cb4cc,
});
const snowGroundMesh = new THREE.Mesh(withStaticAlphaUv1(new THREE.CircleGeometry(6.2, 64)), snowGroundMat);
snowGroundMesh.rotation.x = -Math.PI / 2;
snowGroundMesh.position.y = -0.006;
snowEnvGroup.add(snowGroundMesh);

const snowRoadTex = loadPbrGroundTex('asphalt_diff.jpg', 2.2, 4.4);
const snowRoadMesh = new THREE.Mesh(
  withStaticAlphaUv1(new THREE.PlaneGeometry(3.4, 12.0)),
  new THREE.MeshStandardMaterial({
    map: snowRoadTex,
    alphaMap: radialGroundAlpha,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    roughness: 0.82,
    color: 0x869cb5,
  })
);
snowRoadMesh.rotation.x = -Math.PI / 2;
snowRoadMesh.position.y = 0.001;
snowEnvGroup.add(snowRoadMesh);

const SNOW_COUNT = 160;
const snowPosArr = new Float32Array(SNOW_COUNT * 3);
const snowSpeedArr = new Float32Array(SNOW_COUNT);
for (let i = 0; i < SNOW_COUNT; i++) {
  snowPosArr[i * 3] = (Math.random() - 0.5) * 8.2;
  snowPosArr[i * 3 + 1] = Math.random() * 4.0 + 0.05;
  snowPosArr[i * 3 + 2] = (Math.random() - 0.5) * 9.5;
  snowSpeedArr[i] = 0.55 + Math.random() * 0.75;
}
const snowGeo = new THREE.BufferGeometry();
snowGeo.setAttribute('position', new THREE.BufferAttribute(snowPosArr, 3));
const snowFlakeMat = new THREE.PointsMaterial({
  map: createSoftParticleTex('rgba(255,255,255,0.95)', 'rgba(220,238,255,0.42)'),
  color: 0xffffff,
  size: 0.095,
  transparent: true,
  opacity: 0.78,
  depthWrite: false,
});
const snowPoints = new THREE.Points(snowGeo, snowFlakeMat);
snowEnvGroup.add(snowPoints);

// --- 3. DESERT GROUND SCENE (Pure Seamless Feathered Poly Haven Rippled Sand + Desert Track + Fine Sand Breeze) ---
const desertEnvGroup = new THREE.Group();
desertEnvGroup.visible = false;
worldEnvGroup.add(desertEnvGroup);

const desertSandTex = loadPbrGroundTex('sand_diff.jpg', 3.4, 3.4);
const desertGroundMat = new THREE.MeshStandardMaterial({
  map: desertSandTex,
  alphaMap: radialGroundAlpha,
  transparent: true,
  depthWrite: false,
  roughness: 0.90,
  metalness: 0.02,
  color: 0xa68356,
});
const desertGroundMesh = new THREE.Mesh(withStaticAlphaUv1(new THREE.CircleGeometry(6.2, 64)), desertGroundMat);
desertGroundMesh.rotation.x = -Math.PI / 2;
desertGroundMesh.position.y = -0.006;
desertEnvGroup.add(desertGroundMesh);

const desertRoadTex = loadPbrGroundTex('asphalt_diff.jpg', 2.2, 4.4);
const desertRoadMesh = new THREE.Mesh(
  withStaticAlphaUv1(new THREE.PlaneGeometry(3.4, 12.0)),
  new THREE.MeshStandardMaterial({
    map: desertRoadTex,
    alphaMap: radialGroundAlpha,
    transparent: true,
    opacity: 0.46,
    depthWrite: false,
    roughness: 0.86,
    color: 0x8a7864,
  })
);
desertRoadMesh.rotation.x = -Math.PI / 2;
desertRoadMesh.position.y = 0.001;
desertEnvGroup.add(desertRoadMesh);

const SAND_COUNT = 150;
const sandPosArr = new Float32Array(SAND_COUNT * 3);
const sandSpeedArr = new Float32Array(SAND_COUNT);
for (let i = 0; i < SAND_COUNT; i++) {
  sandPosArr[i * 3] = (Math.random() - 0.5) * 8.2;
  sandPosArr[i * 3 + 1] = Math.random() * 2.2 + 0.05;
  sandPosArr[i * 3 + 2] = (Math.random() - 0.5) * 9.5;
  sandSpeedArr[i] = 0.6 + Math.random() * 0.8;
}
const sandGeo = new THREE.BufferGeometry();
sandGeo.setAttribute('position', new THREE.BufferAttribute(sandPosArr, 3));
const sandDustMat = new THREE.PointsMaterial({
  map: createSoftParticleTex('rgba(255,232,190,0.9)', 'rgba(218,168,104,0.34)'),
  color: 0xf4cfa0,
  size: 0.088,
  transparent: true,
  opacity: 0.62,
  depthWrite: false,
});
const sandPoints = new THREE.Points(sandGeo, sandDustMat);
desertEnvGroup.add(sandPoints);

function syncWorldEnvPalette() {
  const isLight = state.theme === 'light';
  cityGroundMat.color.set(isLight ? 0xc8d0dc : 0x5c6678);
  snowGroundMat.color.set(isLight ? 0xf2f7fd : 0x9cb4cc);
  desertGroundMat.color.set(isLight ? 0xebd0a4 : 0xa68356);
  snowFlakeMat.color.set(isLight ? 0xa3c4e6 : 0xffffff);
  sandDustMat.color.set(isLight ? 0xc28e52 : 0xf4cfa0);

  // Subtle ambient light tinting per scene
  if (state.sceneMode === 'snow') {
    hemiLight.color.set(0xe4f3ff);
    rimLight.color.set(0xc0e4ff);
  } else if (state.sceneMode === 'desert') {
    hemiLight.color.set(0xffe9cc);
    rimLight.color.set(0xffcb91);
  } else if (state.sceneMode === 'city') {
    hemiLight.color.set(0xd8e8ff);
    rimLight.color.set(0x96c5ff);
  } else {
    hemiLight.color.set(0xdceaff);
    rimLight.color.set(0xaad0ff);
  }
}

const SCENE_STORAGE_KEY = 'buick_3d_scene_mode_v1';
const SCENE_META = {
  studio: { short: '纯净', title: '纯净展厅' },
  city: { short: '城市', title: '城市公路 · 真实沥青路面' },
  snow: { short: '雪地', title: '冰雪路面 · 雪地飘雪氛围' },
  desert: { short: '沙漠', title: '大漠戈壁 · 沙地微风氛围' },
};

function setSceneMode(mode, silent = false) {
  const valid = SCENE_META[mode] ? mode : 'studio';
  state.sceneMode = valid;
  document.documentElement.setAttribute('data-scene', valid);
  cityEnvGroup.visible = valid === 'city';
  snowEnvGroup.visible = valid === 'snow';
  desertEnvGroup.visible = valid === 'desert';
  syncWorldEnvPalette();
  try {
    localStorage.setItem(SCENE_STORAGE_KEY, valid);
  } catch (e) {}
  if (sceneBtn) {
    sceneBtn.classList.toggle('active', valid !== 'studio');
    const lbl = document.querySelector('#sceneBtnLabel');
    if (lbl) lbl.textContent = SCENE_META[valid].short;
    else sceneBtn.textContent = SCENE_META[valid].short;
  }
  if (sceneDescSub) {
    sceneDescSub.textContent = SCENE_META[valid].title;
  }
  document.querySelectorAll('[data-scene-pick]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.scenePick === valid);
  });
  if (!silent) {
    showToast(`3D 场景已切换：${SCENE_META[valid].title}`);
  }
}

// Restore saved 3D scene mode (independent from DIY global background)
try {
  const savedScene = localStorage.getItem(SCENE_STORAGE_KEY);
  setSceneMode(savedScene || 'studio', true);
} catch (e) {
  setSceneMode('studio', true);
}

// ---------- Global DIY Uploaded Image Background (Independent from 3D Car Scene) ----------
const DIY_BG_STORAGE_KEY = 'buick_diy_global_bg_v1';

function applyDiyGlobalBg(dataUrl) {
  if (!diyBgLayer) return;
  const hasBg = Boolean(dataUrl);
  document.documentElement.classList.toggle('has-diy-bg', hasBg);
  if (hasBg) {
    diyBgLayer.style.backgroundImage = `url("${dataUrl}")`;
    diyBgLayer.classList.add('active');
    if (resetDiyBgBtn) resetDiyBgBtn.hidden = false;
  } else {
    diyBgLayer.style.backgroundImage = '';
    diyBgLayer.classList.remove('active');
    if (resetDiyBgBtn) resetDiyBgBtn.hidden = true;
  }
}

try {
  const savedBg = localStorage.getItem(DIY_BG_STORAGE_KEY);
  if (savedBg) applyDiyGlobalBg(savedBg);
} catch (e) {}

uploadDiyBgBtn?.addEventListener('click', () => {
  diyBgInput?.click();
});

diyBgInput?.addEventListener('change', e => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const rawDataUrl = String(reader.result || '');
    const img = new Image();
    img.onload = () => {
      // Compress to max 1080px JPEG so it renders fast & persists cleanly in iOS localStorage
      const maxDim = 1080;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
      try {
        localStorage.setItem(DIY_BG_STORAGE_KEY, dataUrl);
      } catch (err) {
        showToast('图片较大未能持久保存，本次生效');
      }
      applyDiyGlobalBg(dataUrl);
      showToast('全局 DIY 背景已生效');
    };
    img.onerror = () => {
      applyDiyGlobalBg(rawDataUrl);
      showToast('全局 DIY 背景已生效');
    };
    img.src = rawDataUrl;
  };
  reader.readAsDataURL(file);
  e.target.value = '';
});

resetDiyBgBtn?.addEventListener('click', () => {
  try {
    localStorage.removeItem(DIY_BG_STORAGE_KEY);
  } catch (e) {}
  applyDiyGlobalBg('');
  showToast('已恢复默认全局背景');
});

sceneBtn?.addEventListener('click', () => {
  const order = ['studio', 'city', 'snow', 'desert'];
  const next = order[(order.indexOf(state.sceneMode) + 1) % order.length];
  setSceneMode(next, false);
});

document.querySelectorAll('[data-scene-pick]').forEach(btn => {
  btn.addEventListener('click', () => {
    setSceneMode(btn.dataset.scenePick, false);
  });
});

const doors = {};
const mirrors = {};
const windows = [];

// Exact 4-wheel rotation pivots (measured from 1.obj wheel mesh bounding centers, tire radius = 0.337 m)
const WHEEL_RADIUS_M = 0.337;
const wheelDefs = {
  lf: { ids: [], pos: [0, 0, 0] },
  rf: { ids: [], pos: [0, 0, 0] },
  lr: { ids: [], pos: [0, 0, 0] },
  rr: { ids: [], pos: [0, 0, 0] },
};
const wheelPivots = {};
for (const [k, def] of Object.entries(wheelDefs)) {
  const wp = new THREE.Group();
  wp.position.set(...def.pos);
  root.add(wp);
  wheelPivots[k] = wp;
}
const sunroofPivot = new THREE.Group();
const sunroofBasePos = new THREE.Vector3(0, 0.66, -0.02);
sunroofPivot.position.copy(sunroofBasePos);
root.add(sunroofPivot);
let sunroofProgress = 0;
let doorStaggerTimers = [];

for (const [k, d] of Object.entries(doorDefs)) {
  const p = new THREE.Group();
  p.position.set(d.x, 0, d.z);
  root.add(p);
  doors[k] = { p, target: 0, sign: d.sign, slide: false, slideProgress: 0, baseX: d.x, baseZ: d.z, slideDist: 0 };
  if (d.mirrorPivot) {
    const mp = new THREE.Group();
    mp.position.set(d.mirrorPivot[0] - d.x, d.mirrorPivot[1], d.mirrorPivot[2] - d.z);
    p.add(mp);
    // Start folded because vehicle boots in locked state
    const foldAngle = d.sign < 0 ? 0.88 : -0.88;
    mp.rotation.y = foldAngle;
    mirrors[k] = { p: mp, target: foldAngle, foldAngle };
  }
}

// Pre-initialized 3D Hotspot & TPMS Maps (declared early so boot-time resets never hit TDZ!)
const hotspotPinEls = new Map();
const tpms3dEls = new Map();
const tpms3dDefs = [
  { key: 'lf', label: '左前轮', pos: new THREE.Vector3(-0.84, -0.22, -1.32) },
  { key: 'rf', label: '右前轮', pos: new THREE.Vector3(0.84, -0.22, -1.32) },
  { key: 'lr', label: '左后轮', pos: new THREE.Vector3(-0.84, -0.22, 1.47) },
  { key: 'rr', label: '右后轮', pos: new THREE.Vector3(0.84, -0.22, 1.47) },
];

const CHK_CIRCLE_OK = `<span class="chk-circle"><svg width="8.5" height="8.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 8.5 6.5 12 13 4.5"/></svg></span>`;
const CHK_CIRCLE_WARN = `<span class="chk-circle warn"><svg width="8.5" height="8.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><line x1="8" y1="3.5" x2="8" y2="9"/><circle cx="8" cy="12" r="0.8" fill="currentColor" stroke="none"/></svg></span>`;
const CHK_CIRCLE_MUTED = `<span class="chk-circle muted"><svg width="8.5" height="8.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 8.5 6.5 12 13 4.5"/></svg></span>`;

function updateTpms3dCardTexts() {
  for (const t of tpms3dDefs) {
    const el = tpms3dEls.get(t.key);
    if (!el) continue;
    const val = state.lastTires[t.key];
    const st = state.lastTireStatus[t.key] || (val != null ? '正常' : '待同步');
    const warn = Boolean(st && st !== '正常' && st !== '待同步');
    const badge = val == null ? CHK_CIRCLE_MUTED : warn ? CHK_CIRCLE_WARN : CHK_CIRCLE_OK;
    el.innerHTML =
      `<div class="tp-pos">${t.label}</div>` +
      `<div class="tp-val">${val != null ? val : '--'}<small>kPa</small></div>` +
      `<div class="tp-st ${warn ? 'warn' : ''}">${badge}<span>${st}</span></div>`;
  }
  const homeMap = { lf: '#homeTpLf', rf: '#homeTpRf', lr: '#homeTpLr', rr: '#homeTpRr' };
  let hasAnyTire = false;
  let anyWarn = false;
  for (const [k, sel] of Object.entries(homeMap)) {
    const cell = document.querySelector(sel);
    const val = state.lastTires[k];
    const st = state.lastTireStatus[k];
    if (val != null) hasAnyTire = true;
    if (st && st !== '正常' && st !== '待同步') anyWarn = true;
    if (cell) {
      cell.innerHTML = `${val != null ? val : '--'}<small>kPa</small>`;
      cell.style.color = st && st !== '正常' && st !== '待同步' ? 'var(--warning)' : 'var(--text-primary)';
    }
  }
  const hts = document.querySelector('#homeTpmsState');
  if (hts) {
    hts.textContent = !hasAnyTire ? '点击进入 3D 俯视胎压 ›' : anyWarn ? '! 存在胎压异常 ›' : '● 四轮胎压正常 ›';
    hts.style.color = !hasAnyTire ? 'var(--text-secondary)' : anyWarn ? 'var(--warning)' : 'var(--success)';
  }
}

const lamps = [];
const lampFlareSprites = [];
const lampFlareGroup = new THREE.Group();
lampFlareGroup.visible = false;
root.add(lampFlareGroup);
let renderedLights = null;
const mirrorSignalMats = [];
const tintedGlassMats = [];
const plateMaterials = [];
const plateHitMeshes = [];
let originalPlateMap = null;
let customPlateTexture = null;

const mountedCarMeshes = [];
const garageFinishMaterials = { body: new Map(), interior: new Map(), wheels: new Map() };

function trackPlateMaterial(material) {
  if (!originalPlateMap && material.map) originalPlateMap = material.map;
  plateMaterials.push(material);
  return material;
}

function createLampMaterial(source, front, mesh) {
  const material = source.clone();
  material.emissive.set(front ? 0xe4f1ff : 0xff261b);
  material.emissiveMap = source.emissiveMap || source.map;
  material.emissiveIntensity = 0;
  lamps.push({ material, intensity: front ? 5 : 3, front, mesh });
  return material;
}

// Several models store the front and rear lenses in a single mesh.
function splitLampMesh(mesh, material) {
  const geometry = mesh.geometry;
  const positions = geometry.getAttribute('position');
  const index = geometry.getIndex();
  const front = [];
  const rear = [];
  for (let i = 0; i < (index?.count ?? positions.count); i += 3) {
    const a = index ? index.getX(i) : i;
    const b = index ? index.getX(i + 1) : i + 1;
    const c = index ? index.getX(i + 2) : i + 2;
    const side = positions.getZ(a) + positions.getZ(b) + positions.getZ(c) < 0 ? front : rear;
    side.push(a, b, c);
  }
  if (!front.length || !rear.length) return createLampMaterial(material, Boolean(front.length), mesh);
  mesh.geometry = geometry.clone();
  mesh.geometry.setIndex(front.concat(rear));
  mesh.geometry.clearGroups();
  mesh.geometry.addGroup(0, front.length, 0);
  mesh.geometry.addGroup(front.length, rear.length, 1);
  return [createLampMaterial(material, true, mesh), createLampMaterial(material, false, mesh)];
}

// 没有自带 DRL/尾灯灯带的车型（自适配车型 / catalog 新车型）：用灯罩网格的包围盒加柔光光斑
function buildLampFlares(rig) {
  while (lampFlareGroup.children.length) {
    const sp = lampFlareGroup.children[lampFlareGroup.children.length - 1];
    lampFlareGroup.remove(sp);
    sp.material.dispose();
  }
  lampFlareSprites.length = 0;
  if (!rig?.autoLampFlares) return;
  for (const lamp of lamps) {
    const geo = lamp.mesh?.geometry;
    if (!geo) continue;
    geo.computeBoundingBox();
    const bb = geo.boundingBox;
    if (!bb || bb.isEmpty()) continue;
    const c = bb.getCenter(new THREE.Vector3());
    const size = bb.getSize(new THREE.Vector3());
    const xs = size.x > 0.9 ? [c.x - size.x * 0.32, c.x + size.x * 0.32] : [c.x];
    for (const x of xs) {
      const mat = new THREE.SpriteMaterial({
        map: headlightFlareTex,
        color: lamp.front ? 0xeef7ff : 0xff3a2a,
        transparent: true,
        opacity: lamp.front ? 0.55 : 0.45,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const sp = new THREE.Sprite(mat);
      sp.position.set(x, c.y, c.z + (lamp.front ? -0.03 : 0.03));
      sp.scale.set(lamp.front ? 0.8 : 0.55, lamp.front ? 0.5 : 0.35, 1);
      lampFlareGroup.add(sp);
      lampFlareSprites.push(sp);
    }
  }
}

function mapMaterial(material, mesh, id, rig = activeRig) {
  const matName = (material && material.name) || '';
  if (rig.useAssetMaterials) {
    if (matName === 'zeekr.1') return enhanceMaterialClarity(trackPlateMaterial(material.clone()));
    if (matName === rig.glassMat && !tintedGlassMats.includes(material)) {
      tintedGlassMats.push(material);
    }
    return enhanceMaterialClarity(material);
  }
  if (matName === rig.paintMat) {
    return paint;
  }

  if (matName === 'glass') {
    if (rig.clearLensIds.has(id)) {
      return new THREE.MeshPhysicalMaterial({
        name: 'clear_lens',
        color: 0xffffff,
        roughness: 0.03,
        metalness: 0.05,
        clearcoat: 1.0,
        clearcoatRoughness: 0.02,
        transparent: true,
        opacity: 0.24,
        depthWrite: false,
        envMapIntensity: 1.85,
        side: THREE.DoubleSide,
      });
    }
    if (rig.mirrorLensIds.has(id)) {
      const m = new THREE.MeshPhysicalMaterial({
        name: 'mirror_signal_lens',
        color: 0xffe4b8,
        emissive: 0xff9d00,
        emissiveIntensity: 0,
        roughness: 0.08,
        metalness: 0.1,
        transparent: true,
        opacity: 0.72,
        depthWrite: false,
      });
      mirrorSignalMats.push(m);
      return m;
    }
    const tinted = new THREE.MeshPhysicalMaterial({
      name: 'tinted_glass',
      color: 0x04080d,
      roughness: 0.03,
      metalness: 0.12,
      clearcoat: 1.0,
      clearcoatRoughness: 0.015,
      ior: 1.52,
      reflectivity: 1.0,
      transparent: true,
      opacity: 0.82,
      depthWrite: false,
      envMapIntensity: 1.85,
      side: THREE.DoubleSide,
    });
    tintedGlassMats.push(tinted);
    return tinted;
  }

  const isWheelMesh = mesh.name.startsWith(rig.wheelPrefix) || /_(lf|rf|lr|rr)_wheel$/.test(mesh.name);
  const mapped = matName === rig.glossMat
    ? new THREE.MeshPhysicalMaterial({
        name: matName,
        color: 0xdce2ec,
        map: material.map || null,
        roughness: 0.14,
        metalness: 0.36,
        clearcoat: 1.0,
        clearcoatRoughness: 0.03,
        envMapIntensity: 1.15,
        side: THREE.DoubleSide,
      })
    : new THREE.MeshStandardMaterial({
        name: matName,
        color: material.map ? 0xffffff : (material.color || new THREE.Color(0xcccccc)),
        map: material.map || null,
        roughness: 0.48,
        metalness: 0.14,
        side: THREE.DoubleSide,
      });

  if (mapped.map) {
    mapped.map.anisotropy = renderer.capabilities.getMaxAnisotropy();
    mapped.map.colorSpace = THREE.SRGBColorSpace;
    mapped.map.generateMipmaps = true;
    mapped.map.minFilter = THREE.LinearMipmapLinearFilter;
    mapped.map.needsUpdate = true;
  }

  if (matName === rig.tireMat) {
    // Deep matte rubber tires & brake rotor atlas (never metallic plastic!)
    mapped.color.set(0x8c929a);
    mapped.metalness = 0.08;
    mapped.roughness = 0.82;
    mapped.envMapIntensity = 0.32;
  } else if (matName === rig.rimMat) {
    if (isWheelMesh) {
      // CNC machined multi-spoke silver-gunmetal alloy wheels
      mapped.color.set(0xb2bac6);
      mapped.metalness = 0.86;
      mapped.roughness = 0.19;
      mapped.envMapIntensity = 1.45;
    } else {
      // Satin piano black grille, window trim, pillars, lower splitter
      mapped.color.set(0xa6aeb9);
      mapped.metalness = 0.28;
      mapped.roughness = 0.26;
      mapped.envMapIntensity = 0.95;
    }
  } else if (matName.startsWith('mesh_11_') || matName === rig.interiorExtra) {
    // Rich matte-satin cabin leather & trim
    mapped.color.set(0xc8cdd6);
    mapped.metalness = 0.04;
    mapped.roughness = 0.76;
    mapped.envMapIntensity = 0.4;
  } else if (matName === 'zeekr.0' || matName === 'zeekr.1') {
    // License plate crisp matte enamel
    mapped.color.set(0xdde2ea);
    mapped.metalness = 0.1;
    mapped.roughness = 0.42;
    mapped.envMapIntensity = 0.65;
    if (matName === 'zeekr.1') {
      trackPlateMaterial(mapped);
    }
  }

  return mapped;
}

function clearMountedVehicle() {
  for (const materials of Object.values(garageFinishMaterials)) {
    for (const material of materials.keys()) if (material !== paint) material.dispose();
    materials.clear();
  }
  paint.color.set('#05070b');
  while (mountedCarMeshes.length) {
    const m = mountedCarMeshes.pop();
    if (m.parent) m.parent.remove(m);
    if (m.geometry) m.geometry.dispose();
  }
  for (const lamp of lamps) lamp.material.dispose();
  lamps.length = 0;
  while (lampFlareGroup.children.length) {
    const sp = lampFlareGroup.children[lampFlareGroup.children.length - 1];
    lampFlareGroup.remove(sp);
    sp.material.dispose();
  }
  lampFlareSprites.length = 0;
  renderedLights = null;
  mirrorSignalMats.length = 0;
  tintedGlassMats.length = 0;
  for (const material of plateMaterials) material.dispose();
  plateMaterials.length = 0;
  plateHitMeshes.length = 0;
  windows.length = 0;
  originalPlateMap = null;
}

function reconfigureRigPivots(rig) {
  activeRig = rig;
  chargingRig?.setVehicleLayout(rig?.id || '');
  hoodPivot.position.set(...rig.hoodPivotPos);
  hoodPivot.rotation.set(0, 0, 0);
  // 机舱盖板：按自适配推出来的机盖包围盒摆位置/缩放（原来摆死在君越的坐标上，换车型会飘在外面）
  if (Array.isArray(rig.hoodBox) && rig.hoodBox.length === 6) {
    const [hx0, hy0, hz0, hx1, hy1, hz1] = rig.hoodBox;
    const hw = Math.max(0.4, hx1 - hx0), hl = Math.max(0.4, hz1 - hz0);
    engineBayGroup.position.set((hx0 + hx1) / 2, hy0 - 0.13, (hz0 + hz1) / 2 + 0.03);
    engineBayGroup.scale.set(hw / 1.54, 1, hl / 1.09);
  } else {
    engineBayGroup.position.set(0, 0, 0);
    engineBayGroup.scale.set(1, 1, 1);
  }
  trunkPivot.position.set(...rig.trunkPivotPos);
  trunkPivot.rotation.set(0, 0, 0);
  sunroofBasePos.set(...rig.sunroofBasePos);
  sunroofPivot.position.copy(sunroofBasePos);
  for (const [wk, wdef] of Object.entries(rig.wheelDefs)) {
    if (wheelPivots[wk]) {
      wheelPivots[wk].position.set(...wdef.pos);
      wheelPivots[wk].rotation.set(0, 0, 0);
    }
  }
  for (const [k, d] of Object.entries(rig.doorDefs)) {
    if (doors[k]) {
      doors[k].p.position.set(d.x, 0, d.z);
      doors[k].p.rotation.set(0, 0, 0);
      doors[k].sign = d.sign;
      doors[k].slide = Boolean(d.slide);
      doors[k].slideProgress = 0;
      doors[k].baseX = d.x;
      doors[k].baseZ = d.z;
      doors[k].slideDist = Number.isFinite(d.slideDist) ? d.slideDist : 0.95;
      doors[k].target = state.doors[k] ? (d.slide ? 1 : d.sign) : 0;
    }
    if (d.mirrorPivot && mirrors[k]) {
      mirrors[k].p.position.set(d.mirrorPivot[0] - d.x, d.mirrorPivot[1], d.mirrorPivot[2] - d.z);
    }
  }
  // Update TPMS 3D wheel marker positions for current car wheelbase
  const tMap = { lf: rig.wheelDefs.lf.pos, rf: rig.wheelDefs.rf.pos, lr: rig.wheelDefs.lr.pos, rr: rig.wheelDefs.rr.pos };
  for (const t of tpms3dDefs) {
    const wp = tMap[t.key];
    if (wp) t.pos.set(wp[0] * 1.04, wp[1] + 0.1, wp[2]);
  }
}

function isBakedShadowMesh(mesh) {
  const names = [mesh.name, mesh.parent?.name, ...(Array.isArray(mesh.material) ? mesh.material : [mesh.material]).map(m => m?.name)];
  if (!names.some(n => typeof n === 'string' && /shadow/i.test(n))) return false;
  const count = mesh.geometry?.getAttribute?.('position')?.count ?? 0;
  return count > 0 && count <= 64;
}

function meshIdFromName(rawName) {
  const s = String(rawName || '');
  const m = s.match(/^mesh_\d+_(\d+)_nr/);
  if (m) return Number(m[1]);
  if (/^\d+$/.test(s)) return Number(s);
  return s || -1;
}

// 通用对齐：把整车包围盒对齐到标准坐标（底部 y=-baseRootY、居中、必要时按长度缩放）
function modelBoxAlignment(box) {
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z);
  const scale = (maxDim > 0 && (maxDim < 2.5 || maxDim > 8.0)) ? (4.85 / maxDim) : 1;
  const offY = -baseRootY - box.min.y * scale;
  const offX = Math.abs(center.x * scale) > 0.2 ? -center.x * scale : 0;
  const offZ = Math.abs(center.z * scale) > 0.4 ? -center.z * scale : 0;
  if (scale === 1 && Math.abs(offY) <= 0.05 && offX === 0 && offZ === 0) return null;
  return new THREE.Matrix4().makeTranslation(offX, offY, offZ)
    .multiply(new THREE.Matrix4().makeScale(scale, scale, scale));
}

// 场景里所有网格的世界包围盒（排除烘焙阴影小片）
function sceneMeshWorldBox(obj) {
  obj.updateWorldMatrix(true, true);
  const box = new THREE.Box3();
  obj.traverse(o => {
    if (!o.isMesh || !o.geometry || isBakedShadowMesh(o)) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    if (o.geometry.boundingBox && !o.geometry.boundingBox.isEmpty()) {
      box.union(o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld));
    }
  });
  return box;
}

// 已挂载网格的几何包围盒并集
function mountedGeometryBox(meshes) {
  const box = new THREE.Box3();
  for (const m of meshes) {
    if (!m.geometry) continue;
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
    if (m.geometry.boundingBox && !m.geometry.boundingBox.isEmpty()) box.union(m.geometry.boundingBox);
  }
  return box;
}

function mountVehicleObject(obj, rig, isInitialBoot = false) {
  finishVehicleArrival();
  syncRealControlHighlights();
  clearMountedVehicle();
  if (rig && rig.assetPreview) {
    // 先按整车包围盒把模型对齐到标准坐标，再做自适配推理 ——
    // 否则枢轴坐标(门/轮/机盖…)会落在“对齐前”的坐标系里，动画时零件会飞。
    const alignMatrix = modelBoxAlignment(sceneMeshWorldBox(obj));
    if (alignMatrix) {
      obj.applyMatrix4(alignMatrix);
      obj.updateWorldMatrix(true, true);
    }
  }
  rig = inferModelRig(rig, obj);
  reconfigureRigPivots(rig);

  const meshes = [];
  if (rig.assetPreview) obj.updateWorldMatrix(true, true);
  obj.traverse(o => {
    if (!o.isMesh) return;
    if (rig.assetPreview && isBakedShadowMesh(o)) return;
    meshes.push(o);
  });

  const anchors = {};
  const nativePlates = new Set();
  for (const mesh of meshes) {
    if (rig.assetPreview) mesh.geometry = bakeWorldGeometry(mesh.geometry, mesh.matrixWorld);
    const rawName = (rig.useOriginalNodeNames && mesh.userData.name) || mesh.name || (mesh.parent && mesh.parent.name) || '';
    const id = mesh.uuid;
    const materialId = meshIdFromName(rawName);
    if (/^(?:trunk_)?body_plate$/i.test(rawName) || mesh.material?.name === 'plate' ||
        (Array.isArray(rig.mapping?.plateNodes) && rig.mapping.plateNodes.includes(rawName))) {
      collectPlateAnchors(mesh.geometry, anchors);
      mesh.geometry.dispose();
      continue;
    }
    const glassMat = rig.glassMat || 'glass';
    const isGlass = Array.isArray(mesh.material)
      ? mesh.material.some(m => m && m.name === glassMat)
      : mesh.material && mesh.material.name === glassMat;
    const multiMaterial = Array.isArray(mesh.material);
    const mapMeshMaterial = source => {
      const mapped = mapMaterial(source, mesh, materialId, rig);
      const front = matchesModelMaterial(rig.lights?.front, source, mesh);
      const rear = matchesModelMaterial(rig.lights?.rear, source, mesh);
      if (mapped.emissive) {
        if (front && rear && !multiMaterial) return splitLampMesh(mesh, mapped);
        if (Boolean(front) !== Boolean(rear)) return createLampMaterial(mapped, Boolean(front), mesh);
      }
      const zone = Object.keys(garageFinishMaterials).find(key => matchesModelMaterial(rig.finishMaterials?.[key], source, mesh));
      return zone ? trackGarageMaterial(zone, mapped === source ? mapped.clone() : mapped) : mapped;
    };
    mesh.material = multiMaterial ? mesh.material.map(mapMeshMaterial) : mapMeshMaterial(mesh.material);
    mesh.castShadow = !isGlass;
    mesh.receiveShadow = !isGlass;
    mesh.position.set(0, 0, 0);
    mesh.rotation.set(0, 0, 0);
    mesh.scale.set(1, 1, 1);
    mountedCarMeshes.push(mesh);

    if (/^zeekr/.test(rawName) || plateMaterials.includes(mesh.material)) {
      const nativeFace = plateMaterials.includes(mesh.material);
      if (!nativeFace) collectPlateAnchors(mesh.geometry, anchors);
      plateHitMeshes.push(mesh);
      const rear = mesh.geometry.boundingBox.getCenter(new THREE.Vector3()).z > 0;
      if (nativeFace) nativePlates.add(rear ? 'rear' : 'front');
      if (rear) {
        trunkPivot.add(mesh);
        mesh.position.sub(trunkPivot.position);
      } else root.add(mesh);
      continue;
    }

    // 1. Check 4 wheels
    let wheelAttached = false;
    for (const [wk, wdef] of Object.entries(rig.wheelDefs)) {
      const wheelHit = wdef.ids.includes(id);
      if (wheelHit) {
        const wp = wheelPivots[wk];
        wp.add(mesh);
        mesh.position.sub(wp.position);
        wheelAttached = true;
        break;
      }
    }
    if (wheelAttached) continue;

    // 2. Check engine hood
    if (rig.hoodIds.has(id)) {
      hoodPivot.add(mesh);
      mesh.position.sub(hoodPivot.position);
      continue;
    }

    // 3. Check trunk lid
    if (rig.trunkIds.has(id)) {
      trunkPivot.add(mesh);
      mesh.position.sub(trunkPivot.position);
      continue;
    }

    // 4. Check panoramic sunroof
    if (rig.sunroofIds.has(id)) {
      sunroofPivot.add(mesh);
      mesh.position.sub(sunroofPivot.position);
      continue;
    }

    // 5. Check side mirrors (child of front doors)
    let attached = false;
    for (const [k, def] of Object.entries(rig.doorDefs)) {
      if (def.mirrorIds && def.mirrorIds.includes(id)) {
        const mp = mirrors[k].p;
        mp.add(mesh);
        mesh.position.set(-def.mirrorPivot[0], -def.mirrorPivot[1], -def.mirrorPivot[2]);
        attached = true;
        break;
      }
    }
    if (attached) continue;

    // 6. Check 4 doors & door windows
    for (const [k, def] of Object.entries(rig.doorDefs)) {
      if (def.ids.includes(id)) {
        doors[k].p.add(mesh);
        mesh.position.sub(doors[k].p.position);
        if (def.windowIds?.includes(id)) {
          windows.push({
            key: k,
            mesh,
            sign: def.sign,
            basePos: mesh.position.clone(),
            currentDrop: 0,
          });
        }
        attached = true;
        break;
      }
    }
    if (!attached) {
      root.add(mesh);
    }
  }

  buildLampFlares(rig);
  const carBox = mountedGeometryBox(mountedCarMeshes);
  for (const side of ['front', 'rear']) {
    if (carBox.isEmpty() || nativePlates.has(side)) continue;
    const plate = mountPlate(side, carBox, anchors[side], root, trunkPivot, rig.mapping?.plates?.[side]);
    mountedCarMeshes.push(plate);
    plateHitMeshes.push(plate);
    plateMaterials.push(plate.material);
  }
  vehicleFraming.capture(mountedCarMeshes);
  chargingRig?.attachToVehicle({
    modelId: rig.id,
    modelName: accountBinding.modelName || `${rig.brand || ''} ${rig.series || ''} ${rig.trim || ''}`.trim(),
    carBox,
    carMeshes: mountedCarMeshes,
  });
  applySavedGarageColors(rig.id);
  state.ready = true;
  renderer.shadowMap.needsUpdate = true;
  if (loadingOverlay) loadingOverlay.hidden = true;
  if (modelLoadPlaceholder) modelLoadPlaceholder.hidden = true;
  applyCustomPlate(loadSavedPlateConfig(), false);
  queueWidgetArtwork();
  buildInteractiveHotspots();
  syncUIState();
  if (isInitialBoot) {
    void startIntroReveal();
  }
}

function parseGlbArrayBuffer(arrayBuffer) {
  return new Promise((resolve, reject) => {
    new GLTFLoader().parse(arrayBuffer, '', gltf => resolve(gltf.scene), reject);
  });
}

let modelLoadBusy = false;
let activeModelRevision = null;
function appearanceMappingChanged(rig) {
  return JSON.stringify(activeRig.finishMaterials || {}) !== JSON.stringify(rig?.finishMaterials || {}) ||
    JSON.stringify(activeRig.mapping || {}) !== JSON.stringify(rig?.mapping || {}) ||
    JSON.stringify(activeRig.lights || {}) !== JSON.stringify(rig?.lights || {}) ||
    JSON.stringify(activeRig.slidingDoors || []) !== JSON.stringify(rig?.slidingDoors || []) ||
    activeRig.slideDistance !== rig?.slideDistance;
}

async function loadVehicleModelById(modelId, isInitialBoot = false, catalog) {
  if (modelLoadBusy) return false;
  modelLoadBusy = true;
  try {
    if (catalog === undefined && !isInitialBoot) await refreshGarageCatalog();
    catalog ??= garageCatalogRows;
    let rig = MODEL_RIGS[modelId];
    if (!rig && isInitialBoot && await hasCachedModelGlb(modelId)) {
      rig = { ...DEFAULT_RIG, id: modelId };
    }
    if (!rig) return false;
    if (!state.ready && modelLoadStatus) modelLoadStatus.textContent = '正在准备云端 3D 车型…';
    if (retryModelLoadBtn) retryModelLoadBtn.disabled = true;
    if (loadingOverlay && (!state.ready || !garageModal || garageModal.hidden)) {
      loadingOverlay.hidden = false;
      const lt = loadingOverlay.querySelector('.loader-text');
      if (lt) lt.textContent = '正在准备云端 3D 车型…';
    }
    let gltfScene;
    let revision;
    const buf = await fetchOrLoadCloudModelGlb(rig.id, appLicense.requestModelTicket, (pct, fromCache) => {
      if (garageModal && !garageModal.hidden) {
        const status = document.querySelector('#garagePickerStatus');
        if (status) status.textContent = fromCache ? '正在打开已缓存的车模…' : `正在下载 3D 车型 ${pct}%…`;
      }
      if (!loadingOverlay) return;
      const lt = loadingOverlay.querySelector('.loader-text');
      if (lt) lt.textContent = fromCache ? '正在加载已缓存车型…' : `正在下载 3D 车型 ${pct}%…`;
        if (!state.ready && modelLoadStatus) modelLoadStatus.textContent = lt?.textContent || '正在加载车模…';
    }, {
      catalog,
      onRevision: value => { revision = value; },
      validateDownload: async buffer => { gltfScene = await parseGlbArrayBuffer(buffer); },
    });
    const latestRig = MODEL_RIGS[modelId] || rig;
    if (!state.ready || activeRig.id !== modelId || activeModelRevision !== revision || appearanceMappingChanged(latestRig) || isInitialBoot) {
      mountVehicleObject(gltfScene || await parseGlbArrayBuffer(buf), latestRig, isInitialBoot);
      activeModelRevision = revision;
    } else if (loadingOverlay) {
      loadingOverlay.hidden = true;
    }
    return true;
  } catch (err) {
    console.error('[ModelLoader]', err);
    if (!state.ready) {
      if (modelLoadStatus) modelLoadStatus.textContent = err?.message || '车模暂时无法加载，请检查网络后重试';
      if (modelLoadPlaceholder) modelLoadPlaceholder.hidden = false;
    }
    if (loadingOverlay) loadingOverlay.hidden = true;
    showToast(`模型切换失败：${err?.message || '请检查网络'}`);
    return false;
  } finally {
    modelLoadBusy = false;
    if (retryModelLoadBtn) retryModelLoadBtn.disabled = false;
  }
}

async function loadShowroomModelIfNeeded() {
  if (!appLicense.getSummary().active) return;
  await refreshGarageCatalog();
  if (state.ready || modelLoadBusy) return;
  const manual = localStorage.getItem(MODEL_MANUAL_VIN_KEY);
  const matched = !manual && matchCarModelFromOnStar(accountBinding || {});
  if (matched || !MODEL_RIGS[currentModelId]) {
    currentModelId = matched || preferredModelId(garageCatalog, DEFAULT_MODEL_ID);
    syncModelHeaderLabels();
  }
  await loadVehicleModelById(currentModelId, false, garageCatalogRows);
}

retryModelLoadBtn?.addEventListener('click', async () => {
  try {
    await appLicense.verify(false);
    await loadShowroomModelIfNeeded();
  } catch (err) {
    if (isLicenseError(err)) openLicenseGateModal(err.message);
    else showToast(err.message);
  }
});

// ---------- Automatic 3D Model Matching from OnStar Vehicle Metadata (perm_token -> real car) ----------
const MODEL_MANUAL_VIN_KEY = 'buick_car_model_manual_vin_v1';

function matchCarModelFromOnStar(vehicle) {
  return selectCatalogModel(garageCatalog, vehicle, vehicleDefaults.legacyVinSeries);
}

async function autoSelectVehicleModelByOnStar({ modelName: reportedName = '', vin = '' } = {}, forceOnLogin = false) {
  const matchedId = matchCarModelFromOnStar({ modelName: reportedName, vin });
  if (!matchedId || !MODEL_RIGS[matchedId]) {
    if (forceOnLogin) void loadShowroomModelIfNeeded();
    return false;
  }

  const cleanVin = String(vin || '').trim().toUpperCase();
  const manualVin = localStorage.getItem(MODEL_MANUAL_VIN_KEY) || '';
  // Respect user's manual Garage pick for the same vehicle; reset when logging in with a new perm_token/VIN
  if (manualVin && (manualVin === cleanVin || (!cleanVin && manualVin === 'manual'))) {
    return false;
  }
  if (forceOnLogin) {
    try { localStorage.removeItem(MODEL_MANUAL_VIN_KEY); } catch {}
  }

  if (state.ready && matchedId === currentModelId && activeRig && activeRig.id === matchedId) {
    return false;
  }

  const meta = garageModel(matchedId);
  const ok = await loadVehicleModelById(matchedId, false);
  if (ok) {
    currentModelId = matchedId;
    try { localStorage.setItem(MODEL_STORAGE_KEY, matchedId); } catch {}
    syncModelHeaderLabels();
    renderGarageModels();
    if (meta) {
      showToast(`已根据安吉星车型自动匹配：${modelName(meta)}`);
      addActionLog(`按安吉星车型自动切换 3D 车模：${modelName(meta)}`, 'ok');
    }
    return true;
  }
  return false;
}

// ---------- Initial 3D Vehicle Boot ----------
(async () => {
  await Promise.resolve(); // Wait for top-level declarations (currentModelId / garageCatalog) to finish initializing
  const autoMatched = matchCarModelFromOnStar({ modelName: accountBinding.modelName, vin: accountBinding.vin });
  const manualVin = localStorage.getItem(MODEL_MANUAL_VIN_KEY) || '';
  const savedModel = localStorage.getItem('buick_car_model_v1') || '';

  let targetId = preferredModelId(garageCatalog, DEFAULT_MODEL_ID);
  const savedModelAvailable = savedModel && (MODEL_RIGS[savedModel] || await hasCachedModelGlb(savedModel));
  if (manualVin && savedModelAvailable) {
    targetId = savedModel;
  } else if (autoMatched && MODEL_RIGS[autoMatched]) {
    targetId = autoMatched;
    currentModelId = targetId;
    try { localStorage.setItem('buick_car_model_v1', targetId); } catch {}
  } else if (savedModelAvailable) {
    targetId = savedModel;
  }
  currentModelId = targetId;
  syncModelHeaderLabels();

  if (await hasCachedModelGlb(targetId) && await loadVehicleModelById(targetId, true)) {
    return;
  }
  if (modelLoadPlaceholder) modelLoadPlaceholder.hidden = false;
  void startIntroReveal();
})();

// ---------- Vehicle Control Actions (Real-Time 3D Linkage) ----------
function triggerSignalFlash(pulses = 2) {
  state.signalPulsePeriod = 340;
  state.signalPulseUntil = performance.now() + pulses * 340;
}

let bannerAutoHideTimer = null;
function setBanner(text, mode = 'ok', persistent = false) {
  if (!syncBanner) return;
  clearTimeout(bannerAutoHideTimer);
  if (syncMsg) syncMsg.textContent = text;
  if (syncDot) {
    syncDot.className = 'sync-dot' + (mode === 'busy' ? ' busy' : mode === 'alert' ? ' alert' : '');
  }
  syncBanner.hidden = false;
  if (!persistent && mode !== 'busy') {
    const delay = mode === 'alert' ? 3200 : 2400;
    bannerAutoHideTimer = setTimeout(() => {
      if (syncBanner) syncBanner.hidden = true;
    }, delay);
  }
}

function syncUIState() {
  const bound = isBound();

  // Driving Speed HUD: strictly hidden when parked (0 km/h) so stage stays completely clean!
  const isDrivingActive = state.currentSpeedKmh >= 2.5 || state.targetSpeedKmh >= 2.5;

  // Home/control status always follows the real vehicle, never local 3D showroom demo state.
  const realLocked = realVehicleStatus.locked;
  const realWindowsOpen = realWindowOpenState();
  const realTrunkOpen = realVehicleStatus.trunkOpen;
  const realEngineOn = realVehicleStatus.engineOn;
  const realHornActive = realVehicleStatus.hornActive;
  const realSunroofOpen = realVehicleStatus.sunroofOpen;
  const realDoorOpen = realDoorOpenState();

  // Stage badges: switch lock badge to "行驶中" whenever vehicle is moving!
  const badgeLock = document.querySelector('#badgeLock');
  const badgeLockText = document.querySelector('#badgeLockText');
  if (badgeLock) {
    badgeLock.hidden = !bound && !isDrivingActive;
    if (badgeLockText) {
      badgeLockText.textContent = isDrivingActive ? '行驶中'
        : realLocked === true ? '已上锁'
        : realLocked === false ? '已解锁'
        : '车锁';
    }
    badgeLock.classList.toggle('on', isDrivingActive || realLocked === false);
  }
  const setHidden = (sel, show, active = true) => {
    const el = document.querySelector(sel);
    if (!el) return;
    el.hidden = !show;
    if (active) el.classList.add('on');
  };
  setHidden('#badgeEngine', bound && realEngineOn === true);
  const effCharge = getEffectiveChargingState();
  const chargeUi = formatChargingSummary(effCharge);
  const badgeCharging = document.querySelector('#badgeCharging');
  const badgeChargingText = document.querySelector('#badgeChargingText');
  if (badgeCharging) {
    const showChargeBadge = Boolean((effCharge.charging || effCharge.full) && !isDrivingActive);
    badgeCharging.hidden = !showChargeBadge;
    badgeCharging.classList.toggle('is-dc', effCharge.charging && effCharge.tier === 'dc');
    if (badgeChargingText && showChargeBadge) {
      badgeChargingText.textContent = `${effCharge.demo ? '演示 · ' : ''}${chargeUi.badgeText || '充电中'}`;
    }
  }
  const demoChargeBtn = document.querySelector('#demoChargingBtn');
  if (demoChargeBtn) {
    demoChargeBtn.classList.toggle('active', state.chargingDemo !== 'off');
    demoChargeBtn.textContent = state.chargingDemo === 'ac'
      ? '⚡ 慢充演示'
      : state.chargingDemo === 'dc'
        ? '⚡⚡ 快充演示'
        : '⚡ 充电特效';
  }
  setHidden('#badgeWindow', bound && realWindowsOpen === true);
  setHidden('#badgeSunroof', bound && realSunroofOpen === true);
  setHidden('#badgeTrunk', bound && realTrunkOpen === true);
  setHidden('#badgeHorn', bound && realHornActive === true, false);

  if (speedHud) {
    speedHud.hidden = !isDrivingActive;
    if (speedHudVal) speedHudVal.textContent = String(Math.round(state.currentSpeedKmh));
    if (speedHudMeta) {
      if (state.driveMode === 'gps') {
        const acc = state.gpsAccuracyM != null ? ` · ±${Math.round(state.gpsAccuracyM)}m` : '';
        speedHudMeta.textContent = `GPS 实速${acc}`;
      } else if (state.driveMode === 'gps_sim') {
        speedHudMeta.textContent = `GPS 模拟车速`;
      } else if (state.driveMode === 'telemetry') {
        speedHudMeta.textContent = state.telemetryDriving ? '安吉星 · 实车行驶中' : '里程感知行驶';
      } else {
        speedHudMeta.textContent = `实时车速`;
      }
    }
  }
  if (gpsSpeedBtn) {
    gpsSpeedBtn.classList.toggle('active', state.gpsWatching);
    const gl = document.querySelector('#gpsBtnLabel');
    if (gl) gl.textContent = state.gpsWatching ? 'GPS中' : 'GPS';
    else gpsSpeedBtn.textContent = state.gpsWatching ? 'GPS中' : 'GPS';
  }
  if (gpsSimToggleBtn) {
    gpsSimToggleBtn.classList.toggle('active', state.driveMode === 'gps_sim');
  }
  if (gpsSimPanel) {
    gpsSimPanel.hidden = state.driveMode !== 'gps_sim';
  }

  // Quick round buttons (iBuick)
  const ql = document.querySelector('#quickLockBtn');
  const qll = document.querySelector('#quickLockLabel');
  if (ql && qll) {
    ql.classList.toggle('active', bound && realLocked === false);
    qll.textContent = !bound ? '车锁' : realLocked === true ? '已上锁' : realLocked === false ? '已解锁' : '车锁';
  }
  const qw = document.querySelector('#quickWinBtn');
  const qwl = document.querySelector('#quickWinLabel');
  if (qw && qwl) {
    qw.classList.toggle('active', bound && realWindowsOpen === true);
    qwl.textContent = bound && realWindowsOpen === true ? '窗已开' : '车窗';
  }
  const qt = document.querySelector('#quickTrunkBtn');
  const qtl = document.querySelector('#quickTrunkLabel');
  if (qt && qtl) {
    qt.classList.toggle('active', bound && realTrunkOpen === true);
    qtl.textContent = bound && realTrunkOpen === true ? '尾门已开' : '后备箱';
  }
  const qh = document.querySelector('#quickHornBtn');
  if (qh) qh.classList.toggle('active', bound && realHornActive === true);
  const qst = document.querySelector('#quickStartBtn');
  const qstl = document.querySelector('#quickStartLabel');
  if (qst && qstl) {
    qst.classList.toggle('active', bound && realEngineOn === true);
    qstl.textContent = bound && realEngineOn === true ? '运行中' : '远程启动';
  }
  applyFeatureVisibility();

  // Flagship 2x5 OnStar tiles + 3D Showcase Pills active state
  const tileStates = {
    lock: bound && realLocked === true,
    unlock: bound && realLocked === false,
    start: bound && realEngineOn === true,
    cancelStart: false,
    openWindows: bound && realWindowsOpen === true,
    closeWindows: false,
    openTrunk: bound && realTrunkOpen === true,
    closeTrunk: false,
    horn: bound && realHornActive === true,
    stopHorn: false,
    lights: state.lightsOn,
    sunroof: bound && realSunroofOpen === true,
    lf: state.doors.lf,
    rf: state.doors.rf,
    lr: state.doors.lr,
    rr: state.doors.rr,
    demoHood: state.hoodOpen,
    demoTrunk: state.trunkOpen,
    demoSunroof: state.sunroofOpen,
    demoWindows: state.windowsOpen,
    demoWinLf: state.doorWindows.lf,
    demoWinRf: state.doorWindows.rf,
    demoWinLr: state.doorWindows.lr,
    demoWinRr: state.doorWindows.rr,
    demoMirrors: !state.mirrorsFolded,
    demoAllOpen:
      state.doors.lf &&
      state.doors.rf &&
      state.doors.lr &&
      state.doors.rr &&
      state.hoodOpen &&
      state.trunkOpen &&
      state.sunroofOpen,
  };
  for (const [act, on] of Object.entries(tileStates)) {
    document.querySelectorAll(`[data-act="${act}"]`).forEach(el => {
      if (el.classList.contains('onstar-tile') || el.classList.contains('chip-btn') || el.classList.contains('demo-pill-btn')) {
        el.classList.toggle('active', Boolean(on));
      }
    });
  }

  // Control Tab Segmented View Capsule Active State
  document.querySelectorAll('.seg-view-btn').forEach(btn => {
    const v = btn.dataset.view;
    const isAct = (v === 'front' && (state.activeView === 'front' || state.activeView === 'home')) || state.activeView === v;
    btn.classList.toggle('active', isAct);
  });

  // 3D Hotspot / Cabin / Health Ribbon / Home Bento UI Sync
  cabinTopBtn?.classList.toggle('active', state.inCabin);
  if (cabinFloatBar) cabinFloatBar.hidden = !state.inCabin;
  stageWrap?.classList.toggle('tpms-mode', state.showTpms && !state.inCabin);

  const hhl1 = document.querySelector('#homeHealthLine1');
  const hhd = document.querySelector('#homeHealthDot');
  if (hhl1) {
    if (!bound) {
      hhl1.textContent = '待同步车况';
      if (hhd) hhd.style.background = 'var(--text-muted)';
    } else if (realDoorOpen === true || realWindowsOpen === true || realTrunkOpen === true) {
      hhl1.textContent = '有门窗/尾门未关';
      if (hhd) hhd.style.background = 'var(--warning)';
    } else if (realDoorOpen === false && realWindowsOpen === false && realTrunkOpen === false) {
      hhl1.textContent = '四门四窗全关';
      if (hhd) hhd.style.background = 'var(--success)';
    } else {
      hhl1.textContent = '车况待同步';
      if (hhd) hhd.style.background = 'var(--text-muted)';
    }
  }

  const ribbon = document.querySelector('#healthStatusRibbon');
  if (ribbon) {
    const mkItem = (ok, txt, muted = false) =>
      `<span class="hr-item">${muted ? CHK_CIRCLE_MUTED : ok ? CHK_CIRCLE_OK : CHK_CIRCLE_WARN}<span>${txt}</span></span>`;
    const doorLabel = realDoorOpen === true ? '有车门开启' : realDoorOpen === false ? '四门全部关严' : '四门待同步';
    const windowLabel = realWindowsOpen === true ? '有车窗未关' : realWindowsOpen === false ? '四窗全部关严' : '四窗待同步';
    const trunkLabel = realTrunkOpen === true ? '后备箱已开' : realTrunkOpen === false ? '后备箱已锁' : '后备箱待同步';
    ribbon.innerHTML = !bound
      ? `${mkItem(true, '四门待同步', true)}<span class="hr-sep">·</span>${mkItem(true, '四窗待同步', true)}<span class="hr-sep">·</span>${mkItem(true, '后备箱待同步', true)}`
      : `${mkItem(realDoorOpen === false, doorLabel, realDoorOpen === null)}<span class="hr-sep">·</span>` +
        `${mkItem(realWindowsOpen === false, windowLabel, realWindowsOpen === null)}<span class="hr-sep">·</span>` +
        `${mkItem(realTrunkOpen === false, trunkLabel, realTrunkOpen === null)}`;
  }

  // Diagnostics summary
  if (diagDoorSummary) {
    if (!bound) {
      diagDoorSummary.textContent = '尚未绑定安吉星车辆';
    } else {
      const parts = [];
      if (realLocked === true) parts.push('车门已上锁');
      else if (realLocked === false) parts.push(realDoorOpen === true ? '有车门开启' : '车门已解锁');
      else parts.push('车门状态待同步');
      if (realEngineOn === true) parts.push('引擎运行中');
      if (realHornActive === true) parts.push('闪灯鸣笛中');
      diagDoorSummary.textContent = parts.join(' · ');
    }
  }
}

function updateDoorTarget(k, open) {
  state.doors[k] = open;
  if (doors[k]) doors[k].target = doors[k].slide ? (open ? 1 : 0) : (open ? doors[k].sign * 1.0 : 0);
}

function setAllWindows(open) {
  state.windowsOpen = Boolean(open);
  for (const k of ['lf', 'rf', 'lr', 'rr']) {
    state.doorWindows[k] = Boolean(open);
  }
}

function setMirrorsFolded(folded) {
  state.mirrorsFolded = Boolean(folded);
  for (const m of Object.values(mirrors)) {
    m.target = folded ? m.foldAngle : 0;
  }
}

// Reset the local 3D showroom demo to remembered real vehicle values on app foreground.
function syncPresentationFromRealStatus() {
  const locked = realVehicleStatus.locked;
  if (typeof locked === 'boolean') {
    state.locked = locked;
    setMirrorsFolded(locked);
  }

  for (const key of ['lf', 'rf', 'lr', 'rr']) {
    const open = realVehicleStatus.doors[key];
    updateDoorTarget(key, typeof open === 'boolean' ? open : false);
  }

  const windowKnown = ['lf', 'rf', 'lr', 'rr'].every(key =>
    typeof realVehicleStatus.doorWindows[key] === 'boolean');
  if (windowKnown) {
    for (const key of ['lf', 'rf', 'lr', 'rr']) {
      state.doorWindows[key] = realVehicleStatus.doorWindows[key];
    }
    state.windowsOpen = Object.values(state.doorWindows).some(Boolean);
  } else {
    setAllWindows(realWindowOpenState() === true);
  }

  state.hoodOpen = false;
  state.trunkOpen = realVehicleStatus.trunkOpen === true;
  state.sunroofOpen = realVehicleStatus.sunroofOpen === true;
  if (typeof realVehicleStatus.engineOn === 'boolean') {
    state.engineOn = realVehicleStatus.engineOn;
    state.lightsOn = realVehicleStatus.engineOn;
  }
  syncUIState();
}

function executeAction(action, fromRemote = false) {
  if (!state.ready && action !== 'reset') {
    showToast('3D 车模加载中，请稍候…');
    return;
  }

  switch (action) {
    case 'toggleLock':
      return executeAction(state.locked ? 'unlock' : 'lock', fromRemote);
    case 'toggleWindows':
      return executeAction(state.windowsOpen ? 'closeWindows' : 'openWindows', fromRemote);
    case 'toggleTrunk':
      return executeAction(state.trunkOpen ? 'closeTrunk' : 'openTrunk', fromRemote);
    case 'toggleHorn':
      return executeAction(state.hornActive ? 'stopHorn' : 'horn', fromRemote);
    case 'toggleStart':
      return executeAction(state.engineOn ? 'cancelStart' : 'start', fromRemote);

    case 'unlock': {
      doorStaggerTimers.forEach(t => clearTimeout(t));
      doorStaggerTimers = [];
      state.locked = false;
      setMirrorsFolded(false);
      // Staggered cinematic door opening on unlock: front doors swing open, rear doors follow
      updateDoorTarget('lf', true);
      updateDoorTarget('rf', true);
      doorStaggerTimers.push(
        setTimeout(() => {
          if (!state.locked) {
            updateDoorTarget('lr', true);
            updateDoorTarget('rr', true);
            syncUIState();
          }
        }, 160)
      );
      triggerSignalFlash(2);
      flyCameraTo('home');
      setBanner('车门已解锁 · 外后视镜展开 · 转向灯双闪确认');
      if (!fromRemote) {
        showToast('车门已解锁');
        addActionLog('车门解锁（四门开启+后视镜展开）', 'ok');
      }
      break;
    }
    case 'lock': {
      doorStaggerTimers.forEach(t => clearTimeout(t));
      doorStaggerTimers = [];
      state.locked = true;
      // Locking the vehicle immediately halts telemetry cruise & switches city traffic light to RED!
      if (state.driveMode === 'telemetry') {
        state.telemetryDriving = false;
        state.telemetryDriveUntil = 0;
        state.driveMode = 'off';
        state.targetSpeedKmh = 0;
      }
      Object.keys(doors).forEach(k => updateDoorTarget(k, false));
      setMirrorsFolded(true);
      triggerSignalFlash(1);
      setBanner('车门已上锁 · 四门闭合 · 外后视镜自动折叠');
      if (!fromRemote) {
        showToast('车门已上锁');
        addActionLog('车门上锁（四门闭合+后视镜折叠）', 'ok');
      }
      break;
    }
    case 'start': {
      state.engineOn = true;
      state.lightsOn = true;
      flyCameraTo('front');
      triggerSignalFlash(1);
      setBanner('远程启动已确认 · 日行灯与贯穿尾灯点亮 · 空调预热中', 'busy');
      if (!fromRemote) {
        showToast('远程启动成功');
        addActionLog('远程启动引擎', 'ok');
      }
      break;
    }
    case 'cancelStart': {
      state.engineOn = false;
      state.lightsOn = false;
      setBanner('远程启动已取消 · 引擎熄火待机');
      if (!fromRemote) {
        showToast('已取消远程启动');
        addActionLog('取消远程启动', 'ok');
      }
      break;
    }
    case 'openWindows': {
      setAllWindows(true);
      flyCameraTo('side');
      setBanner('四门车窗已平滑降下');
      if (!fromRemote) addActionLog('车窗开启', 'ok');
      break;
    }
    case 'closeWindows': {
      setAllWindows(false);
      setBanner('四门车窗已全部关闭');
      if (!fromRemote) addActionLog('车窗关闭', 'ok');
      break;
    }
    case 'sunroof': {
      state.sunroofOpen = !state.sunroofOpen;
      flyCameraTo('top');
      setBanner(state.sunroofOpen ? '全景天窗已滑开' : '全景天窗已关闭');
      if (!fromRemote) addActionLog(state.sunroofOpen ? '全景天窗开启' : '全景天窗关闭', 'ok');
      break;
    }
    case 'openTrunk': {
      state.trunkOpen = true;
      flyCameraTo('rear');
      triggerSignalFlash(2);
      setBanner('后备箱已解锁开启 · 机位已聚焦车尾');
      if (!fromRemote) addActionLog('后备箱解锁开启', 'ok');
      break;
    }
    case 'closeTrunk': {
      state.trunkOpen = false;
      triggerSignalFlash(1);
      setBanner('后备箱已闭合上锁');
      if (!fromRemote) addActionLog('后备箱上锁闭合', 'ok');
      break;
    }
    case 'horn': {
      state.hornActive = true;
      state.hornStartedAt = performance.now();
      flyCameraTo('front');
      playCarHorn(2);
      setBanner('闪灯鸣笛寻车中 · 双闪与声波提示激活', 'alert');
      if (!fromRemote) {
        showToast('已触发闪灯鸣笛寻车');
        addActionLog('闪灯鸣笛寻车', 'ok');
      }
      break;
    }
    case 'stopHorn': {
      state.hornActive = false;
      setBanner('已取消闪灯鸣笛');
      if (!fromRemote) {
        showToast('已停止闪灯鸣笛');
        addActionLog('取消闪灯鸣笛', 'ok');
      }
      break;
    }
    case 'lights': {
      if (!state.lightsOn && !lamps.length && !activeRig.customLightBars) {
        showToast('当前车模暂无独立车灯');
        break;
      }
      state.lightsOn = !state.lightsOn;
      setBanner(state.lightsOn ? '展厅迎宾车灯已开启' : '展厅车灯已关闭');
      showToast(state.lightsOn ? '展厅车灯已开启' : '展厅车灯已关闭');
      break;
    }
    case 'lf':
    case 'rf':
    case 'lr':
    case 'rr': {
      const next = !state.doors[action];
      if (next) {
        setMirrorsFolded(false);
      }
      updateDoorTarget(action, next);
      flyCameraTo('side');
      const labels = { lf: '左前门', rf: '右前门', lr: '左后门', rr: '右后门' };
      showToast(`3D 演示：${labels[action]}${next ? '打开' : '关闭'}`);
      break;
    }
    case 'demoHood': {
      state.hoodOpen = !state.hoodOpen;
      flyCameraTo('front');
      showToast(`3D 演示：发动机盖已${state.hoodOpen ? '打开' : '闭合'}`);
      break;
    }
    case 'demoTrunk': {
      state.trunkOpen = !state.trunkOpen;
      flyCameraTo('rear');
      triggerSignalFlash(1);
      showToast(`3D 演示：后备箱已${state.trunkOpen ? '打开' : '闭合'}`);
      break;
    }
    case 'demoSunroof': {
      state.sunroofOpen = !state.sunroofOpen;
      flyCameraTo('top');
      showToast(`3D 演示：全景天窗已${state.sunroofOpen ? '滑开' : '关闭'}`);
      break;
    }
    case 'demoWindows': {
      setAllWindows(!state.windowsOpen);
      flyCameraTo('side');
      showToast(`3D 演示：四门车窗已${state.windowsOpen ? '降下' : '升起'}`);
      break;
    }
    case 'demoWinLf':
    case 'demoWinRf':
    case 'demoWinLr':
    case 'demoWinRr': {
      const k = action.slice(7).toLowerCase();
      toggleSingleWindowDemo(k);
      break;
    }
    case 'demoMirrors': {
      setMirrorsFolded(!state.mirrorsFolded);
      flyCameraTo('front');
      showToast(`3D 演示：外后视镜已${state.mirrorsFolded ? '折叠' : '展开'}`);
      break;
    }
    case 'demoAllOpen': {
      const alreadyAllOpen =
        state.doors.lf && state.doors.rf && state.doors.lr && state.doors.rr &&
        state.hoodOpen && state.trunkOpen && state.sunroofOpen && state.windowsOpen;
      if (alreadyAllOpen) return executeAction('demoAllClose', fromRemote);
      doorStaggerTimers.forEach(t => clearTimeout(t));
      doorStaggerTimers = [];
      state.hoodOpen = true;
      state.trunkOpen = true;
      state.sunroofOpen = true;
      setAllWindows(true);
      state.lightsOn = true;
      setMirrorsFolded(false);
      Object.keys(doors).forEach(k => updateDoorTarget(k, true));
      flyCameraTo('home');
      triggerSignalFlash(2);
      showToast('3D 演示：全车所有可开合部位已展开');
      break;
    }
    case 'demoAllClose': {
      doorStaggerTimers.forEach(t => clearTimeout(t));
      doorStaggerTimers = [];
      state.hoodOpen = false;
      state.trunkOpen = false;
      state.sunroofOpen = false;
      setAllWindows(false);
      state.lightsOn = false;
      state.chargingDemo = 'off';
      setMirrorsFolded(true);
      Object.keys(doors).forEach(k => updateDoorTarget(k, false));
      flyCameraTo('home');
      triggerSignalFlash(1);
      renderHeroEnergy();
      showToast('3D 演示：全车已全部闭合');
      break;
    }
    case 'demoCharging': {
      state.chargingDemo = state.chargingDemo === 'off' ? 'ac' : state.chargingDemo === 'ac' ? 'dc' : 'off';
      if (state.chargingDemo !== 'off') {
        state.driveMode = 'off';
        state.targetSpeedKmh = 0;
        flyCameraTo('home');
        showToast(state.chargingDemo === 'ac'
          ? '3D 充电演示：交流慢充 6.27 kW（再次点击切直流快充）'
          : '3D 充电演示：直流快充 85.4 kW（再次点击关闭）');
      } else {
        showToast('3D 充电特效演示已关闭');
      }
      renderHeroEnergy();
      break;
    }
    case 'reset': {
      flyCameraTo('home');
      showToast('视角已复位');
      break;
    }
  }
  syncUIState();
}

// ---------- OnStar China Direct Only Configuration + Persistent JSON Config & Telemetry ----------
const ACCOUNT_BINDING_STORAGE_KEY = 'buick_onstar_gateway_cfg_v2';
const TELEMETRY_STORAGE_KEY = 'buick_onstar_last_telemetry_v1';
let vehicleWidgetSnapshot = null;
const mobileRelease = mobileReleaseOptions(window.Capacitor?.getPlatform?.(),
  typeof __BUICK_HIDE_ANDROID_INTERCONNECT__ !== 'undefined' && __BUICK_HIDE_ANDROID_INTERCONNECT__);
const TRIP_HISTORY_STORAGE_KEY = 'buick_onstar_trip_history_v1';
let fuelVehicleAverage = null;

function logOnStarDiagnostic(detail, level = 'info') {
  addActionLog(`安吉星续期诊断 v${getActiveVersion()} · ${detail}`, level);
}

rawNativeOnStarClient.onRenewalDiagnostic = ({ source, reason, method, result, status, details = {} }) => {
  const parts = [source, reason, method, result];
  if (status) parts.push(`HTTP ${status}`);
  if (details.credentialFingerprint) {
    const label = method === 'jwt-bearer' ? '提交 assertion' : '提交 refresh_token';
    const expiry = method === 'jwt-bearer'
      ? `，${formatRenewalLifetime(details.assertionSeconds, details.assertionExpiryIssue)}` : '';
    parts.push(`${label} #${details.credentialFingerprint}${expiry}`);
  }
  if (details.accessFingerprint) {
    parts.push(`续期前 access_token #${details.accessFingerprint}，${formatRenewalLifetime(details.accessSeconds)}`);
  } else if (details.accessTokenState) {
    parts.push(details.accessTokenState);
  }
  if (result === '成功') {
    parts.push(`返回 access_token #${details.newAccessFingerprint}，有效期 ${details.newAccessSeconds} 秒`);
    if (details.recoveryUsed) {
      parts.push('已使用保存的凭据重新登录');
    } else {
      if (details.assertionRetainedForTest) {
        const response = details.returnedIdTokenFingerprint ? `#${details.returnedIdTokenFingerprint}` : '未返回';
        parts.push(`响应 id_token ${response}，对照测试保留原 assertion，下次使用 #${details.nextCredentialFingerprint}`);
      } else {
        const label = method === 'jwt-bearer' ? 'id_token' : 'refresh_token';
        parts.push(`${label} ${details.renewalCredentialResponse}，下次使用 #${details.nextCredentialFingerprint}`);
      }
      parts.push(`响应 ${details.returnedRefreshToken ? '已返回' : '未返回'} refresh_token`);
      if (details.returnedIdTokenExpiry) {
        const { seconds, issue } = details.returnedIdTokenExpiry;
        parts.push(`响应 id_token ${formatRenewalLifetime(seconds, issue)}`);
      }
    }
  } else if (result === '失败' && details.accessFingerprint) {
    parts.push(details.oldAccessUsable ? '可继续用原 access_token 发起业务请求' : '未回退到原 access_token');
  }
  for (const [index, attempt] of (details.attempts || []).entries()) {
    const response = attempt.noResponse ? '无响应' : attempt.status ? `HTTP ${attempt.status}` : '状态未知';
    const outcome = [response, attempt.code, attempt.description, `${attempt.elapsedMs} ms`];
    if (attempt.requestId) outcome.push(`请求 ID ${attempt.requestId}`);
    parts.push(`第 ${index + 1} 次 ${outcome.filter(Boolean).join(' / ')}`);
  }
  logOnStarDiagnostic(parts.join(' · '), result === '失败' ? 'err' : 'info');
};

function formatRenewalLifetime(seconds, issue) {
  if (!Number.isFinite(seconds)) return issue ? `剩余有效期未知（${issue}）` : '剩余有效期未知';
  return seconds < 0 ? `已到期 ${Math.abs(seconds)} 秒` : `剩余 ${seconds} 秒`;
}

// 安吉星账号 + 当前绑定车辆（username = idpUserId，permToken = 长期凭据，token = 本机会话）
let accountBinding = {
  username: '',
  permToken: '',
  refreshGrant: '',
  vin: '',
  token: '',
  pin: '',
  lastLocation: null,
};
try {
  const saved = JSON.parse(localStorage.getItem(ACCOUNT_BINDING_STORAGE_KEY) || 'null');
  if (saved && typeof saved === 'object') {
    accountBinding = { ...accountBinding, ...saved,  };
    if (accountBinding.username && accountBinding.token === 'native-direct') {
      const session = accountBinding.accessSession;
      let restored = '未保存访问令牌';
      if (session?.accessToken) {
        restored = session.expiresAt > Date.now() / 1000 ? '已保存未过期的访问令牌' : '保存的访问令牌已到期';
      }
      logOnStarDiagnostic(`启动读取会话 · ${restored}`);
    }
    if (accountBinding.accessSession && !(accountBinding.accessSession.expiresAt > Date.now() / 1000)) {
      delete accountBinding.accessSession;
      localStorage.setItem(ACCOUNT_BINDING_STORAGE_KEY, JSON.stringify(accountBinding));
    }
  }
} catch (e) {}

// ---------- 车型能力（vcvv vehicleFeatureList）→ 按钮显隐 ----------
// 数据没拿到时一律按“支持”处理（全部显示），避免老用户按钮消失。
function currentVehicleFeatures() {
  const rec = loadFeatureCache(accountBinding.vin || '');
  return rec && Array.isArray(rec.features) ? rec : null;
}
function hasFeature(code) {
  const rec = currentVehicleFeatures();
  if (!rec) return true;
  return featureSupported(rec.features, code) === true;
}
function setVehicleFeatures(vin, features, bindBle, source = '') {
  const rec = saveFeatureCache(vin, features, bindBle, source);
  applyFeatureVisibility();
  return rec;
}
window.BuickVehicleFeatures = {
  set: setVehicleFeatures,
  clear: () => { clearFeatureCache(); applyFeatureVisibility(); },
  has: hasFeature,
  current: () => currentVehicleFeatures(),
};

const FEATURE_BUTTON_RULES = [
  ['#quickLockBtn', ['VK_All_Door_Ctrl']],
  ['#quickWinBtn', ['VK_All_Win_Ctrl']],
  ['#quickTrunkBtn', ['VK_Power_Rear_Closure_Ctrl']],
  ['#quickStartBtn', ['VK_Engine_Ctrl']],
  ['#quickHornBtn', ['VK_Locate_Alarm_Ctrl_Low', 'VK_Locate_Alarm_Ctrl_High']],
];
const FEATURE_ACT_RULES = {
  lock: ['VK_All_Door_Ctrl'],
  unlock: ['VK_All_Door_Ctrl'],
  toggleLock: ['VK_All_Door_Ctrl'],
  start: ['VK_Engine_Ctrl'],
  cancelStart: ['VK_Engine_Ctrl'],
  toggleStart: ['VK_Engine_Ctrl'],
  openWindows: ['VK_All_Win_Ctrl'],
  closeWindows: ['VK_All_Win_Ctrl'],
  toggleWindows: ['VK_All_Win_Ctrl'],
  openTrunk: ['VK_Power_Rear_Closure_Ctrl'],
  closeTrunk: ['VK_Power_Rear_Closure_Ctrl'],
  toggleTrunk: ['VK_Power_Rear_Closure_Ctrl'],
  horn: ['VK_Locate_Alarm_Ctrl_Low', 'VK_Locate_Alarm_Ctrl_High'],
  stopHorn: ['VK_Locate_Alarm_Ctrl_Low', 'VK_Locate_Alarm_Ctrl_High'],
  toggleHorn: ['VK_Locate_Alarm_Ctrl_Low', 'VK_Locate_Alarm_Ctrl_High'],
};
const CONTROL_FEATURE_CODES = [
  'VK_All_Door_Ctrl',
  'VK_All_Win_Ctrl',
  'VK_Power_Rear_Closure_Ctrl',
  'VK_Engine_Ctrl',
  'VK_Air_Condition_Ctrl',
  'VK_Locate_Alarm_Ctrl_Low',
  'VK_Locate_Alarm_Ctrl_High',
];
function climateSupported() {
  return isBound() && hasNativeOnStarHttp() &&
    hasAnyFeature(currentVehicleFeatures()?.features || [], ['VK_Air_Condition_Ctrl']) === true;
}

function applyFeatureVisibility() {
  const climateEntry = document.querySelector('#openClimateCockpit');
  if (climateEntry) climateEntry.hidden = !climateSupported();
  // 没登录或能力表里没有任何车控项时一律 fail-open 全部显示，避免老款车型整排按钮消失
  const rec = isBound() ? currentVehicleFeatures() : null;
  const hasControlRules = Boolean(rec && hasAnyFeature(rec.features, CONTROL_FEATURE_CODES) === true);
  const supported = codes => !hasControlRules || hasAnyFeature(rec.features, codes) === true;
  for (const [sel, codes] of FEATURE_BUTTON_RULES) {
    const el = document.querySelector(sel);
    if (el) el.hidden = !supported(codes);
  }
  for (const [act, codes] of Object.entries(FEATURE_ACT_RULES)) {
    document.querySelectorAll(`[data-act="${act}"]`).forEach(el => {
      el.hidden = !supported(codes);
    });
  }
  reflowFeatureVisibilityLayout();
}

// 隐藏功能后重排：首页圆钮按剩余个数均分列宽（6 个时自动缩小），方格奇数个时最后一个占满一行
function reflowFeatureVisibilityLayout() {
  const quickRow = document.querySelector('.quick-round-row');
  if (quickRow) {
    const visible = Array.from(quickRow.children).filter(el => !el.hidden);
    const n = visible.length;
    quickRow.style.gridTemplateColumns = n ? `repeat(${n}, minmax(0, 1fr))` : '';
    quickRow.classList.toggle('many', n >= 6);
    quickRow.hidden = n === 0;
  }
  document.querySelectorAll('.onstar-grid').forEach(grid => {
    const tiles = Array.from(grid.querySelectorAll('.onstar-tile'));
    tiles.forEach(t => t.classList.remove('onstar-tile-wide'));
    const visible = tiles.filter(t => !t.hidden);
    if (visible.length % 2 === 1) visible[visible.length - 1].classList.add('onstar-tile-wide');
    grid.hidden = visible.length === 0;
  });
}

// ---------- 安吉星“可用功能”开关（/sos/package/v1/vehicle_package/avaliableFuncs）→ 能力码 ----------
// 只用安吉星登录态（车控同一套 token）拿能力开关；不用 iBuick 的能力表和登录。
// 例如 remoteHVAC（远程空调）、windowsControl（车窗）、remoteStart（远程启动）等。
const ONSTAR_FUNC_FEATURE_MAP = {
  lock: ['VK_All_Door_Ctrl'],
  unlock: ['VK_All_Door_Ctrl'],
  lockdoor: ['VK_All_Door_Ctrl'],
  unlockdoor: ['VK_All_Door_Ctrl'],
  doorlock: ['VK_All_Door_Ctrl'],
  doorunlock: ['VK_All_Door_Ctrl'],
  remotelock: ['VK_All_Door_Ctrl'],
  remoteunlock: ['VK_All_Door_Ctrl'],
  windowscontrol: ['VK_All_Win_Ctrl'],
  windowcontrol: ['VK_All_Win_Ctrl'],
  remotewindow: ['VK_All_Win_Ctrl'],
  openwindows: ['VK_All_Win_Ctrl'],
  closewindows: ['VK_All_Win_Ctrl'],
  trunklockunlock: ['VK_Power_Rear_Closure_Ctrl'],
  trunkopen: ['VK_Power_Rear_Closure_Ctrl'],
  trunkcontrol: ['VK_Power_Rear_Closure_Ctrl'],
  opentrunk: ['VK_Power_Rear_Closure_Ctrl'],
  closetrunk: ['VK_Power_Rear_Closure_Ctrl'],
  unlocktrunk: ['VK_Power_Rear_Closure_Ctrl'],
  locktrunk: ['VK_Power_Rear_Closure_Ctrl'],
  sunroofcontrol: ['VK_Sunroof_Ctrl'],
  remotestart: ['VK_Engine_Ctrl'],
  enginestart: ['VK_Engine_Ctrl'],
  start: ['VK_Engine_Ctrl'],
  vehiclealert: ['VK_Locate_Alarm_Ctrl_Low', 'VK_Locate_Alarm_Ctrl_High'],
  flashhorn: ['VK_Locate_Alarm_Ctrl_Low', 'VK_Locate_Alarm_Ctrl_High'],
  alert: ['VK_Locate_Alarm_Ctrl_Low', 'VK_Locate_Alarm_Ctrl_High'],
  remotehvac: ['VK_Air_Condition_Ctrl'],
  sethvacsettings: ['VK_Air_Condition_Ctrl'],
  aircondition: ['VK_Air_Condition_Ctrl'],
  hvac: ['VK_Air_Condition_Ctrl'],
  vehiclelocation: ['VK_Vehicle_Location'],
  ovdreport: ['VK_OVD_Report'],
  datarefresh: ['VK_Data_Refresh'],
};
function isOnStarFuncEnabled(val) {
  if (val === true || val === 1) return true;
  if (typeof val === 'string') return /^(true|1|y|yes|on)$/i.test(val.trim());
  return false;
}
function featuresFromOnStarAvailableFuncs(map) {
  if (!map || typeof map !== 'object') return [];
  const codes = new Set();
  for (const [rawKey, val] of Object.entries(map)) {
    if (!isOnStarFuncEnabled(val)) continue;
    const norm = String(rawKey || '').trim().toLowerCase().replace(/[_\-\s]+/g, '');
    const list = ONSTAR_FUNC_FEATURE_MAP[norm];
    if (list) list.forEach(code => codes.add(code));
  }
  return Array.from(codes, featureCode => ({ featureCode, featureValue: 'yes' }));
}
async function refreshVehicleCapabilities(source = '安吉星可用功能') {
  if (!isBound() || !hasNativeOnStarHttp() || vehicleSwitching) return;
  const vin = accountBinding.vin;
  const username = accountBinding.username;
  const prev = currentVehicleFeatures();
  try {
    nativeOnStarClient.configure(accountBinding);
    const map = await nativeOnStarClient.getAvailableFuncs(vin);
    if (accountBinding.vin !== vin || accountBinding.username !== username) return;
    const features = featuresFromOnStarAvailableFuncs(map);
    const hasControl = hasAnyFeature(features, CONTROL_FEATURE_CODES) === true;
    if (!hasControl) {
      // 无任何车控项时保持默认全显示（fail-open），避免老款车型整排按钮消失
      clearFeatureCache();
      applyFeatureVisibility();
      if (map && typeof map === 'object') {
        const rawSummary = Object.entries(map).map(([k, v]) => `${k}=${v}`).slice(0, 18).join(', ').slice(0, 300);
        if (rawSummary) addActionLog(`车型能力未含车控项（已保持默认显示）：${rawSummary}`, 'info');
      }
      return;
    }
    setVehicleFeatures(vin, features, prev ? prev.bindBle !== false : true, 'onstar');
    logOnStarDiagnostic?.(`车型能力已更新 · ${source} · ${features.map(f => f.featureCode).join(',')}`);
  } catch (err) {
    // 拿不到就保持默认全部显示（fail-open）
    console.warn('[features] availableFuncs 获取失败', err?.message || err);
  }
}

function isBound() {
  return Boolean(accountBinding.username && accountBinding.token &&
    (accountBinding.permToken || (accountBinding.token === 'native-direct' && useNativeChinaDirect())));
}

function useNativeChinaDirect() {
  return hasNativeOnStarHttp();
}

const recoveryMessage = '正在连接安吉星';
rawNativeOnStarClient.getRecoveryCredential = (account, vin, onStart) => onStarRecovery.get(account, vin, onStart);
rawNativeOnStarClient.onRecoveryState = state => {
  if (state === 'recovering') setBanner(recoveryMessage, 'busy');
  else if (state === 'recovered' && syncMsg?.textContent === recoveryMessage) setBanner('安吉星连接已恢复');
  else if (state === 'finished' && syncMsg?.textContent === recoveryMessage) syncBanner.hidden = true;
  else if (state === 'rejected') {
    void onStarRecovery.forget(accountBinding.username);
    syncOnStarRecoveryUI();
  }
};
rawNativeOnStarClient.onSessionChanged = ({ username, previousToken, permToken, refreshGrant, accessSession }) => {
  if (!isBound() || !useNativeChinaDirect()) return;
  if (accountBinding.username !== username || accountBinding.permToken !== previousToken) return;
  accountBinding.permToken = permToken;
  if (refreshGrant !== undefined) accountBinding.refreshGrant = refreshGrant;
  accountBinding.accessSession = accessSession;
  try { localStorage.setItem(ACCOUNT_BINDING_STORAGE_KEY, JSON.stringify(accountBinding)); } catch {}
};
void onStarRecovery.flushDeletes();
window.addEventListener('online', () => { void onStarRecovery.flushDeletes(); });

function syncOnStarRecoveryUI() {
  const consentRow = document.getElementById('onstarRecoveryConsentRow');
  const disableBtn = document.getElementById('disableOnStarRecoveryBtn');
  if (consentRow) consentRow.hidden = !hasNativeOnStarHttp();
  if (disableBtn) disableBtn.hidden = !isBound() || !useNativeChinaDirect() || !onStarRecovery.has(accountBinding.username);
}

function getOnStarConnectionLabel() {
  if (!useNativeChinaDirect()) return '中转连接';
  const platform = window.Capacitor?.getPlatform?.();
  if (platform === 'android') return 'android本机直连';
  if (platform === 'ios') return 'iPhone本机直连';
  return '本机直连';
}

const connModeBadge = document.querySelector('#connModeBadge');
const connPillDot = document.querySelector('#connPillDot');
const connPillText = document.querySelector('#connPillText');
const boundVehicleBtn = document.querySelector('#boundVehicleBtn');
const boundVehicleModal = document.querySelector('#boundVehicleModal');
const boundVehicleList = document.querySelector('#boundVehicleList');
const fetchLocationBtn = document.querySelector('#fetchLocationBtn');
const tripRefreshBtn = document.querySelector('#tripRefreshBtn');

// Clicking sync banner when unbound jumps straight to 「我的」 login tab
syncBanner?.addEventListener('click', () => {
  if (!isBound()) {
    switchTab('me');
    showToast('请先在此处填入安吉星凭据并连接');
  }
});

function formatIsoTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

// ---------- Vehicle map and trip playback ----------
const realMapBox = document.querySelector('#realMapBox');
const realMapTiles = document.querySelector('#realMapTiles');
const mapTrackSvg = document.querySelector('#mapTrackSvg');
const mapCarMarker = document.querySelector('#mapCarMarker');
const mapCtrlStack = document.querySelector('#mapCtrlStack');
const mapEmptyMask = document.querySelector('#mapEmptyMask');
const mapStatus = document.querySelector('#locStatusSub');
const mapAttribution = document.querySelector('#mapAttribution');
const mapTileStatus = document.querySelector('#mapTileStatus');
const routeReplay = document.querySelector('#mapReplayTrack');
const mapExpand = document.querySelector('#mapExpand');
const layerButtons = document.querySelectorAll('[data-map-layer]');
const locationMapHost = document.querySelector('#locationMapHost');
const tripMapHost = document.querySelector('#tripMapHost');
const mapSheet = document.querySelector('#mapSheet');
const mapSheetPanel = document.querySelector('#mapSheetPanel');
const mapSheetHost = document.querySelector('#mapSheetHost');
const mapTripProgress = document.querySelector('#mapTripProgress');
const mapTripSummary = document.querySelector('#mapTripSummary');
const mapTripPlayback = document.querySelector('#mapTripPlayback');
const tileImages = new Map();
let locationMapPreview;

const mapView = {
  carLat: null,
  carLon: null,
  carGps: null,
  locationStatus: '',
  camera: null,
  layer: 'road',
  trackPoints: [],
  satelliteTrack: [],
  progress: 1,
  tripActive: false,
  trip: null,
  tripMessage: '',
  locationCamera: null,
};

let mapRenderFrame = 0;
let playbackFrame = 0;
let trackRequestId = 0;
let playbackShape = null;

function updateMapTileStatus() {
  if (!tileImages.size) {
    mapTileStatus.hidden = true;
    return;
  }
  const tiles = [...tileImages.values()];
  mapTileStatus.hidden = tiles.some(tile => tile.complete && tile.naturalWidth > 0);
  if (!mapTileStatus.hidden) {
    const layerName = mapView.layer === 'satellite' ? '卫星影像' : '高德地图';
    mapTileStatus.textContent = tiles.every(tile => tile.complete)
      ? layerName + '加载失败，请检查网络后重试'
      : '正在加载' + layerName + '…';
  }
}

function mapSize() {
  return { width: realMapBox.clientWidth || 360, height: realMapBox.clientHeight || 400 };
}

function displayedTrack() {
  if (!mapView.tripActive) return [];
  return mapView.layer === 'satellite' ? mapView.satelliteTrack : mapView.trackPoints;
}

function displayedCar() {
  if (mapView.carLat == null) return null;
  return mapView.layer === 'satellite' ? mapView.carGps : { lat: mapView.carLat, lon: mapView.carLon };
}

function renderMapTiles(center, width, height, zoom) {
  const tileZoom = Math.floor(zoom);
  const tileSize = 256 * 2 ** (zoom - tileZoom);
  const tileCount = 2 ** tileZoom;
  const left = (center.x - width / 2) / tileSize;
  const top = (center.y - height / 2) / tileSize;
  const visible = new Set();
  for (let x = Math.floor(left); x <= Math.floor(left + width / tileSize); x++) {
    for (let y = Math.max(0, Math.floor(top)); y < tileCount && y <= Math.floor(top + height / tileSize); y++) {
      const key = [mapView.layer, tileZoom, x, y].join('/');
      visible.add(key);
      let tile = tileImages.get(key);
      if (!tile) {
        const wrappedX = (x % tileCount + tileCount) % tileCount;
        tile = document.createElement('img');
        tile.alt = '';
        tile.decoding = 'async';
        tile.draggable = false;
        tile.addEventListener('load', updateMapTileStatus);
        tile.addEventListener('error', updateMapTileStatus);
        if (mapView.layer === 'satellite') {
          tile.src = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/' +
            [tileZoom, y, wrappedX].join('/');
        } else {
          const host = ((wrappedX + y) & 3) + 1;
          tile.src = 'https://webrd0' + host + '.is.autonavi.com/appmaptile?' +
            new URLSearchParams({ lang: 'zh_cn', size: '1', scale: '2', style: '8', x: wrappedX, y, z: tileZoom });
        }
        realMapTiles.append(tile);
        tileImages.set(key, tile);
      }
      const x0 = Math.round((x - left) * tileSize);
      const y0 = Math.round((y - top) * tileSize);
      tile.style.left = x0 + 'px';
      tile.style.top = y0 + 'px';
      tile.style.width = Math.round((x + 1 - left) * tileSize) - x0 + 'px';
      tile.style.height = Math.round((y + 1 - top) * tileSize) - y0 + 'px';
    }
  }
  for (const [key, tile] of tileImages) {
    if (!visible.has(key)) {
      tile.remove();
      tileImages.delete(key);
    }
  }
  updateMapTileStatus();
}

function updateTrackProgress() {
  mapTripProgress.value = mapView.progress;
  if (!playbackShape) return;
  const { line, marker, length } = playbackShape;
  line.setAttribute('stroke-dashoffset', String(length * (1 - mapView.progress)));
  line.style.visibility = mapView.progress === 0 ? 'hidden' : 'visible';
  const point = line.getPointAtLength(length * mapView.progress);
  marker.setAttribute('cx', point.x);
  marker.setAttribute('cy', point.y);
  marker.classList.toggle('is-finished', mapView.progress === 1);
}

function renderAmapView() {
  if (!realMapBox.clientWidth) return;
  const track = displayedTrack();
  const hasTrack = track.length >= 2;
  const car = displayedCar();
  mapEmptyMask.hidden = !!mapView.camera;
  document.querySelector('#mapEmptyTitle').textContent = mapView.tripActive ? '行程轨迹' : '尚未获取车辆位置';
  document.querySelector('#mapEmptyMessage').textContent = mapView.tripActive
    ? (mapView.tripMessage || '请从近期行程选择一条记录') : '绑定安吉星后，可获取车辆最新位置';
  mapCtrlStack.hidden = !mapView.camera;
  mapCarMarker.hidden = !car || mapView.tripActive;
  routeReplay.hidden = !hasTrack;
  mapTripSummary.hidden = !mapView.tripActive || !mapView.trip;
  mapTripPlayback.hidden = !hasTrack;
  document.querySelector('#mapSpeedLegend').hidden = !track.some(point => point.speed != null);
  realMapBox.querySelector('.map-layer-controls').hidden = mapView.tripActive;
  if (!mapView.camera) {
    playbackShape = null;
    mapTrackSvg.replaceChildren();
    mapAttribution.textContent = '';
    tileImages.clear();
    realMapTiles.replaceChildren();
    updateMapTileStatus();
    return;
  }
  mapAttribution.textContent = mapView.layer === 'satellite'
    ? '影像 © Esri, Vantor, Earthstar Geographics, GIS User Community' : '地图 © 高德地图';
  realMapTiles.classList.toggle('dark-filter', mapView.layer === 'road');

  const { width, height } = mapSize();
  const { lat, lon, zoom } = mapView.camera;
  const center = projectMapPoint(lat, lon, zoom);
  renderMapTiles(center, width, height, zoom);
  const viewportPoint = point => {
    const world = projectMapPoint(point.lat, longitudeNear(point.lon, lon), zoom);
    return [world.x - center.x + width / 2, world.y - center.y + height / 2];
  };

  mapTrackSvg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
  playbackShape = null;
  if (hasTrack) {
    const coordinates = track.map(viewportPoint);
    const points = coordinates.map(point => point.join(','));
    const [sx, sy] = coordinates[0];
    const [ex, ey] = coordinates[coordinates.length - 1];
    mapTrackSvg.innerHTML =
      '<defs><mask id="tripRouteReveal" maskUnits="userSpaceOnUse" x="0" y="0" width="' + width + '" height="' + height + '"><polyline class="map-track-reveal" stroke="white" stroke-width="14" points="' + points.join(' ') + '"/></mask></defs>' +
      '<g mask="url(#tripRouteReveal)">' + trackColorSegments(track).map(({ color, start, end }) =>
        '<polyline class="map-track-progress" stroke="' + color + '" points="' + points.slice(start, end + 1).join(' ') + '"/>').join('') + '</g>' +
      '<circle class="map-track-start" r="10" cx="' + sx + '" cy="' + sy + '"/><text x="' + sx + '" y="' + sy + '">起</text>' +
      '<circle class="map-track-end" r="10" cx="' + ex + '" cy="' + ey + '"/><text x="' + ex + '" y="' + ey + '">终</text>' +
      '<circle class="map-track-marker" r="7" cx="' + sx + '" cy="' + sy + '"/>';
    const line = mapTrackSvg.querySelector('.map-track-reveal');
    const length = line.getTotalLength();
    line.setAttribute('stroke-dasharray', length + ' ' + length);
    playbackShape = { line, marker: mapTrackSvg.querySelector('.map-track-marker'), length };
    updateTrackProgress();
  } else {
    mapTrackSvg.replaceChildren();
  }
  if (car && !mapView.tripActive) {
    const [x, y] = viewportPoint(car);
    mapCarMarker.style.left = x + 'px';
    mapCarMarker.style.top = y + 'px';
  }
}

function queueMapRender() {
  if (mapRenderFrame) return;
  mapRenderFrame = requestAnimationFrame(() => {
    mapRenderFrame = 0;
    renderAmapView();
  });
}

function fitDisplayedTrack() {
  const { width, height } = mapSize();
  mapView.camera = fitTripCamera(displayedTrack(), width - 28, height - 57);
}

function placeInlineMap() {
  (mapView.tripActive ? tripMapHost : locationMapHost).append(realMapBox);
}

function setTripMapActive(active) {
  if (mapView.tripActive === active) return;
  if (active) {
    locationMapPreview = realMapBox.cloneNode(true);
    mapView.locationCamera = mapView.camera;
    mapView.locationLayer = mapView.layer;
    mapView.layer = 'road';
  } else {
    cancelAnimationFrame(playbackFrame);
    mapView.layer = mapView.locationLayer || 'road';
  }
  mapView.tripActive = active;
  placeInlineMap();
  syncMapViewport(true);
}

function syncMapViewport(recenter = false) {
  if (mapView.tripActive) {
    if (displayedTrack().length >= 2) fitDisplayedTrack();
    else mapView.camera = null;
  } else if (recenter) {
    mapView.camera = mapView.locationCamera;
  }
  for (const button of layerButtons) button.setAttribute('aria-pressed', String(button.dataset.mapLayer === mapView.layer));
  renderAmapView();
}

function playMapTrack() {
  cancelAnimationFrame(playbackFrame);
  mapView.progress = 0;
  renderAmapView();
  resumeMapTrack();
}

function resumeMapTrack() {
  cancelAnimationFrame(playbackFrame);
  if (mapView.progress >= 1 || !playbackShape || document.documentElement.dataset.activeTab !== 'trip') return;
  let previousTime;
  const tick = now => {
    const elapsed = previousTime == null ? 0 : Math.min(now - previousTime, 100);
    previousTime = now;
    mapView.progress = Math.min(mapView.progress + elapsed / 6800, 1);
    updateTrackProgress();
    if (mapView.progress < 1) playbackFrame = requestAnimationFrame(tick);
  };
  playbackFrame = requestAnimationFrame(tick);
}

function showTrackOnAmap(rawPoints) {
  const track = normalizeTrack(rawPoints);
  if (track.length < 2) return false;
  mapView.trackPoints = track;
  mapView.satelliteTrack = track.map(point => ({ ...point, ...gcj02ToWgs84(point.lat, point.lon) }));
  mapView.progress = 0;
  if (mapView.tripActive) {
    fitDisplayedTrack();
    playMapTrack();
  }
  return true;
}

const mapPointers = new Map();

function mapGesture() {
  const points = [...mapPointers.values()];
  if (points.length < 2) return { center: points[0], distance: 1 };
  const [first, second] = points;
  return {
    center: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
    distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)),
  };
}

function mapPointerPosition(event) {
  const bounds = realMapBox.getBoundingClientRect();
  return { x: event.clientX - bounds.left - bounds.width / 2, y: event.clientY - bounds.top - bounds.height / 2 };
}

realMapTiles?.addEventListener('pointerdown', event => {
  if (!mapView.camera || (event.pointerType === 'mouse' && event.button !== 0) || mapPointers.size >= 2) return;
  mapPointers.set(event.pointerId, mapPointerPosition(event));
  realMapTiles.setPointerCapture(event.pointerId);
});
realMapTiles?.addEventListener('pointermove', event => {
  if (!mapPointers.has(event.pointerId) || !mapView.camera) return;
  const before = mapGesture();
  mapPointers.set(event.pointerId, mapPointerPosition(event));
  const after = mapGesture();
  mapView.camera = moveMapCamera(mapView.camera, before.center, after.center, after.distance / before.distance);
  queueMapRender();
});
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  realMapTiles?.addEventListener(event, pointer => mapPointers.delete(pointer.pointerId));
}

for (const [selector, factor] of [['#mapZoomIn', 2], ['#mapZoomOut', 0.5]]) {
  document.querySelector(selector)?.addEventListener('click', () => {
    if (!mapView.camera) return;
    const center = { x: 0, y: 0 };
    mapView.camera = moveMapCamera(mapView.camera, center, center, factor);
    renderAmapView();
  });
}

for (const button of layerButtons) {
  button.addEventListener('click', () => {
    if (mapView.layer === button.dataset.mapLayer) {
      for (const [key, tile] of tileImages) {
        if (tile.complete && !tile.naturalWidth) {
          tile.remove();
          tileImages.delete(key);
        }
      }
      renderAmapView();
      return;
    }
    mapView.layer = button.dataset.mapLayer;
    for (const layerButton of layerButtons) layerButton.setAttribute('aria-pressed', String(layerButton === button));
    if (displayedTrack().length >= 2) fitDisplayedTrack();
    else if (displayedCar()) mapView.camera = { ...displayedCar(), zoom: mapView.camera?.zoom ?? 16 };
    renderAmapView();
  });
}

let sheetAnimation;
let sheetClosing = false;
let sheetSwipe = null;
let sheetInlinePreview;

function toggleMapSheet(open, instant = false) {
  if (open === !mapSheet.hidden && !sheetClosing) return;
  if (sheetClosing && !instant) return;
  sheetAnimation?.cancel();
  mapExpand.setAttribute('aria-expanded', String(open));
  mapExpand.hidden = open;
  const reduceMotion = instant || matchMedia('(prefers-reduced-motion: reduce)').matches;
  const frames = [{ transform: 'translateY(105%)' }, { transform: 'translateY(0)' }];
  const timing = { duration: open ? 340 : 300, easing: 'cubic-bezier(.22,.72,.25,1)', fill: 'both' };
  if (open) {
    document.querySelector('#mapSheetTitle').textContent = mapView.tripActive ? '行程地图' : '车辆位置';
    mapSheet.hidden = false;
    document.querySelector('.app-shell').inert = true;
    sheetInlinePreview = realMapBox.cloneNode(true);
    sheetInlinePreview.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
    sheetInlinePreview.removeAttribute('id');
    sheetInlinePreview.setAttribute('aria-hidden', 'true');
    const inlineMask = sheetInlinePreview.querySelector('mask');
    if (inlineMask) {
      inlineMask.id = 'inlineTripRouteReveal';
      sheetInlinePreview.querySelector('g[mask]').setAttribute('mask', 'url(#inlineTripRouteReveal)');
    }
    realMapBox.before(sheetInlinePreview);
    mapSheetHost.append(realMapBox);
    syncMapViewport();
    if (!reduceMotion) sheetAnimation = mapSheetPanel.animate(frames, timing);
    document.querySelector('#mapSheetClose').focus({ preventScroll: true });
    return;
  }
  sheetClosing = true;
  const finish = () => {
    mapSheet.hidden = true;
    document.querySelector('.app-shell').inert = false;
    sheetClosing = false;
    sheetSwipe = null;
    sheetInlinePreview?.remove();
    sheetInlinePreview = null;
    placeInlineMap();
    syncMapViewport();
    if (!instant) mapExpand.focus({ preventScroll: true });
  };
  if (reduceMotion) finish();
  else {
    sheetAnimation = mapSheetPanel.animate(frames.reverse(), timing);
    sheetAnimation.onfinish = finish;
  }
}

mapExpand.addEventListener('click', () => toggleMapSheet(true));
document.querySelector('#mapSheetClose').addEventListener('click', () => toggleMapSheet(false));
mapSheet.querySelector('.map-sheet-dismiss').addEventListener('click', () => toggleMapSheet(false));
mapSheet.addEventListener('keydown', event => {
  if (event.key === 'Escape') toggleMapSheet(false);
});
mapSheet.addEventListener('touchstart', event => {
  sheetSwipe = null;
  if (event.touches.length !== 1 || event.target.closest('button:not(.map-sheet-dismiss)')) return;
  const touch = event.touches[0];
  if (event.target.closest('#realMapBox') && touch.clientX > 34 && touch.clientX < window.innerWidth - 34) return;
  sheetSwipe = { x: touch.clientX, y: touch.clientY };
}, { passive: true });
mapSheet.addEventListener('touchmove', event => {
  if (!sheetSwipe) return;
  const touch = event.touches[0];
  if (event.touches.length !== 1 || Math.abs(touch.clientY - sheetSwipe.y) > 42) sheetSwipe = null;
}, { passive: true });
mapSheet.addEventListener('touchcancel', () => { sheetSwipe = null; });
mapSheet.addEventListener('touchend', event => {
  const start = sheetSwipe;
  sheetSwipe = null;
  if (!start || event.touches.length) return;
  const touch = event.changedTouches[0];
  const distance = Math.abs(touch.clientX - start.x);
  if (distance < 72 || distance < Math.abs(touch.clientY - start.y) * 1.8) return;
  event.preventDefault();
  toggleMapSheet(false);
}, { passive: false });

document.querySelector('#mapRecenter')?.addEventListener('click', () => {
  if (displayedTrack().length >= 2) fitDisplayedTrack();
  else if (displayedCar()) mapView.camera = { ...displayedCar(), zoom: 16 };
  renderAmapView();
});

routeReplay?.addEventListener('click', () => {
  fitDisplayedTrack();
  playMapTrack();
});

if (realMapBox && 'ResizeObserver' in window) new ResizeObserver(queueMapRender).observe(realMapBox);

for (const [selector, provider] of [['#openAmapLink', 'amap'], ['#openAppleMapLink', 'apple']]) {
  document.querySelector(selector)?.addEventListener('click', async () => {
    if (!mapView.carGps) return;
    const capacitor = window.Capacitor;
    const platform = capacitor?.getPlatform?.();
    const { app, web } = mapNavigationLinks(provider, platform,
      { lat: mapView.carLat, lon: mapView.carLon }, mapView.carGps);
    const launcher = capacitor?.Plugins?.MapNavigation;
    if (capacitor?.isNativePlatform?.()) {
      try {
        if (platform === 'ios') {
          if ((await launcher?.open({ url: app || web, fallbackUrl: web }))?.opened) return;
        } else if (launcher) {
          if (app && (await launcher.open({ url: app })).opened) return;
          if ((await launcher.open({ url: web })).opened) return;
        }
      } catch {}
      if (platform === 'ios') {
        showToast('无法打开导航，请确认地图应用或系统浏览器可用');
        return;
      }
    }
    window.open(web, '_blank', 'noopener');
  });
}


// ---------- Persistent Expandable Trip Report History ----------
const tripHistoryList = document.querySelector('#tripHistoryList');
let tripHistory = [];
try {
  const savedTrips = JSON.parse(localStorage.getItem(TRIP_HISTORY_STORAGE_KEY) || '[]');
  if (Array.isArray(savedTrips)) tripHistory = savedTrips.slice(0, 30);
} catch (e) {}

function saveTripHistory() {
  try {
    localStorage.setItem(TRIP_HISTORY_STORAGE_KEY, JSON.stringify(tripHistory.slice(0, 30)));
  } catch (e) {}
}

function renderTripHistory() {
  if (!tripHistoryList) return;
  if (tripHistory.length === 0) {
    tripHistoryList.innerHTML = `<div style="font-size:11.5px;color:var(--text-muted);text-align:center;padding:8px 0">${
      isBound()
        ? '暂无行程记录，点击右上角「同步最新行程」或开启 GPS 行驶后将自动生成报告'
        : '绑定并同步安吉星车况或使用 GPS 车速行驶后，会自动记录可点击展开的行程明细'
    }</div>`;
    return;
  }
  tripHistoryList.innerHTML = tripHistory
    .map((t, idx) => {
      const distStr = t.distanceKm != null ? `${t.distanceKm} km` : '--';
      const econStr = t.econL100 != null ? `${t.econL100} L/100km` : (t.maxSpeedKmh != null ? `极速 ${t.maxSpeedKmh} km/h` : '--');
      const fuelUsed = (t.distanceKm != null && t.econL100 != null)
        ? `${((t.distanceKm * t.econL100) / 100).toFixed(2)} L`
        : '--';
      return `
        <div class="trip-card-item">
          <button class="trip-card-summary" type="button" data-trip-toggle="${idx}">
            <span><strong>${t.time || '近期行程'}</strong> · ${t.source || '安吉星'}</span>
            <strong>${distStr} · ${econStr} ▾</strong>
          </button>
          <div class="trip-card-detail" data-trip-detail="${idx}" ${idx === 0 ? '' : 'hidden'}>
            <div>行驶里程：<strong style="color:var(--text-primary)">${distStr}</strong></div>
            <div>油耗/极速：<strong style="color:var(--text-primary)">${econStr}</strong></div>
            <div>估算耗油：<strong style="color:var(--text-primary)">${fuelUsed}</strong></div>
            <div>当时总里程：<strong style="color:var(--text-primary)">${t.odometer != null ? Number(t.odometer).toLocaleString() + ' km' : '--'}</strong></div>
          </div>
        </div>`;
    })
    .join('');

  tripHistoryList.querySelectorAll('[data-trip-toggle]').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = btn.dataset.tripToggle;
      const detail = tripHistoryList.querySelector(`[data-trip-detail="${idx}"]`);
      if (detail) detail.hidden = !detail.hidden;
    });
  });
}
renderTripHistory();

function recordTripEntry(entry) {
  if (!entry || entry.distanceKm == null || entry.distanceKm <= 0) return;
  const sig = `${entry.source}_${entry.distanceKm}_${entry.econL100 || ''}_${entry.odometer || ''}`;
  if (tripHistory.length > 0 && tripHistory[0].sig === sig) return;
  tripHistory.unshift({ ...entry, sig });
  if (tripHistory.length > 30) tripHistory.length = 30;
  saveTripHistory();
  renderTripHistory();
}

const locAddressDetail = document.querySelector('#locAddressDetail');
const locAddressValue = document.querySelector('#locAddressValue');
let lastAddressLookup;

function displayVehicleAddress(address) {
  locAddressDetail.hidden = false;
  locAddressValue.textContent = address || '暂未获取到详细地址';
  document.querySelector('#locPinLabel').textContent = '车辆位置';
  document.querySelector('#homeLocationSub').textContent = address || '已定位 · 查看地图';
}

function resolveVehicleAddress(loc, gcj, wgs) {
  const address = [loc.address, loc.raw?.address, loc.raw?.formattedAddress, loc.raw?.formatted_address]
    .find(value => typeof value === 'string' && value.trim())?.trim();
  displayVehicleAddress(address);
  const geocoder = window.Capacitor?.Plugins?.MapNavigation;
  if (address || !geocoder?.reverseGeocode) return;
  const key = [accountBinding.vin, gcj.lat, gcj.lon].join('/');
  if (lastAddressLookup?.key === key && Date.now() - lastAddressLookup.time < 60000) return;
  const lookup = { key, time: Date.now() };
  lastAddressLookup = lookup;
  geocoder.reverseGeocode(wgs).then(result => {
    const saved = accountBinding.lastLocation;
    if (lastAddressLookup !== lookup || saved?.gcj02?.lat !== gcj.lat || saved?.gcj02?.lon !== gcj.lon) return;
    const resolved = result?.address?.trim();
    if (!resolved || saved.address) return;
    saved.address = resolved;
    localStorage.setItem(ACCOUNT_BINDING_STORAGE_KEY, JSON.stringify(accountBinding));
    displayVehicleAddress(resolved);
  }).catch(() => {});
}

function applyVehicleLocation(loc) {
  if (!loc || typeof loc !== 'object') return;
  const gcj = vehicleMapPoint(loc.gcj02 || loc);
  if (!gcj) return;
  const gps = vehicleMapPoint(loc.wgs84);
  const wgs = gps || gcj02ToWgs84(gcj.lat, gcj.lon);

  const previous = accountBinding.lastLocation;
  const previousAddress = previous?.gcj02?.lat === gcj.lat && previous?.gcj02?.lon === gcj.lon ? previous.address : '';
  accountBinding.lastLocation = { ...loc, gcj02: gcj, address: loc.address || previousAddress };
  localStorage.setItem(ACCOUNT_BINDING_STORAGE_KEY, JSON.stringify(accountBinding));

  mapView.carLat = gcj.lat;
  mapView.carLon = gcj.lon;
  mapView.carGps = wgs;
  if (!mapView.tripActive) {
    mapView.camera = { ...displayedCar(), zoom: mapView.camera?.zoom ?? 16 };
    mapView.locationCamera = mapView.camera;
  } else {
    mapView.locationCamera = { ...(mapView.locationLayer === 'satellite' ? wgs : gcj), zoom: mapView.locationCamera?.zoom ?? 16 };
  }
  renderAmapView();

  mapView.locationStatus = loc.updated ? '上报于 ' + formatIsoTime(loc.updated) : '实时定位已更新';
  mapStatus.textContent = mapView.locationStatus;
  resolveVehicleAddress(accountBinding.lastLocation, gcj, wgs);

  const linksWrap = document.querySelector('#locMapLinks');
  if (linksWrap) {
    linksWrap.style.display = 'grid';
    linksWrap.style.gridTemplateColumns = mobileRelease.appleMaps ? 'repeat(2, minmax(0, 1fr))' : '1fr';
  }
}

let heroEnergy = {
  fuelPct: null,
  fuelAmountL: null,
  fuelCapacityL: null,
  fuelRangeKm: null,
  fuelRangeOfficial: false,
  lastTripEcon: null,
  batteryPct: null,
  batteryRangeKm: null,
  charging: false,
  chargePluggedIn: false,
  chargeFull: false,
  chargeTier: 'ac',
  chargeVoltageV: null,
  chargeCurrentA: null,
  chargePowerKw: null,
  chargeConfirmedAt: 0,
  chargeStartOdometerKm: null,
  totalMode: true,
  canToggle: false,
};

function getEffectiveChargingState() {
  if (state.chargingDemo === 'ac') {
    return {
      charging: true,
      full: false,
      tier: 'ac',
      voltageV: 410.1,
      currentA: 15.3,
      powerKw: 6.27,
      soc: energyPercent(heroEnergy.batteryPct) ?? 99,
      demo: true,
    };
  }
  if (state.chargingDemo === 'dc') {
    return {
      charging: true,
      full: false,
      tier: 'dc',
      voltageV: 428.0,
      currentA: 199.5,
      powerKw: 85.4,
      soc: energyPercent(heroEnergy.batteryPct) ?? 62,
      demo: true,
    };
  }
  const chargeExpired = Boolean(
    heroEnergy.charging &&
    heroEnergy.chargeConfirmedAt > 0 &&
    (Date.now() - heroEnergy.chargeConfirmedAt) > 10 * 60 * 1000
  );
  return {
    charging: Boolean(heroEnergy.charging) && !chargeExpired,
    full: Boolean(heroEnergy.chargeFull) && !chargeExpired,
    tier: heroEnergy.chargeTier === 'dc' ? 'dc' : 'ac',
    voltageV: energyNumber(heroEnergy.chargeVoltageV),
    currentA: energyNumber(heroEnergy.chargeCurrentA),
    powerKw: energyNumber(heroEnergy.chargePowerKw),
    soc: energyPercent(heroEnergy.batteryPct) ?? 80,
    demo: false,
  };
}

function energyNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function energyPercent(value) {
  const number = energyNumber(value);
  return number == null ? null : Math.max(0, Math.min(100, number));
}

function energyRange(value) {
  const number = energyNumber(value);
  return number == null || number < 0 ? null : number;
}

function getHeroTotalRange() {
  const fuel = energyRange(heroEnergy.fuelRangeKm);
  const battery = energyRange(heroEnergy.batteryRangeKm);
  if (fuel == null && battery == null) return null;
  return Math.round((fuel || 0) + (battery || 0));
}

function renderHeroEnergy() {
  const fuelPct = energyPercent(heroEnergy.fuelPct);
  const batteryPct = energyPercent(heroEnergy.batteryPct);
  const fuelAmount = energyNumber(heroEnergy.fuelAmountL);
  const fuelRange = energyRange(heroEnergy.fuelRangeKm);
  const batteryRange = energyRange(heroEnergy.batteryRangeKm);
  const effCharge = getEffectiveChargingState();
  const isCharging = effCharge.charging;
  const isDc = isCharging && effCharge.tier === 'dc';
  const chargeUi = formatChargingSummary(effCharge);
  const displayBatteryPct = batteryPct != null ? batteryPct : (effCharge.demo ? effCharge.soc : null);
  const hasFuel = fuelPct != null || fuelAmount != null || fuelRange != null;
  const hasBattery = displayBatteryPct != null || batteryRange != null || isCharging;
  const canToggle = fuelRange != null && batteryRange != null;
  heroEnergy.canToggle = canToggle;
  if (!canToggle) heroEnergy.totalMode = true;
  const split = canToggle && !heroEnergy.totalMode;
  const totalRange = getHeroTotalRange();

  const setHidden = (id, hidden) => {
    const el = document.getElementById(id);
    if (el) el.hidden = hidden;
  };
  setHidden('heroFuelRow', !hasFuel);
  setHidden('heroBatteryRow', !hasBattery);
  setHidden('heroRangeTotal', split);
  setHidden('heroRangeSplit', !split);

  const toggle = document.getElementById('heroRangeToggle');
  if (toggle) {
    toggle.disabled = !canToggle;
    toggle.setAttribute('aria-label', canToggle
      ? (split ? '切换回总续航' : '切换燃油和纯电续航')
      : '预计续航');
  }

  const totalEl = document.getElementById('fuelCardRange');
  if (totalEl) totalEl.textContent = totalRange != null ? String(totalRange) : '--';
  const labelEl = document.getElementById('heroRangeLabel');
  if (labelEl) {
    labelEl.textContent = canToggle ? '综合预计续航' : (hasBattery && !hasFuel ? '纯电续航' : '预计续航');
  }

  const setSplit = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = `${value != null ? Math.round(value) : '--'}<small>km</small>`;
  };
  if (split) {
    setSplit('heroSplitFuel', fuelRange);
    setSplit('heroSplitBattery', batteryRange);
  }

  const fuelText = document.getElementById('heroFuelText');
  if (fuelText) {
    const pctText = fuelPct != null ? `${Number(fuelPct.toFixed(1))}%` : '--%';
    const amountText = (!canToggle && fuelAmount != null) ? ` · ${fuelAmount.toFixed(1)} L` : '';
    fuelText.textContent = `${pctText}${amountText}`;
  }
  const fuelRangeSub = document.getElementById('heroFuelRangeSub');
  if (fuelRangeSub) {
    fuelRangeSub.textContent = fuelRange != null ? `${Math.round(fuelRange)} km` : '';
  }
  const fuelFill = document.getElementById('heroFuelFill');
  if (fuelFill) fuelFill.style.width = `${fuelPct != null ? fuelPct : 0}%`;

  const batteryRow = document.getElementById('heroBatteryRow');
  if (batteryRow) {
    batteryRow.classList.toggle('is-charging', isCharging);
    batteryRow.classList.toggle('is-dc', isDc);
  }
  const batteryText = document.getElementById('heroBatteryText');
  if (batteryText) {
    const pctStr = displayBatteryPct != null ? `${Number(displayBatteryPct.toFixed(1))}%` : '--%';
    batteryText.textContent = isCharging ? `${pctStr} · ${chargeUi.statusText}` : pctStr;
  }
  const batteryRangeSub = document.getElementById('heroBatteryRangeSub');
  if (batteryRangeSub) {
    if (isCharging && chargeUi.powerText) {
      batteryRangeSub.textContent = chargeUi.powerText;
    } else if (effCharge.full) {
      batteryRangeSub.textContent = '已充满';
    } else {
      batteryRangeSub.textContent = batteryRange != null ? `${Math.round(batteryRange)} km` : '';
    }
  }
  const batteryFill = document.getElementById('heroBatteryFill');
  if (batteryFill) {
    batteryFill.style.width = `${displayBatteryPct != null ? displayBatteryPct : 0}%`;
    batteryFill.classList.toggle('is-charging', isCharging);
    batteryFill.classList.toggle('is-dc', isDc);
  }
  const chargeChip = document.getElementById('heroChargeChip');
  if (chargeChip) {
    chargeChip.hidden = !isCharging;
    chargeChip.classList.toggle('is-dc', isDc);
    if (isCharging) chargeChip.textContent = isDc ? '⚡⚡ 快充中' : '⚡ 充电中';
  }
  const chargeMeta = document.getElementById('heroChargeMeta');
  const fuelMetaWrap = document.getElementById('heroFuelMeta');
  const showMeta = Boolean((isCharging || effCharge.full) && chargeUi.detailText);
  if (chargeMeta) {
    chargeMeta.hidden = !showMeta;
    chargeMeta.classList.toggle('is-dc', isDc);
    if (showMeta) chargeMeta.textContent = chargeUi.detailText;
  }
  if (fuelMetaWrap) {
    fuelMetaWrap.classList.toggle('has-charge', showMeta);
  }
}

function resetHeroEnergyState() {
  heroEnergy = {
    fuelPct: null,
    fuelAmountL: null,
    fuelCapacityL: null,
    fuelRangeKm: null,
    fuelRangeOfficial: false,
    lastTripEcon: null,
    batteryPct: null,
    batteryRangeKm: null,
    charging: false,
    chargePluggedIn: false,
    chargeFull: false,
    chargeTier: 'ac',
    chargeVoltageV: null,
    chargeCurrentA: null,
    chargePowerKw: null,
    totalMode: true,
    canToggle: false,
  };
  renderHeroEnergy();
}

function applyOdometerFallback(candidate, syncWidget = true) {
  if (state.lastOdometer != null) return false;
  const raw = candidate == null ? NaN : Number(String(candidate).replace(/,/g, '').replace(/[^\d.+-]/g, ''));
  if (!Number.isFinite(raw) || raw <= 0 || raw > 3000000) return false;
  const nextOdo = Math.round(raw);
  state.lastOdometer = nextOdo;
  const odoEl = document.querySelector('#odoValue');
  if (odoEl) odoEl.textContent = nextOdo.toLocaleString();
  const htsEl = document.querySelector('#healthTripSummary');
  if (htsEl) {
    const total = getHeroTotalRange();
    htsEl.textContent = `${nextOdo.toLocaleString()} km 总里程 · 预计续航 ${total != null ? total : '--'} km`;
  }
  if (syncWidget && isBound()) {
    const snap = mergeWidgetSnapshot(
      vehicleWidgetSnapshot,
      {
        odometer: nextOdo,
        locked: realVehicleStatus.locked,
        windowsOpen: realWindowOpenState(),
        trunkOpen: realVehicleStatus.trunkOpen,
        engineOn: realVehicleStatus.engineOn,
      },
      accountBinding.modelName,
      Date.now()
    );
    if (snap && snap !== vehicleWidgetSnapshot) {
      vehicleWidgetSnapshot = snap;
      publishWidgetSnapshot(snap);
    }
  }
  return true;
}

function applyDailyFuelRangeFallback(syncWidget = false) {
  if (heroEnergy.fuelRangeOfficial) return false;
  const dailyRows = typeof fuelViewState === 'function' ? (fuelViewState()?.fuelDays || []) : [];
  const est = estimateFallbackFuelRange({
    officialRangeKm: null,
    fuelAmountL: heroEnergy.fuelAmountL,
    fuelPct: heroEnergy.fuelPct,
    fuelCapacityL: heroEnergy.fuelCapacityL,
    dailyRows,
    lastTripEcon: heroEnergy.lastTripEcon,
    avgConsumption: fuelVehicleAverage,
  });
  if (!est || est.rangeKm == null) return false;
  const changed = heroEnergy.fuelRangeKm !== est.rangeKm;
  heroEnergy.fuelRangeKm = est.rangeKm;
  if (changed) {
    renderHeroEnergy();
    const htsEl = document.querySelector('#healthTripSummary');
    if (htsEl) {
      const odoTxt = document.querySelector('#odoValue')?.textContent || '--';
      const total = getHeroTotalRange();
      htsEl.textContent = `${odoTxt} km 总里程 · 预计续航 ${total != null ? total : '--'} km`;
    }
    if (syncWidget && isBound()) {
      const snap = mergeWidgetSnapshot(
        vehicleWidgetSnapshot,
        {
          fuelRangeKm: est.rangeKm,
          fuelPct: heroEnergy.fuelPct,
          batteryRangeKm: heroEnergy.batteryRangeKm,
          batteryPct: heroEnergy.batteryPct,
          odometer: state.lastOdometer,
          locked: realVehicleStatus.locked,
        },
        accountBinding.modelName,
        Date.now()
      );
      if (snap && snap !== vehicleWidgetSnapshot) {
        vehicleWidgetSnapshot = snap;
        publishWidgetSnapshot(snap);
      }
    }
  }
  return changed;
}

document.getElementById('heroRangeToggle')?.addEventListener('click', () => {
  if (!heroEnergy.canToggle) return;
  heroEnergy.totalMode = !heroEnergy.totalMode;
  renderHeroEnergy();
});

function resetTelemetryDisplayToUnbound() {
  resetRealVehicleStatus();
  state.hornActive = false;
  state.hornStartedAt = 0;
  fuelVehicleAverage = null;
  requestAnimationFrame(renderFuelReport);
  vehicleWidgetSnapshot = null;
  publishWidgetSnapshot(null);
  trackRequestId++;
  lastAddressLookup = null;
  locationMapPreview = null;
  cancelAnimationFrame(playbackFrame);
  mapPointers.clear();
  Object.assign(mapView, {
    carLat: null, carLon: null, carGps: null, camera: null, trackPoints: [], satelliteTrack: [],
    trip: null, tripMessage: '', locationStatus: '', locationCamera: null,
  });
  if (realMapTiles) {
    tileImages.clear();
    realMapTiles.replaceChildren();
    mapTrackSvg.replaceChildren();
    playbackShape = null;
    mapCarMarker.hidden = true;
    mapCtrlStack.hidden = true;
    routeReplay.hidden = true;
    mapEmptyMask.hidden = false;
    mapAttribution.textContent = '';
    mapTileStatus.hidden = true;
    mapStatus.textContent = '未获取位置';
    document.querySelector('#locMapLinks').style.display = 'none';
    locAddressDetail.hidden = true;
  }
  const setText = (sel, txt) => { const el = document.querySelector(sel); if (el) el.textContent = txt; };
  syncHomeVehicleTitle('君越艾维亚');
  setText('#carSubtitle', '安吉星未绑定 · 点此登录');
  setText('#meVehicleModel', '未绑定');
  setText('#odoValue', '--');
  resetHeroEnergyState();
  setText('#homeHealthSub', '综合油耗 -- L/100km');
  setText('#homeLocationSub', '点击获取实车定位');
  setText('#homeLifeSummary', '机油寿命 -- · 空滤寿命 -- · 行车报告');
  setText('#healthTripSummary', '点击查看实车定位与行程明细');
  setText('#tpmsBadge', '待绑定');
  for (const sel of ['#tireLfVal', '#tireRfVal', '#tireLrVal', '#tireRrVal']) {
    const el = document.querySelector(sel);
    if (el) { el.innerHTML = '-- <small style="font-size:10px">kPa</small>'; el.style.color = 'var(--text-secondary)'; }
  }
  for (const sel of ['#tireLfStatus', '#tireRfStatus', '#tireLrStatus', '#tireRrStatus']) setText(sel, '待同步');
  setText('#diagOilLife', '--');
  setText('#diagAirFilter', '--');
  setText('#diagDoorsAjar', '--');
  setText('#diagWindowsPos', '--');
  setText('#diagDataTime', '未同步');
  setText('#ringOilVal', '--');
  setText('#ringAirVal', '--');
  setText('#ringEconVal', '--');
  state.lastTires = { lf: null, rf: null, lr: null, rr: null };
  state.lastTireStatus = { lf: '', rf: '', lr: '', rr: '' };
  updateTpms3dCardTexts();
  setText('#diagLastCmd', '暂无');
  setText('#lastTripRow', '未绑定车辆');
  setText('#lifetimeEconRow', '--');
  if (syncBanner) syncBanner.hidden = true;
}

function applyRemoteTelemetry(data, persist = true) {
  if (!data || typeof data !== 'object') return;
  applyRealVehicleStatus(data);
  if (isBound() && (!data.vin || !accountBinding.vin ||
      String(data.vin).toUpperCase() === String(accountBinding.vin).toUpperCase())) {
    const snapshot = mergeWidgetSnapshot(
      vehicleWidgetSnapshot, data, data.modelName || accountBinding.modelName, persist ? Date.now() : null);
    if (snapshot !== vehicleWidgetSnapshot) {
      vehicleWidgetSnapshot = snapshot;
      publishWidgetSnapshot(snapshot);
    }
  }

  if (persist) {
    try {
      const prev = JSON.parse(localStorage.getItem(TELEMETRY_STORAGE_KEY) || '{}');
      const cached = { ...prev, ...data };
      delete cached.hornActive;
      localStorage.setItem(TELEMETRY_STORAGE_KEY, JSON.stringify(cached));
    } catch (e) {}
  }

  if (data.modelName) {
    // Strip duplicate trailing year (e.g. "别克 君越2025白金款 2025" -> "别克 君越2025白金款") so header never truncates!
    const cleanModelName = String(data.modelName).replace(/\s+(20\d{2})$/, (m, yr, idx, full) =>
      full.slice(0, idx).includes(yr) ? '' : m
    ).trim();
    syncHomeVehicleTitle(cleanModelName);
    if (accountBinding && accountBinding.modelName !== cleanModelName) {
      accountBinding.modelName = cleanModelName;
      try { localStorage.setItem(ACCOUNT_BINDING_STORAGE_KEY, JSON.stringify(accountBinding)); } catch {}
    }
    syncBoundVehicleLabel(isBound());
    autoSelectVehicleModelByOnStar({ modelName: cleanModelName, vin: data.vin || accountBinding?.vin }, false);
  } else if (data.vin) {
    autoSelectVehicleModelByOnStar({ modelName: accountBinding?.modelName, vin: data.vin }, false);
  }
  if (data.vin) {
    const subEl = document.querySelector('#carSubtitle');
    if (subEl) subEl.textContent = '安吉星已连';
  }

  if (data.odometer != null) {
    const nextOdo = Number(data.odometer);
    const odoEl = document.querySelector('#odoValue');
    if (odoEl) odoEl.textContent = nextOdo.toLocaleString();
    // Auto-detect vehicle movement when OnStar odometer increases between syncs
    if (persist && state.lastOdometer != null && nextOdo > state.lastOdometer && state.driveMode !== 'gps' && state.driveMode !== 'gps_sim') {
      const deltaKm = Number((nextOdo - state.lastOdometer).toFixed(1));
      Object.keys(doors).forEach(k => updateDoorTarget(k, false));
      state.hoodOpen = false;
      state.trunkOpen = false;
      state.driveMode = 'telemetry';
      state.telemetryDriving = false;
      state.targetSpeedKmh = 68;
      state.currentSpeedKmh = Math.max(state.currentSpeedKmh, 18);
      state.telemetryDriveUntil = performance.now() + 45000;
      setBanner(`检测到车辆行驶里程 +${deltaKm} km · 3D 实车动态行驶已联动`, 'busy');
      addActionLog(`安吉星里程变化 +${deltaKm} km，触发行驶联动`, 'info');
    }
    state.lastOdometer = nextOdo;
  }

  // Real-time OnStar Driving State Linkage ("行驶中" -> 3D car drives continuously with spinning wheels, wind & scene!)
  const reportedSpeed = data.vehicleSpeedKmh != null ? Number(data.vehicleSpeedKmh) : null;
  const reportedDriving =
    data.isDriving === true ||
    (reportedSpeed != null && Number.isFinite(reportedSpeed) && reportedSpeed >= 2.5) ||
    /行驶中|DRIVING|MOVING/i.test(String(data.drivingStatusText || data.vehicleStatus || ''));
  if (reportedDriving && state.driveMode !== 'gps' && state.driveMode !== 'gps_sim') {
    Object.keys(doors).forEach(k => updateDoorTarget(k, false));
    state.hoodOpen = false;
    state.trunkOpen = false;
    state.driveMode = 'telemetry';
    state.telemetryDriving = true;
    state.telemetryDriveUntil = 0; // Stay driving continuously while OnStar reports "行驶中"
    state.targetSpeedKmh = reportedSpeed != null && reportedSpeed >= 2.5 ? Math.min(200, reportedSpeed) : 68;
    state.currentSpeedKmh = Math.max(state.currentSpeedKmh, 18);
    setBanner(`实车状态：行驶中 · ${Math.round(state.targetSpeedKmh)} km/h · 3D 车模动态巡航中`, 'busy');
    if (persist) addActionLog(`车况同步：检测到实车行驶中 (${Math.round(state.targetSpeedKmh)} km/h)`, 'info');
  } else if (data.isDriving === false && state.driveMode === 'telemetry' && state.telemetryDriving) {
    state.telemetryDriving = false;
    state.driveMode = 'off';
    state.targetSpeedKmh = 0;
    setBanner('实车已驻车 · 3D 车模已平稳停下');
  }
  // If real vehicle reports LOCKED while not in GPS/demo mode and not explicitly driving, stop car & turn light RED!
  if (data.locked === true && !reportedDriving && state.driveMode === 'telemetry') {
    state.telemetryDriving = false;
    state.telemetryDriveUntil = 0;
    state.driveMode = 'off';
    state.targetSpeedKmh = 0;
  }

  if (data.chargeState != null || data.totalVoltage != null || data.totalCurrent != null) {
    const buickPatch = normalizeBuickAppSnapshot(data);
    if (buickPatch) {
      data = { ...buickPatch, ...data };
    }
  }
  for (const key of ['fuelPct', 'fuelAmountL', 'fuelCapacityL', 'lastTripEcon', 'batteryPct', 'batteryRangeKm']) {
    if (data[key] != null) {
      heroEnergy[key] = data[key];
    }
  }
  const clearChargingState = () => {
    heroEnergy.charging = false;
    heroEnergy.chargePowerKw = null;
    heroEnergy.chargeCurrentA = null;
    heroEnergy.chargeConfirmedAt = 0;
    heroEnergy.chargeStartOdometerKm = null;
  };
  const odometerMoved = Boolean(
    heroEnergy.charging &&
    data.odometerKm != null &&
    heroEnergy.chargeStartOdometerKm != null &&
    Number(data.odometerKm) > Number(heroEnergy.chargeStartOdometerKm) + 0.05
  );
  if (reportedDriving || odometerMoved) {
    clearChargingState();
    heroEnergy.chargePluggedIn = false;
    heroEnergy.chargeFull = false;
  } else if (data.charging === true) {
    heroEnergy.charging = true;
    heroEnergy.chargeConfirmedAt = Date.now();
    if (data.odometerKm != null && heroEnergy.chargeStartOdometerKm == null) {
      heroEnergy.chargeStartOdometerKm = Number(data.odometerKm);
    }
    state.chargingDemo = 'off';
  } else if (data.charging === false || data.chargePluggedIn === false) {
    clearChargingState();
  } else if (heroEnergy.charging && !(data.chargePowerKw != null && Number(data.chargePowerKw) >= 0.3)) {
    clearChargingState();
  }
  if (typeof data.chargePluggedIn === 'boolean' && !reportedDriving && !odometerMoved) {
    heroEnergy.chargePluggedIn = data.chargePluggedIn;
  }
  if (typeof data.chargeFull === 'boolean' && !reportedDriving && !odometerMoved) {
    heroEnergy.chargeFull = data.chargeFull;
  }
  if (data.chargeTier === 'ac' || data.chargeTier === 'dc') heroEnergy.chargeTier = data.chargeTier;
  if (data.chargeVoltageV != null) heroEnergy.chargeVoltageV = data.chargeVoltageV;
  if (data.chargeCurrentA != null && heroEnergy.charging) heroEnergy.chargeCurrentA = data.chargeCurrentA;
  if (data.chargePowerKw != null && heroEnergy.charging) heroEnergy.chargePowerKw = data.chargePowerKw;
  if (data.battery12vVoltage != null || data.battery12vPct != null || data.battery12vStatus) {
    window.__buickBattery12v = {
      voltage: data.battery12vVoltage ?? window.__buickBattery12v?.voltage ?? null,
      pct: data.battery12vPct ?? window.__buickBattery12v?.pct ?? null,
      status: data.battery12vStatus || window.__buickBattery12v?.status || null,
    };
    renderBattery12vUi();
  }
  if (data.avgConsumption != null) {
    fuelVehicleAverage = fuelNumber(data.avgConsumption, Number.MIN_VALUE);
  }
  const hasRealFuel = (heroEnergy.fuelPct != null && heroEnergy.fuelPct >= 5) ||
    (heroEnergy.fuelAmountL != null && heroEnergy.fuelAmountL >= 2);
  const isBogusZeroFuelRange = data.fuelRangeKm === 0 && hasRealFuel;
  const officialRangeKm = (data.fuelRangeKm != null && !isBogusZeroFuelRange)
    ? data.fuelRangeKm
    : (heroEnergy.batteryRangeKm == null && data.totalRangeKm != null && data.totalRangeKm > 0
      ? data.totalRangeKm
      : (heroEnergy.batteryRangeKm == null && data.rangeKm != null && data.rangeKm > 0 ? data.rangeKm : null));
  if (officialRangeKm != null && data.fuelRangeEstimated !== true) {
    heroEnergy.fuelRangeKm = officialRangeKm;
    heroEnergy.fuelRangeOfficial = true;
  } else if (data.fuelPct != null || data.fuelAmountL != null) {
    if (isBogusZeroFuelRange) heroEnergy.fuelRangeOfficial = false;
    if (!heroEnergy.fuelRangeOfficial) {
      const est = estimateFallbackFuelRange({
        officialRangeKm: null,
        fuelAmountL: heroEnergy.fuelAmountL,
        fuelPct: heroEnergy.fuelPct,
        fuelCapacityL: heroEnergy.fuelCapacityL,
        dailyRows: typeof fuelViewState === 'function' ? (fuelViewState()?.fuelDays || []) : [],
        lastTripEcon: heroEnergy.lastTripEcon,
        avgConsumption: fuelVehicleAverage,
      });
      if (est && est.rangeKm != null) heroEnergy.fuelRangeKm = est.rangeKm;
      else if (data.fuelRangeKm != null && !isBogusZeroFuelRange) heroEnergy.fuelRangeKm = data.fuelRangeKm;
    }
  }
  renderHeroEnergy();
  if (!heroEnergy.fuelRangeOfficial && (heroEnergy.fuelAmountL != null || heroEnergy.fuelPct != null) &&
      isBound() && !cloudReportState.loaded && !cloudReportState.loading) {
    requestAnimationFrame(() => {
      if (isBound() && !cloudReportState.loaded && !cloudReportState.loading) loadCloudDrivingReports(true);
    });
  }
  const missingAllEnergy = heroEnergy.fuelPct == null && heroEnergy.fuelRangeKm == null &&
      heroEnergy.batteryPct == null && heroEnergy.batteryRangeKm == null;
  const missingEvPct = heroEnergy.batteryRangeKm != null && heroEnergy.batteryPct == null;
  const missingFuelRange = (heroEnergy.fuelPct != null && heroEnergy.fuelRangeKm == null) || data.fuelRangeEstimated === true;
  const missingOdo = data.odometer == null && state.lastOdometer == null;
  if (persist && data.diagnosticEnergyKeys && (missingAllEnergy || missingEvPct || missingFuelRange || missingOdo)) {
    addActionLog(`车况字段诊断：${data.diagnosticEnergyKeys}`, 'info');
  }

  // Update Health page Recent Trip summary row
  if (data.odometer != null || data.fuelRangeKm != null || data.batteryRangeKm != null) {
    const htsEl = document.querySelector('#healthTripSummary');
    if (htsEl) {
      const odoTxt = document.querySelector('#odoValue')?.textContent || '--';
      const total = getHeroTotalRange();
      htsEl.textContent = `${odoTxt} km 总里程 · 预计续航 ${total != null ? total : '--'} km`;
    }
  }

  if (data.oilLifePct != null) {
    const oil = Math.max(0, Math.min(100, Math.round(Number(data.oilLifePct))));
    const dol = document.querySelector('#diagOilLife');
    const rov = document.querySelector('#ringOilVal');
    const roa = document.querySelector('#ringOilArc');
    if (dol) dol.textContent = `${oil}%`;
    if (rov) rov.textContent = `${oil}%`;
    if (roa) roa.setAttribute('stroke-dashoffset', String(Math.round(226 * (1 - oil / 100))));
  }

  // Sync Home bottom summary footer (Oil + Air Filter + Trip Reports)
  const hls = document.querySelector('#homeLifeSummary');
  if (hls && (data.oilLifePct != null || data.airFilterLifePct != null)) {
    const oilTxt = document.querySelector('#diagOilLife')?.textContent || '--';
    const airTxt = document.querySelector('#diagAirFilter')?.textContent || '--';
    hls.textContent = `机油寿命 ${oilTxt} · 空滤寿命 ${airTxt} · 近期行车报告`;
  }

  if (data.avgConsumption != null) {
    const econ = Number(data.avgConsumption);
    fuelVehicleAverage = fuelNumber(data.avgConsumption, Number.MIN_VALUE);
    requestAnimationFrame(() => {
      renderFuelReport();
      if (isBound() && !cloudReportState.loaded && !cloudReportState.loading) loadCloudDrivingReports(true);
    });
    const ler = document.querySelector('#lifetimeEconRow');
    if (ler) ler.textContent = String(econ) + ' L/100km';
  }

  if (data.lastTripDistanceKm != null || data.lastTripEcon != null) {
    const parts = [];
    if (data.lastTripDistanceKm != null) parts.push(`${data.lastTripDistanceKm} km`);
    if (data.lastTripEcon != null) parts.push(`${data.lastTripEcon} L/100km`);
    const summary = parts.join(' · ');
    const ltr = document.querySelector('#lastTripRow');
    if (ltr) ltr.textContent = summary;
    if (data.lastTripDistanceKm != null) {
      recordTripEntry({
        time: formatIsoTime(data.dataTime || data.updatedAt) || '最新同步',
        source: '安吉星快照',
        distanceKm: data.lastTripDistanceKm,
        econL100: data.lastTripEcon != null ? data.lastTripEcon : null,
        odometer: data.odometer != null ? data.odometer : state.lastOdometer,
      });
    }
  }

  if (data.tirePressure && typeof data.tirePressure === 'object') {
    const tp = data.tirePressure;
    const ts = data.tireStatus || {};
    const fmt = v => (v != null ? Math.round(Number(v)) : '--');
    const mapTire = [
      ['lf', '#tireLfVal', '#tireLfStatus'],
      ['rf', '#tireRfVal', '#tireRfStatus'],
      ['lr', '#tireLrVal', '#tireLrStatus'],
      ['rr', '#tireRrVal', '#tireRrStatus'],
    ];
    for (const [k, valSel, stSel] of mapTire) {
      const vEl = document.querySelector(valSel);
      const sEl = document.querySelector(stSel);
      const msg = String(ts[k] || '').trim();
      const abnormal = Boolean(msg && msg.toUpperCase() !== 'GREEN' && msg.toLowerCase() !== 'na');
      if (vEl && tp[k] != null) {
        vEl.innerHTML = `${fmt(tp[k])} <small style="font-size:11px;font-weight:500">kPa</small>`;
        vEl.style.color = abnormal ? 'var(--warning)' : 'var(--success)';
      }
      if (sEl) {
        sEl.textContent = abnormal ? msg : '正常';
      }
      state.lastTires[k] = tp[k] != null ? Math.round(Number(tp[k])) : null;
      state.lastTireStatus[k] = abnormal ? msg : '正常';
    }
    updateTpms3dCardTexts();
    const badge = document.querySelector('#tpmsBadge');
    if (badge) {
      badge.textContent = data.tireWarning ? '胎压告警' : '全部正常';
      badge.style.background = data.tireWarning ? 'rgba(245, 165, 36, 0.2)' : '';
      badge.style.color = data.tireWarning ? 'var(--warning)' : '';
    }
  }

  if (data.dataTime || data.updatedAt) {
    const dt = formatIsoTime(data.dataTime || data.updatedAt);
    const ddt = document.querySelector('#diagDataTime');
    if (ddt && dt) ddt.textContent = dt;
    if (syncTime && dt) syncTime.textContent = dt;
  }

  if (data.lastResult && data.lastResult.cmd) {
    const dlc = document.querySelector('#diagLastCmd');
    if (dlc) {
      const st = data.lastResult.status || '';
      dlc.textContent = `${data.lastResult.cmd} (${st})`;
    }
  }

  if (data.location) {
    applyVehicleLocation(data.location);
  }

  if (data.airFilterLifePct != null) {
    const af = Math.max(0, Math.min(100, Math.round(Number(data.airFilterLifePct))));
    const afEl = document.querySelector('#diagAirFilter');
    const rav = document.querySelector('#ringAirVal');
    const raa = document.querySelector('#ringAirArc');
    if (afEl) {
      afEl.textContent = `${af}%`;
      afEl.style.color = af <= 20 ? 'var(--warning)' : 'var(--success)';
    }
    if (rav) rav.textContent = `${af}%`;
    if (raa) raa.setAttribute('stroke-dashoffset', String(Math.round(226 * (1 - af / 100))));
    const hls = document.querySelector('#homeLifeSummary');
    if (hls) {
      const oilTxt = document.querySelector('#diagOilLife')?.textContent || '--';
      hls.textContent = `机油寿命 ${oilTxt} · 空滤寿命 ${af}% · 近期行车报告`;
    }
  }

  if (data.doors && typeof data.doors === 'object') {
    const doorNames = { lf: '左前门', rf: '右前门', lr: '左后门', rr: '右后门' };
    const openDoors = [];
    for (const k of ['lf', 'rf', 'lr', 'rr']) {
      if (typeof data.doors[k] === 'boolean') {
        updateDoorTarget(k, data.doors[k]);
        if (data.doors[k]) openDoors.push(doorNames[k]);
      }
    }
    const dEl = document.querySelector('#diagDoorsAjar');
    if (dEl) {
      dEl.textContent = openDoors.length ? `${openDoors.join('、')}未关严` : '四门全部关严';
      dEl.style.color = openDoors.length ? 'var(--warning)' : 'var(--success)';
    }
  }

  if (data.windows && typeof data.windows === 'object') {
    const winNames = { lf: '左前窗', rf: '右前窗', lr: '左后窗', rr: '右后窗' };
    const openWins = [];
    for (const k of ['lf', 'rf', 'lr', 'rr']) {
      if (typeof data.windows[k] === 'boolean') {
        state.doorWindows[k] = data.windows[k];
        if (data.windows[k]) openWins.push(winNames[k]);
      }
    }
    state.windowsOpen = openWins.length > 0;
    const wEl = document.querySelector('#diagWindowsPos');
    if (wEl) {
      wEl.textContent = openWins.length ? `${openWins.join('、')}未关` : '四窗全部关严';
      wEl.style.color = openWins.length ? 'var(--warning)' : 'var(--success)';
    }
  } else if (typeof data.windowsOpen === 'boolean') {
    setAllWindows(data.windowsOpen);
  }

  if (typeof data.locked === 'boolean') {
    state.locked = data.locked;
    setMirrorsFolded(data.locked);
    if (data.locked && !data.doors) Object.keys(doors).forEach(k => updateDoorTarget(k, false));
  }
  if (typeof data.sunroofOpen === 'boolean') state.sunroofOpen = data.sunroofOpen;
  if (typeof data.trunkOpen === 'boolean') state.trunkOpen = data.trunkOpen;
  // Remote hazard telemetry does not identify a find-car session.
  if (typeof data.engineOn === 'boolean') {
    state.engineOn = data.engineOn;
    state.lightsOn = data.engineOn || data.headlightsOn === true;
  } else if (typeof data.headlightsOn === 'boolean') {
    state.lightsOn = data.headlightsOn;
  }
  if (typeof data.headlightsOn === 'boolean') {
    const hlEl = document.querySelector('#diagHeadlights');
    if (hlEl) {
      hlEl.textContent = data.headlightsOn ? '已开启' : '已关闭';
      hlEl.style.color = data.headlightsOn ? 'var(--warning)' : 'var(--success)';
    }
  }
  syncUIState();
  leaderboardCtrl?.maybeReport();
}

function syncOnStarAccountCard(bound) {
  const form = document.querySelector('#onstarLoginForm');
  const status = document.querySelector('#onstarAccountStatus');
  const meta = document.querySelector('#onstarAccountMeta');
  const expand = document.querySelector('#reloginOnStarBtn');
  const cancel = document.querySelector('#cancelOnStarReloginBtn');
  const editing = bound && editingOnStarLogin;
  if (form) {
    const hideForm = bound && !editing;
    if ((hideForm && !form.hidden) || (!bound && editingOnStarLogin)) {
      for (const input of form.querySelectorAll('input[type="password"]')) input.value = '';
    }
    form.hidden = hideForm;
  }
  if (status) status.hidden = !bound;
  if (meta && bound) {
    meta.textContent = `${getOnStarConnectionLabel()} · 服务密码${accountBinding.pin ? '已填写' : '未填写'}`;
  }
  if (expand) expand.setAttribute('aria-expanded', String(editing));
  if (cancel) cancel.hidden = !editing;
}

function syncBoundVehicleLabel(bound) {
  const label = document.querySelector('#meVehicleModel');
  if (!label) return;
  const name = String(accountBinding.modelName || '').trim();
  const vinSuffix = String(accountBinding.vin || '').trim().slice(-6);
  label.textContent = !bound ? '未绑定' : name || (vinSuffix ? `VIN 尾号 ${vinSuffix}` : '已绑定');
}

function syncAccountUI() {
  const bound = isBound();
  const modeText = getOnStarConnectionLabel();
  if (connModeBadge) {
    connModeBadge.textContent = bound ? '已登录' : '未绑定';
    connModeBadge.style.background = bound ? '' : 'rgba(245,165,36,0.18)';
    connModeBadge.style.color = bound ? '' : 'var(--warning)';
  }
  if (connPillDot) {
    connPillDot.style.background = bound ? 'var(--success)' : 'var(--warning)';
    connPillDot.style.boxShadow = bound ? '0 0 8px var(--success)' : '0 0 8px var(--warning)';
  }
  const ctrlDot = document.querySelector('#ctrlConnDot');
  const ctrlTxt = document.querySelector('#ctrlConnText');
  if (ctrlDot) {
    ctrlDot.style.background = bound ? 'var(--success)' : 'var(--warning)';
    ctrlDot.style.boxShadow = bound ? '0 0 8px var(--success)' : '0 0 8px var(--warning)';
  }
  if (ctrlTxt) {
    ctrlTxt.textContent = bound ? `安吉星${modeText}` : '未绑定安吉星';
  }
  const subEl = document.querySelector('#carSubtitle');
  if (subEl) {
    subEl.textContent = bound ? '安吉星已连' : '安吉星未绑定 · 点此登录';
  }
  if (connPillText) {
    connPillText.textContent = bound ? '安吉星在线' : '未绑定';
  }
  const account = document.querySelector('#onstarAccountCard');
  if (account.dataset.bound !== String(bound)) {
    account.dataset.bound = String(bound);
    account.open = !bound;
  }
  syncOnStarAccountCard(bound);
  syncOnStarRecoveryUI();
  syncBoundVehicleLabel(bound);
  if (boundVehicleBtn) boundVehicleBtn.disabled = !bound || !useNativeChinaDirect() || vehicleSwitching || passwordLoginBusy;
  if (!bound) editingOnStarLogin = false;
  if (bound && useNativeChinaDirect()) {
    nativeOnStarClient.configure(accountBinding);
  }
  if (syncBanner) syncBanner.hidden = true;
  if (bound && accountBinding.lastLocation) {
    applyVehicleLocation(accountBinding.lastLocation);
  }
  const profileCardEl = document.querySelector('#nativeVehicleProfileCard');
  if (profileCardEl) profileCardEl.hidden = !bound;
  renderTripHistory();
  syncUIState();
}

// 退出登录：清理本机安吉星会话、车型能力缓存与车况展示（不影响蓝牙数字钥匙本地物料）
document.querySelector('#unbindGatewayBtn')?.addEventListener('click', () => {
  if (!isBound()) return;
  void onStarRecovery.forget(accountBinding.username);
  const consent = document.getElementById('onstarRecoveryConsent');
  if (consent) consent.checked = false;
  accountBinding = {
    username: '',
    permToken: '',
    refreshGrant: '',
    vin: '',
    token: '',
    pin: '',
    lastLocation: null,
  };
  nativeOnStarClient.configure(accountBinding);
  clearFeatureCache();
  localStorage.removeItem(ACCOUNT_BINDING_STORAGE_KEY);
  localStorage.removeItem(TELEMETRY_STORAGE_KEY);
  localStorage.removeItem('buick_native_profile_v1');
  latestNativeProfile = null;
  state.lastOdometer = null;
  mapView.carLat = null;
  mapView.carLon = null;
  if (mapEmptyMask) mapEmptyMask.hidden = false;
  if (mapCarMarker) mapCarMarker.hidden = true;
  if (mapCtrlStack) mapCtrlStack.hidden = true;
  syncAccountUI();
  resetTelemetryDisplayToUnbound();
  addActionLog('已退出安吉星账号并解绑车辆信息', 'info');
  showToast('已退出登录');
});

// Restore cached real telemetry if bound
syncAccountUI();
if (isBound()) {
  try {
    const cachedTel = JSON.parse(localStorage.getItem(TELEMETRY_STORAGE_KEY) || 'null');
    if (cachedTel && typeof cachedTel === 'object') {
      // Restore after the garage catalogue and page handlers are initialized.
      const binding = accountBinding;
      queueMicrotask(() => {
        if (binding === accountBinding && isBound()) applyRemoteTelemetry(cachedTel, false);
      });
    }
  } catch (e) {}
  setTimeout(() => {
    try {
      const cachedProf = JSON.parse(localStorage.getItem('buick_native_profile_v1') || 'null');
      if (cachedProf && typeof cachedProf === 'object') {
        applyNativeVehicleProfile(cachedProf, { persist: false, autoPlate: false });
      }
    } catch (e) {}
    if (hasNativeOnStarHttp() && isBound()) {
      refreshNativeVehicleProfile(false, '启动自动刷新档案');
      void silentAutoSyncTelemetry(0);
    }
  }, 600);
} else {
  resetTelemetryDisplayToUnbound();
}

const ACTION_NAME_CN = {
  lock: '车门上锁',
  unlock: '车门解锁',
  openWindows: '车窗开启',
  closeWindows: '车窗关闭',
  openTrunk: '后备箱解锁',
  closeTrunk: '后备箱上锁',
  start: '远程启动',
  cancelStart: '取消启动',
  horn: '闪灯鸣笛',
  stopHorn: '取消闪灯鸣笛',
  location: '获取实时车辆位置',
  diagnostics: '唤醒车机刷新车况',
};

let commandBusy = false;
async function dispatchVehicleCommand(action, expectedVehicle, bluetooth = false, labelOverride = '') {
  try {
    await appLicense.verify(false);
  } catch (err) {
    if (isLicenseError(err)) {
      setBanner(`授权未通过：${err.message}`, 'alert');
      openLicenseGateModal(err.message);
      return { ok: false };
    }
    throw err;
  }
  if (!isBound()) {
    setBanner('尚未绑定车辆信息 · 请先在「我的」登录安吉星', 'alert');
    showToast('请先在「我的」绑定安吉星后再操作实车');
    return { ok: false };
  }
  if (commandBusy || vehicleSwitching || passwordLoginBusy) {
    showToast('上一条车控指令正在执行中，请稍候…');
    return { ok: false };
  }
  if (expectedVehicle && (expectedVehicle.username !== accountBinding.username ||
      expectedVehicle.vin !== accountBinding.vin)) {
    showToast('绑定车辆已变更，请重新确认操作');
    return { ok: false };
  }

  const label = labelOverride || ACTION_NAME_CN[action] || action;
  if (bluetooth) {
    commandBusy = true;
    const BLE_ACTION_TYPE = {
      lock: 'bleLock',
      unlock: 'bleUnlock',
      openWindows: 'bleOpenWindows',
      closeWindows: 'bleCloseWindows',
      openTrunk: 'bleOpenTrunk',
      closeTrunk: 'bleCloseTrunk',
      start: 'bleStart',
      cancelStart: 'bleStop',
    };
    const actionType = BLE_ACTION_TYPE[action];
    try {
      setBanner(`通过蓝牙执行「${label}」，等待车辆确认…`, 'busy');
      const ok = actionType
        ? await window.BuickDigitalKey.runBleAction(actionType, { connectedVin: expectedVehicle.vin || '' })
        : false;
      if (ok && expectedVehicle.username === accountBinding.username && expectedVehicle.vin === accountBinding.vin) {
        if (action === 'lock' || action === 'unlock') state.locked = action === 'lock';
        else if (action === 'openWindows') setAllWindows(true);
        else if (action === 'closeWindows') setAllWindows(false);
        else if (action === 'openTrunk' || action === 'closeTrunk') {
          // The BLE trunk command is a toggle; the rke-confirmed event recorded the result byte.
          state.trunkOpen = realVehicleStatus.trunkOpen === true;
        }
        else if (action === 'start') { state.engineOn = true; state.lightsOn = true; }
        else if (action === 'cancelStart') { state.engineOn = false; state.lightsOn = false; }
        syncUIState();
        setBanner(`蓝牙「${label}」已获车辆确认`);
        addActionLog(`蓝牙「${label}」已获车辆确认`, 'ok');
        return { ok: true, confirmed: true };
      }
      setBanner(`蓝牙「${label}」未确认，请检查车辆实际状态`, 'alert');
      showToast('车辆未确认，请检查车辆实际状态');
      return { ok: false };
    } catch (err) {
      setBanner(`蓝牙「${label}」未确认，请检查车辆实际状态`, 'alert');
      showToast(err?.message || '蓝牙指令未确认，请检查车辆实际状态');
      return { ok: false };
    } finally {
      commandBusy = false;
    }
  }
  commandBusy = true;
  setBanner(`正在向安吉星下发「${label}」，等待车辆真实回执…`, 'busy');
  showToast(`正在发送「${label}」，等待实车回执…`);

  try {
    nativeOnStarClient.configure(accountBinding);
    const locStatusSub = document.querySelector('#locStatusSub');
    const data = await nativeOnStarClient.sendCommand(action, prog => {
      const stTxt = prog.bizCode && prog.bizCode !== 'E0000'
        ? `${prog.bizCode}${prog.bizMsg ? ' ' + prog.bizMsg : ''}`
        : (prog.status || 'inProgress');
      const message = prog.elapsedSec > 0
        ? `正在等待「${label}」实车回执… 已等待 ${prog.elapsedSec}s (${stTxt})`
        : `「${label}」已下发，正在等待实车回执…`;
      setBanner(message, 'busy');
      if (action === 'location' && locStatusSub) {
        locStatusSub.textContent = `车机定位中… 已等待 ${prog.elapsedSec}s (${stTxt})`;
      }
    });
    if (data.status === 'pending') {
      const msg = data.message || `「${label}」等待车辆确认超时，请稍后刷新车况`;
      setBanner(msg, 'busy');
      showToast(msg);
      addActionLog(msg, 'info');
      return { ok: true, confirmed: false, data };
    }
    if (data.telemetry) applyRemoteTelemetry(data.telemetry);
    if (data.location) applyVehicleLocation(data.location);
    const okMsg = data.message || `安吉星回执成功：「${label}」`;
    setBanner(okMsg);
    showToast(okMsg);
    addActionLog(okMsg, 'ok');
    return { ok: true, confirmed: true, data };
  } catch (err) {
    if (isLicenseError(err)) {
      setBanner(`授权未通过：${err.message}`, 'alert');
      openLicenseGateModal(err.message);
      return { ok: false };
    }
    setBanner(`「${label}」执行失败：${err.message}`, 'alert');
    showToast(`执行失败：${err.message}`);
    addActionLog(`「${label}」失败：${err.message}`, 'err');
    return { ok: false };
  } finally {
    commandBusy = false;
  }
}

async function syncVehicleTelemetry(live = false, onProgress = null) {
  await appLicense.verify(false);
  if (vehicleSwitching || passwordLoginBusy) throw new Error('正在切换绑定车辆，请稍候');
  if (!isBound()) {
    throw new Error('尚未绑定安吉星车辆，请先在「我的」连接');
  }
  nativeTelemetryRequests++;
  try {
    nativeOnStarClient.configure(accountBinding);
    const data = await nativeOnStarClient.getTelemetry(live, onProgress);
    applyRemoteTelemetry(data);
    return data;
  } finally {
    nativeTelemetryRequests--;
  }
}

// ---------- Zero-Capture OnStar Password Login + Official Interactive Slider Captcha ----------
const onstarPhoneInput = document.querySelector('#onstarPhoneInput');
const onstarPwdInput = document.querySelector('#onstarPwdInput');
const onstarLoginPinInput = document.querySelector('#onstarLoginPinInput');
const onstarRecoveryConsent = document.querySelector('#onstarRecoveryConsent');
document.getElementById('disableOnStarRecoveryBtn')?.addEventListener('click', () => {
  void onStarRecovery.forget(accountBinding.username);
  if (onstarRecoveryConsent) onstarRecoveryConsent.checked = false;
  syncOnStarRecoveryUI();
  showToast('已关闭安吉星自动登录');
});
const pwdLoginBtn = document.querySelector('#pwdLoginBtn');
const onstarCaptchaModal = document.querySelector('#onstarCaptchaModal');
const captchaRefreshBtn = document.querySelector('#captchaRefreshBtn');
const closeCaptchaBtn = document.querySelector('#closeCaptchaBtn');
const captchaStage = document.querySelector('#captchaStage');
const captchaBgImg = document.querySelector('#captchaBgImg');
const captchaBlockImg = document.querySelector('#captchaBlockImg');
const captchaSliderTrack = document.querySelector('#captchaSliderTrack');
const captchaSliderFill = document.querySelector('#captchaSliderFill');
const captchaSliderThumb = document.querySelector('#captchaSliderThumb');
const captchaTrackHint = document.querySelector('#captchaTrackHint');
const captchaStatusText = document.querySelector('#captchaStatusText');

const captchaState = {
  picId: '',
  blockPicY: 0,
  bgPicWidth: 600,
  bgPicHeight: 338,
  dragging: false,
  submitting: false,
  startClientX: 0,
  thumbOffset: 0,
  maxThumbOffset: 240,
};

if (onstarLoginPinInput && !isBound() && accountBinding.pin) {
  onstarLoginPinInput.value = accountBinding.pin;
}

const reloginOnStarBtn = document.querySelector('#reloginOnStarBtn');
reloginOnStarBtn?.addEventListener('click', () => {
  if (!isBound()) return;
  editingOnStarLogin = !editingOnStarLogin;
  if (editingOnStarLogin && onstarRecoveryConsent) onstarRecoveryConsent.checked = onStarRecovery.has(accountBinding.username);
  syncOnStarAccountCard(true);
  if (editingOnStarLogin) onstarPhoneInput?.focus();
});
document.querySelector('#cancelOnStarReloginBtn')?.addEventListener('click', () => {
  editingOnStarLogin = false;
  syncOnStarAccountCard(isBound());
  reloginOnStarBtn?.focus({ preventScroll: true });
});

function setCaptchaSliderOffset(px) {
  const clamped = Math.max(0, Math.min(captchaState.maxThumbOffset, px));
  captchaState.thumbOffset = clamped;
  const ratio = captchaState.maxThumbOffset > 0 ? clamped / captchaState.maxThumbOffset : 0;
  if (captchaSliderThumb) captchaSliderThumb.style.left = `${2 + clamped}px`;
  if (captchaSliderFill) captchaSliderFill.style.width = `${Math.round(clamped + 22)}px`;
  if (captchaTrackHint) captchaTrackHint.style.opacity = ratio > 0.08 ? '0.15' : '1';
  if (captchaStage && captchaBlockImg) {
    const stageW = captchaStage.clientWidth || 300;
    const blockW = captchaBlockImg.clientWidth || (stageW * (100 / captchaState.bgPicWidth));
    const maxBlockLeft = Math.max(0, stageW - blockW);
    captchaBlockImg.style.left = `${ratio * maxBlockLeft}px`;
  }
}

async function loadFreshCaptcha() {
  if (captchaStatusText) {
    captchaStatusText.style.color = 'var(--text-secondary)';
    captchaStatusText.textContent = '正在向安吉星获取官方安全拼图…';
  }
  captchaState.picId = '';
  captchaState.submitting = false;
  if (captchaSliderTrack && captchaSliderThumb) {
    captchaState.maxThumbOffset = Math.max(80, captchaSliderTrack.clientWidth - captchaSliderThumb.clientWidth - 4);
  }
  setCaptchaSliderOffset(0);
  try {
    const cap = await nativeOnStarClient.fetchLoginCaptcha();
    captchaState.picId = cap.picId;
    captchaState.blockPicY = cap.blockPicY;
    captchaState.bgPicWidth = cap.bgPicWidth || 600;
    captchaState.bgPicHeight = cap.bgPicHeight || 338;
    if (captchaBgImg) captchaBgImg.src = `data:image/png;base64,${cap.bgPicString}`;
    if (captchaBlockImg) {
      captchaBlockImg.src = `data:image/png;base64,${cap.blockPicString}`;
      captchaBlockImg.style.top = `${(cap.blockPicY / captchaState.bgPicHeight) * 100}%`;
    }
    if (captchaSliderTrack && captchaSliderThumb) {
      captchaState.maxThumbOffset = Math.max(80, captchaSliderTrack.clientWidth - captchaSliderThumb.clientWidth - 4);
    }
    setCaptchaSliderOffset(0);
    if (captchaStatusText) {
      captchaStatusText.style.color = 'var(--text-secondary)';
      captchaStatusText.textContent = '请向右拖动滑块，将拼图块对齐缺口后松手';
    }
  } catch (err) {
    if (isLicenseError(err)) {
      if (onstarCaptchaModal) onstarCaptchaModal.hidden = true;
      openLicenseGateModal(err.message);
      return;
    }
    if (captchaStatusText) {
      captchaStatusText.style.color = 'var(--danger)';
      captchaStatusText.textContent = `获取拼图失败：${err.message}`;
    }
  }
}

let finishVehicleSelection = null;

function openHomeNameModal() {
  if (!homeNameModal || !homeNameInput) return;
  homeNameInput.value = customHomeName;
  homeNameModal.hidden = false;
  homeNameInput.focus();
}

function maskVehicleVin(vin = '') {
  const clean = String(vin || '').trim().toUpperCase();
  if (clean.length >= 10) return `VIN:${clean.slice(0, 3)}******${clean.slice(-4)}`;
  return clean ? `VIN:${clean}` : '';
}

function pickBoundVehicle(vehicles, currentVin = '', { allowRename = false } = {}) {
  return new Promise(resolve => {
    const trigger = document.activeElement;
    const renameBtn = document.querySelector('#boundVehicleRenameBtn');
    if (renameBtn) renameBtn.hidden = !allowRename;
    finishVehicleSelection = vin => {
      finishVehicleSelection = null;
      boundVehicleModal.hidden = true;
      trigger?.focus();
      resolve(vin);
    };
    boundVehicleList.replaceChildren(...vehicles.map(vehicle => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'bound-vehicle-card';
      const isCurrent = vehicle.vin === currentVin;
      if (isCurrent) {
        button.setAttribute('aria-current', 'true');
        const badge = document.createElement('span');
        badge.className = 'bound-vehicle-badge';
        badge.textContent = '当前车辆';
        button.append(badge);
      }

      const info = document.createElement('div');
      info.className = 'bound-vehicle-info';

      const top = document.createElement('div');
      top.className = 'bound-vehicle-card-top';
      if (vehicle.brandName) {
        const brand = document.createElement('span');
        brand.className = 'bound-vehicle-brand-pill';
        brand.textContent = vehicle.brandName;
        top.append(brand);
      }
      const title = document.createElement('strong');
      title.className = 'bound-vehicle-card-title';
      title.textContent = vehicle.series || vehicle.modelName || '安吉星车辆';
      top.append(title);
      info.append(top);

      const vinLine = document.createElement('div');
      vinLine.className = 'bound-vehicle-card-vin';
      vinLine.textContent = maskVehicleVin(vehicle.vin);
      info.append(vinLine);

      if (vehicle.plateNumber) {
        const plateLine = document.createElement('div');
        plateLine.className = 'bound-vehicle-card-plate';
        plateLine.textContent = vehicle.plateNumber;
        info.append(plateLine);
      }

      button.append(info);

      if (vehicle.imageUrl) {
        const img = document.createElement('img');
        img.className = 'bound-vehicle-thumb';
        img.src = vehicle.imageUrl;
        img.alt = title.textContent;
        img.loading = 'lazy';
        img.addEventListener('error', () => img.remove());
        button.append(img);
      }

      button.addEventListener('click', () => finishVehicleSelection?.(vehicle.vin));
      return button;
    }));
    boundVehicleModal.hidden = false;
    boundVehicleList.querySelector('button')?.focus();
  });
}

document.querySelector('#boundVehicleRenameBtn')?.addEventListener('click', () => {
  finishVehicleSelection?.('');
  openHomeNameModal();
});

document.querySelector('#cancelBoundVehicleBtn')?.addEventListener('click', () => finishVehicleSelection?.(''));
boundVehicleModal?.addEventListener('click', event => {
  if (event.target === boundVehicleModal) finishVehicleSelection?.('');
});
boundVehicleModal?.addEventListener('keydown', event => {
  if (event.key === 'Escape') finishVehicleSelection?.('');
});

async function choosePasswordLoginVehicle(vehicles) {
  if (onstarCaptchaModal) onstarCaptchaModal.hidden = true;
  const vin = vehicles.length === 1 ? vehicles[0].vin : await pickBoundVehicle(vehicles, accountBinding.vin);
  if (!vin) throw Object.assign(new Error('已取消选择绑定车辆'), { code: 'VEHICLE_SELECTION_CANCELLED' });
  await appLicense.verify(true, vin);
  return vin;
}

function resetPreviousVehicleData(previousVin, nextVin) {
  if (!previousVin || previousVin === nextVin) return;
  resetRealVehicleStatus();
  state.hornActive = false;
  state.hornStartedAt = 0;
  accountBinding.lastLocation = null;
  trackRequestId++;
  lastAddressLookup = null;
  locationMapPreview = null;
  state.lastOdometer = null;
  state.telemetryDriving = false;
  state.telemetryDriveUntil = 0;
  if (state.driveMode === 'telemetry') {
    state.driveMode = 'off';
    state.targetSpeedKmh = 0;
    state.currentSpeedKmh = 0;
  }
  Object.assign(mapView, { carLat: null, carLon: null, carGps: null, camera: null, locationCamera: null, trackPoints: [], satelliteTrack: [], trip: null, tripMessage: '' });
  locAddressDetail.hidden = true;
  document.querySelector('#locMapLinks').style.display = 'none';
  mapStatus.textContent = '未获取位置';
  renderAmapView();
  localStorage.removeItem(TELEMETRY_STORAGE_KEY);
  localStorage.removeItem(NATIVE_PROFILE_STORAGE_KEY);
  localStorage.setItem(`${TRIP_HISTORY_STORAGE_KEY}:${previousVin}`, JSON.stringify(tripHistory));
  try {
    const savedTrips = JSON.parse(localStorage.getItem(`${TRIP_HISTORY_STORAGE_KEY}:${nextVin}`) || '[]');
    tripHistory = Array.isArray(savedTrips) ? savedTrips.slice(0, 30) : [];
  } catch {
    tripHistory = [];
  }
  saveTripHistory();
  Object.assign(cloudReportState, { loaded: false, tripsData: null, tripsError: null, cities: [], fuel: null, fuelError: null, behavior: null, behaviorError: null });
  resetTelemetryDisplayToUnbound();
  applyNativeVehicleProfile({}, { persist: false, autoPlate: false });
  latestNativeProfile = null;
}

async function openBoundVehicleSwitcher() {
  if (!isBound() || !useNativeChinaDirect() || vehicleSwitching || passwordLoginBusy) return;
  if (commandBusy || nativeTelemetryRequests || cloudReportState.loading) {
    showToast('车辆请求正在处理，请稍后再切换');
    return;
  }
  const binding = accountBinding;
  vehicleSwitching = true;
  if (boundVehicleBtn) boundVehicleBtn.disabled = true;
  try {
    nativeOnStarClient.configure(binding);
    const vehicles = await nativeOnStarClient.getVehicleList();
    if (binding !== accountBinding) return;
    if (!vehicles.length) throw new Error('安吉星暂未返回绑定车辆，请稍后重试');
    const vin = await pickBoundVehicle(vehicles, binding.vin, { allowRename: true });
    if (!vin || vin === binding.vin || binding !== accountBinding) return;
    await appLicense.verify(true, vin);
    if (binding !== accountBinding) return;
    const previousVin = binding.vin;
    const selected = vehicles.find(vehicle => vehicle.vin === vin);
    const vehicle = rawNativeOnStarClient.selectVehicle(vin);
    accountBinding = { ...binding, vin, modelName: selected.modelName, permToken: nativeOnStarClient.permToken || binding.permToken };
    resetPreviousVehicleData(previousVin, vin);
    localStorage.setItem(ACCOUNT_BINDING_STORAGE_KEY, JSON.stringify(accountBinding));
    syncAccountUI();
    syncModelHeaderLabels();
    applyRemoteTelemetry({ vin, vehicle, modelName: selected.modelName || `VIN 尾号 ${vin.slice(-6)}` });
    showToast('已切换绑定车辆');
  } catch (err) {
    showToast(err.message || '切换车辆失败');
  } finally {
    vehicleSwitching = false;
    if (boundVehicleBtn) boundVehicleBtn.disabled = !isBound() || !useNativeChinaDirect();
  }
  if (accountBinding !== binding && isBound()) {
    void refreshVehicleCapabilities('切换车辆后');
    void syncVehicleTelemetry(false).catch(() => showToast('已切换车辆，暂未同步到车况'));
    void refreshNativeVehicleProfile(false);
  }
}

boundVehicleBtn?.addEventListener('click', () => { void openBoundVehicleSwitcher(); });

async function finishPasswordLoginSuccess(data, pin, { phone, password }) {
  const previousVin = accountBinding.vin;
  const previousAccount = accountBinding.username;
  const wantsRecovery = Boolean(onstarRecoveryConsent?.checked && data.vin);
  accountBinding.username = data.username || '';
  accountBinding.permToken = data.permToken || '';
  accountBinding.refreshGrant = data.refreshGrant || '';
  accountBinding.accessSession = data.accessSession || null;
  accountBinding.pin = pin;
  accountBinding.vin = data.vin || '';
  accountBinding.modelName = data.modelName || data.telemetry?.modelName || '';

  // 绑定车辆后立即向授权服务器登记/核验当前 VIN，防跨车共用序列码
  if (!data.vin) await appLicense.verify(true);

  accountBinding.token = data.token || 'native-direct';
  resetPreviousVehicleData(previousVin, accountBinding.vin);
  localStorage.setItem(ACCOUNT_BINDING_STORAGE_KEY, JSON.stringify(accountBinding));
  if (onstarPwdInput) onstarPwdInput.value = '';
  editingOnStarLogin = false;
  if (onstarCaptchaModal) onstarCaptchaModal.hidden = true;
  syncAccountUI();
  void refreshVehicleCapabilities('登录后');
  if (data.telemetry) applyRemoteTelemetry(data.telemetry);
  if (data.nativeProfile) {
    applyNativeVehicleProfile(data.nativeProfile, { persist: true, autoPlate: true });
  } else {
    refreshNativeVehicleProfile(false);
  }
  autoSelectVehicleModelByOnStar({ modelName: accountBinding.modelName, vin: accountBinding.vin }, true);
  setBanner(`安吉星账号登录成功 · VIN ${accountBinding.vin || ''} · 已同步实车数据`);
  showToast('安吉星账号密码登录成功！已自动同步爱车');
  addActionLog(`安吉星账号密码直登成功 (VIN ${accountBinding.vin ? accountBinding.vin.slice(-6) : ''})`, 'ok');
  if (!wantsRecovery || previousAccount !== data.username) void onStarRecovery.forget(previousAccount);
  if (wantsRecovery) {
    const binding = accountBinding;
    try {
      await onStarRecovery.remember({ account: data.username, vin: data.vin, phone,
        passwordProof: createOnStarPasswordProof(password) },
        () => accountBinding === binding && accountBinding.username === data.username && onstarRecoveryConsent.checked);
    } catch {
      showToast('安吉星已登录，暂时无法更新自动恢复凭据');
    }
    syncOnStarRecoveryUI();
  }
}

// ---------- 安吉星原生车辆档案：自动真车牌、服务剩余天数、保险/驾照、年度足迹城市 ----------
const NATIVE_PROFILE_STORAGE_KEY = 'buick_native_profile_v1';

function extractUniqueCityNames(citiesRaw) {
  const out = [];
  if (!Array.isArray(citiesRaw)) return out;
  for (const item of citiesRaw) {
    if (!item) continue;
    if (typeof item === 'string') {
      const s = item.trim();
      if (s && !out.includes(s)) out.push(s);
      continue;
    }
    const list = Array.isArray(item.data) ? item.data : (Array.isArray(item.citylist) ? item.citylist : null);
    if (list) {
      for (const c of list) {
        const name = String((c && (c.cityname || c.cityName || c.name)) || '').trim();
        if (name && !out.includes(name)) out.push(name);
      }
      continue;
    }
    const name = String(item.cityname || item.cityName || item.city || item.name || '').trim();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

function guessPlateStyleFromText(plateText) {
  const clean = String(plateText || '').replace(/[·\s-]/g, '');
  if (clean.length >= 8) return 'green';
  return 'blue';
}

function applyNativeVehicleProfile(profile, { persist = true, autoPlate = true } = {}) {
  if (!profile || typeof profile !== 'object') return;
  latestNativeProfile = profile;
  if (persist) {
    try { localStorage.setItem(NATIVE_PROFILE_STORAGE_KEY, JSON.stringify(profile)); } catch (e) {}
  }

  const card = document.querySelector('#nativeVehicleProfileCard');
  if (card) card.hidden = !isBound();

  const extra = profile.extra || null;
  if (extra && extra.odometer != null) {
    applyOdometerFallback(extra.odometer, true);
  }
  const pkg = profile.servicePackage || null;
  const cities = Array.isArray(profile.cities) ? profile.cities : [];
  if (cities.length && typeof cloudReportState === 'object' && cloudReportState) {
    cloudReportState.cities = cities;
  }

  let hasAnyRow = false;

  const remBadge = document.querySelector('#onstarRemainDaysBadge');
  const pkgRow = document.querySelector('#profilePkgRow');
  const pkgVal = document.querySelector('#profilePkgVal');
  if (pkg && (pkg.remainingDays != null || pkg.packageName)) {
    hasAnyRow = true;
    if (remBadge) {
      if (pkg.remainingDays != null) {
        remBadge.hidden = false;
        remBadge.textContent = `剩余 ${pkg.remainingDays} 天`;
      } else {
        remBadge.hidden = true;
      }
    }
    if (pkgRow && pkgVal) {
      pkgRow.hidden = false;
      const parts = [pkg.packageName || '安吉星互联服务'];
      if (pkg.expireDate) parts.push(`至 ${pkg.expireDate}`);
      pkgVal.textContent = parts.join(' · ');
    }
  } else {
    if (remBadge) remBadge.hidden = true;
    if (pkgRow) pkgRow.hidden = true;
  }

  const plateRow = document.querySelector('#profilePlateRow');
  const plateVal = document.querySelector('#profilePlateVal');
  const realPlate = extra && extra.licensePlate ? String(extra.licensePlate).trim().toUpperCase() : '';
  if (realPlate) {
    hasAnyRow = true;
    if (plateRow && plateVal) {
      plateRow.hidden = false;
      plateVal.textContent = realPlate;
    }
    if (autoPlate) {
      const saved = loadSavedPlateConfig();
      const isDefaultShowroom = !saved || !saved.text || (saved.text === '君越白金款' && saved.style === 'showroom');
      if (isDefaultShowroom) {
        applyCustomPlate({ style: guessPlateStyleFromText(realPlate), text: realPlate }, true);
        addActionLog(`已自动同步安吉星登记车牌到 3D 车模：${realPlate}`, 'ok');
      }
    }
  } else if (plateRow) {
    plateRow.hidden = true;
  }

  const setOptRow = (rowId, valId, val) => {
    const r = document.querySelector(rowId);
    const v = document.querySelector(valId);
    const s = String(val || '').trim();
    if (r && v && s) {
      hasAnyRow = true;
      r.hidden = false;
      v.textContent = s;
    } else if (r) {
      r.hidden = true;
    }
  };
  setOptRow('#profileInsCompRow', '#profileInsCompVal', extra && extra.insuranceComp);
  setOptRow('#profileCompInsRow', '#profileCompInsVal', extra && extra.compulsoryInsuranceExpireDate);
  setOptRow('#profileBizInsRow', '#profileBizInsVal', extra && extra.businessInsuranceExpireDate);
  setOptRow('#profileDrvLicRow', '#profileDrvLicVal', extra && extra.drivingLicenseDate);

  const cityNames = extractUniqueCityNames(cities);
  const citiesRow = document.querySelector('#profileCitiesRow');
  const citiesCount = document.querySelector('#profileCitiesCount');
  const citiesVal = document.querySelector('#profileCitiesVal');
  if (cityNames.length && citiesRow && citiesCount && citiesVal) {
    hasAnyRow = true;
    citiesRow.hidden = false;
    citiesCount.textContent = `已点亮 ${cityNames.length} 座城市`;
    citiesVal.textContent = `${cityNames.slice(0, 12).join(' · ')}${cityNames.length > 12 ? ` 等 ${cityNames.length} 城` : ''}`;
  } else if (citiesRow) {
    citiesRow.hidden = true;
  }

  const emptyHint = document.querySelector('#profileEmptyHint');
  if (emptyHint) emptyHint.hidden = hasAnyRow;
  leaderboardCtrl?.maybeReport();
}

async function refreshNativeVehicleProfile(manual = false, source = manual ? '我的·手动刷新档案' : '车辆档案/服务期限') {
  if (!isBound() || !hasNativeOnStarHttp() || vehicleSwitching) return;
  const vin = accountBinding.vin;
  const username = accountBinding.username;
  const btn = document.querySelector('#refreshNativeProfileBtn');
  if (manual && btn) {
    btn.disabled = true;
    btn.textContent = '同步中…';
  }
  try {
    nativeOnStarClient.configure(accountBinding);
    const prof = await nativeOnStarClient.getNativeVehicleProfile(source);
    if (accountBinding.vin !== vin || accountBinding.username !== username) return;
    if (prof) {
      applyNativeVehicleProfile(prof, { persist: true, autoPlate: true });
      void refreshVehicleCapabilities();
      if (manual) {
        showToast('安吉星车辆档案与服务期限已同步');
        addActionLog('已同步原生车辆档案与安吉星服务天数', 'ok');
      }
    } else if (manual) {
      showToast('暂未获取到扩展档案信息');
    }
  } catch (err) {
    if (manual) {
      showToast(`刷新档案失败：${err.message}`);
    }
  } finally {
    if (manual && btn) {
      btn.disabled = false;
      btn.textContent = '刷新档案';
    }
  }
}

document.querySelector('#refreshNativeProfileBtn')?.addEventListener('click', () => {
  refreshNativeVehicleProfile(true);
});

document.querySelector('#syncRealPlateBtn')?.addEventListener('click', () => {
  const realPlate = latestNativeProfile?.extra?.licensePlate;
  if (!realPlate) {
    showToast('当前档案未返回登记车牌');
    return;
  }
  applyCustomPlate({ style: guessPlateStyleFromText(realPlate), text: realPlate }, true);
  showToast(`已将真实车牌 ${realPlate} 同步至 3D 车模`);
  addActionLog(`手动同步车牌至 3D 车模：${realPlate}`, 'ok');
});

async function submitPasswordLoginWithSlider() {
  if (!captchaState.picId || captchaState.submitting || passwordLoginBusy || vehicleSwitching) return;
  if (commandBusy || nativeTelemetryRequests || cloudReportState.loading) {
    showToast('车辆请求正在处理，请稍后再登录');
    return;
  }
  captchaState.submitting = true;
  passwordLoginBusy = true;
  const stageW = (captchaStage && captchaStage.clientWidth) || 300;
  const blockW = (captchaBlockImg && captchaBlockImg.clientWidth) || (stageW * (100 / captchaState.bgPicWidth));
  const maxBlockLeft = Math.max(1, stageW - blockW);
  const ratio = captchaState.maxThumbOffset > 0 ? captchaState.thumbOffset / captchaState.maxThumbOffset : 0;
  const xCoord = (ratio * maxBlockLeft / stageW) * captchaState.bgPicWidth;
  const yCoord = captchaState.blockPicY;

  if (captchaStatusText) {
    captchaStatusText.style.color = 'var(--accent)';
    captchaStatusText.textContent = '正在校验拼图并登录安吉星…';
  }
  const phone = (onstarPhoneInput?.value || '').trim();
  const password = onstarPwdInput?.value || '';
  const pin = (onstarLoginPinInput?.value || accountBinding.pin || '').trim();

  try {
    const data = await nativeOnStarClient.loginWithPassword({
      phone,
      password,
      pin,
      x: xCoord,
      y: yCoord,
      picId: captchaState.picId,
      chooseVehicle: choosePasswordLoginVehicle,
    });
    await finishPasswordLoginSuccess(data, pin, { phone, password });
  } catch (err) {
    if (err.code === 'VEHICLE_SELECTION_CANCELLED' || err.code === 'LICENSE_VIN_MISMATCH') {
      syncAccountUI();
      if (err.code === 'LICENSE_VIN_MISMATCH') showToast(err.message);
      return;
    }
    if (isLicenseError(err)) {
      accountBinding.token = '';
      if (onstarCaptchaModal) onstarCaptchaModal.hidden = true;
      openLicenseGateModal(err.message);
      return;
    }
    if (captchaStatusText) {
      captchaStatusText.style.color = 'var(--danger)';
      captchaStatusText.textContent = err.message || '验证失败，请重试';
    }
    if (err.isCaptchaError) {
      setTimeout(() => loadFreshCaptcha(), 700);
    } else {
      showToast(err.message || '安吉星登录失败');
      setTimeout(() => loadFreshCaptcha(), 1100);
    }
  } finally {
    captchaState.submitting = false;
    passwordLoginBusy = false;
    if (boundVehicleBtn) boundVehicleBtn.disabled = !isBound() || !useNativeChinaDirect();
  }
}

pwdLoginBtn?.addEventListener('click', async () => {
  try {
    await appLicense.verify(false);
  } catch (err) {
    if (isLicenseError(err)) {
      openLicenseGateModal(err.message);
      return;
    }
    throw err;
  }
  if (!hasNativeOnStarHttp()) {
    showToast('账号密码免抓包直登请在 iPhone App 内使用');
    return;
  }
  const phone = (onstarPhoneInput?.value || '').trim();
  const password = onstarPwdInput?.value || '';
  const pin = (onstarLoginPinInput?.value || accountBinding.pin || '').trim();
  if (!phone) {
    showToast('请输入安吉星注册手机号或账号');
    return;
  }
  if (!password) {
    showToast('请输入安吉星登录密码');
    return;
  }
  if (passwordLoginBusy || vehicleSwitching || commandBusy || nativeTelemetryRequests || cloudReportState.loading) {
    showToast('车辆请求正在处理，请稍后再登录');
    return;
  }

  passwordLoginBusy = true;
  const origText = pwdLoginBtn.textContent;
  pwdLoginBtn.disabled = true;
  pwdLoginBtn.textContent = '正在直连安吉星登录…';
  try {
    const data = await nativeOnStarClient.loginWithPassword({
      phone,
      password,
      pin,
      chooseVehicle: choosePasswordLoginVehicle,
    });
    await finishPasswordLoginSuccess(data, pin, { phone, password });
  } catch (err) {
    if (err.code === 'VEHICLE_SELECTION_CANCELLED' || err.code === 'LICENSE_VIN_MISMATCH') {
      syncAccountUI();
      if (err.code === 'LICENSE_VIN_MISMATCH') showToast(err.message);
      return;
    }
    if (isLicenseError(err)) {
      accountBinding.token = '';
      openLicenseGateModal(err.message);
      return;
    }
    if (err && err.needCaptcha) {
      if (onstarCaptchaModal) onstarCaptchaModal.hidden = false;
      await loadFreshCaptcha();
      return;
    }
    showToast(err.message || '安吉星登录失败，请检查账号密码');
    addActionLog(`安吉星直登失败：${err.message || '未知错误'}`, 'warn');
  } finally {
    passwordLoginBusy = false;
    if (boundVehicleBtn) boundVehicleBtn.disabled = !isBound() || !useNativeChinaDirect();
    pwdLoginBtn.disabled = false;
    pwdLoginBtn.textContent = origText;
  }
});

captchaRefreshBtn?.addEventListener('click', loadFreshCaptcha);
closeCaptchaBtn?.addEventListener('click', () => {
  if (onstarCaptchaModal) onstarCaptchaModal.hidden = true;
});

function onCaptchaDragStart(clientX) {
  if (!captchaState.picId || captchaState.submitting) return;
  if (captchaSliderTrack && captchaSliderThumb) {
    captchaState.maxThumbOffset = Math.max(80, captchaSliderTrack.clientWidth - captchaSliderThumb.clientWidth - 4);
  }
  captchaState.dragging = true;
  captchaState.startClientX = clientX - captchaState.thumbOffset;
}
function onCaptchaDragMove(clientX) {
  if (!captchaState.dragging) return;
  setCaptchaSliderOffset(clientX - captchaState.startClientX);
}
function onCaptchaDragEnd() {
  if (!captchaState.dragging) return;
  captchaState.dragging = false;
  if (captchaState.thumbOffset < 8) {
    setCaptchaSliderOffset(0);
    return;
  }
  submitPasswordLoginWithSlider();
}

captchaSliderThumb?.addEventListener('pointerdown', e => {
  e.preventDefault();
  captchaSliderThumb.setPointerCapture?.(e.pointerId);
  onCaptchaDragStart(e.clientX);
});
captchaSliderThumb?.addEventListener('pointermove', e => {
  if (!captchaState.dragging) return;
  e.preventDefault();
  onCaptchaDragMove(e.clientX);
});
captchaSliderThumb?.addEventListener('pointerup', () => onCaptchaDragEnd());
captchaSliderThumb?.addEventListener('pointercancel', () => {
  captchaState.dragging = false;
  setCaptchaSliderOffset(0);
});

// ---------- Digital Key / OnStar Vehicle Sharing Center (Top-Right Bluetooth Key Button) ----------
const shareKeyTopBtn = document.querySelector('#shareKeyTopBtn');
const shareKeyModal = document.querySelector('#shareKeyModal');
const closeShareKeyBtn = document.querySelector('#closeShareKeyBtn');
const shareRefreshBtn = document.querySelector('#shareRefreshBtn');
const shareListPane = document.querySelector('#shareListPane');
const shareAddPane = document.querySelector('#shareAddPane');
const shareCarName = document.querySelector('#shareCarName');
const shareCarVin = document.querySelector('#shareCarVin');
const openAddShareBtn = document.querySelector('#openAddShareBtn');
const backShareListBtn = document.querySelector('#backShareListBtn');
const shareDriverList = document.querySelector('#shareDriverList');
const shareInviteResultBox = document.querySelector('#shareInviteResultBox');
const shareInviteExpire = document.querySelector('#shareInviteExpire');
const shareInviteUrlText = document.querySelector('#shareInviteUrlText');
const copyShareUrlBtn = document.querySelector('#copyShareUrlBtn');
const nativeShareUrlBtn = document.querySelector('#nativeShareUrlBtn');
const sharePhoneInput = document.querySelector('#sharePhoneInput');
const shareFamilyInput = document.querySelector('#shareFamilyInput');
const shareGivenInput = document.querySelector('#shareGivenInput');
const sharePinInput = document.querySelector('#sharePinInput');
const submitAddShareBtn = document.querySelector('#submitAddShareBtn');

const shareState = {
  tab: 'mine', // 'mine' | 'received'
  myShared: [],
  received: [],
  limit: 0,
  perms: { status: true, remote: true, location: true },
  lastInviteUrl: '',
  busy: false,
};

function maskPhone(p) {
  const s = String(p || '').replace(/\D/g, '');
  if (s.length === 11) return `${s.slice(0, 3)}****${s.slice(7)}`;
  return p || '--';
}

function maskVinText(v) {
  const s = String(v || '').trim();
  if (s.length >= 10) return `${s.slice(0, 3)}******${s.slice(-4)}`;
  return s || '未绑定';
}

function formatAuthScopeText(item) {
  const parts = [];
  if (String(item.authDataStatus || '') === '1') parts.push('车况信息');
  const at = String(item.authType || '').toUpperCase();
  if (at === 'ALL') {
    parts.push('远程遥控', '车辆位置');
  } else {
    if (at.includes('REMOTE') || at.includes('CONTROL')) parts.push('远程遥控');
    if (at.includes('LOC') || at.includes('POS')) parts.push('车辆位置');
  }
  return parts.length ? parts.join(' | ') : '--';
}

function showShareInviteLink(url, expireText = '') {
  shareState.lastInviteUrl = url || '';
  if (!shareInviteResultBox) return;
  if (!url) {
    shareInviteResultBox.hidden = true;
    return;
  }
  shareInviteResultBox.hidden = false;
  if (shareInviteUrlText) shareInviteUrlText.textContent = url;
  if (shareInviteExpire) shareInviteExpire.textContent = expireText ? `有效至 ${expireText}` : '待对方确认';
}

function renderShareDriverCards() {
  if (!shareDriverList) return;
  const list = shareState.tab === 'mine' ? shareState.myShared : shareState.received;
  if (!isBound()) {
    shareDriverList.innerHTML =
      `<div style="font-size:12px;color:var(--text-secondary);text-align:center;padding:18px 8px;line-height:1.6">` +
      `尚未绑定安吉星实车，无法读取共享成员<br><button class="chip-btn active" id="shareGoBindBtn" type="button" style="margin-top:10px;padding:8px 16px">前往「我的」绑定安吉星</button></div>`;
    shareDriverList.querySelector('#shareGoBindBtn')?.addEventListener('click', () => {
      if (shareKeyModal) shareKeyModal.hidden = true;
      switchTab('me');
    });
    return;
  }
  if (!list.length) {
    shareDriverList.innerHTML = `<div style="font-size:12px;color:var(--text-muted);text-align:center;padding:18px 8px">${shareState.tab === 'mine' ? '暂无共享成员，点击右上角「+ 添加成员」即可生成安吉星共享钥匙链接' : '暂未收到他人共享给您的车辆'}</div>`;
    return;
  }
  const esc = s => String(s || '').replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  shareDriverList.innerHTML = list
    .map((item, idx) => {
      const name = esc(`${item.familyName || ''}${item.givenName || ''}`.trim() || '共享成员');
      const phone = esc(maskPhone(item.context || item.phone));
      const stCode = String(item.authorizeStatus ?? '');
      const stMeta =
        stCode === '1'
          ? { text: '已授权', cls: 'on' }
          : stCode === '2'
            ? { text: '待确认', cls: 'wait' }
            : { text: '未授权', cls: 'off' };
      const scope = esc(formatAuthScopeText(item));
      const expiry = item.authExpiryDate ? esc(String(item.authExpiryDate).split('-').pop().trim()) : '--';
      const canToggle = shareState.tab === 'mine' && Boolean(item.driverSubscriberId) && stCode !== '2';
      const switchHtml = canToggle
        ? `<button class="ios-switch ${stCode === '1' ? 'on' : ''}" type="button" data-toggle-driver-idx="${idx}" title="${stCode === '1' ? '关闭该成员授权' : '开启该成员授权'}"></button>`
        : `<span class="share-status-pill ${stMeta.cls}">${stMeta.text}</span>`;
      const actionBtn =
        stCode === '2' && item.applyId
          ? `<button class="mini-pill-btn active" type="button" data-reinvite-idx="${idx}" style="padding:5px 10px;font-size:11px">再次邀请</button>`
          : canToggle
            ? `<button class="mini-pill-btn" type="button" data-edit-driver-idx="${idx}" style="padding:4px 10px;font-size:11px">编辑 / 取消授权</button>`
            : '';
      return (
        `<div class="share-driver-card">` +
        `<div class="share-driver-head"><div style="display:flex;align-items:center;gap:7px"><strong style="font-size:13.5px;color:var(--text-primary)">${name}</strong><span class="share-status-pill ${stMeta.cls}">${stMeta.text}</span></div>${canToggle ? switchHtml : ''}</div>` +
        `<div style="font-size:11.5px;color:var(--text-secondary)">手机号码：${phone}</div>` +
        `<div style="font-size:11.5px;color:var(--text-secondary)">授权范围：${scope}</div>` +
        `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:4px;border-top:1px solid var(--border);font-size:11px;color:var(--text-muted)">` +
        `<span>有效期至：${expiry}</span>${actionBtn}</div>` +
        `</div>`
      );
    })
    .join('');

  shareDriverList.querySelectorAll('[data-toggle-driver-idx]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const item = list[Number(btn.dataset.toggleDriverIdx)];
      if (!item || !item.driverSubscriberId) return;
      const isCurrentlyOn = String(item.authorizeStatus) === '1';
      const nextEnable = !isCurrentlyOn;
      const fullName = `${item.familyName || ''}${item.givenName || ''}`.trim() || maskPhone(item.context);
      const ok = await showConfirmCommandModal({
        title: nextEnable ? '开启共享授权' : '关闭共享授权',
        desc: nextEnable
          ? `是否开启「${fullName}」的远程控车与车况授权？`
          : `是否关闭「${fullName}」的车辆共享授权？`,
        sub: nextEnable ? '默认开启 24 小时全部授权（也可点「编辑」自定义 7 天或永久）。' : '关闭后对方将立即无法控制车辆或查看车况。',
        okText: nextEnable ? '确定开启' : '确定关闭',
        cancelText: '取消',
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        nativeOnStarClient.configure(accountBinding);
        await nativeOnStarClient.updateDriverAuthorization({
          driverSubscriberId: item.driverSubscriberId,
          phone: item.context || item.phone || '',
          enable: nextEnable,
          limit: item.limit && String(item.limit) !== '' ? String(item.limit) : '24',
          authType: item.authType || 'ALL',
          authDataStatus: item.authDataStatus || '1',
        });
        showToast(nextEnable ? `已开启「${fullName}」授权` : `已关闭「${fullName}」授权`);
        addActionLog(`${nextEnable ? '开启' : '关闭'}车辆共享授权：${fullName}`, 'ok');
        await loadShareDrivers();
      } catch (err) {
        showToast(`操作失败：${err.message}`);
        addActionLog(`修改共享授权失败：${err.message}`, 'err');
      } finally {
        btn.disabled = false;
      }
    });
  });

  shareDriverList.querySelectorAll('[data-edit-driver-idx]').forEach(btn => {
    btn.addEventListener('click', () => {
      const item = list[Number(btn.dataset.editDriverIdx)];
      if (!item || !item.driverSubscriberId) return;
      openShareEditPane(item);
    });
  });

  shareDriverList.querySelectorAll('[data-reinvite-idx]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const item = list[Number(btn.dataset.reinviteIdx)];
      if (!item || !item.applyId) return;
      btn.disabled = true;
      btn.textContent = '生成中…';
      try {
        nativeOnStarClient.configure(accountBinding);
        const res = await nativeOnStarClient.reinviteSharedDriver(item.applyId);
        if (res && res.url) {
          showShareInviteLink(res.url, res.shareTime || '');
          showToast('已刷新邀请链接，可一键发送微信好友');
          addActionLog(`已刷新「${item.familyName || ''}${item.givenName || ''}」车辆共享邀请链接`, 'ok');
        }
      } catch (err) {
        showToast(`刷新邀请失败：${err.message}`);
        addActionLog(`刷新共享邀请失败：${err.message}`, 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = '再次邀请';
      }
    });
  });
}

async function loadShareDrivers() {
  if (shareCarName) shareCarName.textContent = (accountBinding.modelName || '全新一代君越 2025款').trim();
  if (shareCarVin) shareCarVin.textContent = `VIN: ${maskVinText(accountBinding.vin)}`;
  if (!isBound()) {
    renderShareDriverCards();
    return;
  }
  if (!useNativeChinaDirect()) {
    if (shareDriverList) {
      shareDriverList.innerHTML = `<div style="font-size:12px;color:var(--text-secondary);text-align:center;padding:18px 8px">车辆共享中心需在 iPhone App 内通过安吉星本机直连使用</div>`;
    }
    return;
  }
  if (shareDriverList) {
    shareDriverList.innerHTML = `<div style="font-size:12px;color:var(--text-muted);text-align:center;padding:18px 8px">正在同步安吉星车辆共享列表…</div>`;
  }
  try {
    nativeOnStarClient.configure(accountBinding);
    const data = await nativeOnStarClient.getSharedDrivers();
    shareState.myShared = data.myShared || [];
    shareState.received = data.received || [];
    if (data.modelDTO && data.modelDTO.maskVin && shareCarVin) {
      shareCarVin.textContent = `VIN: ${data.modelDTO.maskVin}`;
    }
    renderShareDriverCards();
  } catch (err) {
    if (isLicenseError(err)) {
      openLicenseGateModal(err.message);
    }
    if (shareDriverList) {
      shareDriverList.innerHTML = `<div style="font-size:12px;color:var(--danger);text-align:center;padding:16px 8px;line-height:1.5">同步失败：${err.message}</div>`;
    }
  }
}

const shareEditPane = document.querySelector('#shareEditPane');
const shareEditMemberName = document.querySelector('#shareEditMemberName');
const shareEditMemberPhone = document.querySelector('#shareEditMemberPhone');
const backFromEditBtn = document.querySelector('#backFromEditBtn');
const revokeEditShareBtn = document.querySelector('#revokeEditShareBtn');
const saveEditShareBtn = document.querySelector('#saveEditShareBtn');
const shareEditState = {
  driver: null,
  limit: '24',
  perms: { status: true, remote: true, location: true },
};

function openShareEditPane(driver) {
  shareEditState.driver = driver;
  shareEditState.limit = driver.limit === '0' ? '0' : driver.limit === '168' ? '168' : '24';
  const at = String(driver.authType || 'ALL').toUpperCase();
  shareEditState.perms = {
    status: String(driver.authDataStatus ?? '1') !== '0',
    remote: !at || at === 'ALL' || at.includes('REMOTE'),
    location: !at || at === 'ALL' || at.includes('LOC'),
  };
  if (shareEditMemberName) shareEditMemberName.textContent = `${driver.familyName || ''}${driver.givenName || ''}`.trim() || '共享成员';
  if (shareEditMemberPhone) shareEditMemberPhone.textContent = `手机号码：${maskPhone(driver.context || driver.phone)}`;
  document.querySelectorAll('[data-edit-limit]').forEach(b => b.classList.toggle('active', b.dataset.editLimit === shareEditState.limit));
  document.querySelectorAll('[data-edit-perm]').forEach(b => b.classList.toggle('active', Boolean(shareEditState.perms[b.dataset.editPerm])));
  if (shareListPane) shareListPane.hidden = true;
  if (shareAddPane) shareAddPane.hidden = true;
  if (shareEditPane) shareEditPane.hidden = false;
}

document.querySelectorAll('[data-edit-limit]').forEach(btn => {
  btn.addEventListener('click', () => {
    shareEditState.limit = btn.dataset.editLimit || '24';
    document.querySelectorAll('[data-edit-limit]').forEach(b => b.classList.toggle('active', b === btn));
  });
});

document.querySelectorAll('[data-edit-perm]').forEach(btn => {
  btn.addEventListener('click', () => {
    const k = btn.dataset.editPerm;
    if (!k) return;
    shareEditState.perms[k] = !shareEditState.perms[k];
    btn.classList.toggle('active', shareEditState.perms[k]);
  });
});

backFromEditBtn?.addEventListener('click', () => {
  if (shareEditPane) shareEditPane.hidden = true;
  if (shareListPane) shareListPane.hidden = false;
});

async function submitShareEdit(enable) {
  const drv = shareEditState.driver;
  if (!drv || !drv.driverSubscriberId) return;
  const fullName = `${drv.familyName || ''}${drv.givenName || ''}`.trim() || maskPhone(drv.context);
  const authType =
    shareEditState.perms.remote && shareEditState.perms.location
      ? 'ALL'
      : shareEditState.perms.remote
        ? 'REMOTE'
        : shareEditState.perms.location
          ? 'LOCATION'
          : '';
  const authDataStatus = shareEditState.perms.status ? '1' : '0';
  if (saveEditShareBtn) saveEditShareBtn.disabled = true;
  if (revokeEditShareBtn) revokeEditShareBtn.disabled = true;
  try {
    nativeOnStarClient.configure(accountBinding);
    await nativeOnStarClient.updateDriverAuthorization({
      driverSubscriberId: drv.driverSubscriberId,
      phone: drv.context || drv.phone || '',
      enable,
      limit: shareEditState.limit,
      authType,
      authDataStatus,
    });
    showToast(enable ? `已更新并开启「${fullName}」授权` : `已关闭/取消「${fullName}」授权`);
    addActionLog(`${enable ? '编辑并开启' : '关闭/取消'}共享授权：${fullName}`, 'ok');
    if (shareEditPane) shareEditPane.hidden = true;
    if (shareListPane) shareListPane.hidden = false;
    await loadShareDrivers();
  } catch (err) {
    showToast(`操作失败：${err.message}`);
    addActionLog(`编辑共享授权失败：${err.message}`, 'err');
  } finally {
    if (saveEditShareBtn) saveEditShareBtn.disabled = false;
    if (revokeEditShareBtn) revokeEditShareBtn.disabled = false;
  }
}

saveEditShareBtn?.addEventListener('click', () => submitShareEdit(true));
revokeEditShareBtn?.addEventListener('click', () => submitShareEdit(false));

function openShareKeyModal() {
  if (!shareKeyModal) return;
  if (shareListPane) shareListPane.hidden = false;
  if (shareAddPane) shareAddPane.hidden = true;
  if (shareEditPane) shareEditPane.hidden = true;
  if (sharePinInput && accountBinding.pin && !sharePinInput.value) {
    sharePinInput.value = accountBinding.pin;
  }
  shareKeyModal.hidden = false;
  loadShareDrivers();
}

shareKeyTopBtn?.addEventListener('click', openShareKeyModal);
closeShareKeyBtn?.addEventListener('click', () => { if (shareKeyModal) shareKeyModal.hidden = true; });
shareKeyModal?.addEventListener('click', e => { if (e.target === shareKeyModal) shareKeyModal.hidden = true; });
shareRefreshBtn?.addEventListener('click', loadShareDrivers);

document.querySelectorAll('[data-share-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    shareState.tab = btn.dataset.shareTab === 'received' ? 'received' : 'mine';
    document.querySelectorAll('[data-share-tab]').forEach(b => b.classList.toggle('active', b === btn));
    if (shareListPane) shareListPane.hidden = false;
    if (shareAddPane) shareAddPane.hidden = true;
    if (shareEditPane) shareEditPane.hidden = true;
    renderShareDriverCards();
  });
});

openAddShareBtn?.addEventListener('click', () => {
  if (!isBound()) {
    showToast('请先在「我的」绑定安吉星');
    if (shareKeyModal) shareKeyModal.hidden = true;
    switchTab('me');
    return;
  }
  if (shareListPane) shareListPane.hidden = true;
  if (shareAddPane) shareAddPane.hidden = false;
  if (sharePinInput && accountBinding.pin) sharePinInput.value = accountBinding.pin;
});
backShareListBtn?.addEventListener('click', () => {
  if (shareListPane) shareListPane.hidden = false;
  if (shareAddPane) shareAddPane.hidden = true;
});

document.querySelectorAll('[data-share-limit]').forEach(btn => {
  btn.addEventListener('click', () => {
    shareState.limit = Number(btn.dataset.shareLimit) || 0;
    document.querySelectorAll('[data-share-limit]').forEach(b => b.classList.toggle('active', b === btn));
  });
});

document.querySelectorAll('[data-share-perm]').forEach(btn => {
  btn.addEventListener('click', () => {
    const k = btn.dataset.sharePerm;
    if (!k) return;
    shareState.perms[k] = !shareState.perms[k];
    btn.classList.toggle('active', shareState.perms[k]);
  });
});

submitAddShareBtn?.addEventListener('click', async () => {
  if (shareState.busy) return;
  if (!useNativeChinaDirect()) {
    showToast('请在 iPhone App 内使用安吉星直连添加共享成员');
    return;
  }
  const phone = (sharePhoneInput?.value || '').trim();
  const familyName = (shareFamilyInput?.value || '').trim();
  const givenName = (shareGivenInput?.value || '').trim();
  const pin = (sharePinInput?.value || accountBinding.pin || '').trim();
  const authType =
    shareState.perms.remote && shareState.perms.location
      ? 'ALL'
      : shareState.perms.remote
        ? 'REMOTE'
        : shareState.perms.location
          ? 'LOCATION'
          : 'ALL';
  const authDataStatus = shareState.perms.status ? '1' : '0';

  shareState.busy = true;
  submitAddShareBtn.disabled = true;
  submitAddShareBtn.textContent = '正在校验并生成共享链接…';
  try {
    nativeOnStarClient.configure(accountBinding);
    const data = await nativeOnStarClient.addSharedDriver({
      phone,
      familyName,
      givenName,
      limit: shareState.limit,
      authType,
      authDataStatus,
      pin,
    });
    if (shareListPane) shareListPane.hidden = false;
    if (shareAddPane) shareAddPane.hidden = true;
    if (sharePhoneInput) sharePhoneInput.value = '';
    if (shareFamilyInput) shareFamilyInput.value = '';
    if (shareGivenInput) shareGivenInput.value = '';
    const inviteUrl = data.addDriverH5Url || data.url || '';
    showShareInviteLink(inviteUrl, data.inviteTime || data.shareTime || '');
    showToast('共享成员添加成功，已生成邀请链接');
    addActionLog(`已发起车辆共享：${familyName}${givenName} (${maskPhone(phone)})`, 'ok');
    await loadShareDrivers();
  } catch (err) {
    showToast(`添加失败：${err.message}`);
    addActionLog(`添加共享成员失败：${err.message}`, 'err');
  } finally {
    shareState.busy = false;
    submitAddShareBtn.disabled = false;
    submitAddShareBtn.textContent = '确认添加并生成分享链接';
  }
});

copyShareUrlBtn?.addEventListener('click', async () => {
  if (!shareState.lastInviteUrl) return;
  try {
    await navigator.clipboard.writeText(shareState.lastInviteUrl);
    showToast('已复制安吉星共享邀请链接，可粘贴发给微信好友');
  } catch (e) {
    showToast('请长按上方链接手动复制');
  }
});

nativeShareUrlBtn?.addEventListener('click', async () => {
  if (!shareState.lastInviteUrl) return;
  const shareText = `我向你共享了「${accountBinding.modelName || '2025款 别克君越'}」安吉星远程控车钥匙，点击确认接收：${shareState.lastInviteUrl}`;
  if (navigator.share) {
    try {
      await navigator.share({
        title: '安吉星车辆共享邀请',
        text: '点击接受我的车辆远程控车共享授权',
        url: shareState.lastInviteUrl,
      });
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(shareText);
    showToast('已复制邀请链接，正在打开微信…');
    setTimeout(() => { window.location.href = 'weixin://'; }, 180);
  } catch (e) {
    showToast('请点击「复制邀请链接」后发给微信好友');
  }
});

fetchLocationBtn?.addEventListener('click', async () => {
  if (!isBound()) {
    showToast('请先在「我的」绑定并连接安吉星');
    switchTab('me');
    return;
  }
  const res = await dispatchVehicleCommand('location');
  if (res.ok && res.confirmed && res.data && res.data.location) {
    applyVehicleLocation(res.data.location);
  } else {
    const locSub = document.querySelector('#locStatusSub');
    if (locSub) {
      locSub.textContent = (res && res.data && res.data.message) || '未能获取实车位置，请稍后重试';
    }
  }
});

// ---------- Cloud Driving Reports: Recent Trips + Daily Fuel + Driving Behavior Evaluation ----------
const reportTripsPane = document.querySelector('#reportTripsPane');
const reportFuelPane = document.querySelector('#reportFuelPane');
const reportBehaviorPane = document.querySelector('#reportBehaviorPane');
const fuelOverview = document.querySelector('#openFuelReport');
const drivingBehaviorContent = document.querySelector('#drivingBehaviorContent');
const visitedCitiesRow = document.querySelector('#visitedCitiesRow');
const visitedCitiesVal = document.querySelector('#visitedCitiesVal');

const cloudReportState = {
  tab: 'trips',
  loaded: false,
  loading: false,
  tripsData: null,
  tripsError: null,
  cities: [],
  fuel: null,
  fuelError: null,
  behavior: null,
  behaviorError: null,
};
let fuelReportState;

function formatDurationMs(ms) {
  const totalMin = Math.max(1, Math.round(Number(ms || 0) / 60000));
  if (totalMin < 60) return `${totalMin} 分钟`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h}小时${m}分` : `${h}小时`;
}

function formatTripClock(ts) {
  const s = String(ts || '');
  // "2026-12-09:15:06:09" -> "15:06"
  const m = s.match(/(\d{2}:\d{2})(?::\d{2})?$/);
  return m ? m[1] : s;
}

function setTripDetails(trip) {
  const numberWithUnit = (value, digits, unit) => value != null && String(value).trim() && Number.isFinite(Number(value))
    ? Number(value).toFixed(digits) + ' ' + unit : '—';
  const seconds = Math.floor(Number(trip?.tripTime) / 1000);
  const duration = seconds > 0 ? Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒' : '—';
  const distance = numberWithUnit(trip?.tripMileage, 2, 'km');
  const fields = {
    tripDetailTime: trip?._date || '',
    tripDetailStart: trip?.ignitionPOIAddress || trip?.ignitionPOI || '—',
    tripDetailEnd: trip?.parkPOIAddress || trip?.parkPOI || '—',
    tripDetailDistance: distance,
    tripDetailDuration: duration,
    tripDetailMaxSpeed: numberWithUnit(trip?.speedMaximum, 0, 'km/h'),
    tripDetailAvgSpeed: numberWithUnit(trip?.speedAverage, 1, 'km/h'),
  };
  for (const [id, value] of Object.entries(fields)) document.getElementById(id).textContent = value;
  mapTripSummary.textContent = [distance, duration].filter(value => value !== '—').join(' · ') || '行程轨迹';
}

async function openTripDetails(trip) {
  const requestId = ++trackRequestId;
  cancelAnimationFrame(playbackFrame);
  Object.assign(mapView, {
    trip, trackPoints: [], satelliteTrack: [], progress: 0,
    tripMessage: trip.tripID ? '正在加载行程轨迹…' : '该行程暂无轨迹数据',
  });
  setTripDetails(trip);
  switchTab('trip');
  syncMapViewport();
  if (!trip.tripID) return;
  try {
    nativeOnStarClient.configure(accountBinding);
    const points = await nativeOnStarClient.getTripTrack(trip.tripID);
    if (requestId !== trackRequestId) return;
    if (!showTrackOnAmap(points)) mapView.tripMessage = '该行程暂无有效轨迹';
  } catch {
    if (requestId !== trackRequestId) return;
    mapView.tripMessage = '轨迹加载失败，请返回后重试';
  }
  if (mapView.tripActive) renderAmapView();
}

function renderCloudReportTabs() {
  document.querySelectorAll('[data-report-tab]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.reportTab === cloudReportState.tab);
  });
  if (reportTripsPane) reportTripsPane.hidden = cloudReportState.tab !== 'trips';
  if (reportFuelPane) reportFuelPane.hidden = cloudReportState.tab !== 'fuel';
  if (reportBehaviorPane) reportBehaviorPane.hidden = cloudReportState.tab !== 'behavior';
}

document.querySelectorAll('[data-report-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    cloudReportState.tab = btn.dataset.reportTab || 'trips';
    renderCloudReportTabs();
    if (isBound() && !cloudReportState.loaded && !cloudReportState.loading) {
      loadCloudDrivingReports(true);
    }
  });
});

function renderCloudTripsSection() {
  // Update visited cities strip if available
  if (visitedCitiesRow && visitedCitiesVal) {
    const allCities = [];
    for (const yr of cloudReportState.cities || []) {
      for (const c of (yr && yr.data) || []) {
        if (c && c.cityname && !allCities.includes(c.cityname)) allCities.push(c.cityname);
      }
    }
    if (allCities.length) {
      visitedCitiesRow.hidden = false;
      visitedCitiesVal.textContent = `${allCities.slice(0, 8).join(' · ')}${allCities.length > 8 ? ` 等${allCities.length}城` : ''}`;
    } else {
      visitedCitiesRow.hidden = true;
    }
  }

  const groups = (cloudReportState.tripsData && cloudReportState.tripsData.trips) || [];
  const flatTrips = [];
  for (const g of groups) {
    for (const item of (g && g.list) || []) {
      flatTrips.push({ ...item, _date: g.date || item.formatFirstRecordTimstm || '' });
    }
  }
  if (!flatTrips.length) {
    // Keep local tripHistory fallback if cloud trips unavailable
    if (cloudReportState.tripsError && tripHistoryList && !tripHistory.length) {
      tripHistoryList.innerHTML = `<div style="font-size:11.5px;color:var(--text-secondary);text-align:center;padding:10px 6px">云端近期行程拉取失败：${escHtml(cloudReportState.tripsError)}</div>`;
    } else {
      renderTripHistory();
    }
    return;
  }

  const latest = flatTrips[0];
  const lastTripEl = document.querySelector('#lastTripRow');
  if (lastTripEl && latest) {
    const km = Number(latest.tripMileage || 0).toFixed(1);
    const dur = formatDurationMs(latest.tripTime);
    lastTripEl.textContent = `${km} km · ${dur}`;
  }
  const healthTripSummary = document.querySelector('#healthTripSummary');
  if (healthTripSummary && latest) {
    healthTripSummary.textContent = `${latest.ignitionPOI || '出发'} → ${latest.parkPOI || '到达'} · ${Number(latest.tripMileage || 0).toFixed(1)} km`;
  }

  if (!tripHistoryList) return;
  tripHistoryList.innerHTML = flatTrips
    .slice(0, 15)
    .map((t, idx) => {
      const km = Number(t.tripMileage || 0).toFixed(1);
      const dur = formatDurationMs(t.tripTime);
      const avg = t.speedAverage != null ? Number(t.speedAverage).toFixed(0) : '--';
      const max = t.speedMaximum != null ? Number(t.speedMaximum).toFixed(0) : '--';
      const ha = Number(t.haCounter || 0);
      const hb = Number(t.hbCounter || 0);
      const timeRange = `${escHtml(t._date)} ${formatTripClock(t.firstRecordTimstm)}-${formatTripClock(t.lastRecordTimstm)}`;
      return (
        `<div class="cloud-trip-card" data-cloud-track-idx="${idx}">` +
        `<div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--text-muted)">` +
        `<span>${timeRange}</span>` +
        `<button class="mini-pill-btn active" type="button" style="padding:3px 9px;font-size:10.5px">行程详情 ›</button>` +
        `</div>` +
        `<div class="cloud-trip-poi"><span class="poi-dot start"></span><span>${escHtml(t.ignitionPOI || t.ignitionPOIAddress || '出发地')}</span></div>` +
        `<div class="cloud-trip-poi"><span class="poi-dot end"></span><span>${escHtml(t.parkPOI || t.parkPOIAddress || '目的地')}</span></div>` +
        `<div style="font-size:10.5px;color:var(--text-muted)">${escHtml(t.ignitionPOIAddress || '')}${t.parkPOIAddress ? ` → ${escHtml(t.parkPOIAddress)}` : ''}</div>` +
        `<div class="cloud-trip-metrics">` +
        `<div><strong>${km} km</strong>里程</div>` +
        `<div><strong>${dur}</strong>耗时</div>` +
        `<div><strong>${avg}/${max}</strong>均/极速</div>` +
        `<div><strong>${ha}/${hb}</strong>急加/急刹</div>` +
        `</div>` +
        `</div>`
      );
    })
    .join('');

  tripHistoryList.querySelectorAll('[data-cloud-track-idx]').forEach(card => {
    card.addEventListener('click', () => openTripDetails(flatTrips[Number(card.dataset.cloudTrackIdx)]));
  });
}

// 2026-12-11 江苏 95 号参考价，仅在没有近期报价时用于估算。
let fuelUnitPrice = 8.49;
let nextQuoteRefresh = 0;
try {
  const saved = JSON.parse(localStorage.getItem('buickQuote'));
  if (saved?.grade === '95' && saved.price > 0 && saved.price < 100 &&
      Date.now() - Date.parse(saved.date + 'T00:00:00+08:00') < 30 * 86400000) {
    fuelUnitPrice = saved.price;
  }
} catch {}

async function refreshQuote() {
  if (Date.now() < nextQuoteRefresh || !isBound() || !window.Capacitor?.Plugins?.CapacitorHttp) return;
  nextQuoteRefresh = Date.now() + 3600000;
  try {
    const {province} = await phoneRegion();
    const result = await window.Capacitor.Plugins.CapacitorHttp.get({
      url:'https://www.autohome.com.cn/oil/', responseType:'text', connectTimeout:6000, readTimeout:8000
    });
    const quote = readQuote(result.data, province, '95');
    fuelUnitPrice = quote.price;
    renderFuelReport();
    localStorage.setItem('buickQuote', JSON.stringify({...quote, grade:'95'}));
  } catch {
    // 定位拒绝、网络错误和缺价均保留估算参考价。
  }
}

const fuelMetrics = {
  economy: { label: '油耗', unit: 'L/100 km', digits: 2 },
  cost: { label: '油费', unit: '元', digits: 2 },
  distance: { label: '里程', unit: 'km', digits: 1 },
};

function fuelAccount() {
  return isBound() ? [accountBinding.username, accountBinding.vin || ''].join(':') : '';
}

function fuelViewState() {
  const owner = fuelAccount();
  if (fuelReportState?.owner === owner) return fuelReportState;
  const storageKey = owner && accountBinding.vin ? 'buick_daily_fuel_v1:' + owner : '';
  let fuelDays = [];
  if (storageKey) {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
      if (Array.isArray(saved)) fuelDays = saved.map(row => ({...dailyFuelEntry({
        date: row?.date, compFuelRatio: row?.economy, dayfuelCosts: row?.verified ? row.cost : null, dailyMileage: row?.mileage, dailyFuelConsumption: row?.liters,
        dailyFuelRatioCompare: row?.comparison, compRatioRank: row?.rank, beatPercentum: row?.percentile,
      }), verified: row?.verified === true})).filter(row => row?.date).sort((a, b) => b.date.localeCompare(a.date));
    } catch {}
  }
  fuelReportState = {
    owner, storageKey, fuelDays, trips: new Map(), period: '30', metric: 'economy', selected: '',
    page: 1, complete: false, loading: false, error: '', attempted: false,
  };
  const view = fuelReportState;
  if (storageKey) fuelArchive(owner).then(rows => {
    if (view !== fuelReportState) return;
    const days = new Map(rows.filter(row => !row.id).map(row => [row.date,row.verified ? row : {...row,cost:null}]));
    for (const row of view.fuelDays) days.set(row.date,row);
    view.fuelDays = [...days.values()].sort((a,b) => b.date.localeCompare(a.date));
    for (const row of rows) if (row.id && !view.trips.has(String(row.id))) view.trips.set(String(row.id),row);
    applyDailyFuelRangeFallback(false);
    renderFuelReport();
  }).catch(() => {view.archiveFailed = true;});
  return view;
}

function rememberDailyFuel(entry) {
  const view = fuelViewState();
  if (!entry?.date) return;
  view.fuelDays = mergeDailyFuel(view.fuelDays, {...entry, verified:true});
  if (!view.storageKey || !entry?.date) return;
  fuelArchive(view.owner, view.fuelDays.filter(row => row.date === entry.date)).catch(() => {view.archiveFailed = true;});
  try { localStorage.setItem(view.storageKey, JSON.stringify(view.fuelDays)); } catch {}
}

function addFuelTrips(view, data) {
  const trips = fuelTripsFromPage(data);
  const before = view.trips.size;
  if (view.storageKey && trips.length) fuelArchive(view.owner,trips.filter(row => row.id)).catch(() => {view.archiveFailed = true;});
  for (const trip of trips) {
    if (trip.id) view.trips.set(String(trip.id), trip);
  }
  return { count: trips.length, added: view.trips.size - before };
}

function fuelPeriodCutoff(period, end) {
  if (period === 'all') return '';
  const date = new Date(end);
  date.setDate(date.getDate() - Number(period) + 1);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function fuelValue(value, digits = 1, unit = '') {
  return value == null ? '—' : value.toFixed(digits) + (unit ? ' ' + unit : '');
}

function fuelMetricTiles(metrics) {
  return metrics.map(([label, value]) => '<span><small>' + label + '</small><strong>' + value + '</strong></span>').join('');
}

function renderFuelReport() {
  const view = fuelViewState();
  const currentFuel = view.owner && cloudReportState.fuelOwner === view.owner ? cloudReportState.fuel : null;
  const cloudAverage = fuelNumber(currentFuel?.avg?.avgFuelRatio ?? currentFuel?.avg?.compFuelRatio ?? currentFuel?.avg?.avgOil, Number.MIN_VALUE);
  const vehicleAverage = view.owner ? fuelVehicleAverage : null;
  const overall = vehicleAverage ?? cloudAverage;
  const overallLabel = vehicleAverage != null ? '车辆平均油耗' : cloudAverage != null ? '安吉星行车报告均值' : '平均油耗';
  const daily = dailyFuelEntry(currentFuel?.day);
  const archived = view.fuelDays.find(row => row.economy != null);
  const latest = daily?.economy != null && (!archived || daily.date > archived.date) ? daily : archived || daily || view.fuelDays[0];
  const defaultNote = !view.owner ? '绑定安吉星后可同步油耗' : '暂无综合均值，可查看已有统计记录';
  const dailyCost = latest?.cost == null ? '—' : '¥' + fuelValue(latest.cost, 2);
  const headline = latest?.economy ?? overall;
  const headlineLabel = latest?.economy != null ? '安吉星日报 · ' + (latest.date || '') : overallLabel;
  const reading = '<span class="fuel-reading">' + fuelValue(headline, 2) + '</span>' +
    (headline == null ? '' : '<span class="fuel-unit">L/100 km</span>');

  const shortLabel = latest?.economy != null ? '日报油耗' : '平均油耗';
  document.querySelector('#homeHealthSub').textContent = shortLabel + ' ' + fuelValue(headline, 2, 'L/100km');
  document.querySelector('#ringEconLabel').textContent = shortLabel;
  document.querySelector('#ringEconVal').textContent = fuelValue(headline, 2);
  document.querySelector('#ringEconArc').setAttribute('stroke-dashoffset', String(Math.round(226 * (1 - Math.min(1, (headline ?? 0) / 16)))));
  fuelOverview.innerHTML =
    '<span class="fuel-overview-top"><strong>油耗概览</strong><span class="fuel-open-label">查看全部 ›</span></span>' +
    '<span><span class="fuel-caption">' + headlineLabel + '</span><br>' + reading + '</span>' +
    (overall == null && !latest ? '<span class="fuel-caption">' + defaultNote + '</span>' :
      '<span class="fuel-summary-metrics">' + fuelMetricTiles([
        ['当日耗油', fuelValue(latest?.liters, 2, 'L')], [(latest?.date?.slice(5) || '日报') + ' 油费', dailyCost],
        ['已同步行程', view.trips.size ? view.trips.size + ' 段' : '—'],
      ]) + '</span>');

  if (document.documentElement.dataset.activeTab !== 'fuel-report') return;

  let analysis = '';
  if (latest?.economy != null && overall > 0) {
    const diff = Number((latest.economy - overall).toFixed(2));
    const extra = Math.abs(diff) * latest.mileage / 100;
    analysis = '<div class="fuel-diff">当日' + (diff === 0 ? '与' : '比') + overallLabel +
      (diff === 0 ? '持平' : (diff > 0 ? '高 ' : '低 ') + Math.abs(diff).toFixed(2) + ' L/100 km（' +
        (Math.abs(diff) * 100 / overall).toFixed(1) + '%）') +
      (extra >= 0.005 ? '<small>按当日 ' + fuelValue(latest.mileage, 2) + ' km 折算，' +
        (diff > 0 ? '多' : '少') + '用约 ' + extra.toFixed(2) + ' L 汽油</small>' : '') + '</div>';
  }
  document.querySelector('#fuelReportHero').innerHTML = '<div class="fuel-hero"><div>' +
    '<div class="fuel-caption">' + headlineLabel + '</div>' + reading +
    '</div><div class="fuel-hero-aside"><span class="fuel-caption">' +
    (latest?.economy != null ? overallLabel : '单日油费') +
    '</span><strong>' + (latest?.economy != null ? fuelValue(overall, 2, 'L/100 km') : dailyCost) + '</strong></div>' + analysis + '</div>';

  const end = new Date();
  const yesterday = new Date(end);
  yesterday.setDate(end.getDate() - 1);
  const dateKey = date => [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0')].join('-');
  const lastReportDay = currentFuel?.history?.some(row => row.countDate === dateKey(yesterday).replaceAll('-', ''));
  const closedPeriod = view.period !== 'all' && lastReportDay && !currentFuel.history.some(row => row.countDate === dateKey(end).replaceAll('-', ''));
  const through = closedPeriod ? yesterday : end;
  const cutoff = fuelPeriodCutoff(view.period, through);
  const until = dateKey(through);
  const totals = summarizeFuelPeriod(view.fuelDays.filter(row => row.date <= until),
    [...view.trips.values()].filter(row => row.date <= until), cutoff);
  const fuelDayCount = totals.rows.filter(row => row.economy != null).length;
  estimateDays(totals.rows, overall, fuelUnitPrice);
  const costs = totals.rows.filter(row => row.cost != null);
  const periodCost = costs.length ? costs.reduce((sum, row) => sum + row.cost, 0) : null;
  const selectedDay = totals.rows.find(row => row.date === view.selected);
  const displayedCost = selectedDay ? selectedDay.cost : periodCost;
  document.querySelector('#fuelPeriodMetrics').innerHTML = fuelMetricTiles([
    ['行程里程', fuelValue(totals.distance, 1, 'km')],
    ['行程数', totals.trips ? totals.trips + ' 段' : '—'],
    ['油费', displayedCost == null ? '—' : '¥' + fuelValue(displayedCost, 2)],
  ]);
  const coverage = document.querySelector('#fuelCoverage');

  coverage.textContent = view.loading ? '正在查询安吉星行程…' :
    !view.owner ? '绑定安吉星后可查询用车记录。' :
    view.error ? view.error :
    !latest && cloudReportState.fuelOwner === view.owner && cloudReportState.fuelError ? '油耗同步暂不可用，可在行车报告中重试。' :
    (cutoff ? cutoff.slice(5) + ' 至 ' + until.slice(5) + ' · ' : '') + '安吉星日报 ' + fuelDayCount + ' 天' +
    (costs.some(row => row.costEstimated) ? '，缺失油费按 95 号参考价估算' : '') +
    (view.archiveFailed ? '本机行程存储不可用。' : '');
  renderFuelTrend(view, totals.rows);
  renderLatestFuelDay(latest, cloudAverage != null ? vehicleAverage : null);
  const records = document.querySelector('#fuelPeriodRecords');
  document.querySelector('#fuelRecordsCount').textContent = totals.rows.length + ' 天';
  records.innerHTML = totals.rows.length ? totals.rows.map(row =>
    '<div class="diag-row fuel-record-row"><span>' + row.date + '</span><strong>' +
    [row.economy == null ? '' : (row.economyEstimated ? '约' : '') + fuelValue(row.economy, 2, 'L/100 km'),
      row.cost == null ? '' : (row.costEstimated ? '约¥' : '¥') + fuelValue(row.cost, 2),
      row.distance == null ? '' : fuelValue(row.distance, 1, 'km')].filter(Boolean).join(' · ') +
    (row.economy == null && row.cost == null && row.distance == null ? row.count + ' 段行程' : '') +
    '</strong></div>').join('') : '<p class="fuel-caption fuel-report-note">此时段暂无统计记录</p>';
  document.querySelector('#fuelQueryMore').hidden = !view.owner || view.loading || view.complete || !view.attempted;
  for (const button of document.querySelectorAll('[data-fuel-period]')) {
    button.setAttribute('aria-pressed', String(button.dataset.fuelPeriod === view.period));
  }
}

function renderFuelTrend(view, rows) {
  const { metric } = view;
  const { label, unit, digits } = fuelMetrics[metric];
  const recorded = rows.filter(row => row[metric] != null && (metric !== 'economy' || !row.economyEstimated)).slice(0, 7).reverse();
  const selected = recorded.find(row => row.date === view.selected);
  const chart = document.querySelector('#fuelTrendChart');
  for (const button of document.querySelectorAll('[data-fuel-metric]')) {
    button.setAttribute('aria-pressed', String(button.dataset.fuelMetric === metric));
  }
  if (!recorded.length) {
    chart.innerHTML = '<p class="fuel-caption fuel-report-note">此时段暂无' + label + (metric === 'economy' ? '日报记录' : '记录') + '</p>';
    return;
  }
  const max = Math.max(...recorded.map(row => row[metric]), 0.1);
  chart.innerHTML = '<div class="fuel-chart" aria-label="' + label + '趋势">' + recorded.map(row =>
    '<button type="button" class="fuel-chart-bar" data-fuel-date="' + row.date +
    '" aria-pressed="' + (row === selected) + '" aria-label="' + row.date + ' ' + fuelValue(row[metric], digits, unit) +
    '" style="--bar-height:' + (row[metric] > 0 ? Math.max(8, Math.round(row[metric] / max * 90)) : 2) + '%">' +
    '<span aria-hidden="true" data-reading="' + fuelValue(row[metric], digits) + '"></span><span>' + (row[metric+'Estimated'] ? '≈' : '') + row.date.slice(5) + '</span></button>'
  ).join('') + '</div><p class="fuel-caption fuel-report-note">显示最近 ' + recorded.length + ' 个有记录的日期</p>';
}

function renderLatestFuelDay(day, vehicleAverage) {
  const container = document.querySelector('#fuelLatestDay');
  container.hidden = !day && vehicleAverage == null;
  if (container.hidden) return;
  const facts = [
    ['全生命周期油耗', vehicleAverage, 1, ' L/100 km'],
    ['当日里程', day?.mileage, 2, ' km'],
    ['消耗燃油', day?.liters, 2, ' L'],
    ['当日综合油耗', day?.economy, 2, ' L/100 km'],
    ['当日油费', day?.cost, 2, ' 元'],
    ['较上一统计日', day?.comparison, 2, ' L/100 km'],
    ['同车系超越比例', day?.percentile, 2, '%'],
    ['全国排名', day?.rank, 0, ' 名'],
  ];
  container.innerHTML = '<div class="section-head"><span class="section-title">最近安吉星日报</span>' +
    '<span class="section-sub">' + (day?.date || '') + '</span></div><div class="diag-list">' +
    facts.filter(([, value]) => value != null).map(([label, value, digits, unit]) =>
      '<div class="diag-row"><span>' + label + '</span><strong>' +
      (label === '较上一统计日' && value > 0 ? '+' : '') + fuelValue(value, digits) + unit +
      '</strong></div>').join('') + '</div>';
}

async function queryFuelTripPages() {
  const view = fuelViewState();
  if (!view.owner || view.loading || view.complete || !useNativeChinaDirect()) return;
  view.loading = true;
  view.attempted = true;
  view.error = '';
  renderFuelReport();
  try {
    nativeOnStarClient.configure(accountBinding);
    const pageSize = 10;
    for (let query = 0; query < 12 && !view.complete; query++) {
      const data = await nativeOnStarClient.getCloudTrips(view.page, pageSize);
      if (fuelViewState() !== view) return;
      const { count } = addFuelTrips(view, data);
      view.queried ||= new Set();
      const before = view.queried.size;
      for (const trip of fuelTripsFromPage(data)) if (trip.id) view.queried.add(String(trip.id));
      const added = view.queried.size - before;
      const total = fuelNumber(data?.rowsCount);
      view.complete = count === 0 || (view.page > 1 && added === 0) ||
        (count < pageSize && (total == null || view.queried.size >= total));
      view.page++;
    }
  } catch (error) {
    if (fuelViewState() === view) view.error = '行程查询失败，可继续查询。' + (error?.message ? ' ' + error.message : '');
  } finally {
    view.loading = false;
    if (fuelViewState() === view) renderFuelReport();
  }
}

document.querySelector('#openHealthFuel').addEventListener('click', () => switchTab('fuel-report'));
document.querySelector('#openBehavior').addEventListener('click', () => switchTab('behavior-report'));
fuelOverview.addEventListener('click', () => switchTab('fuel-report'));
document.querySelector('#fuelQueryMore').addEventListener('click', queryFuelTripPages);
document.querySelector('[data-panel="fuel-report"]').addEventListener('click', event => {
  const setting = event.target.closest('[data-fuel-period], [data-fuel-metric], [data-fuel-date]');
  if (!setting) return;
  const view = fuelViewState();
  if (setting.dataset.fuelPeriod) {
    view.period = setting.dataset.fuelPeriod;
    view.selected = '';
  }
  if (setting.dataset.fuelMetric) view.metric = setting.dataset.fuelMetric;
  const date = setting.dataset.fuelDate;
  const restoreKeyboardFocus = date && event.detail === 0 && document.activeElement === setting;
  if (date) view.selected = date;
  renderFuelReport();
  if (restoreKeyboardFocus) {
    document.querySelector(`#fuelTrendChart [data-fuel-date="${date}"]`)?.focus({ preventScroll: true });
  }
});

renderFuelReport();

function renderDrivingBehaviorSection() {
  if (!drivingBehaviorContent) return;
  const openBehavior = document.querySelector('#openBehavior');
  openBehavior.disabled = true;
  const b = cloudReportState.behavior || {};
  if (!b.daily && !b.report && !cloudReportState.fuel?.tips?.length && !Object.values(cloudReportState.fuel?.driving || {}).some(value => value != null)) {
    drivingBehaviorContent.innerHTML = `<div style="font-size:12px;color:var(--text-secondary);text-align:center;padding:16px 8px">${cloudReportState.behaviorError ? `驾驶评价拉取提示：${escHtml(cloudReportState.behaviorError)}` : '暂无驾驶行为评价数据'}</div>`;
    openBehavior.textContent = drivingBehaviorContent.textContent;
    return;
  }
  const bs = (b.daily && b.daily.behaviorScore) || {};
  const st = (b.daily && b.daily.DailyBehaviorStatistic) || {};
  const rep = b.report || {};
  const score = bs.score ?? rep.reportScores ?? '--';
  const scoreNum = Number(score);
  const scoreColor = Number.isFinite(scoreNum) ? (scoreNum >= 80 ? 'var(--success)' : scoreNum >= 60 ? 'var(--accent)' : 'var(--warning)') : 'var(--accent)';
  const periodTxt = rep.reportStartTime && rep.reportEndTime ? `${rep.reportStartTime} ~ ${rep.reportEndTime}` : (b.daily && b.daily.callDate ? `统计日 ${b.daily.callDate}` : '');

  openBehavior.disabled = false;
  openBehavior.innerHTML = (score === '--' ? '' : '<strong class="score-badge-ring" style="font-size:22px;color:' + scoreColor + ';border-color:' + scoreColor + '">' + escHtml(score) + '</strong>') +
    '<span style="flex:1"><b>驾驶行为评价</b><br><small style="color:var(--text-secondary)">' + escHtml(periodTxt) + '</small></span><span class="fuel-open-label">查看详情 ›</span>';
  const personalTips = (b.tips && Array.isArray(b.tips.personalTips) ? b.tips.personalTips : []);
  const commonTips = (b.tips && Array.isArray(b.tips.commonTips) ? b.tips.commonTips : []);
  const tipHtml = (personalTips.length || commonTips.length)
    ? `<div class="tip-pill-row">${personalTips.map(t => `<span class="tip-pill warn">⚠ ${escHtml(t.keyWord)}</span>`).join('')}${commonTips.slice(0, 4).map(t => `<span class="tip-pill">${escHtml(t.keyWord)}</span>`).join('')}</div>`
    : '';

  const fuel = cloudReportState.fuelOwner === fuelAccount() ? cloudReportState.fuel : null;
  const formatDay = value => escHtml(String(value || '').replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'));
  const merged = fuel?.driving || {};
  const extras = [
    ['行驶里程', fuelNumber(merged.dailyMileage), 'km'],
    ['耗油量', fuelNumber(merged.dailyFuelConsumption), 'L'],
    ['油费', fuelNumber(merged.fuelCosts), '元'],
    ['急加速', fuelNumber(merged.haTimes), '次'],
    ['急刹车', fuelNumber(merged.hbTimes), '次'],
  ].filter(([,value]) => value != null);
  const mergedHtml = extras.length ? '<div class="cloud-trip-card"><strong>油耗与驾驶 · ' +
    formatDay(fuel.date) + '</strong><div class="fuel-summary-metrics">' +
    fuelMetricTiles(extras.map(([name,value,unit]) => [name, value + ' ' + unit])) + '</div></div>' : '';
  const advice = Array.isArray(fuel?.tips) ? fuel.tips.find(t => t?.earmWords) : null;
  const adviceHtml = advice ? '<div class="cloud-trip-card fuel-advice"><strong>节油建议 · ' +
    formatDay(fuel.day?.date) + '</strong><div>' + escHtml(advice.earmWords) + '</div></div>' : '';
  const dailyGridHtml = b.daily && b.daily.DailyBehaviorStatistic
    ? `<div class="cloud-trip-card">` +
      `<div style="font-size:11.5px;font-weight:600;color:var(--text-primary)">行车统计 (${formatDay(b.daily.callDate)})</div>` +
      `<div class="cloud-trip-metrics">` +
      `<div><strong>${st.drv_dist ?? '--'} km</strong>行驶里程</div>` +
      `<div><strong>${st.drv_time ?? '--'} 分</strong>行驶时长</div>` +
      `<div><strong>${st.speed_avg ?? '--'}/${st.speed_max ?? '--'}</strong>均/极速</div>` +
      `<div><strong>${st.idling_time ?? 0} 分</strong>怠速时长</div>` +
      `</div>` +
      `<div style="font-size:11px;color:var(--text-secondary)">急加速 ${st.ha_times ?? 0} 次 · 急刹车 ${st.hb_times ?? 0} 次</div>` +
      `</div>`
    : '';

  const analysisRows = Array.isArray(rep.dataList)
    ? rep.dataList
        .map(item => {
          const cmp = Number(item.compareData);
          const cmpStr = Number.isFinite(cmp) ? `${cmp > 0 ? '+' : ''}${cmp}%` : '';
          return (
            `<div class="diag-row" style="flex-direction:column;align-items:stretch;gap:3px">` +
            `<div style="display:flex;justify-content:space-between;align-items:center">` +
            `<span style="font-weight:600;color:var(--text-primary)">${escHtml(item.dataTitle)}</span>` +
            `<strong style="color:var(--accent)">${escHtml(item.ownerData)} <small style="font-weight:500;color:var(--text-muted)">(均值 ${escHtml(item.avgData)}${cmpStr ? ` · ${cmpStr}` : ''})</small></strong>` +
            `</div>` +
            `${item.message ? `<div style="font-size:10.5px;color:var(--text-muted);line-height:1.4">${escHtml(item.message)}</div>` : ''}` +
            `</div>`
          );
        })
        .join('')
    : '';

  drivingBehaviorContent.innerHTML =
    `<div style="display:flex;flex-direction:column;gap:9px">` +
    (b.daily || b.report ? `<div class="score-hero-row">` +
    `<div class="score-badge-ring" style="border-color:${scoreColor}"><strong style="font-size:21px;line-height:1;color:${scoreColor}">${escHtml(score)}</strong><span style="font-size:9.5px;color:var(--text-secondary);margin-top:2px">驾驶评分</span></div>` +
    `<div style="min-width:0;flex:1">` +
    `<div style="font-size:13.5px;font-weight:700;color:var(--text-primary)">安吉星驾驶行为综合评价</div>` +
    `<div style="font-size:11px;color:var(--text-secondary);margin-top:3px">${escHtml(periodTxt || '周期行车分析报告')}</div>` +
    `<div style="font-size:11px;color:var(--text-muted);margin-top:2px">${escHtml(rep.model || accountBinding.modelName || '2025款 别克君越')}</div>` +
    `</div>` +
    `</div>` : '') +
    tipHtml +
    dailyGridHtml + mergedHtml + adviceHtml +
    `${analysisRows ? `<div class="diag-list">${analysisRows}</div>` : ''}` +
    `</div>`;
}

async function loadCloudDrivingReports(silent = false) {
  if (vehicleSwitching || passwordLoginBusy) return;
  if (!isBound()) {
    if (!silent) showToast('请先在「我的」绑定并连接安吉星');
    return;
  }
  if (!useNativeChinaDirect()) {
    if (!silent) showToast('云端行程/油耗/驾驶评价需在 iPhone App 内直连安吉星获取');
    return;
  }
  if (cloudReportState.loading) return;
  cloudReportState.loading = true;
  const fuelOwner = fuelAccount();
  if (tripRefreshBtn) {
    tripRefreshBtn.disabled = true;
    tripRefreshBtn.textContent = '同步中…';
  }
  try {
    nativeOnStarClient.configure(accountBinding);
    const all = await nativeOnStarClient.getAllDrivingReports();
    if (fuelOwner !== fuelAccount()) return;
    cloudReportState.loaded = true;
    cloudReportState.tripsData = all.trips;
    cloudReportState.tripsError = all.tripsError;
    cloudReportState.cities = all.cities || [];
    cloudReportState.fuel = all.fuel;
    cloudReportState.fuelOwner = fuelOwner;
    cloudReportState.fuelError = all.fuelError;
    cloudReportState.behavior = all.behavior;
    cloudReportState.behaviorError = all.behaviorError;
    renderCloudTripsSection();
    if (fuelAccount() === fuelOwner) {
      rememberDailyFuel(dailyFuelEntry(all.fuel?.day));
      for (const row of all.fuel?.history || []) {
        rememberDailyFuel(dailyFuelEntry({
          date: row.countDate, compFuelRatio: row.fuelRatio, dayfuelCosts: row.totalFuelCosts,
          dailyFuelConsumption: row.totalFuelConsumption, dailyMileage: row.totalMileage,
        }));
      }
      addFuelTrips(fuelViewState(), all.trips);
      applyDailyFuelRangeFallback(true);
    }
    // 个别电车/奥特能车型 lastDiagnostics 缺失总里程时，从云端行程或行车报告兜底补齐
    if (state.lastOdometer == null) {
      const tripList = Array.isArray(all.trips?.trips) ? all.trips.trips : (Array.isArray(all.trips) ? all.trips : []);
      const odoCand =
        all.trips?.totalMileage ?? all.trips?.odometer ?? all.trips?.allMileage ??
        tripList[0]?.endOdometer ?? tripList[0]?.odometer ?? tripList[0]?.totalMileage ??
        all.behavior?.daily?.totalMileage ?? all.behavior?.daily?.odometer ??
        all.behavior?.report?.totalMileage ?? all.behavior?.report?.odometer ??
        all.fuel?.day?.totalOdometer ?? all.fuel?.day?.odometer;
      applyOdometerFallback(odoCand, true);
    }
    renderFuelReport();
    renderDrivingBehaviorSection();
    leaderboardCtrl?.maybeReport();
    if (!silent) {
      showToast('云端近期行程、油耗与驾驶评价已同步');
      addActionLog('已同步云端行车报告（行程/油耗/驾驶评价）', 'ok');
    }
  } catch (err) {
    if (isLicenseError(err) && !silent) {
      openLicenseGateModal(err.message);
    } else if (!silent) {
      showToast(`云端报告同步失败：${err.message}`);
    }
  } finally {
    cloudReportState.loading = false;
    if (tripRefreshBtn) {
      tripRefreshBtn.disabled = false;
      tripRefreshBtn.textContent = '同步云端报告';
    }
  }
}

tripRefreshBtn?.addEventListener('click', () => {
  refreshTelemetry(false);
  loadCloudDrivingReports(false);
});

// Shared strict receipt-only remote vehicle control dispatcher (used by Home, Control & 3D Lock Pins!)
const REMOTE_VEHICLE_ACTIONS = ['lock', 'unlock', 'toggleLock', 'start', 'cancelStart', 'toggleStart', 'openWindows', 'closeWindows', 'toggleWindows', 'sunroof', 'openTrunk', 'closeTrunk', 'toggleTrunk', 'horn', 'stopHorn', 'toggleHorn'];
const CHINA_SUPPORTED_REMOTE_ACTIONS = [
  'lock',
  'unlock',
  'openWindows',
  'closeWindows',
  'openTrunk',
  'closeTrunk',
  'start',
  'cancelStart',
  'horn',
  'stopHorn',
];

function realVehicleOperationPatch(action) {
  switch (action) {
    case 'lock': return { locked: true };
    case 'unlock': return { locked: false };
    case 'openWindows':
      return { windowsOpen: true, windows: { lf: true, rf: true, lr: true, rr: true } };
    case 'closeWindows':
      return { windowsOpen: false, windows: { lf: false, rf: false, lr: false, rr: false } };
    case 'openTrunk': return { trunkOpen: true };
    case 'closeTrunk': return { trunkOpen: false };
    case 'start': return { engineOn: true };
    case 'cancelStart': return { engineOn: false };
    case 'horn': return { hornActive: true };
    case 'stopHorn': return { hornActive: false };
    default: return null;
  }
}

// Remember the command the vehicle just accepted as the real vehicle state.
// applyRemoteTelemetry also keeps the 3D car in sync, but home/control status reads realVehicleStatus.
function rememberRealVehicleOperation(action) {
  const patch = realVehicleOperationPatch(action);
  if (patch) applyRemoteTelemetry(patch, true);
}

async function dispatchRealVehicleAction(rawAct, confirm = false) {
  if (!isBound()) {
    setBanner('尚未绑定车辆信息 · 请先前往「我的」连接安吉星', 'alert');
    showToast('请先在「我的」登录绑定安吉星实车');
    return false;
  }

  let resolvedAct = rawAct;
  const realLocked = realVehicleStatus.locked;
  const realEngineOn = realVehicleStatus.engineOn;
  const realHornActive = realVehicleStatus.hornActive;
  const realWindowsOpen = realWindowOpenState();
  const realTrunkOpen = realVehicleStatus.trunkOpen;
  if (rawAct === 'toggleLock') resolvedAct = realLocked === true ? 'unlock' : 'lock';
  if (rawAct === 'toggleStart') resolvedAct = realEngineOn === true ? 'cancelStart' : 'start';
  if (rawAct === 'toggleHorn') resolvedAct = realHornActive === true ? 'stopHorn' : 'horn';
  if (rawAct === 'toggleWindows') resolvedAct = realWindowsOpen === true ? 'closeWindows' : 'openWindows';
  if (rawAct === 'toggleTrunk') resolvedAct = realTrunkOpen === true ? 'closeTrunk' : 'openTrunk';

  if (!CHINA_SUPPORTED_REMOTE_ACTIONS.includes(resolvedAct)) {
    const msg = '当前实车安吉星暂不支持远程控制该部位（可在「车控 → 3D 展厅开合演示」预览）';
    setBanner(msg, 'alert');
    showToast('实车安吉星暂不支持该远程指令');
    addActionLog(`拦截不支持指令：${resolvedAct}`, 'err');
    return false;
  }

  let actionLabel = ACTION_NAME_CN[resolvedAct] || resolvedAct;
  if (resolvedAct === 'horn' && realHornActive !== true) {
    const hornLevel = await pickHornLevel();
    if (!hornLevel) return false;
    state.hornLevel = hornLevel;
    actionLabel = hornLevel === 'high' ? '闪灯鸣笛（大声）' : '闪灯鸣笛（轻声）';
  }

  const BLE_SUPPORTED_ACTIONS = new Set([
    'lock',
    'unlock',
    'openWindows',
    'closeWindows',
    'openTrunk',
    'closeTrunk',
    'start',
    'cancelStart',
  ]);
  const bluetooth = BLE_SUPPORTED_ACTIONS.has(resolvedAct)
    && Boolean(window.BuickDigitalKey?.isConnectedToVehicle(accountBinding.vin));
  const { username, vin, url } = accountBinding;
  const expectedVehicle = { username, vin, url };
  if (confirm) {
    const confirmed = await showConfirmCommandModal({
      title: bluetooth ? '蓝牙车控确认' : '实车远程控制确认',
      desc: `是否确定执行「${actionLabel}」？`,
    });
    if (!confirmed) return false;
  }

  const res = await dispatchVehicleCommand(resolvedAct, expectedVehicle, bluetooth, actionLabel);
  if (!res.ok || !res.confirmed) return false;
  if (!bluetooth) {
    rememberRealVehicleOperation(resolvedAct);
    executeAction(resolvedAct, true);
  }
  syncUIState();
  return true;
}

// Shared confirmation for remote vehicle controls
const confirmCmdModal = document.querySelector('#confirmCmdModal');
const confirmCmdTitle = document.querySelector('#confirmCmdTitle');
const confirmCmdDesc = document.querySelector('#confirmCmdDesc');
const confirmCmdSub = document.querySelector('#confirmCmdSub');
const confirmCmdCancelBtn = document.querySelector('#confirmCmdCancelBtn');
const confirmCmdOkBtn = document.querySelector('#confirmCmdOkBtn');
let pendingConfirmResolve = null;

function resolveConfirmModal(accepted) {
  if (confirmCmdModal) confirmCmdModal.hidden = true;
  if (pendingConfirmResolve) {
    const fn = pendingConfirmResolve;
    pendingConfirmResolve = null;
    fn(Boolean(accepted));
  }
}
confirmCmdCancelBtn?.addEventListener('click', () => resolveConfirmModal(false));
confirmCmdOkBtn?.addEventListener('click', () => resolveConfirmModal(true));
confirmCmdModal?.addEventListener('click', e => {
  if (e.target === confirmCmdModal) resolveConfirmModal(false);
});

function showConfirmCommandModal({ title = '确认远程控车', desc, sub = '', okText = '确定执行', cancelText = '取消' }) {
  if (pendingConfirmResolve) resolveConfirmModal(false);
  if (confirmCmdTitle) confirmCmdTitle.textContent = title;
  if (confirmCmdDesc) confirmCmdDesc.textContent = desc;
  if (confirmCmdSub) {
    confirmCmdSub.textContent = sub;
    confirmCmdSub.hidden = !sub;
  }
  if (confirmCmdOkBtn) confirmCmdOkBtn.textContent = okText;
  if (confirmCmdCancelBtn) confirmCmdCancelBtn.textContent = cancelText;
  if (confirmCmdModal) confirmCmdModal.hidden = false;
  return new Promise(resolve => {
    pendingConfirmResolve = resolve;
  });
}

// 寻车鸣笛两档（Low / High）选择：点「闪灯鸣笛」先弹档位选择
const hornLevelModal = document.querySelector('#hornLevelModal');
const hornLevelLowBtn = document.querySelector('#hornLevelLowBtn');
const hornLevelHighBtn = document.querySelector('#hornLevelHighBtn');
const hornLevelCancelBtn = document.querySelector('#hornLevelCancelBtn');
let pendingHornLevelResolve = null;

function resolveHornLevel(level) {
  if (hornLevelModal) hornLevelModal.hidden = true;
  if (pendingHornLevelResolve) {
    const fn = pendingHornLevelResolve;
    pendingHornLevelResolve = null;
    fn(level || null);
  }
}
hornLevelLowBtn?.addEventListener('click', () => resolveHornLevel('low'));
hornLevelHighBtn?.addEventListener('click', () => resolveHornLevel('high'));
hornLevelCancelBtn?.addEventListener('click', () => resolveHornLevel(null));
hornLevelModal?.addEventListener('click', e => {
  if (e.target === hornLevelModal) resolveHornLevel(null);
});

function pickHornLevel() {
  const allowLow = hasFeature('VK_Locate_Alarm_Ctrl_Low');
  const allowHigh = hasFeature('VK_Locate_Alarm_Ctrl_High');
  if (allowLow && !allowHigh) return Promise.resolve('low');
  if (allowHigh && !allowLow) return Promise.resolve('high');
  if (!hornLevelModal) return Promise.resolve('low');
  if (hornLevelLowBtn) hornLevelLowBtn.hidden = !allowLow;
  if (hornLevelHighBtn) hornLevelHighBtn.hidden = !allowHigh;
  if (pendingHornLevelResolve) resolveHornLevel(null);
  return new Promise(resolve => {
    pendingHornLevelResolve = resolve;
    hornLevelModal.hidden = false;
  });
}

// Strict receipt-only remote vehicle controls: 3D car ONLY animates after OnStar confirms success!
document.querySelectorAll('[data-act]').forEach(btn => {
  btn.addEventListener('click', async () => {
    const rawAct = btn.dataset.act;
    if (REMOTE_VEHICLE_ACTIONS.includes(rawAct)) {
      const needConfirm = btn.classList.contains('round-ctl')
        || btn.classList.contains('onstar-tile')
        || btn.classList.contains('climate-cockpit-btn');
      await dispatchRealVehicleAction(rawAct, needConfirm);
      return;
    }
    // Local 3D camera/showcase actions (reset, lights, and ONLY the "3D 展厅开合演示" buttons in Control tab)
    executeAction(rawAct, false);
  });
});

// Camera preset view buttons
document.querySelectorAll('[data-view]').forEach(btn => {
  btn.addEventListener('click', () => {
    flyCameraTo(btn.dataset.view);
    showToast(`已切换至${btn.textContent}视角`);
  });
});

// Paint swatches, Garage Model Switcher & Custom 3D License Plate System
const PAINT_STORAGE_KEY = 'buick_paint_hex_v1';
const PLATE_STORAGE_KEY = 'buick_custom_plate_v1';
const MODEL_STORAGE_KEY = 'buick_car_model_v1';

const DEFAULT_MODEL_ID = vehicleDefaults.initial.id;
const GARAGE_CATALOG_KEY = 'buick_garage_catalog_v1';
const GARAGE_FINISH_KEY = 'buick_garage_finishes_v1';
function modelName(model) {
  return `${model.year}款 ${model.brand}${model.series} ${model.trim}`.trim();
}

function normalizeModelMaterialRules(rules) {
  if (!Array.isArray(rules)) return [];
  return rules.slice(0, 48).flatMap(rule => {
    if (typeof rule === 'string' && rule.trim()) return [rule];
    if (typeof rule?.name !== 'string' || !Array.isArray(rule.nodes)) return [];
    const nodes = rule.nodes.filter(name => typeof name === 'string' && name.trim()).slice(0, 128);
    return nodes.length ? [{ name: rule.name, nodes }] : [];
  });
}

function mergeGarageCatalog(rows) {
  if (!Array.isArray(rows)) return null;
  const rigs = Object.create(null);
  const listed = new Map();
  for (const row of rows) {
    if (typeof row?.id !== 'string' || !/^[a-z0-9-]{2,64}$/.test(row.id) || row.published === false) continue;
    const mapping = row.materials?.rig || row.rig || {};
    const fallback = row.id === DEFAULT_MODEL_ID ? vehicleDefaults.initial : null;
    const text = (key, max) => (typeof row[key] === 'string' ? row[key].trim().slice(0, max) : '') || fallback?.[key] || '';
    const brand = text('brand', 25);
    const series = text('series', 35);
    const trim = text('trim', 35);
    const year = Number(row.year || fallback?.year);
    if (!brand || !series || !Number.isInteger(year) || year < 1900 || year > 2100) continue;
    const finishMaterials = Object.fromEntries(Object.keys(garageFinishMaterials).map(key =>
      [key, normalizeModelMaterialRules(row.materials?.[key])]
    ));
    const slidingDoors = Array.isArray(row.slidingDoors)
      ? row.slidingDoors.filter(k => ['lf', 'rf', 'lr', 'rr'].includes(k))
      : [];
    const slideDistance = typeof row.slideDistance === 'number' && Number.isFinite(row.slideDistance)
      && row.slideDistance > 0 ? row.slideDistance : undefined;
    rigs[row.id] = {
      ...DEFAULT_RIG,
      ...materialProfile(mapping.profile),
      id: row.id,
      mapping,
      finishMaterials,
      lights: {
        front: normalizeModelMaterialRules(row.materials?.lights?.front),
        rear: normalizeModelMaterialRules(row.materials?.lights?.rear),
      },
      slidingDoors,
      slideDistance,
    };
    listed.set(row.id, { id: row.id, cloud: true, brand, series, year, trim,
      match: mapping.match, preferred: mapping.default === true });
  }
  MODEL_RIGS = rigs;
  return [...listed.values()];
}

let garageCatalogRows = null;
try { garageCatalogRows = JSON.parse(localStorage.getItem(GARAGE_CATALOG_KEY)); } catch {}
let garageCatalog = mergeGarageCatalog(garageCatalogRows) || [];
if (!Array.isArray(garageCatalogRows)) garageCatalogRows = null;
let currentModelId = localStorage.getItem(MODEL_STORAGE_KEY) || DEFAULT_MODEL_ID;
if (!MODEL_RIGS[currentModelId]) currentModelId = DEFAULT_MODEL_ID;
let garageZone = 'body';
let garageEntryView = null;
let garageCatalogRequest = null;
const collapsedGarageBrands = new Set();
let savedGarageFinishes = {};
try { savedGarageFinishes = JSON.parse(localStorage.getItem(GARAGE_FINISH_KEY)) || {}; } catch {}

function garageModel(id) {
  return garageCatalog.find(model => model.id === id);
}

function syncHomeVehicleTitle(original = defaultHomeName) {
  defaultHomeName = original;
  if (carTitleEl) carTitleEl.textContent = customHomeName || defaultHomeName;
}

function closeHomeNameModal() {
  if (!homeNameModal) return;
  homeNameModal.hidden = true;
  carTitleEl?.focus({ preventScroll: true });
}

carTitleEl?.addEventListener('click', () => {
  if (isBound() && useNativeChinaDirect()) {
    void openBoundVehicleSwitcher();
    return;
  }
  openHomeNameModal();
});
document.querySelector('#cancelHomeNameBtn')?.addEventListener('click', closeHomeNameModal);
homeNameModal?.addEventListener('click', event => {
  if (event.target === homeNameModal) closeHomeNameModal();
});
homeNameModal?.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeHomeNameModal();
});
homeNameForm?.addEventListener('submit', event => {
  event.preventDefault();
  const name = homeNameInput?.value.trim() || '';
  try {
    if (name) localStorage.setItem(HOME_NAME_STORAGE_KEY, name);
    else localStorage.removeItem(HOME_NAME_STORAGE_KEY);
  } catch {
    showToast('无法保存名称，请检查本机存储');
    return;
  }
  customHomeName = name;
  syncHomeVehicleTitle();
  closeHomeNameModal();
  showToast(name ? '首页车辆名称已保存' : '已恢复车辆原名');
});

function syncModelHeaderLabels() {
  const model = garageModel(currentModelId) || vehicleDefaults.initial;
  if (modelSwitchLabel) modelSwitchLabel.textContent = `${model.series}${model.trim ? ` · ${model.trim}` : ''}`;
  syncHomeVehicleTitle(accountBinding?.modelName || `${model.series}${model.trim}`);
}

async function refreshGarageCatalog() {
  if (!garageCatalogRequest) {
    garageCatalogRequest = fetchCloudModelCatalog().then(rows => {
      const models = mergeGarageCatalog(rows);
      if (!models) return;
      garageCatalogRows = rows;
      garageCatalog = models;
      syncModelHeaderLabels();
      try { localStorage.setItem(GARAGE_CATALOG_KEY, JSON.stringify(rows)); } catch {}
      renderGarageModels();
      syncGaragePreview();
      const revision = getCloudModelRevision(rows.find(model => model?.id === currentModelId));
      const modelChanged = revision && revision !== activeModelRevision;
      const latestRig = MODEL_RIGS[currentModelId];
      if (state.ready && activeRig.id === currentModelId && latestRig && (modelChanged || appearanceMappingChanged(latestRig))) {
        void loadVehicleModelById(currentModelId, false, rows).then(() => {
          if (garageModal && !garageModal.hidden) syncGaragePreview();
        });
      }
    }).finally(() => { garageCatalogRequest = null; });
  }
  return garageCatalogRequest;
}

let garageBrandFilter = '';
const GARAGE_BRAND_EN = { '别克': 'BUICK', '凯迪拉克': 'CADILLAC', '雪佛兰': 'CHEVROLET' };

function renderGarageBrandTabs(allBrands) {
  const host = document.querySelector('#garageBrandTabs');
  if (!host) return;
  if (garageBrandFilter && !allBrands.includes(garageBrandFilter)) garageBrandFilter = '';
  host.hidden = allBrands.length <= 1;
  if (host.hidden) { host.replaceChildren(); return; }
  const items = ['', ...allBrands];
  host.replaceChildren(...items.map(brand => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `garage-brand-tab${garageBrandFilter === brand ? ' active' : ''}`;
    btn.textContent = brand || '全部车型';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(garageBrandFilter === brand));
    btn.addEventListener('click', () => {
      garageBrandFilter = brand;
      renderGarageModels();
    });
    return btn;
  }));
}

function renderGarageModels() {
  if (!garageModelList) return;
  const countPill = document.querySelector('#garageCatalogCount');
  if (countPill) countPill.textContent = garageCatalog.length ? `已上架 ${garageCatalog.length} 款` : '云端同步中';
  const allBrands = [...new Set(garageCatalog.map(m => m.brand))];
  renderGarageBrandTabs(allBrands);
  const terms = garageSearch?.value.trim().toLowerCase().split(/\s+/).filter(Boolean) || [];
  const brands = new Map();
  for (const model of garageCatalog) {
    if (garageBrandFilter && model.brand !== garageBrandFilter && terms.length === 0) continue;
    const description = `${model.brand} ${model.series} ${model.year}款 ${model.trim}`.toLowerCase();
    if (!terms.every(term => description.includes(term) || modelName(model).toLowerCase().includes(term))) continue;
    if (!brands.has(model.brand)) brands.set(model.brand, new Map());
    const series = brands.get(model.brand);
    if (!series.has(model.series)) series.set(model.series, []);
    series.get(model.series).push(model);
  }
  garageModelList.replaceChildren();
  for (const [brand, series] of brands) {
    const section = document.createElement('details');
    section.className = 'garage-brand-group';
    section.open = terms.length > 0 || !collapsedGarageBrands.has(brand);
    const title = document.createElement('summary');
    title.textContent = `${brand} · ${series.size} 车系`;
    title.addEventListener('click', () => {
      if (terms.length) return;
      if (section.open) collapsedGarageBrands.add(brand);
      else collapsedGarageBrands.delete(brand);
    });
    section.append(title);
    const rows = document.createElement('div');
    rows.className = 'garage-series-list';
    for (const [name, models] of series) {
      const sorted = [...models].sort((a, b) => b.year - a.year);
      const current = sorted.find(item => item.id === currentModelId);
      const model = current || sorted[0];
      const button = document.createElement('button');
      const active = currentModelId === model.id;
      button.type = 'button';
      button.className = `garage-series-row${active ? ' active' : ''}`;
      if (active) button.setAttribute('aria-current', 'true');

      const topRow = document.createElement('div');
      topRow.className = 'garage-card-top';
      const brandTag = document.createElement('span');
      brandTag.className = 'garage-card-brand';
      brandTag.textContent = GARAGE_BRAND_EN[brand] || brand;
      const status = document.createElement('span');
      status.className = 'garage-model-state';
      status.textContent = active ? '当前' : sorted.length > 1 ? `${sorted.length} 年款` : model.cloud ? '云端' : '内置';
      if (model.cloud && !active && sorted.length === 1) void hasCachedModelGlb(model.id).then(cached => {
        if (cached) {
          status.textContent = '已缓存';
          status.dataset.cached = '1';
        }
      });
      topRow.append(brandTag, status);

      const body = document.createElement('div');
      const seriesName = document.createElement('strong');
      seriesName.textContent = name;
      const meta = document.createElement('span');
      meta.className = 'garage-card-meta';
      meta.textContent = sorted.length > 1
        ? `${sorted[sorted.length - 1].year}–${sorted[0].year}款 · 点击选版`
        : `${model.year}款${model.trim ? ` · ${model.trim}` : ''}`;
      body.append(seriesName, meta);

      button.append(topRow, body);
      button.addEventListener('click', () => {
        void selectGarageModel(model);
      });
      rows.append(button);
    }
    section.append(rows);
    garageModelList.append(section);
  }
  if (!brands.size) {
    const empty = document.createElement('p');
    empty.className = 'garage-empty';
    empty.textContent = '没有找到已上架车型';
    garageModelList.append(empty);
  }
}

async function selectGarageModel(model) {
  if (modelLoadBusy) return;
  const status = document.querySelector('#garagePickerStatus');
  if (status) status.textContent = model.id === activeRig.id ? '' : `正在加载 ${modelName(model)}…`;
  if ((!state.ready || model.id !== activeRig.id) && !await loadVehicleModelById(model.id, false, garageCatalogRows)) {
    if (status) status.textContent = '加载失败，当前车型仍可使用';
    syncGaragePreview();
    return;
  }
  currentModelId = model.id;
  try {
    localStorage.setItem(MODEL_STORAGE_KEY, model.id);
    localStorage.setItem(MODEL_MANUAL_VIN_KEY, (accountBinding?.vin || 'manual').toUpperCase());
  } catch {}
  if (status) status.textContent = '';
  syncModelHeaderLabels();
  renderGarageModels();
  if (garageModal && !garageModal.hidden) showGaragePreview();
}

let garagePreviewSeries = null;
function syncGaragePreview() {
  const current = garageModel(currentModelId) || vehicleDefaults.initial;
  const model = garagePreviewSeries || current;
  const pending = current.brand !== model.brand || current.series !== model.series;
  const title = document.querySelector('#garagePreviewTitle');
  if (title) title.textContent = `${model.brand} ${model.series}`;
  const selector = document.querySelector('#garageVariantOptions');
  const drawer = document.querySelector('#garageVariantDrawer');
  if (selector) {
    const variants = garageCatalog.filter(item => item.brand === model.brand && item.series === model.series);
    if (!pending && !variants.some(item => item.id === current.id)) variants.unshift(current);
    const sortedVariants = variants.sort((a, b) => b.year - a.year);
    const makeOption = (item, inDrawer = false) => {
      const selected = !pending && item.id === current.id;
      const option = document.createElement(selected && sortedVariants.length === 1 ? 'span' : 'button');
      option.className = inDrawer ? 'garage-variant-drawer-item' : 'garage-variant-option';
      option.textContent = `${item.year}款 · ${item.trim || '标准版'}`;
      option.setAttribute('aria-pressed', String(selected));
      if (option instanceof HTMLButtonElement) {
        option.type = 'button';
        option.dataset.modelId = item.id;
      } else {
        option.removeAttribute('aria-pressed');
      }
      return option;
    };
    if (sortedVariants.length >= 3 && drawer) {
      const activeItem = sortedVariants.find(item => !pending && item.id === current.id) || sortedVariants[0];
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'garage-variant-option garage-variant-dropdown-btn';
      trigger.setAttribute('aria-pressed', 'true');
      trigger.setAttribute('aria-expanded', String(!drawer.hidden));
      trigger.textContent = `${activeItem.year}款 · ${activeItem.trim || '标准版'}  (${sortedVariants.length}款) ▾`;
      trigger.addEventListener('click', () => {
        drawer.hidden = !drawer.hidden;
        trigger.setAttribute('aria-expanded', String(!drawer.hidden));
      });
      selector.replaceChildren(trigger);
      drawer.replaceChildren(...sortedVariants.map(item => makeOption(item, true)));
    } else {
      if (drawer) { drawer.hidden = true; drawer.replaceChildren(); }
      selector.replaceChildren(...sortedVariants.map(item => makeOption(item, false)));
    }
  }
  const controls = document.querySelector('#garagePreviewControls');
  if (controls) controls.hidden = pending;
  if (garageOpenPlateBtn) garageOpenPlateBtn.hidden = pending;
  renderGarageColors();
}

function showGaragePicker() {
  if (!garagePickerPage || !garagePreviewPage) return;
  setGarageColorEditorOpen(false);
  garageModal.dataset.page = 'picker';
  garagePreviewPage.hidden = true;
  garagePickerPage.hidden = false;
  garagePreviewSeries = null;
  if (stage.parentElement === garageStageSlot) {
    const homeStageAnchor = document.querySelector('#tpmsLeadersSvg');
    stageWrap.insertBefore(stage, homeStageAnchor);
    refreshStageVisibility();
    resize();
  }
  renderGarageModels();
}

function showGaragePreview(series = null) {
  if (!garagePickerPage || !garagePreviewPage || !garageStageSlot) return;
  setGarageColorEditorOpen(false);
  garageModal.dataset.page = 'preview';
  garagePreviewSeries = series;
  garagePickerPage.hidden = true;
  garagePreviewPage.hidden = false;
  garageStageSlot.append(stage);
  garageZone = 'body';
  if (state.activeView !== 'home') flyCameraTo('home', 360);
  syncGaragePreview();
  refreshStageVisibility();
  resize();
}

garageSearch?.addEventListener('input', renderGarageModels);
document.querySelector('#garageBackToModels')?.addEventListener('click', showGaragePicker);
const onVariantPick = event => {
  const button = event.target.closest('button[data-model-id]');
  if (!button || button.getAttribute('aria-pressed') === 'true') return;
  const drawer = document.querySelector('#garageVariantDrawer');
  if (drawer) drawer.hidden = true;
  const model = garageCatalog.find(item => item.id === button.dataset.modelId);
  if (model) void selectGarageModel(model);
};
document.querySelector('#garageVariantOptions')?.addEventListener('click', onVariantPick);
document.querySelector('#garageVariantDrawer')?.addEventListener('click', onVariantPick);
syncModelHeaderLabels();

const GARAGE_COLORS = {
  body: [
    ['曜石黑', '#05070b'], ['珍珠白', '#d8dde6'], ['帝王蓝', '#0f2340'], ['冰川银', '#5a6370'],
    ['紫檀红', '#3e0c16'], ['星际灰', '#272e3a'], ['墨玉绿', '#14332a'],
  ],
  interior: [
    ['曜石黑', '#242125'], ['暖沙米', '#c2a481'], ['琥珀棕', '#794a36'], ['石墨灰', '#5b626b'],
  ],
  wheels: [
    ['机械银', '#b2bac6'], ['哑光黑', '#23272e'], ['枪灰', '#525c6a'], ['钛古铜', '#8d7255'],
  ],
};
const GARAGE_COLOR_NAMES = { body: '外观', interior: '内饰', wheels: '轮毂' };

function trackGarageMaterial(zone, material) {
  const materials = garageFinishMaterials[zone];
  if (!materials.has(material)) materials.set(material, material.color.clone());
  return material;
}

function storedGarageColor(modelId, zone) {
  const color = savedGarageFinishes[modelId]?.[zone];
  return /^#[\da-f]{6}$/i.test(color || '') ? color : '';
}

function applySavedGarageColors(modelId) {
  let legacyBody = '';
  if (modelId === DEFAULT_MODEL_ID) {
    try { legacyBody = localStorage.getItem(PAINT_STORAGE_KEY) || ''; } catch {}
  }
  for (const [zone, materials] of Object.entries(garageFinishMaterials)) {
    const color = storedGarageColor(modelId, zone) ||
      (zone === 'body' && materials.has(paint) && /^#[\da-f]{6}$/i.test(legacyBody) ? legacyBody : '');
    for (const [material, original] of materials) {
      if (color) material.color.set(color);
      else if (material === paint) material.color.set('#05070b');
      else material.color.copy(original);
    }
  }
}

function saveGarageColor(zone, hex) {
  if (hex && !/^#[\da-f]{6}$/i.test(hex)) return;
  const modelId = activeRig.id;
  const finishes = savedGarageFinishes[modelId] || {};
  if (hex) finishes[zone] = hex.toLowerCase();
  else delete finishes[zone];
  savedGarageFinishes[modelId] = finishes;
  try {
    localStorage.setItem(GARAGE_FINISH_KEY, JSON.stringify(savedGarageFinishes));
    if (zone === 'body' && modelId === DEFAULT_MODEL_ID) {
      if (hex) localStorage.setItem(PAINT_STORAGE_KEY, hex.toLowerCase());
      else localStorage.removeItem(PAINT_STORAGE_KEY);
    }
  } catch {}
  applySavedGarageColors(modelId);
  queueWidgetArtwork();
  renderGarageColors();
}

function setGarageColorEditorOpen(open) {
  if (!garageColorToggle || !garageColorEditor) return;
  garageColorToggle.setAttribute('aria-expanded', String(open));
  garageColorEditor.hidden = !open;
  if (!open) garageColorEditor.classList.remove('is-dragging');
}

function updateGarageColorEditor(hex, syncSliders = true) {
  if (!garageColorHex) return;
  garageColorHex.value = hex;
  garageColorEditor.style.setProperty('--picked-color', hex);
  garageColorChannels.forEach((channel, index) => {
    const offset = 1 + index * 2;
    if (syncSliders) channel.value = parseInt(hex.slice(offset, offset + 2), 16);
    channel.nextElementSibling.value = channel.value;
    channel.style.setProperty('--channel-low', `${hex.slice(0, offset)}00${hex.slice(offset + 2)}`);
    channel.style.setProperty('--channel-high', `${hex.slice(0, offset)}ff${hex.slice(offset + 2)}`);
  });
}

function garageColorFromChannels() {
  return `#${garageColorChannels.map(channel => Number(channel.value).toString(16).padStart(2, '0')).join('')}`;
}

function renderGarageColors() {
  const grid = document.querySelector('#garageFinishSwatches');
  const reset = document.querySelector('#garageColorReset');
  const note = document.querySelector('#garageColorNote');
  if (!grid || !garageColorToggle || !reset || !note) return;
  const supported = garageFinishMaterials[garageZone].size > 0;
  const firstMaterial = garageFinishMaterials[garageZone].keys().next().value;
  const selected = firstMaterial ? `#${firstMaterial.color.getHexString()}` : '';
  const configured = storedGarageColor(activeRig.id, garageZone);
  grid.replaceChildren();
  for (const button of document.querySelectorAll('[data-garage-zone]')) {
    const on = button.dataset.garageZone === garageZone;
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
  }
  note.hidden = supported;
  note.textContent = supported ? '' : `此车模暂无独立的${GARAGE_COLOR_NAMES[garageZone]}材质`;
  garageColorToggle.hidden = !supported;
  reset.hidden = !supported;
  if (!supported) {
    setGarageColorEditorOpen(false);
    return;
  }
  updateGarageColorEditor(selected);
  for (const [label, hex] of GARAGE_COLORS[garageZone]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'garage-finish-chip';
    button.setAttribute('aria-pressed', String(hex === selected));
    const dot = document.createElement('span');
    dot.className = 'garage-swatch-dot';
    dot.style.backgroundColor = hex;
    button.append(dot, label);
    button.addEventListener('click', () => saveGarageColor(garageZone, hex));
    grid.append(button);
  }
  reset.disabled = !configured && !(garageZone === 'body' && garageFinishMaterials.body.has(paint) && selected !== '#05070b');
}

for (const button of document.querySelectorAll('[data-garage-zone]')) {
  button.addEventListener('click', () => {
    if (garageZone !== button.dataset.garageZone) setGarageColorEditorOpen(false);
    garageZone = button.dataset.garageZone;
    const view = garageZone === 'interior' ? 'cabin' : garageZone === 'wheels' ? 'side' : 'home';
    if (state.activeView !== view) flyCameraTo(view, 380);
    renderGarageColors();
  });
}
garageColorToggle?.addEventListener('click', () => setGarageColorEditorOpen(garageColorEditor.hidden));
document.querySelector('#garageColorClose')?.addEventListener('click', () => {
  setGarageColorEditorOpen(false);
  garageColorToggle.focus();
});
for (const channel of garageColorChannels) {
  channel.addEventListener('pointerdown', event => {
    if (event.isPrimary && event.button === 0) garageColorEditor.classList.add('is-dragging');
  });
  channel.addEventListener('input', () => {
    const hex = garageColorFromChannels();
    updateGarageColorEditor(hex, false);
    for (const material of garageFinishMaterials[garageZone].keys()) material.color.set(hex);
  });
  channel.addEventListener('change', () => saveGarageColor(garageZone, garageColorFromChannels()));
  channel.addEventListener('pointercancel', () => {
    applySavedGarageColors(activeRig.id);
    renderGarageColors();
  });
}
for (const event of ['pointerup', 'pointercancel', 'blur']) {
  window.addEventListener(event, () => garageColorEditor?.classList.remove('is-dragging'), true);
}
garageColorHex?.addEventListener('change', () => {
  const hex = garageColorHex.value.trim();
  if (/^#?[\da-f]{6}$/i.test(hex)) saveGarageColor(garageZone, `#${hex.replace(/^#/, '')}`);
  else renderGarageColors();
});
document.querySelector('#garageColorReset')?.addEventListener('click', () => saveGarageColor(garageZone, ''));

document.querySelectorAll('.swatch').forEach(swatch => {
  swatch.addEventListener('click', () => saveGarageColor('body', swatch.dataset.paint));
});

// Custom 3D License Plate Texture Generator & Modal
const DEFAULT_PLATE_CFG = { style: 'showroom', text: '君越白金款' };
let currentPlateCfg = loadSavedPlateConfig();
let editingPlateStyle = currentPlateCfg.style;

function loadSavedPlateConfig() {
  try {
    const raw = localStorage.getItem(PLATE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.text === 'string' && parsed.style) {
        return { style: parsed.style, text: parsed.text.trim() || '君越白金款' };
      }
    }
  } catch (e) {}
  return { ...DEFAULT_PLATE_CFG };
}

function buildPlateCanvasTexture(cfg) {
  const preset = getRenderQualityPreset();
  const scale = preset.plateScale || 2.0;
  const w = 1024;
  const h = 326;
  const cv = document.createElement('canvas');
  cv.width = Math.round(w * scale);
  cv.height = Math.round(h * scale);
  const ctx = cv.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.scale(scale, scale);
  const style = cfg.style || 'blue';
  const rawText = (cfg.text || '君越白金款').trim().toUpperCase();

  // Background fill by plate style
  if (style === 'blue') {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#1f6ae0');
    g.addColorStop(0.5, '#1252bd');
    g.addColorStop(1, '#0b3c96');
    ctx.fillStyle = g;
  } else if (style === 'green') {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#f8fafc');
    g.addColorStop(0.28, '#e2fce9');
    g.addColorStop(0.65, '#6ee7a0');
    g.addColorStop(1, '#22c55e');
    ctx.fillStyle = g;
  } else if (style === 'black') {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#262d3d');
    g.addColorStop(1, '#0a0d13');
    ctx.fillStyle = g;
  } else {
    const g = ctx.createLinearGradient(0, 0, w, h);
    g.addColorStop(0, '#f1f5f9');
    g.addColorStop(0.5, '#dde3ec');
    g.addColorStop(1, '#c5cedb');
    ctx.fillStyle = g;
  }
  ctx.fillRect(0, 0, w, h);

  // Subtle brushed metal sheen
  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  for (let y = 0; y < h; y += 6) {
    ctx.fillRect(0, y, w, 2);
  }

  // Embossed inner border
  const borderColor = style === 'green' ? '#14532d' : style === 'showroom' ? '#64748b' : 'rgba(255,255,255,0.92)';
  ctx.strokeStyle = borderColor;
  ctx.lineWidth = 10;
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(16, 16, w - 32, h - 32, 22);
  } else {
    ctx.rect(16, 16, w - 32, h - 32);
  }
  ctx.stroke();

  // Four mounting rivets for road plates
  if (style !== 'showroom') {
    const rivetColor = style === 'green' ? 'rgba(15,23,42,0.35)' : 'rgba(255,255,255,0.55)';
    for (const [rx, ry] of [[210, 42], [w - 210, 42], [210, h - 42], [w - 210, h - 42]]) {
      ctx.fillStyle = rivetColor;
      ctx.beginPath();
      ctx.arc(rx, ry, 7, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Main embossed plate characters
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const textColor = style === 'green' ? '#0f172a' : style === 'showroom' ? '#111827' : '#ffffff';
  const charCount = rawText.length;
  const fontSize = style === 'showroom'
    ? (charCount <= 5 ? 136 : 112)
    : (charCount >= 9 ? 124 : charCount >= 8 ? 138 : 154);
  ctx.font = `800 ${fontSize}px "SF Pro Display", "PingFang SC", "Microsoft YaHei", sans-serif`;

  if (style !== 'green' && style !== 'showroom') {
    ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 4;
  }
  ctx.fillStyle = textColor;
  ctx.fillText(rawText, w / 2, style === 'showroom' ? h * 0.44 : h * 0.53, w - 96);

  if (style === 'showroom') {
    ctx.shadowColor = 'transparent';
    ctx.font = '600 44px "SF Pro Display", "PingFang SC", sans-serif';
    ctx.fillStyle = '#334155';
    ctx.fillText('AVENIR 艾维亚', w / 2, h * 0.78, w - 120);
  }

  const atlasImage = originalPlateMap?.image;
  let plateImage = cv;
  if (activeRig.plateAtlasRect && atlasImage) {
    const [u0, v0, u1, v1] = activeRig.plateAtlasRect;
    const maxTex = Math.min(renderer.capabilities.maxTextureSize || 4096, preset.atlasMinWidth || 4096);
    const targetW = Math.min(maxTex, Math.max(atlasImage.width || 1024, Math.min(maxTex, 2048 * (scale >= 2 ? 2 : 1))));
    const aspect = (atlasImage.height || atlasImage.width || 1) / (atlasImage.width || 1);
    const targetH = Math.min(maxTex, Math.round(targetW * aspect));
    plateImage = document.createElement('canvas');
    plateImage.width = targetW;
    plateImage.height = targetH;
    const atlasCtx = plateImage.getContext('2d');
    atlasCtx.imageSmoothingEnabled = true;
    atlasCtx.imageSmoothingQuality = 'high';
    atlasCtx.drawImage(atlasImage, 0, 0, targetW, targetH);
    atlasCtx.drawImage(cv, u0 * targetW, v0 * targetH, (u1 - u0) * targetW, (v1 - v0) * targetH);
  }

  const tex = new THREE.CanvasTexture(plateImage);
  tex.flipY = originalPlateMap?.flipY ?? false;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy() || 4, preset.maxAnisotropy);
  tex.needsUpdate = true;
  return tex;
}

function updatePlateLabelsUI(cfg) {
  const label = cfg.text || '君越白金款';
  if (mePlateText) mePlateText.textContent = label;
  if (garagePlateSub) garagePlateSub.textContent = label;
}

function applyCustomPlate(cfg, save = true) {
  const next = {
    style: cfg?.style || 'showroom',
    text: (cfg?.text || '').trim() || '君越白金款',
  };
  currentPlateCfg = next;
  if (save) {
    try { localStorage.setItem(PLATE_STORAGE_KEY, JSON.stringify(next)); } catch (e) {}
  }
  updatePlateLabelsUI(next);
  if (!plateMaterials.length) return;

  if (next.style === 'showroom' && next.text === '君越白金款' && originalPlateMap) {
    if (customPlateTexture) {
      customPlateTexture.dispose();
      customPlateTexture = null;
    }
    for (const m of plateMaterials) {
      m.map = originalPlateMap;
      m.color.set(activeRig.useAssetMaterials ? 0xffffff : 0xdde2ea);
      enhanceMaterialClarity(m);
      m.needsUpdate = true;
    }
    return;
  }

  if (customPlateTexture) customPlateTexture.dispose();
  customPlateTexture = buildPlateCanvasTexture(next);
  for (const m of plateMaterials) {
    m.map = customPlateTexture;
    m.color.set(0xffffff);
    if (typeof m.roughness === 'number') m.roughness = Math.min(m.roughness, 0.38);
    if (typeof m.metalness === 'number') m.metalness = Math.min(m.metalness, 0.1);
    enhanceMaterialClarity(m);
    m.needsUpdate = true;
  }
}

function syncPlateModalPreview() {
  const txt = (plateTextInput?.value || '').trim().toUpperCase() || (editingPlateStyle === 'showroom' ? '君越白金款' : '京A·88888');
  if (plateLivePreview) {
    plateLivePreview.className = `plate-preview-box style-${editingPlateStyle}`;
    plateLivePreview.textContent = txt;
  }
  document.querySelectorAll('[data-plate-style]').forEach(b => {
    b.classList.toggle('active', b.dataset.plateStyle === editingPlateStyle);
  });
}

function openGarageModal() {
  if (!garageModal) return;
  finishVehicleArrival();
  garageEntryView = state.activeView;
  if (garageSearch) garageSearch.value = '';
  garageModal.hidden = false;
  showGaragePicker();
  updatePlateLabelsUI(currentPlateCfg);
  void refreshGarageCatalog();
}
function closeGarageModal() {
  if (!garageModal || garageModal.hidden) return;
  resetGaragePull();
  showGaragePicker();
  garageModal.hidden = true;
  if (garageEntryView && state.activeView !== garageEntryView) flyCameraTo(garageEntryView, 360);
  garageEntryView = null;
  resize();
}

let garagePull = null;

function resetGaragePull() {
  garagePull = null;
  garageModal?.style.removeProperty('--garage-pull');
  garageModal?.classList.remove('is-pulling');
}

garageModal?.addEventListener('touchstart', event => {
  resetGaragePull();
  if (event.touches.length !== 1 || (garageColorEditor && !garageColorEditor.hidden)) return;
  const target = event.target;
  if (target.closest('input, select, textarea, #closeGarageBtn')) return;
  const inHeader = garageDialogHeader?.contains(target);
  if (!inHeader && (!garagePickerPage?.contains(target) || garagePickerPage.scrollTop > 0)) return;
  const { clientX, clientY } = event.touches[0];
  garagePull = { clientX, clientY, distance: 0 };
}, { passive: true });

garageModal?.addEventListener('touchmove', event => {
  if (!garagePull) return;
  const touch = event.touches[0];
  const dy = touch.clientY - garagePull.clientY;
  const dx = Math.abs(touch.clientX - garagePull.clientX);
  if (!garagePull.distance && Math.max(Math.abs(dy), dx) < 8) return;
  if (dy <= 0 || (!garagePull.distance && dx >= dy) || !event.cancelable) {
    resetGaragePull();
    return;
  }
  event.preventDefault();
  garagePull.distance = dy;
  garageModal.classList.add('is-pulling');
  garageModal.style.setProperty('--garage-pull', `${dy}px`);
}, { passive: false });

garageModal?.addEventListener('touchend', () => {
  if (garagePull?.distance >= 80) closeGarageModal();
  else resetGaragePull();
}, { passive: true });
garageModal?.addEventListener('touchcancel', resetGaragePull, { passive: true });

function openPlateModal() {
  closeGarageModal();
  editingPlateStyle = currentPlateCfg.style === 'showroom' ? 'blue' : currentPlateCfg.style;
  if (plateTextInput) {
    plateTextInput.value = currentPlateCfg.style === 'showroom' && currentPlateCfg.text === '君越白金款' ? '' : currentPlateCfg.text;
  }
  syncPlateModalPreview();
  if (plateModal) plateModal.hidden = false;
  setTimeout(() => plateTextInput?.focus(), 60);
}
function closePlateModal() {
  if (plateModal) plateModal.hidden = true;
}

// Build 20 quick Chinese province prefix buttons
const PLATE_PROVINCES = ['京', '沪', '津', '渝', '苏', '浙', '粤', '川', '鲁', '鄂', '湘', '闽', '豫', '皖', '辽', '黑', '吉', '冀', '晋', '陕'];
if (plateProvGrid) {
  plateProvGrid.innerHTML = '';
  for (const prov of PLATE_PROVINCES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'prov-btn';
    b.textContent = prov;
    b.addEventListener('click', () => {
      if (!plateTextInput) return;
      const cur = plateTextInput.value.trim();
      if (cur && PLATE_PROVINCES.includes(cur[0])) {
        plateTextInput.value = prov + cur.slice(1);
      } else {
        plateTextInput.value = prov + (cur || 'A·88888');
      }
      if (editingPlateStyle === 'showroom') editingPlateStyle = 'blue';
      syncPlateModalPreview();
    });
    plateProvGrid.appendChild(b);
  }
}

document.querySelectorAll('[data-plate-style]').forEach(b => {
  b.addEventListener('click', () => {
    editingPlateStyle = b.dataset.plateStyle;
    if (editingPlateStyle === 'showroom' && plateTextInput && !plateTextInput.value.trim()) {
      plateTextInput.value = '君越白金款';
    }
    syncPlateModalPreview();
  });
});
plateTextInput?.addEventListener('input', syncPlateModalPreview);

openGarageBtn?.addEventListener('click', openGarageModal);
document.querySelector('#locHeaderRefreshBtn')?.addEventListener('click', () => fetchLocationBtn?.click());
closeGarageBtn?.addEventListener('click', closeGarageModal);
garageModal?.addEventListener('click', e => { if (e.target === garageModal) closeGarageModal(); });
garageOpenPlateBtn?.addEventListener('click', openPlateModal);
meEditPlateBtn?.addEventListener('click', openPlateModal);
closePlateBtn?.addEventListener('click', closePlateModal);
plateModal?.addEventListener('click', e => { if (e.target === plateModal) closePlateModal(); });

resetPlateBtn?.addEventListener('click', () => {
  applyCustomPlate({ ...DEFAULT_PLATE_CFG }, true);
  closePlateModal();
  showToast('已恢复原厂展车车牌：君越白金款');
});
savePlateBtn?.addEventListener('click', () => {
  const txt = (plateTextInput?.value || '').trim().toUpperCase();
  if (!txt) {
    showToast('请先输入自定义车牌号');
    return;
  }
  applyCustomPlate({ style: editingPlateStyle, text: txt }, true);
  closePlateModal();
  flyCameraTo('front', 720);
  showToast(`3D 前后车牌已更新：${txt}`);
});

renderGarageModels();
updatePlateLabelsUI(currentPlateCfg);

// Auto-rotate toggle
if (spinBtn) {
  spinBtn.addEventListener('click', () => {
    state.autoRotate = !state.autoRotate;
    controls.autoRotate = state.autoRotate;
    spinBtn.classList.toggle('active', state.autoRotate);
  });
}

// ---------- Wind-Tunnel Demo Mode & iPhone Real-Time GPS Speed Linkage ----------
let gpsWatchId = null;
let lastGpsFix = null;
let gpsTripSession = null;

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function stopGpsSpeedWatch(silent = false) {
  if (gpsWatchId != null && navigator.geolocation) {
    navigator.geolocation.clearWatch(gpsWatchId);
  }
  if (gpsTripSession && gpsTripSession.distM >= 100) {
    const distKm = Number((gpsTripSession.distM / 1000).toFixed(2));
    recordTripEntry({
      time: formatIsoTime(new Date().toISOString()),
      source: 'GPS 实测',
      distanceKm: distKm,
      maxSpeedKmh: Math.round(gpsTripSession.maxSpeedKmh),
      odometer: state.lastOdometer,
    });
  }
  gpsTripSession = null;
  gpsWatchId = null;
  lastGpsFix = null;
  state.gpsWatching = false;
  state.gpsAccuracyM = null;
  if (state.driveMode === 'gps') {
    state.driveMode = 'off';
    state.targetSpeedKmh = 0;
  }
  if (!silent) {
    setBanner('已关闭手机 GPS 实时车速联动');
    showToast('GPS 实时车速已关闭');
  }
  syncUIState();
}

function startGpsSpeedWatch(silent = false) {
  if (!navigator.geolocation) {
    if (!silent) showToast('当前环境不支持手机 GPS 定位');
    return;
  }
  if (state.gpsWatching) return;
  state.driveMode = 'gps';
  state.simSpeedKmh = 0;
  state.targetSpeedKmh = 0;
  state.gpsWatching = true;
  lastGpsFix = null;
  gpsTripSession = { distM: 0, maxSpeedKmh: 0 };
  if (!silent) {
    setBanner('已开启手机 GPS 实时车速联动（起步后自动驱动车轮与风阻）');
    showToast('已开启手机 GPS 实时车速联动');
    addActionLog('开启 iPhone GPS 实时车速联动', 'info');
  }
  syncUIState();

  gpsWatchId = navigator.geolocation.watchPosition(
    pos => {
      if (!state.gpsWatching) return;
      const c = pos.coords || {};
      const nowMs = pos.timestamp || Date.now();
      state.gpsAccuracyM = typeof c.accuracy === 'number' ? c.accuracy : null;

      let speedKmh = null;
      let stepDistM = 0;
      if (lastGpsFix && typeof c.latitude === 'number' && typeof c.longitude === 'number') {
        const dtSec = (nowMs - lastGpsFix.time) / 1000;
        if (dtSec >= 0.8 && (c.accuracy == null || c.accuracy <= 40)) {
          stepDistM = haversineMeters(lastGpsFix.lat, lastGpsFix.lon, c.latitude, c.longitude);
          if (stepDistM >= 3 && stepDistM <= 500 && gpsTripSession) {
            gpsTripSession.distM += stepDistM;
          }
          if (typeof c.speed !== 'number' || !Number.isFinite(c.speed) || c.speed < 0) {
            speedKmh = (stepDistM / dtSec) * 3.6;
          }
        }
      }
      if (typeof c.speed === 'number' && Number.isFinite(c.speed) && c.speed >= 0) {
        speedKmh = c.speed * 3.6;
      }

      if (typeof c.latitude === 'number' && typeof c.longitude === 'number') {
        lastGpsFix = { lat: c.latitude, lon: c.longitude, time: nowMs };
      }

      if (speedKmh != null && Number.isFinite(speedKmh)) {
        const cleanSpeed = speedKmh < 2.5 ? 0 : Math.min(220, speedKmh);
        state.targetSpeedKmh = cleanSpeed;
        if (gpsTripSession && cleanSpeed > gpsTripSession.maxSpeedKmh) {
          gpsTripSession.maxSpeedKmh = cleanSpeed;
        }
        syncUIState();
      }
    },
    err => {
      const reasons = {
        1: '请在系统设置中允许「别克control」使用位置',
        2: '暂时无法获取 GPS 信号（室内/地库信号较弱）',
        3: '获取 GPS 信号超时，请到室外开阔处重试',
      };
      const msg = reasons[err && err.code] || (err && err.message) || 'GPS 定位失败';
      if (!silent) {
        setBanner(`GPS 车速启动失败：${msg}`, 'alert');
        showToast(msg);
      }
      stopGpsSpeedWatch(true);
    },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 12000 }
  );
}

gpsSpeedBtn?.addEventListener('click', () => {
  if (state.gpsWatching) {
    stopGpsSpeedWatch(false);
  } else {
    startGpsSpeedWatch(false);
  }
});

// [GPS_SPEED_SIM_START] GPS 实时车速模拟控制器（10~200 km/h）
function applyGpsSimSpeed(kmh) {
  const clamped = Math.max(10, Math.min(200, Math.round(Number(kmh) || 10)));
  if (state.gpsWatching) stopGpsSpeedWatch(true);
  state.driveMode = 'gps_sim';
  state.simSpeedKmh = 0;
  state.targetSpeedKmh = clamped;
  if (gpsSimSlider) gpsSimSlider.value = String(clamped);
  if (gpsSimSpeedText) gpsSimSpeedText.textContent = String(clamped);
  document.querySelectorAll('[data-sim-speed]').forEach(b => {
    b.classList.toggle('active', Number(b.dataset.simSpeed) === clamped);
  });
  setBanner(`GPS 模拟车速中 · ${clamped} km/h · 车轮转速与风阻流线实时联动`, 'busy');
  syncUIState();
}

function stopGpsSimSpeed() {
  if (state.driveMode === 'gps_sim') {
    state.driveMode = 'off';
    state.targetSpeedKmh = 0;
    setBanner('已停止 GPS 车速模拟测试');
    showToast('已停止模拟车速');
    syncUIState();
  }
}

gpsSimToggleBtn?.addEventListener('click', () => {
  if (state.driveMode === 'gps_sim') {
    stopGpsSimSpeed();
  } else {
    if (Object.values(state.doors).some(Boolean)) {
      Object.keys(doors).forEach(k => updateDoorTarget(k, false));
    }
    const initVal = gpsSimSlider ? Number(gpsSimSlider.value) || 80 : 80;
    flyCameraTo('side');
    applyGpsSimSpeed(initVal);
    showToast(`GPS 模拟车速已开启（拖动滑杆调节 10~200 km/h）`);
  }
});

gpsSimSlider?.addEventListener('input', e => {
  applyGpsSimSpeed(e.target.value);
});

document.querySelectorAll('[data-sim-speed]').forEach(btn => {
  btn.addEventListener('click', () => {
    applyGpsSimSpeed(btn.dataset.simSpeed);
  });
});

gpsSimCloseBtn?.addEventListener('click', stopGpsSimSpeed);
// [GPS_SPEED_SIM_END]

const themeToggle = document.querySelector('#themeToggle');
function applyShowroomTheme() {
  const isLight = state.theme === 'light';
  document.documentElement.dataset.theme = state.theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', isLight ? '#f4f6fa' : '#090c12');
  if (themeToggle) {
    themeToggle.setAttribute('aria-pressed', String(isLight));
    themeToggle.title = isLight ? '切换到黑色主题' : '切换到白色主题';
  }
  const meThemeLabel = document.querySelector('#meThemeLabel');
  if (meThemeLabel) meThemeLabel.textContent = isLight ? '深色' : '浅色';
  const garageThemeBtn = document.querySelector('#garageThemeBtn');
  if (garageThemeBtn) garageThemeBtn.textContent = isLight ? '☾ 暗夜' : '☀ 日光';
  scene.environment = envTextures[state.theme];
  scene.environmentIntensity = isLight ? 1.05 : 1.0;
  renderer.toneMappingExposure = isLight ? 1.0 : 0.96;
  hemiLight.intensity = isLight ? 0.42 : 0.28;
  keyLight.intensity = isLight ? 1.48 : 1.35;
  reflectionOpacityUniform.value = isLight ? 0.065 : 0.22;
  shadowMat.opacity = isLight ? 0.72 : 0.96;
  // Natural white-mist air in dark showroom, soft smoky-silver air in light sky studio
  aeroUniforms.uColorCore.value.set(isLight ? 0x64748b : 0xffffff);
  aeroUniforms.uColorGlow.value.set(isLight ? 0x94a3b8 : 0xcbd5e1);
  syncWorldEnvPalette();
  if (mapView.camera) renderAmapView();
}
applyShowroomTheme();
themeToggle?.addEventListener('click', () => {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  applyShowroomTheme();
  try {
    localStorage.setItem(THEME_STORAGE_KEY, state.theme);
  } catch {
    showToast('主题已切换，暂时无法保存');
    return;
  }
  showToast(state.theme === 'light' ? '已切换为白色主题' : '已切换为黑色主题');
});
document.querySelector('#meThemeBtn')?.addEventListener('click', () => themeToggle?.click());
document.querySelector('#garageThemeBtn')?.addEventListener('click', () => themeToggle?.click());
document.querySelector('#garageResetViewBtn')?.addEventListener('click', () => flyCameraTo('home', 360));
const meQualityBtn = document.querySelector('#meQualityBtn');
const meQualityLabel = document.querySelector('#meQualityLabel');
if (meQualityLabel) meQualityLabel.textContent = getRenderQualityPreset().label;
meQualityBtn?.addEventListener('click', () => {
  const next = renderQualityMode === 'ultra' ? 'standard' : 'ultra';
  applyRenderQuality(next, true);
  showToast(`已切换为${getRenderQualityPreset().label}（${getRenderQualityPreset().desc}）`);
});

// Sound toggle
const soundToggle = document.querySelector('#soundToggle');
soundToggle?.addEventListener('click', () => {
  state.soundEnabled = !state.soundEnabled;
  soundToggle.classList.toggle('active', state.soundEnabled);
  soundToggle.textContent = state.soundEnabled ? '已开启' : '已静音';
});

// Refresh telemetry (OnStar Direct only; live=true triggers vehicle wake-up diagnostics)
async function refreshTelemetry(live = false) {
  if (!isBound()) {
    setBanner('尚未绑定车辆信息 · 请先前往「我的」连接安吉星', 'alert');
    showToast('请先在「我的」绑定并连接安吉星');
    return;
  }
  const btn = document.querySelector('#refreshBtn');
  btn?.classList.add('spinning');
  setBanner(live ? '正在唤醒车机上报最新实时车况…' : '正在同步安吉星车况快照…', 'busy');
  try {
    await syncVehicleTelemetry(live, ({ elapsedSec }) => {
      const message = elapsedSec > 0
        ? `正在等待车机上报最新实时车况… 已等待 ${elapsedSec}s`
        : '唤醒指令已下发，正在等待车机上报…';
      setBanner(message, 'busy');
    });
    syncPresentationFromRealStatus();
    const msg = live ? '车机已上报最新实时车况' : '已同步安吉星最新车况与行程';
    setBanner(msg);
    showToast(msg);
    addActionLog(msg, 'ok');
  } catch (err) {
    if (isLicenseError(err)) {
      setBanner(`授权未通过：${err.message}`, 'alert');
      openLicenseGateModal(err.message);
      return;
    }
    setBanner(`实车车况同步失败：${err.message}`, 'alert');
    showToast(`同步失败：${err.message}`);
    addActionLog(`车况同步失败：${err.message}`, 'err');
  } finally {
    btn?.classList.remove('spinning');
  }
}
document.querySelector('#refreshBtn')?.addEventListener('click', () => refreshTelemetry(false));
document.querySelector('#diagRefreshBtn')?.addEventListener('click', () => refreshTelemetry(true));

// ---------- 3D Interactive Lock Hotspots, Elevated 4-Window Pins, Tap-Body TPMS & Cabin View ----------
const LOCK_CLOSED_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;
const LOCK_OPEN_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.6-1.7"/></svg>`;
const WIN_PIN_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M5 18h14V6h-7.5L5 12.5V18z"/></svg>`;

function toggleSingleWindowDemo(k) {
  const next = !state.doorWindows[k];
  state.doorWindows[k] = next;
  state.windowsOpen = Object.values(state.doorWindows).some(Boolean);
  state.winAnimFadeUntil = performance.now() + 900; // Briefly dim pin so window drop glass is 100% unobstructed!
  const names = { lf: '左前窗', rf: '右前窗', lr: '左后窗', rr: '右后窗' };
  showToast(`3D 演示：${names[k]}已${next ? '单独降下' : '单独升起'}`);
  syncUIState();
}

// 3D Lock Pins ALWAYS dispatch REAL OnStar commands with explicit confirmation prompt ("是否确定打开 XXX")!
async function handleRealLockPinClick(pinType, partLabel) {
  if (pinType === 'unsupported') {
    const goDemo = await showConfirmCommandModal({
      title: '实车暂不支持该部位远控',
      desc: `当前车辆安吉星暂不支持远程控制「${partLabel}」`,
      sub: '仅「车控 → 3D 展厅开合演示」提供本地 3D 开合预览（不操作真车）。',
      okText: '前往 3D 演示',
      cancelText: '知道了',
    });
    if (goDemo) switchTab('onstar');
    return;
  }

  let act = '';
  let desc = '';
  let sub = '';

  if (pinType === 'trunk') {
    const willOpen = realVehicleStatus.trunkOpen !== true;
    act = willOpen ? 'openTrunk' : 'closeTrunk';
    desc = willOpen ? '是否确定打开（解锁）后备箱？' : '是否确定上锁后备箱？';
    sub = '确认后将通过安吉星直接向您的实车发送后备箱控制指令。';
  } else if (pinType === 'door') {
    const willUnlock = realVehicleStatus.locked !== false;
    act = willUnlock ? 'unlock' : 'lock';
    desc = willUnlock ? '是否确定解锁全车车门？' : '是否确定上锁全车车门？';
    sub = `点击部位：${partLabel} · 安吉星实车门锁为四门统一解/上锁。`;
  } else if (pinType === 'window') {
    const willOpen = realWindowOpenState() !== true;
    act = willOpen ? 'openWindows' : 'closeWindows';
    desc = willOpen ? '是否确定打开全车四扇车窗？' : '是否确定关闭全车四扇车窗？';
    sub = `点击部位：${partLabel} · 安吉星中国区实车接口仅支持四窗同步升降（无法单控单扇窗）。`;
  }

  if (!isBound()) {
    const goBind = await showConfirmCommandModal({
      title: '尚未绑定安吉星实车',
      desc: `${desc}（需先绑定安吉星实车）`,
      sub: '锁标已接入真车控制，绑定安吉星后即可直接远程操作；本地演示请使用「车控 → 3D 展厅开合演示」。',
      okText: '前往绑定',
      cancelText: '取消',
    });
    if (goBind) switchTab('me');
    return;
  }

  const confirmed = await showConfirmCommandModal({
    title: '实车远程控制确认',
    desc,
    sub,
    okText: '确定执行',
    cancelText: '取消',
  });
  if (!confirmed) return;
  await dispatchRealVehicleAction(act);
}

const interactiveHotspotDefs = [
  { id: 'lf', kind: 'door', label: '左前门锁', pos: new THREE.Vector3(-0.92, 0.08, -0.18), normal: new THREE.Vector3(-1, 0.1, 0), isOpen: () => realVehicleStatus.doors.lf === true || realVehicleStatus.locked === false, act: () => handleRealLockPinClick('door', '左前门') },
  { id: 'rf', kind: 'door', label: '右前门锁', pos: new THREE.Vector3(0.92, 0.08, -0.18), normal: new THREE.Vector3(1, 0.1, 0), isOpen: () => realVehicleStatus.doors.rf === true || realVehicleStatus.locked === false, act: () => handleRealLockPinClick('door', '右前门') },
  { id: 'lr', kind: 'door', label: '左后门锁', pos: new THREE.Vector3(-0.92, 0.09, 0.78), normal: new THREE.Vector3(-1, 0.1, 0), isOpen: () => realVehicleStatus.doors.lr === true || realVehicleStatus.locked === false, act: () => handleRealLockPinClick('door', '左后门') },
  { id: 'rr', kind: 'door', label: '右后门锁', pos: new THREE.Vector3(0.92, 0.09, 0.78), normal: new THREE.Vector3(1, 0.1, 0), isOpen: () => realVehicleStatus.doors.rr === true || realVehicleStatus.locked === false, act: () => handleRealLockPinClick('door', '右后门') },
  { id: 'hood', kind: 'door', label: '发动机盖', pos: new THREE.Vector3(0, 0.28, -1.62), normal: new THREE.Vector3(0, 0.7, -0.7), isOpen: () => state.hoodOpen, act: () => handleRealLockPinClick('unsupported', '发动机盖') },
  { id: 'trunk', kind: 'door', label: '后备箱', pos: new THREE.Vector3(0, 0.32, 2.22), normal: new THREE.Vector3(0, 0.6, 0.8), isOpen: () => realVehicleStatus.trunkOpen === true, act: () => handleRealLockPinClick('trunk', '后备箱') },
  { id: 'sunroof', kind: 'door', label: '全景天窗', pos: new THREE.Vector3(0, 0.75, 0.14), normal: new THREE.Vector3(0, 1, 0), isOpen: () => state.sunroofOpen, act: () => handleRealLockPinClick('unsupported', '全景天窗') },
  // 4 window pins anchored cleanly ABOVE roofline (y=0.74) — reflect individual real window sensor state & confirm real 4-window OnStar control on tap!
  { id: 'win_lf', kind: 'window', label: '左前窗', pos: new THREE.Vector3(-0.68, 0.74, -0.18), normal: new THREE.Vector3(-1, 0.4, 0), isOpen: () => realVehicleStatus.doorWindows.lf === true, act: () => handleRealLockPinClick('window', '左前窗') },
  { id: 'win_rf', kind: 'window', label: '右前窗', pos: new THREE.Vector3(0.68, 0.74, -0.18), normal: new THREE.Vector3(1, 0.4, 0), isOpen: () => realVehicleStatus.doorWindows.rf === true, act: () => handleRealLockPinClick('window', '右前窗') },
  { id: 'win_lr', kind: 'window', label: '左后窗', pos: new THREE.Vector3(-0.68, 0.74, 0.76), normal: new THREE.Vector3(-1, 0.4, 0), isOpen: () => realVehicleStatus.doorWindows.lr === true, act: () => handleRealLockPinClick('window', '左后窗') },
  { id: 'win_rr', kind: 'window', label: '右后窗', pos: new THREE.Vector3(0.68, 0.74, 0.76), normal: new THREE.Vector3(1, 0.4, 0), isOpen: () => realVehicleStatus.doorWindows.rr === true, act: () => handleRealLockPinClick('window', '右后窗') },
  // Direct license plate editor hotspot anchored cleanly BELOW front plate so plate text stays 100% visible!
  { id: 'plate', kind: 'plate', label: '更换车牌', pos: new THREE.Vector3(0, -0.43, -2.42), normal: new THREE.Vector3(0, 0, -1), isOpen: () => false, act: () => openPlateModal() },
];

function buildInteractiveHotspots() {
  if (!hotspotLayer) return;
  hotspotLayer.innerHTML = '';
  hotspotPinEls.clear();
  tpms3dEls.clear();
  for (const h of interactiveHotspotDefs) {
    const btn = document.createElement('button');
    btn.className = 'lock-dot-3d' + (h.kind === 'window' ? ' win-pin' : h.kind === 'plate' ? ' plate-pin' : '');
    btn.type = 'button';
    btn.dataset.tip = h.label;
    btn.hidden = true;
    // Prevent OrbitControls / stage touch handlers from swallowing pin taps!
    btn.addEventListener('pointerdown', e => e.stopPropagation());
    btn.addEventListener('touchstart', e => e.stopPropagation(), { passive: true });
    btn.addEventListener('click', e => {
      e.stopPropagation();
      state.dragRevealUntil = performance.now() + 6500;
      h.act();
    });
    hotspotLayer.appendChild(btn);
    hotspotPinEls.set(h.id, btn);
  }
  for (const t of tpms3dDefs) {
    const el = document.createElement('div');
    el.className = 'tpms-card-3d side-left';
    el.hidden = true;
    el.addEventListener('pointerdown', e => e.stopPropagation());
    el.addEventListener('click', e => {
      e.stopPropagation();
      toggleTpmsMode(false);
    });
    hotspotLayer.appendChild(el);
    tpms3dEls.set(t.key, el);
  }
  updateTpms3dCardTexts();
}

function toggleTpmsMode(on) {
  state.showTpms = Boolean(on);
  if (state.showTpms) {
    if (state.inCabin) flyCameraTo('home');
    showToast('已展示四轮胎压（再次点击车身关闭）');
  } else {
    showToast('已关闭四轮胎压显示');
  }
  syncUIState();
}

const bodyRaycaster = new THREE.Raycaster();
const bodyPtrNdc = new THREE.Vector2();
function handleStageBodyTap(clientX, clientY) {
  if (!state.ready || !introAnim.done || state.inCabin || (garageModal && !garageModal.hidden)) return;
  const rect = renderer.domElement.getBoundingClientRect();
  bodyPtrNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  bodyPtrNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  bodyRaycaster.setFromCamera(bodyPtrNdc, camera);
  // Direct tap on front or rear 3D license plate opens the custom plate editor!
  if (plateHitMeshes.length > 0 && bodyRaycaster.intersectObjects(plateHitMeshes, false).length > 0) {
    openPlateModal();
    return;
  }
  if (bodyRaycaster.intersectObject(root, true).length > 0) {
    // Clean 3-state tap cycle on the 3D car body:
    // 1st tap: Clean Car -> Lock Pins (实车联动锁标)
    // 2nd tap: Lock Pins -> 4-Wheel TPMS (四轮胎压)
    // 3rd tap: 4-Wheel TPMS -> Clean Car (纯净展车)
    if (state.pinMode !== 'doors' && !state.showTpms) {
      state.pinMode = 'doors';
      state.showTpms = false;
      showToast('已切换：车身锁标（再点车身切换胎压）');
    } else if (state.pinMode === 'doors' && !state.showTpms) {
      state.pinMode = 'off';
      state.showTpms = true;
      showToast('已切换：四轮胎压（再点车身恢复纯净车模）');
    } else {
      state.pinMode = 'off';
      state.showTpms = false;
      showToast('已切换：纯净 3D 车模展示');
    }
    syncUIState();
  }
}

let mouseDownTap = null;
renderer.domElement.addEventListener('pointerdown', e => {
  if (e.pointerType === 'touch') return;
  mouseDownTap = { x: e.clientX, y: e.clientY, t: performance.now() };
});
renderer.domElement.addEventListener('pointerup', e => {
  if (e.pointerType === 'touch' || !mouseDownTap) return;
  const dist = Math.hypot(e.clientX - mouseDownTap.x, e.clientY - mouseDownTap.y);
  const dt = performance.now() - mouseDownTap.t;
  mouseDownTap = null;
  if (dist <= 7 && dt <= 340) {
    handleStageBodyTap(e.clientX, e.clientY);
  }
});

function toggleCabinView() {
  if (state.inCabin) {
    flyCameraTo('home', 860);
    showToast('已返回车外展厅视角');
  } else {
    state.showTpms = false;
    flyCameraTo('cabin', 920);
    showToast('已进入车内座舱视角（拖动 360° 环视内饰）');
  }
}
cabinTopBtn?.addEventListener('click', toggleCabinView);
cabinExitBtn?.addEventListener('click', toggleCabinView);
cabinSunroofBtn?.addEventListener('click', () => executeAction('demoSunroof'));

// Climate drafts and the last confirmed settings are independent of showroom simulation.
{
  const entry = document.querySelector('#openClimateCockpit');
  const panel = document.querySelector('#climatePanel');
  const status = document.querySelector('#climateStatus');
  const draftControls = document.querySelector('#climateDraft');
  const enabled = document.querySelector('#climateEnabled');
  const temperature = document.querySelector('#climateTemperature');
  const tempDown = document.querySelector('#climateTempDown');
  const tempUp = document.querySelector('#climateTempUp');
  const fan = document.querySelector('#climateFan');
  const fanSegs = Array.from(document.querySelectorAll('#climateFanSegments .climate-fan-seg'));
  const mode = document.querySelector('#climateMode');
  const modeAutoBtn = document.querySelector('#climateModeAuto');
  const modeCoolBtn = document.querySelector('#climateModeCool');
  const modeHeatBtn = document.querySelector('#climateModeHeat');
  const modeDefrostBtn = document.querySelector('#climateModeDefrost');
  const modeRearDefogBtn = document.querySelector('#climateModeRearDefog');
  const preview = document.querySelector('#climatePreview');
  const apply = document.querySelector('#applyClimateCockpit');
  const airflow = document.createElement('div');
  airflow.id = 'climateAirflow';
  airflow.hidden = true;
  airflow.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 5; i++) airflow.append(document.createElement('i'));
  document.querySelector('#stageWrap').append(airflow);

  const confirmedByVehicle = new Map();
  let previousView = 'home';
  let openVehicle = '';
  let pending = false;
  let rearDefogOn = false;
  const vehicleKey = () => JSON.stringify([accountBinding.username, accountBinding.vin]);
  const readDraft = () => ({
    enabled: enabled.checked,
    temperature: Number(temperature.value),
    fan: Number(fan.value),
    mode: mode.value,
    rearDefog: rearDefogOn,
  });

  function refreshPreview() {
    const draft = readDraft();
    const tempText = document.querySelector('#climateTemperatureText');
    const zoneSub = document.querySelector('#climateTempZoneSub');
    const fanText = document.querySelector('#climateFanText');
    if (tempText) tempText.textContent = draft.enabled ? `${draft.temperature}°C` : '--';
    if (zoneSub) {
      zoneSub.textContent = !draft.enabled
        ? '空调已关闭 · 发送将取消远程启动'
        : draft.temperature < 24
          ? '冷风制冷 · 低于 24°C 冷暖分界'
          : draft.temperature > 24
            ? '暖风制热 · 高于 24°C 冷暖分界'
            : '舒适恒温 · 24°C 冷暖分界';
    }
    if (fanText) {
      fanText.textContent = !draft.enabled ? '0 档' : draft.mode === 'auto' ? 'AUTO 自动' : draft.mode === 'defrost' ? '1 档（除雾）' : `${draft.fan} 档`;
    }
    const tint = value => (value < 24 ? '#38bdf8' : value > 24 ? '#fb923c' : '#93c5fd');
    const currentTint = draft.enabled ? tint(draft.temperature) : '#94a3b8';
    panel.style.setProperty('--climate-tint', currentTint);
    temperature.style.setProperty('--climate-tint', currentTint);

    // Real 3D dashboard vent airflow animation (Three.js ribbons + mist particles)
    airflow.hidden = true;
    cabinAirflow3D.setState({
      visible: !panel.hidden && state.ready && draft.enabled,
      temperature: draft.temperature,
      fan: draft.fan,
      mode: draft.mode,
    });

    const dis = !draft.enabled;
    mode.disabled = temperature.disabled = dis;
    if (tempDown) tempDown.disabled = dis || draft.temperature <= 16;
    if (tempUp) tempUp.disabled = dis || draft.temperature >= 30;
    fan.disabled = dis || draft.mode !== 'manual';
    const activeFanLevel = !draft.enabled ? 0 : draft.mode === 'auto' ? 0 : draft.mode === 'defrost' ? 1 : draft.fan;
    fanSegs.forEach(seg => {
      const lv = Number(seg.dataset.fan || 0);
      seg.classList.toggle('filled', lv <= activeFanLevel);
      seg.disabled = dis;
    });
    modeAutoBtn?.classList.toggle('active', draft.enabled && draft.mode === 'auto');
    modeCoolBtn?.classList.toggle('active', draft.enabled && draft.mode === 'manual' && draft.temperature <= 18 && draft.fan >= 5);
    modeHeatBtn?.classList.toggle('active', draft.enabled && draft.mode === 'manual' && draft.temperature >= 28 && draft.fan >= 5);
    modeDefrostBtn?.classList.toggle('active', draft.enabled && draft.mode === 'defrost');
    modeRearDefogBtn?.classList.toggle('active', draft.enabled && draft.rearDefog);
    [modeAutoBtn, modeCoolBtn, modeHeatBtn, modeDefrostBtn, modeRearDefogBtn].forEach(btn => {
      if (btn) btn.disabled = dis;
    });
    if (apply) apply.textContent = draft.enabled ? '发送到车' : '关闭空调（取消启动）';
  }

  function closePanel() {
    if (panel.hidden) return;
    panel.hidden = true;
    openVehicle = '';
    refreshPreview();
    if (state.inCabin && previousView !== 'cabin') flyCameraTo(previousView);
  }

  let demoMode = false;
  const openClimatePanel = (isDemo = false) => {
    demoMode = Boolean(isDemo);
    const key = vehicleKey();
    openVehicle = key;
    previousView = state.activeView || 'home';
    const current = confirmedByVehicle.get(key);
    const saved = current || { enabled: true, temperature: 24, fan: 3, mode: 'manual', rearDefog: false };
    enabled.checked = saved.enabled;
    temperature.value = saved.temperature;
    fan.value = saved.fan;
    mode.value = saved.mode;
    rearDefogOn = Boolean(saved.rearDefog);
    status.textContent = demoMode
      ? '3D 展厅演示 · 实时吹风模拟'
      : (current ? current.enabled ? `已确认 · ${current.temperature}°C · ${({ manual: '手动', auto: 'AUTO', defrost: '前除雾' })[current.mode]}` : '已确认 · 空调关闭' : '待发送到车');
    draftControls.disabled = pending;
    panel.hidden = false;
    if (state.ready && !state.inCabin) flyCameraTo('cabin');
    refreshPreview();
    document.querySelector('#closeClimateCockpit').focus();
  };
  document.querySelector('#demoClimateCockpitBtn')?.addEventListener('click', () => openClimatePanel(true));

  entry.addEventListener('click', () => {
    if (!climateSupported()) return;
    openClimatePanel(false);
  });
  if (false) entry.addEventListener('click', () => {
    if (!climateSupported()) return;
    const key = vehicleKey();
    openVehicle = key;
    previousView = state.activeView || 'home';
    const current = confirmedByVehicle.get(key);
    const saved = current || { enabled: true, temperature: 24, fan: 3, mode: 'manual', rearDefog: false };
    enabled.checked = saved.enabled;
    temperature.value = saved.temperature;
    fan.value = saved.fan;
    mode.value = saved.mode;
    rearDefogOn = Boolean(saved.rearDefog);
    status.textContent = current ? current.enabled ? `已确认 · ${current.temperature}°C · ${({ manual: '手动', auto: 'AUTO', defrost: '前除雾' })[current.mode]}` : '已确认 · 空调关闭' : '待发送到车';
    draftControls.disabled = pending;
    panel.hidden = false;
    if (state.ready && !state.inCabin) flyCameraTo('cabin');
    refreshPreview();
    document.querySelector('#closeClimateCockpit').focus();
  });
  document.querySelector('#closeClimateCockpit').addEventListener('click', closePanel);
  new MutationObserver(() => {
    if ((!demoMode && entry.hidden) || (openVehicle && openVehicle !== vehicleKey())) closePanel();
  }).observe(entry, { attributes: true, attributeFilter: ['hidden'] });
  panel.addEventListener('input', refreshPreview);
  tempDown?.addEventListener('click', () => {
    temperature.value = String(Math.max(16, Number(temperature.value) - 1));
    refreshPreview();
  });
  tempUp?.addEventListener('click', () => {
    temperature.value = String(Math.min(30, Number(temperature.value) + 1));
    refreshPreview();
  });
  fanSegs.forEach(seg => {
    seg.addEventListener('click', () => {
      mode.value = 'manual';
      fan.value = String(seg.dataset.fan || '3');
      refreshPreview();
    });
  });
  modeAutoBtn?.addEventListener('click', () => {
    mode.value = mode.value === 'auto' ? 'manual' : 'auto';
    refreshPreview();
  });
  modeCoolBtn?.addEventListener('click', () => {
    mode.value = 'manual';
    temperature.value = '18';
    fan.value = '6';
    refreshPreview();
  });
  modeHeatBtn?.addEventListener('click', () => {
    mode.value = 'manual';
    temperature.value = '28';
    fan.value = '6';
    refreshPreview();
  });
  modeDefrostBtn?.addEventListener('click', () => {
    mode.value = mode.value === 'defrost' ? 'manual' : 'defrost';
    if (mode.value === 'defrost') fan.value = '1';
    refreshPreview();
  });
  modeRearDefogBtn?.addEventListener('click', () => {
    rearDefogOn = !rearDefogOn;
    refreshPreview();
  });
  preview?.addEventListener('click', refreshPreview);
  apply.addEventListener('click', async () => {
    if (demoMode && !climateSupported()) {
      const d = readDraft();
      status.textContent = d.enabled ? `演示模拟 · ${d.temperature}°C · ${d.mode === 'auto' ? 'AUTO' : d.fan + '档'}` : '演示模拟 · 空调已关闭';
      showToast(d.enabled ? `演示模式：${d.temperature}°C 空调风效已生效` : '演示模式：空调已关闭');
      return;
    }
    if (pending || commandBusy || vehicleSwitching || passwordLoginBusy || !climateSupported()) return;
    const key = vehicleKey();
    const draft = readDraft();
    const label = draft.mode === 'defrost' ? '前挡除雾' : draft.mode === 'auto' ? 'AUTO 自动空调' : '空调设置';
    pending = true;
    draftControls.disabled = true;
    let ownsCommand = false;
    let started = false;
    try {
      const accepted = await showConfirmCommandModal({
        title: draft.enabled ? '发送到车 · ' + label : '关闭空调',
        desc: draft.enabled ? '将先远程启动车辆并下发空调设置，持续约 30 分钟后自动关闭，请确认车辆在 P 档。' : '关闭空调将发送取消远程启动指令。',
      });
      if (!accepted || key !== vehicleKey() || panel.hidden || !climateSupported()) return;
      await appLicense.verify(false);
      if (key !== vehicleKey() || commandBusy || vehicleSwitching || passwordLoginBusy || !climateSupported()) return;
      commandBusy = true;
      ownsCommand = true;
      nativeOnStarClient.configure(accountBinding);
      let hvac;
      if (draft.enabled) hvac = buildClimateSettings(draft);
      // 对齐官方安吉星 11.2.2：开空调必须先下发 start (microService) 再下发 setHvacSettings (legacy)；关空调直接下发 cancelStart
      status.textContent = draft.enabled ? '正在远程启动车辆…' : '正在取消远程启动…';
      const action = draft.enabled ? 'start' : 'cancelStart';
      const result = await nativeOnStarClient.sendCommand(action);
      if (key !== vehicleKey()) return;
      if (result.status !== 'succeeded') throw new Error(result.message || '车辆尚未确认远程启动状态');
      started = draft.enabled;
      if (result.telemetry) applyRemoteTelemetry(result.telemetry);
      if (draft.enabled) {
        status.textContent = '正在下发空调设置…';
        await nativeOnStarClient.setClimateSettings(hvac);
      }
      if (key !== vehicleKey()) return;
      confirmedByVehicle.set(key, draft);
      if (openVehicle === key) {
        status.textContent = draft.enabled ? `已确认 · ${draft.temperature}°C · ${label}` : '已确认 · 空调已关闭';
        refreshPreview();
      }
      showToast(draft.enabled ? label + '已下发成功' : '空调已关闭');
    } catch (err) {
      if (key === vehicleKey()) {
        const message = (started ? '车辆已启动，' + label + '未确认：' : '') + (err.message || label + '执行失败');
        if (openVehicle === key) status.textContent = message;
        showToast(message);
      }
    } finally {
      if (ownsCommand) commandBusy = false;
      pending = false;
      draftControls.disabled = false;
    }
  });
}


// Tab Navigation (Per-Tab Flagship Layout Matching ui_redesign_preview.md 1:1)
// ANDROID_INTERCONNECT_CARPLAY: 无线 CarPlay 桥接（BLE EIR -> L2CAP/iAP2 -> Wi-Fi P2P -> CarPlay RTSP/H.264/Audio -> MediaProjection/CarLife Hook）
if (mobileRelease.androidInterconnect) mountAndroidInterconnect(showToast);
const appleMapsButton = document.querySelector('#openAppleMapLink');
if (appleMapsButton) appleMapsButton.hidden = !mobileRelease.appleMaps;

// DIGITAL_KEY_INTEGRATION: 蓝牙数字钥匙（本地拦截 + 钥匙保存/恢复，钥匙只存本机）
mountDigitalKey({
  showToast,
  addActionLog,
  getDrivingState: () => ({
    speedKmh: state.driveMode === 'gps_sim' ? 0 : (Number(state.currentSpeedKmh) || 0),
    telemetryDriving: Boolean(state.telemetryDriving),
    isSimulated: state.driveMode === 'gps_sim',
    engineRunning: realVehicleStatus.engineOn === true,
  }),
});
// Sync live BLE 0302 VIP vehicle status into real vehicle memory & dynamic widgets
window.addEventListener('buick:ble-vehicle-status', event => {
  const st = event?.detail;
  if (!st || typeof st !== 'object' || !isBound()) return;
  const patch = {};
  if (typeof st.locked === 'boolean') patch.locked = st.locked;
  if (typeof st.windowsOpen === 'boolean') patch.windowsOpen = st.windowsOpen;
  if (typeof st.trunkOpen === 'boolean') patch.trunkOpen = st.trunkOpen;
  if (typeof st.remoteStartActive === 'boolean') patch.engineOn = st.remoteStartActive || st.powerOn === true;
  if (Object.keys(patch).length) applyRemoteTelemetry(patch, true);
});
// Any confirmed BLE operation (manual, scene or proximity auto lock/unlock) becomes real vehicle memory.
window.addEventListener('buick:rke-confirmed', event => {
  const detail = event?.detail;
  if (!detail?.action) return;
  switch (detail.action) {
    case 'lock': rememberRealVehicleOperation('lock'); break;
    case 'unlock': rememberRealVehicleOperation('unlock'); break;
    case 'winOpen': rememberRealVehicleOperation('openWindows'); break;
    case 'winClose': rememberRealVehicleOperation('closeWindows'); break;
    case 'start': rememberRealVehicleOperation('start'); break;
    case 'stop': rememberRealVehicleOperation('cancelStart'); break;
    case 'trunk': {
      const result = Array.isArray(detail.result) ? detail.result : [];
      if (result[14] === 0x07) rememberRealVehicleOperation('openTrunk');
      else if (result[14] === 0x01) rememberRealVehicleOperation('closeTrunk');
      break;
    }
  }
});
// BLE_SCENES_STUDIO: 蓝牙创想室（iOS / Android 通用蓝牙动作编排 + 实时 RSSI 信号滑动条触发）
mountBleScenes({ showToast, addActionLog });

function extractCityFromAddress(addr) {
  const s = String(addr || '').trim();
  if (!s) return '';
  const mCity = s.match(/(?:北京|上海|天津|重庆)|([\u4e00-\u9fa5]{2,6}市)/);
  if (mCity) return mCity[0];
  return '';
}

function getLeaderboardContext() {
  const view = typeof fuelViewState === 'function' ? fuelViewState() : null;
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const period30 = view && typeof summarizeFuelPeriod === 'function'
    ? summarizeFuelPeriod(view.fuelDays || [], [...(view.trips?.values() || [])], cutoff)
    : null;
  const rows30 = period30?.rows || [];
  let sumLiters = 0;
  let sumDistForLiters = 0;
  let sumEcon = 0;
  let cntEcon = 0;
  for (const r of rows30) {
    if (r.liters > 0 && (r.distance ?? r.mileage) > 0) {
      sumLiters += r.liters;
      sumDistForLiters += (r.distance ?? r.mileage);
    }
    if (r.economy > 1 && r.economy < 40) {
      sumEcon += r.economy;
      cntEcon++;
    }
  }
  const periodEconomy = sumLiters > 0 && sumDistForLiters >= 5
    ? (sumLiters / sumDistForLiters) * 100
    : (cntEcon > 0 ? sumEcon / cntEcon : null);
  const fuelL100 = periodEconomy ?? fuelVehicleAverage ?? null;
  const monthMileageKm = period30?.distance ?? null;
  const monthFuelCost = period30?.cost ?? (sumLiters > 0 && Number.isFinite(fuelUnitPrice) ? sumLiters * fuelUnitPrice : null);

  // 仅从安吉星实车云端行程与行车日报提取单程极速（过滤明显 GPS 漂移尖峰，绝不采信模拟器车速）
  const isPlausibleSpeed = (s, avg, distKm) => {
    if (!Number.isFinite(s) || s < 10 || s > 220) return false;
    if (Number.isFinite(distKm) && distKm > 0 && distKm < 1.0 && s > 130) return false;
    if (Number.isFinite(avg) && avg > 0 && avg < 25 && s > 180) return false;
    return true;
  };
  const fmtLocalDate = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const normDate = (raw) => {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 1e11) return fmtLocalDate(raw);
    const s = String(raw || '').trim();
    if (/^\d{13}$/.test(s)) return fmtLocalDate(Number(s));
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    if (/^\d{8}/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    return '';
  };
  const todayStr = fmtLocalDate(Date.now());
  const weekCutoff = fmtLocalDate(Date.now() - 6 * 86400000);
  const monthCutoff = fmtLocalDate(Date.now() - 29 * 86400000);
  const allTripsList = [...(view?.trips?.values() || [])];
  const calcPeriodStats = (cutStr, exactDay = false) => {
    const p = view && typeof summarizeFuelPeriod === 'function'
      ? summarizeFuelPeriod(view.fuelDays || [], allTripsList, cutStr)
      : null;
    const rows = (p?.rows || []).filter(r => {
      const rd = normDate(r?.date || r?.day);
      if (!cutStr) return true;
      return exactDay ? rd === cutStr : (!rd || rd >= cutStr);
    });
    let liters = 0, distL = 0, econSum = 0, econCnt = 0;
    for (const r of rows) {
      const dVal = Number(r.distance ?? r.mileage ?? 0);
      if (r.liters > 0 && dVal > 0) { liters += Number(r.liters); distL += dVal; }
      if (r.economy > 1 && r.economy < 40) { econSum += Number(r.economy); econCnt++; }
    }
    let tripDist = 0, tripFuel = 0, tripEconSum = 0, tripEconCnt = 0, maxSpd = null;
    const groups = (cloudReportState.tripsData && cloudReportState.tripsData.trips) || [];
    for (const g of groups) {
      const gDate = normDate(g?.date || g?.day);
      for (const item of (g && g.list) || []) {
        const iDate = normDate(item?._date || item?.firstRecordTimstm || item?.startTime || item?.date || gDate);
        if (cutStr && iDate) {
          if (exactDay ? iDate !== cutStr : iDate < cutStr) continue;
        } else if (exactDay) {
          continue;
        }
        const dKm = Number(item?.tripMileage ?? item?.distance ?? item?.mileage ?? 0);
        const fL = Number(item?.fuelConsumption ?? item?.oilConsumption ?? item?.tripOil ?? item?.fuel ?? 0);
        const avgEcon = Number(item?.averageFuelConsumption ?? item?.avgOilConsumption ?? item?.avgFuel ?? item?.fuelEconomy ?? 0);
        if (Number.isFinite(dKm) && dKm > 0) tripDist += dKm;
        if (Number.isFinite(fL) && fL > 0) tripFuel += fL;
        if (Number.isFinite(avgEcon) && avgEcon > 1 && avgEcon < 40) { tripEconSum += avgEcon; tripEconCnt++; }
        const s = Number(item?.speedMaximum);
        const avg = Number(item?.speedAverage);
        if (isPlausibleSpeed(s, avg, dKm) && (maxSpd == null || s > maxSpd)) maxSpd = s;
      }
    }
    const fuelL100P = liters > 0 && distL > 0
      ? (liters / distL) * 100
      : (tripFuel > 0 && tripDist > 0
          ? (tripFuel / tripDist) * 100
          : (tripEconCnt > 0 ? tripEconSum / tripEconCnt : (econCnt > 0 ? econSum / econCnt : (tripDist > 0 ? (fuelL100 ?? fuelVehicleAverage ?? null) : null))));
    const distP = (p?.distance && !exactDay) ? p.distance : (tripDist > 0 ? tripDist : (distL > 0 ? distL : null));
    const useLiters = tripFuel > 0 ? tripFuel : (liters > 0 ? liters : (tripDist > 0 && fuelL100P > 0 ? (tripDist * fuelL100P) / 100 : 0));
    const costP = (p?.cost && !exactDay) ? p.cost : (useLiters > 0 && Number.isFinite(fuelUnitPrice) ? useLiters * fuelUnitPrice : null);
    return {
      fuelL100: fuelL100P != null ? Math.round(fuelL100P * 100) / 100 : null,
      monthFuelCost: costP != null ? Math.round(costP) : null,
      monthMileageKm: distP != null ? Math.round(distP) : null,
      maxSpeedKmh: maxSpd != null ? Math.round(maxSpd) : null,
    };
  };
  const periods = {
    day: calcPeriodStats(todayStr, true),
    week: calcPeriodStats(weekCutoff, false),
    month: calcPeriodStats(monthCutoff, false),
    all: calcPeriodStats('', false),
  };
  let maxSpeedKmh = periods.all.maxSpeedKmh;
  const behMax = Number(cloudReportState.behavior?.daily?.DailyBehaviorStatistic?.speed_max);
  if (isPlausibleSpeed(behMax, NaN, NaN) && (maxSpeedKmh == null || behMax > maxSpeedKmh)) {
    maxSpeedKmh = Math.round(behMax);
    if (periods.all.maxSpeedKmh == null || maxSpeedKmh > periods.all.maxSpeedKmh) periods.all.maxSpeedKmh = maxSpeedKmh;
  }

  const cityNames = extractUniqueCityNames(
    (cloudReportState.cities && cloudReportState.cities.length) ? cloudReportState.cities : (latestNativeProfile?.cities || []),
  );
  const currentCity = extractCityFromAddress(lastAddressLookup?.address) || cityNames[0] || '';

  const behScoreRaw = cloudReportState.behavior?.daily?.behaviorScore?.score ?? cloudReportState.behavior?.report?.reportScores;
  const drivingScore = behScoreRaw != null && Number.isFinite(Number(behScoreRaw)) ? Number(behScoreRaw) : null;

  const profilePlate = (latestNativeProfile?.extra?.licensePlate || document.querySelector('#profilePlateVal')?.textContent || '').trim();
  const customPlate = (document.querySelector('#mePlateText')?.textContent || '').trim();
  const rawPlate = (profilePlate && profilePlate !== '--') ? profilePlate : (customPlate && customPlate !== '君越白金款' ? customPlate : '');

  return {
    vin: accountBinding.vin || '',
    modelName: accountBinding.modelName || (document.querySelector('#meVehicleModel')?.textContent || '').trim(),
    plate: rawPlate,
    heroEnergy,
    odometerKm: state.lastOdometer,
    monthMileageKm,
    fuelL100,
    monthFuelCost,
    maxSpeedKmh,
    citiesCount: cityNames.length || null,
    city: currentCity,
    drivingScore,
    periods,
    licenseCode: appLicense.getStoredCode(),
    deviceId: appLicense.deviceId,
  };
}


// ---------- Owner Avatar Upload (Me tab -> Leaderboard sync) ----------
{
  const avatarBtn = document.querySelector('#meAvatarBtn');
  const avatarImg = document.querySelector('#meAvatarImg');
  const avatarInput = document.querySelector('#meAvatarInput');
  const syncMeAvatar = () => {
    if (!avatarImg) return;
    const saved = getOwnerAvatar();
    avatarImg.src = saved || 'buick-official-logo.png';
    avatarImg.style.objectFit = saved ? 'cover' : 'contain';
    avatarImg.style.padding = saved ? '0' : '6px';
  };
  syncMeAvatar();
  avatarBtn?.addEventListener('click', () => avatarInput?.click());
  avatarInput?.addEventListener('change', () => {
    const file = avatarInput.files && avatarInput.files[0];
    avatarInput.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const size = 96;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const side = Math.min(img.width, img.height);
        const sx = (img.width - side) / 2;
        const sy = (img.height - side) / 2;
        ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
        if (saveOwnerAvatar(dataUrl)) {
          syncMeAvatar();
          showToast('头像已更新，排行榜将同步展示');
          leaderboardCtrl?.maybeReport?.(true);
        } else {
          showToast('头像保存失败，请换一张图片重试');
        }
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

let leaderboardCtrl = null;
leaderboardCtrl = mountLeaderboard({
  serverUrl: appLicense.serverUrl,
  getContext: getLeaderboardContext,
  openLeaderboard: () => switchTab('leaderboard'),
  showToast,
  addActionLog,
});

// 「我的」页顶部车主身份卡实时同步（兼容 iOS / Android）
(() => {
  const heroModel = document.querySelector('#meHeroModel');
  const heroPlate = document.querySelector('#meHeroPlate');
  const heroSub = document.querySelector('#meHeroSub');
  const heroLicense = document.querySelector('#meHeroLicense');
  if (!heroModel || !heroPlate || !heroSub || !heroLicense) return;

  const syncMeHero = () => {
    const modelTxt = (document.querySelector('#meVehicleModel')?.textContent || '').trim();
    heroModel.textContent = (modelTxt && modelTxt !== '未绑定' && modelTxt !== '--') ? modelTxt : '全新一代君越';

    const realPlate = (document.querySelector('#profilePlateVal')?.textContent || '').trim();
    const customPlate = (document.querySelector('#mePlateText')?.textContent || '').trim();
    const plate = customPlate && customPlate !== '君越白金款' ? customPlate
      : realPlate && realPlate !== '--' ? realPlate : '君越白金款';
    heroPlate.textContent = plate;

    const connTxt = (document.querySelector('#connModeBadge')?.textContent || '').trim();
    const remainEl = document.querySelector('#onstarRemainDaysBadge');
    const remainTxt = (remainEl && !remainEl.hidden ? remainEl.textContent || '' : '').trim();
    if (connTxt && !/未绑定/.test(connTxt)) {
      heroSub.textContent = remainTxt && remainTxt !== '--'
        ? `安吉星${connTxt} · ${remainTxt}`
        : `安吉星${connTxt} · 实时车况已同步`;
    } else {
      heroSub.textContent = '安吉星待绑定 · 登录后同步车况与服务';
    }

    const licTxt = (document.querySelector('#licenseExpiryText')?.textContent || '').trim();
    const licStatus = (document.querySelector('#licenseStatusBadge')?.textContent || '').trim();
    const licOk = Boolean((licTxt && !/未激活|过期|失效/.test(licTxt)) || /已激活|有效/.test(licStatus));
    heroLicense.textContent = licOk ? '已授权' : '未激活';
    heroLicense.classList.toggle('ok', licOk);

    // 同步首页顶栏蓝牙数字钥匙实时状态微胶囊（未配置/已关闭/iOS 自动隐藏）
    const homeDkPill = document.querySelector('#homeDkPill');
    const homeDkPillText = document.querySelector('#homeDkPillText');
    const dkBadgeTxt = (document.querySelector('#dkBadge')?.textContent || '').trim();
    const isIosPlatform = ['ios', 'macos'].includes(String(window.Capacitor?.getPlatform?.() || '').toLowerCase());
    if (homeDkPill && homeDkPillText) {
      const showPill = !isIosPlatform && Boolean(dkBadgeTxt) && !/未配置|已关闭/.test(dkBadgeTxt);
      homeDkPill.hidden = !showPill;
      if (showPill) {
        homeDkPillText.textContent = dkBadgeTxt === '已连接' ? '蓝牙钥匙已连' : `钥匙${dkBadgeTxt}`;
        homeDkPill.classList.toggle('is-connected', dkBadgeTxt === '已连接');
        homeDkPill.classList.toggle('is-warn', /蓝牙未开|匹配中/.test(dkBadgeTxt));
      }
    }
  };

  syncMeHero();
  const obs = new MutationObserver(syncMeHero);
  ['#meVehicleModel', '#mePlateText', '#profilePlateVal', '#connModeBadge', '#onstarRemainDaysBadge', '#licenseExpiryText', '#licenseStatusBadge', '#dkBadge'].forEach((sel) => {
    const node = document.querySelector(sel);
    if (node) obs.observe(node, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
  });
})();

function syncNativeHeaderInset() {
  const plugin = window.Capacitor?.getPlatform?.() === 'ios' && window.Capacitor?.Plugins?.MapNavigation;
  plugin?.getSafeTop?.().then(({ top }) => {
    if (Number.isFinite(top) && top >= 0) {
      document.documentElement.style.setProperty('--native-safe-top', top + 'px');
    }
  }).catch(() => {});
}

syncNativeHeaderInset();
window.visualViewport?.addEventListener('resize', syncNativeHeaderInset);
window.addEventListener('pageshow', syncNativeHeaderInset);

const appShell = document.querySelector('.app-shell');
const locationBackBtn = document.querySelector('#locationBackBtn');
const tabNames = new Set([...document.querySelectorAll('[data-panel]')].map(panel => panel.dataset.panel));
const readTabHistory = entry => {
  const page = entry?.buickPage;
  return tabNames.has(page?.tab) && Number.isInteger(page.index) && page.index >= 0 ? page : null;
};
let tabHistory = readTabHistory(history.state) || { tab: 'home', index: 0 };
history.replaceState({ ...history.state, buickPage: tabHistory }, '');
const backStageFrames = new Map();
const reduceBackMotion = matchMedia('(prefers-reduced-motion: reduce)');
let backSlide = null;
let preparedBackPage = null;

function paintTab(shell, tabName, from) {
  shell.dataset.page = tabName;
  const locationParent = from === 'health' ? 'health' : 'home';
  const navTab = tabName === 'leaderboard'
    ? (from === 'me' ? 'me' : 'health')
    : (['location', 'trip', 'fuel-report', 'behavior-report'].includes(tabName) ? locationParent : tabName);
  if (tabName === 'location') {
    shell.querySelector('#locationBackBtn').textContent = locationParent === 'health' ? '‹ 车况' : '‹ 爱车';
  }
  if (tabName === 'leaderboard') {
    const lbBack = shell.querySelector('#leaderboardBackBtn');
    if (lbBack) lbBack.textContent = from === 'me' ? '‹ 我的' : '‹ 车况';
  }
  shell.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === navTab));
  shell.querySelectorAll('[data-panel]').forEach(p => { p.hidden = p.dataset.panel !== tabName; });
}

function saveBackStageFrame(tabName) {
  if (reduceBackMotion.matches || !appShell.contains(stage) || !stage.clientWidth || !stage.clientHeight) return;
  const frame = document.createElement('canvas');
  frame.width = Math.min(renderer.domElement.width, 640);
  frame.height = Math.max(1, Math.round(frame.width * renderer.domElement.height / renderer.domElement.width));
  // Read the frame before the WebGL drawing buffer is cleared.
  renderer.render(scene, camera);
  frame.getContext('2d')?.drawImage(renderer.domElement, 0, 0, frame.width, frame.height);
  backStageFrames.set(tabName, frame);
}

function switchTab(tabName, recordHistory = true) {
  const previousTab = document.documentElement.dataset.activeTab;
  if (previousTab !== tabName) finishVehicleArrival();
  if (previousTab !== tabName && !mapSheet.hidden) toggleMapSheet(false, true);
  if (tabName === 'trip' && !mapView.trip) {
    setTripDetails(null);
  }
  if (recordHistory && previousTab !== tabName) {
    clearBackSlide();
    saveBackStageFrame(previousTab);
    if (previousTab === 'location' && (tabName === 'trip' || tabName === 'fuel-report' || tabName === 'behavior-report')) {
      tabHistory.scrollTop = appShell.querySelector('.app-page').scrollTop;
      history.replaceState({ ...history.state, buickPage: tabHistory }, '');
    }
    tabHistory = { tab: tabName, index: tabHistory.index + 1, from: previousTab, fromParent: tabHistory.from };
    history.pushState({ buickPage: tabHistory }, '');
  }
  document.documentElement.setAttribute('data-active-tab', tabName);
  const fromHealth = tabName === 'fuel-report' && tabHistory.from === 'health';
  document.querySelector('#fuelReportBack').textContent = fromHealth ? '‹ 车况' : '‹ 行车报告';
  paintTab(appShell, tabName, fromHealth ? 'health' : tabName === 'trip' || tabName === 'fuel-report' || tabName === 'behavior-report' ? tabHistory.fromParent : tabHistory.from);
  setTripMapActive(tabName === 'trip');
  if (previousTab !== tabName) {
    preparedBackPage = null;
    const entry = tabHistory;
    if (entry.index > 0 && !reduceBackMotion.matches) {
      const prepare = () => {
        if (tabHistory === entry && !backSlide && preparedBackPage == null) preparedBackPage = makeBackPreview();
      };
      if (window.requestIdleCallback) window.requestIdleCallback(prepare, { timeout: 180 });
      else setTimeout(prepare, 55);
    }
    const returnToReport = tabName === 'location' && (previousTab === 'trip' || previousTab === 'fuel-report' || previousTab === 'behavior-report');
    appShell.querySelector('.app-page').scrollTop = returnToReport ? (tabHistory.scrollTop || 0) : 0;
    syncNativeHeaderInset();
  }
  if (tabName === 'health') {
    state.showTpms = true;
    flyCameraTo('top', 720);
  } else {
    if (state.showTpms) state.showTpms = false;
    if (state.activeView === 'top') flyCameraTo('home', 640);
    syncUIState();
  }
  requestAnimationFrame(() => {
    if (document.documentElement.dataset.activeTab !== tabName) return;
    resize();
    if (tabName === 'trip') {
      renderAmapView();
      resumeMapTrack();
    }
    if (tabName === 'fuel-report') {
      renderFuelReport();
      if (isBound() && !cloudReportState.loaded && !cloudReportState.loading) loadCloudDrivingReports(true);
      refreshQuote();
      queryFuelTripPages();
    }
    if (tabName === 'location') {
      renderAmapView();
      if (isBound() && !cloudReportState.loaded && !cloudReportState.loading) {
        loadCloudDrivingReports(true);
      }
    }
    if (tabName === 'leaderboard') {
      leaderboardCtrl?.onOpen();
    }
  });
}

function clearBackSlide() {
  if (!backSlide) return;
  const slide = backSlide;
  backSlide = null;
  clearTimeout(slide.historyTimer);
  cancelAnimationFrame(slide.dragFrame);
  slide.coverAnimation?.cancel();
  slide.previewAnimation?.cancel();
  slide.shadeAnimation?.cancel();
  slide.preview.remove();
  appShell.style.removeProperty('transform');
  appShell.classList.remove('is-swiping-back');
}

function makeBackPreview() {
  const previousTab = tabNames.has(tabHistory.from) ? tabHistory.from : 'home';
  const preview = appShell.cloneNode(true);
  paintTab(preview, previousTab, tabHistory.fromParent);
  const previewMapHost = preview.querySelector('#locationMapHost');
  if (previousTab === 'location' && !previewMapHost.firstElementChild && locationMapPreview) {
    previewMapHost.append(locationMapPreview.cloneNode(true));
  }
  preview.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
  preview.querySelectorAll('[hidden], canvas').forEach(el => el.remove());
  const frame = backStageFrames.get(previousTab);
  if (frame && preview.querySelector('.vehicle-stage')) {
    const canvas = frame.cloneNode();
    canvas.getContext('2d')?.drawImage(frame, 0, 0);
    preview.querySelector('.vehicle-stage').append(canvas);
  }
  preview.classList.add('back-page-preview');
  preview.setAttribute('aria-hidden', 'true');
  preview.inert = true;
  const shade = document.createElement('div');
  shade.className = 'back-page-shade';
  preview.append(shade);
  return { preview, shade };
}

function startBackSlide(direction) {
  const { preview, shade } = preparedBackPage || makeBackPreview();
  appShell.after(preview);
  appShell.classList.add('is-swiping-back');
  backSlide = { preview, shade, direction, width: appShell.clientWidth, offset: 0, dragFrame: 0 };
  positionBackSlide(0);
}

function backSlideTransforms(slide, offset) {
  const reveal = Math.abs(offset) / slide.width;
  return {
    cover: { transform: 'translate3d(' + offset + 'px, 0, 0)' },
    preview: {
      transform: 'translate3d(' + (-slide.direction * 34 * (1 - reveal)) + 'px, 0, 0)',
    },
    shade: { opacity: 0.19 * (1 - reveal) },
  };
}

function positionBackSlide(travel) {
  const slide = backSlide;
  slide.offset = Math.min(slide.width, Math.max(0, travel)) * slide.direction;
  if (slide.dragFrame) return;
  slide.dragFrame = requestAnimationFrame(() => {
    slide.dragFrame = 0;
    const transform = backSlideTransforms(slide, slide.offset);
    appShell.style.transform = transform.cover.transform;
    slide.preview.style.transform = transform.preview.transform;
    slide.shade.style.opacity = transform.shade.opacity;
  });
}

function settleBackSlide(complete) {
  const slide = backSlide;
  if (!slide || slide.coverAnimation) return;
  cancelAnimationFrame(slide.dragFrame);
  const from = backSlideTransforms(slide, slide.offset);
  const to = backSlideTransforms(slide, complete ? slide.width * slide.direction : 0);
  const timing = {
    duration: complete ? Math.round(235 + 100 * (1 - Math.abs(slide.offset) / slide.width)) : 235,
    easing: 'cubic-bezier(0.22, 0.72, 0.25, 1)',
    fill: 'forwards',
  };
  slide.coverAnimation = appShell.animate([from.cover, to.cover], timing);
  slide.previewAnimation = slide.preview.animate([from.preview, to.preview], timing);
  slide.shadeAnimation = slide.shade.animate([from.shade, to.shade], timing);
  slide.coverAnimation.onfinish = () => {
    if (backSlide !== slide) return;
    if (!complete) {
      clearBackSlide();
      return;
    }
    slide.historyTimer = setTimeout(clearBackSlide, 700);
    history.back();
  };
}

function returnToPreviousTab(direction = 1) {
  if (tabHistory.index === 0) return false;
  if (reduceBackMotion.matches || !appShell.animate || !appShell.clientWidth) {
    clearBackSlide();
    history.back();
  } else {
    if (!backSlide) startBackSlide(direction);
    settleBackSlide(true);
  }
  return true;
}

// Android's system gesture can be reserved by the OS before the WebView receives touches.
let androidBackPending = false;
window.addEventListener('popstate', event => {
  androidBackPending = false;
  clearBackSlide();
  const page = readTabHistory(event.state);
  if (!page) return;
  tabHistory = page;
  switchTab(page.tab, false);
});
if (tabHistory.tab !== document.documentElement.dataset.activeTab) switchTab(tabHistory.tab, false);

locationBackBtn.addEventListener('click', () => {
  if (!returnToPreviousTab()) switchTab('home');
});
document.querySelector('#tripBackBtn').addEventListener('click', () => {
  if (!returnToPreviousTab()) switchTab('location');
});
document.querySelector('#behaviorBack').addEventListener('click', () => { if (!returnToPreviousTab()) switchTab('location'); });
document.querySelector('#fuelReportBack').addEventListener('click', () => {
  if (!returnToPreviousTab()) switchTab('location');
});
document.querySelector('#leaderboardBackBtn')?.addEventListener('click', () => {
  if (!returnToPreviousTab()) switchTab('health');
});

window.addEventListener('buick:android-back', event => {
  const visible = el => el && !el.hidden && el.getClientRects().length > 0;
  const modal = [...document.querySelectorAll('.wizard-backdrop:not([hidden])')].filter(visible).pop();
  if (modal) {
    event.preventDefault();
    const cancel = ['closeLicenseGateBtn', 'confirmCmdCancelBtn', 'cancelHomeNameBtn', 'cancelBoundVehicleBtn',
      'garageColorClose', 'garageBackToModels', 'closeGarageBtn', 'closePlateBtn', 'backFromEditBtn',
      'backShareListBtn', 'closeShareKeyBtn', 'closeCaptchaBtn', 'otaModalLaterBtn']
      .map(id => modal.querySelector('#' + id)).find(visible);
    cancel?.click();
    return;
  }
  if (!mapSheet.hidden) {
    event.preventDefault();
    toggleMapSheet(false);
    return;
  }
  const active = document.documentElement.dataset.activeTab;
  const fold = [...appShell.querySelectorAll('details[open]')].filter(visible).pop();
  if (fold) {
    event.preventDefault();
    fold.open = false;
    return;
  }
  if (androidBackPending || backSlide) { event.preventDefault(); return; }
  if (tabHistory.index > 0) {
    event.preventDefault();
    androidBackPending = true;
    history.back();
    setTimeout(() => { androidBackPending = false; }, 800);
    return;
  }
  if (active !== 'home') {
    event.preventDefault();
    tabHistory = { tab: 'home', index: 0 };
    history.replaceState({ ...history.state, buickPage: tabHistory }, '');
    switchTab('home', false);
    return;
  }
  if (event.detail) event.detail.root = true;
});

let edgeSwipe = null;
appShell.addEventListener('touchstart', event => {
  edgeSwipe = null;
  if (backSlide) {
    settleBackSlide(false);
    return;
  }
  if (event.touches.length !== 1 || tabHistory.index === 0) return;
  if (event.target.closest('#stage, #realMapBox, .view-pills, .demo-pill-row, input, textarea, select, [contenteditable]')) return;
  const touch = event.touches[0];
  const bounds = appShell.getBoundingClientRect();
  const direction = bounds.right - touch.clientX <= 32 ? -1 : touch.clientX - bounds.left <= 32 ? 1 : 0;
  if (direction) edgeSwipe = { x: touch.clientX, y: touch.clientY, direction };
}, { passive: true });

appShell.addEventListener('touchmove', event => {
  if (!edgeSwipe) return;
  const touch = event.touches[0];
  const drift = Math.abs(touch.clientY - edgeSwipe.y);
  if (event.touches.length !== 1 || drift > 45) {
    edgeSwipe = null;
    settleBackSlide(false);
    return;
  }
  const travel = (touch.clientX - edgeSwipe.x) * edgeSwipe.direction;
  if (!backSlide && travel >= 12 && travel >= drift * 1.8 &&
      !reduceBackMotion.matches && appShell.animate && appShell.clientWidth) {
    startBackSlide(edgeSwipe.direction);
  }
  if (backSlide) {
    if (event.cancelable) event.preventDefault();
    positionBackSlide(travel);
  }
}, { passive: false });

appShell.addEventListener('touchcancel', () => {
  edgeSwipe = null;
  settleBackSlide(false);
}, { passive: true });
appShell.addEventListener('touchend', event => {
  const start = edgeSwipe;
  edgeSwipe = null;
  if (!start || event.touches.length) return;
  const touch = event.changedTouches[0];
  const travel = (touch.clientX - start.x) * start.direction;
  const drift = Math.abs(touch.clientY - start.y);
  const commitDistance = Math.max(90, appShell.clientWidth * 0.27);
  if (travel >= commitDistance && drift <= 45 && travel >= drift * 1.8 && returnToPreviousTab(start.direction)) {
    event.preventDefault();
  } else if (backSlide) {
    event.preventDefault();
    settleBackSlide(false);
  }
}, { passive: false });

document.querySelectorAll('.nav-btn').forEach(b => {
  b.addEventListener('click', () => switchTab(b.dataset.tab));
});
document.querySelectorAll('[data-jump]').forEach(el => {
  el.addEventListener('click', () => {
    if (el.hasAttribute('data-open-recent-trips')) {
      cloudReportState.tab = 'trips';
      renderCloudReportTabs();
    }
    switchTab(el.dataset.jump);
    if (el.hasAttribute('data-open-recent-trips')) document.querySelector('#recentTripsCard').scrollIntoView({ block: 'start' });
  });
});


let widgetArtworkFrame = 0;
function queueWidgetArtwork() {
  const plugin = nativeVehicleWidget();
  if (!plugin?.setArtwork) return;
  cancelAnimationFrame(widgetArtworkFrame);
  widgetArtworkFrame = requestAnimationFrame(() => {
    try {
      const png = renderWidgetVehicle(renderer, root, scene.environment, plateHitMeshes, plateMaterials);
      if (png) plugin.setArtwork({ png, plateFree: true }).catch(() => {});
    } catch {
      // The car view remains usable if the GPU cannot render the widget artwork.
    }
  });
}

const widgetPlugin = nativeVehicleWidget();
// Read once by the native host as it leaves the foreground. Never persist in widget storage.
window.buickDesktopSession = () => {
  const c = rawNativeOnStarClient;
  if (!isBound() || !useNativeChinaDirect() || commandBusy || vehicleSwitching || passwordLoginBusy ||
      !c.accessToken || !c.pin || c.username !== accountBinding.username || c.vin !== accountBinding.vin ||
      !/^[A-Z0-9]{17}$/.test(c.vin)) return null;
  const ttl = Math.min(appLicense.desktopLease(c.vin), c.expiresAt * 1000 - 15000) - Date.now();
  if (!(ttl > 0)) return null;
  return { vin: c.vin, pin: c.pin, ttl, headers: c.desktopHeaders(), commands: {
    unlock: 'unlockDoor',
    lock: 'lockDoor',
    windows: 'openWindows',
    openWindows: 'openWindows',
    closeWindows: 'closeWindows',
    trunk: 'openTrunk',
    openTrunk: 'openTrunk',
    closeTrunk: 'closeTrunk',
    start: 'start',
    stop: 'cancelStart',
    find: 'alert',
  }};
};
let widgetStatusRequest = 0;
async function refreshWidgetStatus() {
  const card = document.querySelector('#widgetPairCard');
  if (!card || !widgetPlugin?.widgetMode) return false;
  const request = ++widgetStatusRequest;
  try {
    const { pairing, paired, installed } = await widgetPlugin.widgetMode();
    if (request !== widgetStatusRequest) return false;
    const android = typeof installed === 'boolean';
    const button = card.querySelector('#widgetPairBtn');
    const status = card.querySelector('#widgetPairStatus');
    button.disabled = android ? false : (!!paired || !pairing);
    status.classList.toggle('badge-ok', android ? installed : !!paired);
    status.textContent = android ? (installed ? '已添加 · 点击再添' : '点击添加到桌面') : paired ? '已配对' : '未配对';
    card.hidden = false;
    return !button.disabled;
  } catch { return false; }
}
function renderBattery12vUi() {
  const info = window.__buickBattery12v || {};
  const sub = document.querySelector('#battery12vSub');
  const ico = document.querySelector('#battery12vIco');
  const voltEl = document.querySelector('#battery12vVoltVal');
  const pctEl = document.querySelector('#battery12vPctVal');
  const tipEl = document.querySelector('#battery12vHealthTip');
  const v = info.voltage;
  const pct = info.pct;
  let stateText = '状态正常';
  let level = 'ok';
  if (v != null) {
    if (v < 11.8) { stateText = '电压过低 · 建议尽快补电'; level = 'low'; }
    else if (v < 12.2) { stateText = '电压偏低 · 注意减少静置耗电'; level = 'warn'; }
    else if (v > 13.4) { stateText = '发电机充电中 · 供电正常'; level = 'ok'; }
    else { stateText = '电压健康 · 启动供电良好'; level = 'ok'; }
  } else if (pct != null) {
    if (pct < 20) { stateText = '电瓶电量偏低 · 建议启动补电'; level = 'low'; }
    else if (pct < 50) { stateText = '电瓶电量中等'; level = 'warn'; }
    else { stateText = '电瓶状态良好'; level = 'ok'; }
  } else if (info.status) {
    stateText = info.status;
  }
  if (sub) {
    if (v != null && pct != null) sub.textContent = v.toFixed(1) + 'V · ' + pct + '%';
    else if (v != null) sub.textContent = v.toFixed(1) + 'V · ' + (level === 'ok' ? '良好' : level === 'warn' ? '偏低' : '亏电');
    else if (pct != null) sub.textContent = pct + '% · ' + (level === 'ok' ? '良好' : level === 'warn' ? '中等' : '偏低');
    else if (info.status) sub.textContent = info.status;
    else sub.textContent = '点击查看电瓶状态';
  }
  if (ico) {
    ico.classList.toggle('is-warn', level === 'warn');
    ico.classList.toggle('is-low', level === 'low');
  }
  if (voltEl) voltEl.textContent = v != null ? (v.toFixed(2) + ' V') : '-- V';
  if (pctEl) pctEl.textContent = pct != null ? (pct + '%') : (info.status || '--');
  if (tipEl) {
    tipEl.textContent = (v != null || pct != null || info.status)
      ? stateText + '。正常熄火静置电压约 12.2V–12.8V，发动后约 13.5V–14.8V。'
      : '当前安吉星车况包未返回 12V 蓄电池电压/电量字段，可点击右上角刷新同步最新车况后再查看。';
  }
}
document.querySelector('#openBattery12vCard')?.addEventListener('click', () => {
  renderBattery12vUi();
  const modal = document.querySelector('#battery12vModal');
  if (modal) modal.hidden = false;
});
document.querySelector('#closeBattery12vModal')?.addEventListener('click', () => {
  const modal = document.querySelector('#battery12vModal');
  if (modal) modal.hidden = true;
});
document.querySelector('#battery12vModal')?.addEventListener('click', e => {
  if (e.target === e.currentTarget) e.currentTarget.hidden = true;
});

let lastForegroundSyncAt = 0;
function triggerForegroundAutoSync(minGapMs = 25000) {
  const now = Date.now();
  if (document.hidden || !isBound() || !useNativeChinaDirect() || commandBusy || nativeTelemetryRequests) return;
  if (now - lastForegroundSyncAt < minGapMs) return;
  lastForegroundSyncAt = now;
  void syncVehicleTelemetry(false).catch(() => {});
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    if (widgetPlugin?.widgetMode) refreshWidgetStatus();
    triggerForegroundAutoSync(25000);
  }
});
setTimeout(() => triggerForegroundAutoSync(0), 1800);

if (widgetPlugin?.widgetMode) {
  refreshWidgetStatus();
  document.querySelector('[data-jump="me"]')?.addEventListener('click', refreshWidgetStatus);
  document.querySelector('[data-tab="me"]')?.addEventListener('click', refreshWidgetStatus);
  document.querySelector('#widgetPairBtn').addEventListener('click', async () => {
    if (window.Capacitor?.getPlatform?.() === 'android' && widgetPlugin?.requestPinWidget) {
      try {
        const res = await widgetPlugin.requestPinWidget();
        if (res?.requested) {
          showToast('已呼出系统添加弹窗，请确认添加到桌面');
          setTimeout(() => refreshWidgetStatus(), 1500);
        } else {
          showToast('请长按桌面 → 添加小部件 → 底部「Android 小部件」→ 别克车况');
        }
      } catch {
        showToast('请长按桌面 → 添加小部件 → 底部「Android 小部件」→ 别克车况');
      }
      return;
    }
    try {
      if (!await refreshWidgetStatus()) return;
      const { status } = await widgetPlugin.pairWidget();
      if (status === 'cancel') return;
      if (status === 'copied') return showToast('配对码已复制，60 秒后清除');
      if (status !== 'paired') {
        await refreshWidgetStatus();
        if (status === 'invalid') showToast('配对码不匹配或已过期，请重新生成');
        return;
      }
      if (vehicleWidgetSnapshot && isBound()) publishWidgetSnapshot(vehicleWidgetSnapshot);
      queueWidgetArtwork();
      await refreshWidgetStatus();
      showToast('小组件配对成功');
    } catch { showToast('小组件配对失败，请检查安装版本'); }
  });
}
widgetPlugin?.setAppearance?.({ theme: 'navy' }).catch(() => {});
widgetPlugin?.addListener?.('widgetAction', async ({ action }) => {
  const vehicleAction = widgetVehicleAction(action);
  if (!vehicleAction) return;
  switchTab('home');
  if (!appLicense.getStoredCode()) {
    openLicenseGateModal('请先激活应用，再使用车控。', { mandatory: true });
    return;
  }
  const vehicle = { vin: accountBinding.vin, username: accountBinding.username };
  const confirmed = await dispatchRealVehicleAction(vehicleAction, true).catch(() => false);
  if (isBound() && vehicle.vin === accountBinding.vin && vehicle.username === accountBinding.username) {
    await widgetPlugin.setReceipt?.({ action, confirmed }).catch(() => {});
  }
});

let lastSilentAutoSyncAt = 0;
let silentAutoSyncInFlight = false;
let evChargePollTimer = null;

function isCurrentVehicleElectrified() {
  if (heroEnergy.batteryPct != null || heroEnergy.batteryRangeKm != null || heroEnergy.charging || heroEnergy.chargePluggedIn) {
    return true;
  }
  // 优先核查车辆能力表（对未来新出的别克/凯迪拉克纯电与插混车型自动免维护适配）
  const featRec = currentVehicleFeatures();
  if (featRec && hasAnyFeature(featRec.features, ['Reservation_charging', 'Reservation_charging_CLEA', 'Private_Charging']) === true) {
    return true;
  }
  const text = `${accountBinding.modelName || ''} ${activeRig?.id || ''} ${activeRig?.brand || ''} ${activeRig?.series || ''} ${activeRig?.trim || ''}`;
  return isElectrifiedVehicleText(text);
}

function scheduleEvChargingAutoPoll() {
  if (evChargePollTimer) {
    clearTimeout(evChargePollTimer);
    evChargePollTimer = null;
  }
  if (document.hidden || !isBound() || !hasNativeOnStarHttp()) return;
  if (!isCurrentVehicleElectrified()) return;
  // 充电中每 30 秒静默刷新实时功率/SOC；驻车待机每 60 秒静默检测插枪，均不唤醒车机、退后台自动停
  const intervalMs = heroEnergy.charging ? 30000 : 60000;
  evChargePollTimer = setTimeout(async () => {
    evChargePollTimer = null;
    if (document.hidden || !isBound()) return;
    await silentAutoSyncTelemetry(Math.max(10000, intervalMs - 5000));
    scheduleEvChargingAutoPoll();
  }, intervalMs);
}

async function silentAutoSyncTelemetry(minIntervalMs = 15000) {
  if (document.hidden || !isBound() || !hasNativeOnStarHttp()) return;
  if (vehicleSwitching || passwordLoginBusy || commandBusy || silentAutoSyncInFlight || nativeTelemetryRequests > 0) return;
  const now = Date.now();
  if (minIntervalMs > 0 && now - lastSilentAutoSyncAt < minIntervalMs) return;
  silentAutoSyncInFlight = true;
  lastSilentAutoSyncAt = now;
  const binding = accountBinding;
  try {
    await syncVehicleTelemetry(false);
    if (binding === accountBinding && isBound()) {
      syncPresentationFromRealStatus();
    }
  } catch {
    // 后台静默同步失败不弹错打扰用户
  } finally {
    silentAutoSyncInFlight = false;
    scheduleEvChargingAutoPoll();
  }
}

// Coming back from background/relaunch: discard 3D showroom demo state for home/control
// status and restore the last real vehicle state, then silently sync latest snapshot.
let lastForegroundRestoreAt = 0;
function restoreRealVehicleOnForeground() {
  if (document.hidden || !isBound() || vehicleSwitching || passwordLoginBusy || commandBusy) return;
  const now = Date.now();
  if (now - lastForegroundRestoreAt < 500) return;
  lastForegroundRestoreAt = now;
  syncPresentationFromRealStatus();
  void silentAutoSyncTelemetry(10000);
  scheduleEvChargingAutoPoll();
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    restoreRealVehicleOnForeground();
  } else if (evChargePollTimer) {
    clearTimeout(evChargePollTimer);
    evChargePollTimer = null;
  }
});
window.addEventListener('pageshow', () => {
  if (!document.hidden) restoreRealVehicleOnForeground();
});
window.Capacitor?.Plugins?.App?.addListener?.('appStateChange', ({ isActive }) => {
  if (isActive) {
    restoreRealVehicleOnForeground();
  } else if (evChargePollTimer) {
    clearTimeout(evChargePollTimer);
    evChargePollTimer = null;
  }
});

// ---------- Responsive Resize (Telephoto Lens + High-FPS 2x Retina Cap) ----------
function resize() {
  const width = stage.clientWidth;
  const height = stage.clientHeight;
  if (!width || !height) return;
  camera.aspect = width / height;
  if (!state.inCabin && state.activeView !== 'top') {
    preferredCameraFov = getResponsiveExteriorFov();
    if (cameraTween) cameraTween.endFov = preferredCameraFov;
  }
  camera.updateProjectionMatrix();
  // Use universal render quality preset (default ultra = up to 3.0 native Retina DPR, standard = 2.0)
  const dpr = Math.min(window.devicePixelRatio || 1, getRenderQualityPreset().maxDpr);
  if (renderer.getPixelRatio() !== dpr) renderer.setPixelRatio(dpr);
  renderer.setSize(width, height, false);
}
new ResizeObserver(resize).observe(stage);
resize();

// Pause WebGL render when stage is scrolled completely out of viewport (0% GPU while browsing lower cards)
let stageVisible = true;
let stageObserver = null;
function refreshStageVisibility() {
  const rect = stage?.getBoundingClientRect?.();
  stageVisible = !rect || (rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight);
  if (stageObserver && stage) {
    stageObserver.unobserve(stage);
    stageObserver.observe(stage);
  }
}
if (typeof IntersectionObserver !== 'undefined') {
  stageObserver = new IntersectionObserver(
    entries => {
      const latest = entries[entries.length - 1];
      if (!latest) return;
      if (garageModal && !garageModal.hidden && garageModal.dataset.page === 'preview' && stage.parentElement === garageStageSlot) {
        stageVisible = true;
        return;
      }
      stageVisible = latest.isIntersecting;
    },
    { threshold: 0.01 }
  );
  stageObserver.observe(stage);
}

// ---------- Main Animation Loop ----------
const hotspotTmpVec = new THREE.Vector3();
const hotspotTmpDir = new THREE.Vector3();
let prevAnimTime = 0;
let lastHudSpeedDisplayed = -1;
let wasDrivingLoop = false;
renderer.setAnimationLoop(() => {
  if (document.hidden || !stageVisible) {
    prevAnimTime = 0;
    return;
  }
  // CRITICAL: Always use performance.now() instead of rAF timestamp so iOS WKWebView clock offsets NEVER cancel timers!
  const time = performance.now();
  const dt = prevAnimTime ? Math.min(0.05, Math.max(0.001, (time - prevAnimTime) / 1000)) : 0.016;
  prevAnimTime = time;

  // Drive into the existing showroom camera framing.
  let introLightsOn = false;
  let introLampScale = 1;
  const arrivalVisible = introAnim.started && state.ready && (!introOverlay || introOverlay.hidden || introOverlay.classList.contains('reveal')) &&
    document.documentElement.dataset.activeTab === 'home' && state.activeView === 'home' && !state.inCabin &&
    (!garageModal || garageModal.hidden) && (!licenseGateModal || licenseGateModal.hidden);
  if (arrivalVisible && !introAnim.played && startupMotion.vehicleMs > 0) startVehicleArrival();
  // WKWebView can stop rendering during opening playback and when the stage is hidden.
  // Count only frames where the arrival can be seen, so a stall cannot consume the animation.
  if (introAnim.active && !arrivalVisible) finishVehicleArrival();
  if (introAnim.active) {
    const durMs = (Number.isFinite(startupMotion.vehicleMs) && startupMotion.vehicleMs > 0) ? startupMotion.vehicleMs : 1;
    const stepMs = (Number.isFinite(dt) && dt > 0) ? Math.min(dt * 1000, 100) : 16.67;
    introAnim.elapsedMs += stepMs;
    const progress = Math.min(1, introAnim.elapsedMs / durMs);
    const approach = THREE.MathUtils.smoothstep(progress, 0.03, 0.98);
    const nextZ = introAnim.startZ * (1 - approach);
    const distance = introAnim.prevZ - nextZ;
    introAnim.prevZ = nextZ;
    root.position.z = nextZ;
    renderer.shadowMap.needsUpdate = true;
    for (const wheel of Object.values(wheelPivots)) {
      wheel.rotation.x -= distance / (activeRig.wheelRadiusM || WHEEL_RADIUS_M);
    }
    introLampScale = THREE.MathUtils.smoothstep(progress, 0.66, 0.93) * 0.65;
    introLightsOn = introLampScale > 0 && progress < 1;
    if (progress >= 1) finishVehicleArrival();
  }

  // 0.5 Auto-finish temporary odometer-delta cruise (continuous telemetryDriving stays active until parked!)
  if (state.driveMode === 'telemetry' && !state.telemetryDriving && state.telemetryDriveUntil > 0 && time >= state.telemetryDriveUntil) {
    state.driveMode = 'off';
    state.targetSpeedKmh = 0;
    state.telemetryDriveUntil = 0;
    syncUIState();
  }

  // Smooth speed interpolation for wheels & wind-tunnel aero
  state.currentSpeedKmh += (state.targetSpeedKmh - state.currentSpeedKmh) * 0.085;
  if (state.targetSpeedKmh === 0 && state.currentSpeedKmh < 0.25) {
    state.currentSpeedKmh = 0;
  }
  const driving = state.currentSpeedKmh >= 1.5;
  const roundedSpd = Math.round(state.currentSpeedKmh);
  if (speedHud && !speedHud.hidden && roundedSpd !== lastHudSpeedDisplayed) {
    lastHudSpeedDisplayed = roundedSpd;
    if (speedHudVal) speedHudVal.textContent = String(roundedSpd);
  }
  // Keep "行驶中" badge & speed HUD 100% synchronized when starting or coasting back to a stop!
  const isDrivingNow = state.currentSpeedKmh >= 2.5 || state.targetSpeedKmh >= 2.5;
  if (isDrivingNow !== wasDrivingLoop) {
    wasDrivingLoop = isDrivingNow;
    syncUIState();
  }
  if (speedHud && !speedHud.hidden && !isDrivingNow) {
    speedHud.hidden = true;
  }

  // 1. Auto-stop horn after 5.6 seconds
  if (state.hornActive && time - state.hornStartedAt >= 5600) {
    state.hornActive = false;
    applyRealVehicleStatus({ hornActive: false });
    setBanner('闪灯鸣笛寻车已结束');
    syncUIState();
  }

  // 2. Smooth camera tweening (with FOV interpolation for Cabin / Overhead / Showroom!)
  if (cameraTween) {
    const t = Math.min(1, (time - cameraTween.startTime) / cameraTween.duration);
    const ease = 1 - Math.pow(1 - t, 3);
    camera.position.lerpVectors(cameraTween.startPos, cameraTween.endPos, ease);
    controls.target.lerpVectors(cameraTween.startTarget, cameraTween.endTarget, ease);
    if (cameraTween.startFov != null && cameraTween.endFov != null) {
      preferredCameraFov = THREE.MathUtils.lerp(cameraTween.startFov, cameraTween.endFov, ease);
    }
    if (t >= 1) cameraTween = null;
  }

  // Smooth interior glass clarity when entering/exiting cabin view
  const targetGlassOp = state.inCabin ? 0.22 : 0.82;
  for (const gm of tintedGlassMats) {
    if (Math.abs(gm.opacity - targetGlassOp) > 0.005) {
      gm.opacity += (targetGlassOp - gm.opacity) * 0.12;
    }
  }

  // 3. Headlights, DRL, Taillights & Signal Blink
  const hornFlash = state.hornActive && ((time - state.hornStartedAt) % 420 < 240);
  const pulseFlash = time < state.signalPulseUntil && ((state.signalPulseUntil - time) % state.signalPulsePeriod > state.signalPulsePeriod * 0.42);
  const lightsVisible = state.lightsOn || state.engineOn || hornFlash || driving || introLightsOn;

  if (lightsVisible !== renderedLights || introAnim.active) {
    renderedLights = lightsVisible;
    const showCustomBars = Boolean(activeRig && activeRig.customLightBars);
    frontDRLGroup.visible = lightsVisible && showCustomBars;
    rearFenderTailGroup.visible = lightsVisible && showCustomBars;
    rearTrunkTailGroup.visible = lightsVisible && showCustomBars;
    lampFlareGroup.visible = Boolean(lightsVisible && activeRig?.autoLampFlares && lampFlareSprites.length);
    const scale = introAnim.active ? introLampScale : 1;
    if (!introAnim.active) {
      for (const g of drlUpperTubeGeos) g.setDrawRange(0, Infinity);
      for (let i = 0; i < 3; i++) {
        drlTierMats[i].opacity = 1;
        drlTierHaloMats[i].opacity = 0.34;
      }
      for (const fm of drlOpticalFlares) fm.opacity = 0.32;
      stripMaterial.opacity = 1;
      haloMaterial.opacity = 0.24;
    }
    for (const lamp of lamps) {
      lamp.material.emissiveIntensity = lightsVisible ? lamp.intensity * scale : 0;
    }
  }
  // Keep ground headlight pool off during dark intro so ZERO floor patch can ever create a seam on the dark screen!
  const targetPoolOpacity = lightsVisible && introAnim.done ? (state.theme === 'dark' ? 0.48 : 0.20) : 0;
  headlightPoolMat.opacity += (targetPoolOpacity - headlightPoolMat.opacity) * 0.14;

  // Turn signal / hazard amber glow
  const signalOn = hornFlash || pulseFlash;
  const targetSigOpacity = signalOn ? 0.92 : 0;
  signalMat.opacity += (targetSigOpacity - signalMat.opacity) * 0.35;
  for (const m of mirrorSignalMats) {
    m.emissiveIntensity = signalOn ? 4.5 : 0;
  }

  // 4. Horn 3D Sound Wave Ripples
  for (const r of hornRings) {
    if (state.hornActive) {
      const p = (((time - state.hornStartedAt) / 1450) + r.phaseOffset) % 1;
      const s = 0.8 + p * 2.4;
      r.mesh.visible = true;
      r.mesh.scale.set(s, s, 1);
      r.mat.opacity = (1 - p) * (1 - p) * (state.theme === 'dark' ? 0.58 : 0.42);
    } else {
      r.mesh.visible = false;
    }
  }

  // 5. Mechanical Animations: Doors, Mirrors, Hood, Trunk, Sunroof, Windows + On-Demand Shadow Refresh
  let shadowDirty = introAnim.active;
  for (const d of Object.values(doors)) {
    if (d.slide) {
      // 侧滑门（GL8 第二排）：沿 z 向车尾平移（导轨），同时略微向外让开车身
      const diff = d.target - d.slideProgress;
      if (Math.abs(diff) > 0.001) {
        d.slideProgress += diff * 0.09;
        const p = Math.min(1, Math.max(0, d.slideProgress));
        d.p.position.z = d.baseZ + p * d.slideDist;
        d.p.position.x = d.baseX + d.sign * Math.min(0.05, p * 0.05);
        shadowDirty = true;
      }
      continue;
    }
    const diff = d.target - d.p.rotation.y;
    if (Math.abs(diff) > 0.001) {
      d.p.rotation.y += diff * 0.11;
      shadowDirty = true;
    }
  }
  for (const m of Object.values(mirrors)) {
    const diff = m.target - m.p.rotation.y;
    if (Math.abs(diff) > 0.001) {
      m.p.rotation.y += diff * 0.13;
      shadowDirty = true;
    }
  }
  const targetHoodAngle = state.hoodOpen ? 0.76 : 0;
  const hoodDiff = targetHoodAngle - hoodPivot.rotation.x;
  if (Math.abs(hoodDiff) > 0.001) {
    hoodPivot.rotation.x += hoodDiff * 0.095;
    shadowDirty = true;
  }
  engineBayGroup.visible = false; // 机舱盖板不再显示（多车型下这块格子感太假）

  const targetTrunkAngle = state.trunkOpen && activeRig.trunkIds.size ? -1.04 : 0;
  const trunkDiff = targetTrunkAngle - trunkPivot.rotation.x;
  if (Math.abs(trunkDiff) > 0.001) {
    trunkPivot.rotation.x += trunkDiff * 0.095;
    shadowDirty = true;
  }

  // 2-Stage Panoramic Sunroof Animation: Stage 1 lift & tilt up -> Stage 2 slide smoothly back over rear glass
  const targetSunroof = state.sunroofOpen ? 1 : 0;
  const sunDiff = targetSunroof - sunroofProgress;
  if (Math.abs(sunDiff) > 0.001) {
    sunroofProgress += sunDiff * 0.075;
    shadowDirty = true;
  }
  const liftPhase = Math.min(1, sunroofProgress / 0.35);
  const slidePhase = Math.max(0, (sunroofProgress - 0.3) / 0.7);
  const easeLift = 1 - Math.pow(1 - liftPhase, 2);
  const easeSlide = slidePhase * slidePhase * (3 - 2 * slidePhase);
  // Tilt up cleanly then slide backward 0.38m above rear fixed glass
  sunroofPivot.rotation.x = easeLift * 0.095 - easeSlide * 0.035;
  sunroofPivot.position.y = sunroofBasePos.y + easeLift * 0.038;
  sunroofPivot.position.z = sunroofBasePos.z + easeSlide * 0.38;

  for (const w of windows) {
    const targetWinDrop = (w.key ? state.doorWindows[w.key] : state.windowsOpen) ? 1 : 0;
    const wDiff = targetWinDrop - w.currentDrop;
    if (Math.abs(wDiff) > 0.001) {
      w.currentDrop += wDiff * 0.095;
      w.mesh.position.y = w.basePos.y - w.currentDrop * 0.31;
      w.mesh.position.x = w.basePos.x + w.sign * w.currentDrop * 0.05;
    }
  }
  if (shadowDirty) {
    renderer.shadowMap.needsUpdate = true;
  }

  // Only render expensive second-pass floor reflector when stationary in studio mode & not dragging
  // Disable on iOS 15.x where WebKit Metal/WebGL2 Reflector corrupts depth/projection when finger is released
  const isIos15 = /iP(?:hone|ad|od)[^;]*OS\s+15_/i.test(navigator.userAgent || '');
  floorReflector.visible = !isIos15 && state.sceneMode === 'studio' && !driving && !introAnim.active && touchMode === 'none';

  // 5.5 Clean Ground Environments (Pure Seamless Asphalt / Snow / Desert + Gentle Atmospheric Particles)
  const speedMs = state.currentSpeedKmh / 3.6;
  const worldScrollStep = driving ? Math.min(speedMs * 0.42, 18) * dt : 0;

  // Keep outdoor ground strictly hidden during pure-black intro drive-in & overhead Health TPMS scan!
  worldEnvGroup.visible = (introAnim.done || introAnim.active) && state.sceneMode !== 'studio' && state.activeView !== 'top';

  if (worldEnvGroup.visible && state.sceneMode === 'city') {
    if (worldScrollStep > 0) {
      cityAsphaltTex.offset.y += worldScrollStep * 0.24;
      cityRoadOverlayTex.offset.y += worldScrollStep * 0.14;
    }
  } else if (worldEnvGroup.visible && state.sceneMode === 'snow') {
    if (worldScrollStep > 0) {
      snowGroundTex.offset.y += worldScrollStep * 0.22;
      snowRoadTex.offset.y += worldScrollStep * 0.26;
    }
    const pos = snowGeo.attributes.position.array;
    const zPush = driving ? (1.4 + Math.min(speedMs * 0.55, 20)) * dt : 0.12 * dt;
    const yFallBase = (driving ? 1.05 : 0.58) * dt;
    const swayX = Math.sin(time * 0.0013) * 0.22 * dt;
    for (let i = 0; i < SNOW_COUNT; i++) {
      const i3 = i * 3;
      const spd = snowSpeedArr[i];
      pos[i3] += swayX * spd;
      pos[i3 + 1] -= yFallBase * spd;
      pos[i3 + 2] += zPush * (0.75 + spd * 0.4);
      if (pos[i3 + 1] < 0.02) {
        pos[i3 + 1] = 4.0;
        pos[i3] = (Math.random() - 0.5) * 8.2;
      }
      if (pos[i3 + 2] > 4.75) {
        pos[i3 + 2] = -4.75;
        pos[i3 + 1] = Math.random() * 3.8 + 0.2;
      }
    }
    snowGeo.attributes.position.needsUpdate = true;
  } else if (worldEnvGroup.visible && state.sceneMode === 'desert') {
    if (worldScrollStep > 0) {
      desertSandTex.offset.y += worldScrollStep * 0.22;
      desertRoadTex.offset.y += worldScrollStep * 0.26;
    }
    const pos = sandGeo.attributes.position.array;
    const zWind = (driving ? (2.2 + Math.min(speedMs * 0.65, 24)) : 0.65) * dt;
    const xWind = (driving ? 0.55 : 0.28) * dt;
    for (let i = 0; i < SAND_COUNT; i++) {
      const i3 = i * 3;
      const spd = sandSpeedArr[i];
      pos[i3] += xWind * spd;
      pos[i3 + 1] += Math.sin(time * 0.002 + i) * 0.10 * dt;
      pos[i3 + 2] += zWind * spd;
      if (pos[i3] > 4.1) pos[i3] = -4.1;
      if (pos[i3 + 2] > 4.75) {
        pos[i3 + 2] = -4.75;
        pos[i3 + 1] = Math.random() * 2.0 + 0.08;
      }
    }
    sandGeo.attributes.position.needsUpdate = true;
  }

  // 6. Driving Wheel Spin, Wind-Tunnel Aerodynamic Streamlines & Road Speed Streaks (calibrated for 10~200 km/h)
  // Smooth nonlinear aero intensity curve: gentle wisps at 10-40 km/h, vivid cruise at 80-120, full aero surge at 160-200
  const aeroNorm = THREE.MathUtils.clamp((state.currentSpeedKmh - 4) / 175, 0, 1);
  const aeroFactor = state.currentSpeedKmh >= 4 ? (0.16 + Math.pow(aeroNorm, 0.72) * 0.96) : 0;
  if (state.currentSpeedKmh > 0.2) {
    // Physical tire rolling angular velocity: omega = v / R (negative X rotation rolls top of tire forward toward -Z)
    const wheelDelta = (speedMs / (activeRig.wheelRadiusM || WHEEL_RADIUS_M)) * dt;
    for (const wp of Object.values(wheelPivots)) {
      wp.rotation.x -= wheelDelta;
    }
  }

  aeroUniforms.uIntensity.value += (aeroFactor - aeroUniforms.uIntensity.value) * 0.08;
  const showAero = aeroUniforms.uIntensity.value > 0.015;
  aeroGroup.visible = showAero;
  roadStreakGroup.visible = showAero;
  if (showAero) {
    // Aerodynamic pulse velocity scales realistically from 10 km/h breeze up to 200 km/h wind-tunnel blast
    aeroUniforms.uTime.value += dt * (0.45 + (state.currentSpeedKmh / 28));
    const roadSpeed = (0.9 + speedMs * 0.48) * dt;
    const streakStretch = 0.65 + THREE.MathUtils.clamp(state.currentSpeedKmh / 140, 0, 1.45);
    const isLight = state.theme === 'light';
    for (const st of roadStreaks) {
      st.mesh.position.z += roadSpeed;
      st.mesh.scale.y = streakStretch;
      if (st.mesh.position.z > 4.4) st.mesh.position.z = -4.2;
      const edgeFade = 1 - Math.abs(st.mesh.position.z) / 4.6;
      st.mat.opacity = Math.max(0, edgeFade) * st.baseOpacity * aeroUniforms.uIntensity.value * (isLight ? 0.55 : 0.95);
    }
  }

  // 6b. Enterprise 3D EV Charging Rig (Port Hologram, Bezier Ribbons, Particles, Underbody Ultium Pack, Floor Ripples)
  if (chargingRig) {
    const effCharge = getEffectiveChargingState();
    chargingRig.update(dt, {
      active: effCharge.charging,
      full: effCharge.full,
      tier: effCharge.tier,
      soc: effCharge.soc,
      isLight: state.theme === 'light',
      driving,
    });
  }

  // 7. Remote Start Engine Idle / Driving Road Micro-Suspension & Cabin Ambient Light
  const anyDoorOpen = Object.values(state.doors).some(Boolean);
  const targetCabin = state.inCabin
    ? 4.6
    : (state.engineOn || driving ? 2.4 + Math.sin(time * 0.004) * 0.45 : anyDoorOpen ? 1.8 : 0);
  cabinLight.intensity += (targetCabin - cabinLight.intensity) * 0.08;
  if (driving) {
    const roadHeave = Math.sin(time * (0.014 + aeroNorm * 0.018)) * 0.0042 * aeroFactor
      + Math.sin(time * (0.039 + aeroNorm * 0.03)) * 0.0020 * aeroFactor;
    const downforceDrop = 0.018 * aeroNorm;
    root.position.y += (baseRootY - downforceDrop + roadHeave - root.position.y) * 0.16;
  } else if (state.engineOn) {
    root.position.y = baseRootY + Math.sin(time * 0.055) * 0.0022;
  } else {
    root.position.y += (baseRootY - root.position.y) * 0.15;
  }

  // Apply smooth touch rotation inertia after finger release
  if (touchMode === 'none' && (Math.abs(touchVelTheta) > 0.0001 || Math.abs(touchVelPhi) > 0.0001)) {
    applyCameraSphericalDelta(touchVelTheta, touchVelPhi, 1);
    touchVelTheta *= 0.88;
    touchVelPhi *= 0.88;
    if (Math.abs(touchVelTheta) <= 0.0001) touchVelTheta = 0;
    if (Math.abs(touchVelPhi) <= 0.0001) touchVelPhi = 0;
  }

  controls.update();
  // Fit at the preset distance so manual zoom still changes the visible car size.
  const fittedFov = !state.inCabin && introAnim.done
    ? vehicleFraming.fitFov(camera, preferredCameraFov, framingDistance - controls.getDistance())
    : introAnim.active ? introAnim.fov : preferredCameraFov;
  if (Math.abs(camera.fov - fittedFov) > 0.01) {
    camera.fov = fittedFov;
    camera.updateProjectionMatrix();
  }
  cabinAirflow3D.update(dt);
  renderer.render(scene, camera);

  // 8. Project Unified 3D Interactive Lock/Window/Plate Hotspots & Non-Overlapping 4-Wheel TPMS Cards
  if (state.ready && introAnim.done && hotspotLayer) {
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    // Only show lock pins when user tapped the car into Lock-Pin state (keeps Clean Car 100% uncluttered!)
    const showUnifiedPins = !state.inCabin && !state.showTpms && state.pinMode === 'doors';
    const winFading = time < state.winAnimFadeUntil;

    for (const h of interactiveHotspotDefs) {
      const el = hotspotPinEls.get(h.id);
      if (!el) continue;
      el.hidden = !showUnifiedPins;
      if (!showUnifiedPins) continue;
      hotspotTmpVec.copy(h.pos).applyMatrix4(root.matrixWorld);
      hotspotTmpDir.copy(camera.position).sub(hotspotTmpVec).normalize();
      const facing = hotspotTmpDir.dot(h.normal);
      hotspotTmpVec.project(camera);
      if (hotspotTmpVec.z > 1) { el.hidden = true; continue; }
      el.style.left = `${(hotspotTmpVec.x * 0.5 + 0.5) * sw}px`;
      el.style.top = `${(-hotspotTmpVec.y * 0.5 + 0.5) * sh}px`;
      const open = h.isOpen();
      el.classList.toggle('open', open);
      // Keep open pins generously clickable so user can ALWAYS click again to close!
      const cullThresh = open ? -0.38 : -0.15;
      el.classList.toggle('back-side', facing < cullThresh);
      el.classList.toggle('anim-fade', h.kind === 'window' && winFading);
      // CRITICAL: Only mutate innerHTML when icon state changes (never per-frame, which broke click-to-close!)
      const desiredKey = h.kind === 'plate' ? 'plate' : h.kind === 'window' ? (open ? 'win_open' : 'win_closed') : (open ? 'lock_open' : 'lock_closed');
      if (el.dataset.iconKey !== desiredKey) {
        el.dataset.iconKey = desiredKey;
        el.innerHTML =
          h.kind === 'plate'
            ? '车牌'
            : h.kind === 'window'
              ? WIN_PIN_SVG
              : (open ? LOCK_OPEN_SVG : LOCK_CLOSED_SVG);
      }
    }

    // Dynamic Non-Overlapping 4-Wheel TPMS Cards + Overhead SVG Callout Leader Lines (1:1 with Image 5!)
    const tpmsLeadersSvg = document.querySelector('#tpmsLeadersSvg');
    const showTpmsNow = !state.inCabin && state.showTpms;
    if (showTpmsNow) {
      hotspotTmpVec.set(0, 0, 0).applyMatrix4(root.matrixWorld).project(camera);
      const carCenterX = (hotspotTmpVec.x * 0.5 + 0.5) * sw;
      const isTopOverhead = state.activeView === 'top';
      let leaderMarkup = '';
      for (const t of tpms3dDefs) {
        const el = tpms3dEls.get(t.key);
        if (!el) continue;
        el.hidden = false;
        hotspotTmpVec.copy(t.pos).applyMatrix4(root.matrixWorld).project(camera);
        if (hotspotTmpVec.z > 1) { el.hidden = true; continue; }
        const wx = (hotspotTmpVec.x * 0.5 + 0.5) * sw;
        const wy = (-hotspotTmpVec.y * 0.5 + 0.5) * sh;
        const onLeft = wx < carCenterX;
        el.classList.toggle('side-left', onLeft);
        el.classList.toggle('side-right', !onLeft);
        let lx, ly;
        if (isTopOverhead) {
          // Overhead health view: pin cards cleanly in outer flanks with crisp angled leader lines!
          lx = onLeft ? Math.max(96, Math.min(wx - 28, sw * 0.30)) : Math.min(sw - 96, Math.max(wx + 28, sw * 0.70));
          ly = Math.max(46, Math.min(sh - 56, wy));
          const elbowX = onLeft ? lx + 12 : lx - 12;
          leaderMarkup +=
            `<polyline points="${lx.toFixed(1)},${ly.toFixed(1)} ${elbowX.toFixed(1)},${ly.toFixed(1)} ${wx.toFixed(1)},${wy.toFixed(1)}" fill="none" stroke="rgba(148,163,184,0.42)" stroke-width="1.2"/>` +
            `<circle cx="${wx.toFixed(1)}" cy="${wy.toFixed(1)}" r="2.6" fill="#60a5fa"/>`;
        } else {
          lx = onLeft ? Math.max(88, wx - 16) : Math.min(sw - 88, wx + 16);
          ly = Math.max(44, Math.min(sh - 56, wy));
        }
        el.style.left = `${lx}px`;
        el.style.top = `${ly}px`;
      }
      if (tpmsLeadersSvg) {
        tpmsLeadersSvg.style.display = leaderMarkup ? 'block' : 'none';
        if (leaderMarkup) {
          tpmsLeadersSvg.setAttribute('viewBox', `0 0 ${sw} ${sh}`);
          if (tpmsLeadersSvg.dataset.prev !== leaderMarkup) {
            tpmsLeadersSvg.dataset.prev = leaderMarkup;
            tpmsLeadersSvg.innerHTML = leaderMarkup;
          }
        }
      }
    } else {
      for (const el of tpms3dEls.values()) el.hidden = true;
      if (tpmsLeadersSvg) tpmsLeadersSvg.style.display = 'none';
    }
  }
});

// ---------- Hardcoded CentOS Online License UI & Activation Gate ----------
getLicenseVin = () => (accountBinding?.vin || '').trim().toUpperCase();

const licenseStatusBadge = document.querySelector('#licenseStatusBadge');
const licenseExpiryText = document.querySelector('#licenseExpiryText');
const licenseDeviceText = document.querySelector('#licenseDeviceText');
const licenseBindRow = document.querySelector('#licenseBindRow');
const licenseBindText = document.querySelector('#licenseBindText');
const licenseErrorHint = document.querySelector('#licenseErrorHint');
const refreshLicenseBtn = document.querySelector('#refreshLicenseBtn');
const clearLicenseBtn = document.querySelector('#clearLicenseBtn');

const licenseGateModal = document.querySelector('#licenseGateModal');
const closeLicenseGateBtn = document.querySelector('#closeLicenseGateBtn');
const licenseGateReason = document.querySelector('#licenseGateReason');
const licenseGateInput = document.querySelector('#licenseGateInput');
const licenseGateErr = document.querySelector('#licenseGateErr');
const licenseGatePasteBtn = document.querySelector('#licenseGatePasteBtn');
const licenseGateSubmitBtn = document.querySelector('#licenseGateSubmitBtn');

function formatLicenseDate(ts) {
  if (!ts) return '未激活（首次激活起算）';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '--';
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderLicenseUI(snap = appLicense.getSummary()) {
  if (licenseDeviceText) licenseDeviceText.textContent = snap.deviceShort || '--';
  if (licenseStatusBadge) {
    if (snap.active) {
      licenseStatusBadge.textContent = `已激活 · 剩 ${snap.remainingDays} 天`;
      licenseStatusBadge.style.background = 'rgba(34,211,122,0.18)';
      licenseStatusBadge.style.color = 'var(--success)';
    } else if (snap.state === 'revoked') {
      licenseStatusBadge.textContent = '已吊销';
      licenseStatusBadge.style.background = 'rgba(240,82,82,0.20)';
      licenseStatusBadge.style.color = 'var(--danger)';
    } else if (snap.state === 'expired') {
      licenseStatusBadge.textContent = '已到期';
      licenseStatusBadge.style.background = 'rgba(240,82,82,0.20)';
      licenseStatusBadge.style.color = 'var(--danger)';
    } else if (snap.state === 'blocked' || snap.state === 'invalid') {
      licenseStatusBadge.textContent = '校验受限';
      licenseStatusBadge.style.background = 'rgba(240,82,82,0.20)';
      licenseStatusBadge.style.color = 'var(--danger)';
    } else if (snap.hasCode && snap.state === 'pending') {
      licenseStatusBadge.textContent = '核验中…';
      licenseStatusBadge.style.background = 'rgba(59,130,246,0.18)';
      licenseStatusBadge.style.color = 'var(--accent)';
    } else {
      licenseStatusBadge.textContent = '未激活';
      licenseStatusBadge.style.background = 'rgba(245,165,36,0.18)';
      licenseStatusBadge.style.color = 'var(--warning)';
    }
  }
  if (licenseExpiryText) {
    licenseExpiryText.textContent = snap.expiresAt
      ? `${formatLicenseDate(snap.expiresAt)}${snap.active ? `（剩余 ${snap.remainingDays} 天）` : ''}`
      : '未激活（首次激活起算）';
  }
  if (licenseBindRow && licenseBindText) {
    const showBind = Boolean(snap.hasCode && (snap.boundDevices || snap.boundVin));
    licenseBindRow.hidden = !showBind;
    if (showBind) {
      const vinTxt = snap.boundVin ? `VIN …${snap.boundVin.slice(-6)}` : '待首次绑车锁定';
      licenseBindText.textContent = `${snap.boundDevices || 1}/${snap.maxDevices || 1} 台设备 · ${vinTxt}`;
    }
  }
  if (licenseErrorHint) {
    if (snap.error && !snap.active) {
      licenseErrorHint.textContent = snap.error;
      licenseErrorHint.hidden = false;
    } else {
      licenseErrorHint.hidden = true;
    }
  }
  if (clearLicenseBtn) {
    clearLicenseBtn.hidden = !snap.hasCode;
  }
}

let licenseGateMandatory = true;

function openLicenseGateModal(reason, { mandatory = true } = {}) {
  if (!licenseGateModal) return;
  licenseGateMandatory = Boolean(mandatory);
  if (closeLicenseGateBtn) {
    closeLicenseGateBtn.hidden = licenseGateMandatory;
  }
  if (licenseGateReason) {
    licenseGateReason.textContent = reason || '请输入有效授权序列码激活本应用后继续使用。';
  }
  if (licenseGateErr) licenseGateErr.hidden = true;
  if (licenseGateInput) {
    licenseGateInput.value = licenseGateMandatory ? (appLicense.getStoredCode() || '') : '';
  }
  licenseGateModal.hidden = false;
}

function closeLicenseGateModal(force = false) {
  if (!force && licenseGateMandatory) return;
  if (licenseGateModal) licenseGateModal.hidden = true;
}

closeLicenseGateBtn?.addEventListener('click', () => closeLicenseGateModal(false));
licenseGateModal?.addEventListener('click', e => {
  if (e.target === licenseGateModal && !licenseGateMandatory) closeLicenseGateModal(false);
});

licenseGatePasteBtn?.addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text && licenseGateInput) {
      licenseGateInput.value = text.trim();
      showToast('已粘贴剪贴板内容');
    }
  } catch {
    showToast('请长按输入框手动粘贴序列码');
  }
});

async function handleActivateSerial(rawCode, fromModal = false) {
  const btn = licenseGateSubmitBtn;
  const origLabel = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '正在联网激活…';
  }
  if (licenseGateErr) licenseGateErr.hidden = true;
  try {
    const summary = await appLicense.activate(rawCode);
    if (licenseGateInput) licenseGateInput.value = appLicense.getStoredCode();
    renderLicenseUI(summary);
    licenseGateMandatory = false;
    closeLicenseGateModal(true);
    void loadShowroomModelIfNeeded();
    const okTxt = `应用授权激活成功！有效期至 ${formatLicenseDate(summary.expiresAt)}（剩 ${summary.remainingDays} 天）`;
    showToast(okTxt);
    addActionLog(okTxt, 'ok');
  } catch (err) {
    const msg = err?.message || '激活失败';
    if (fromModal && licenseGateErr) {
      licenseGateErr.textContent = msg;
      licenseGateErr.hidden = false;
    }
    showToast(msg);
    addActionLog(`授权激活失败：${msg}`, 'err');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  }
}

licenseGateSubmitBtn?.addEventListener('click', () => {
  handleActivateSerial(licenseGateInput?.value || '', true);
});

refreshLicenseBtn?.addEventListener('click', async () => {
  if (refreshLicenseBtn) {
    refreshLicenseBtn.disabled = true;
    refreshLicenseBtn.textContent = '核验中…';
  }
  try {
    const summary = await appLicense.verify(true);
    renderLicenseUI(summary);
    showToast(`授权正常 · 剩余 ${summary.remainingDays} 天`);
  } catch (err) {
    renderLicenseUI();
    openLicenseGateModal(err?.message || '授权校验未通过，请输入有效序列码', { mandatory: true });
  } finally {
    if (refreshLicenseBtn) {
      refreshLicenseBtn.disabled = false;
      refreshLicenseBtn.textContent = '在线核验授权';
    }
  }
});

clearLicenseBtn?.addEventListener('click', () => {
  const isActive = appLicense.getSummary().active;
  openLicenseGateModal('请输入新的 B3D2 授权序列码（验证通过后将自动替换当前授权）', { mandatory: !isActive });
});

let startupGateChecked = false;
async function enforceStartupLicenseGate() {
  if (startupGateChecked) return;
  startupGateChecked = true;
  if (!appLicense.getStoredCode()) {
    openLicenseGateModal('欢迎使用！请先输入有效授权序列码激活本应用。', { mandatory: true });
    return;
  }
  try {
    const snap = await appLicense.verify(true);
    renderLicenseUI(snap);
    void loadShowroomModelIfNeeded();
  } catch (err) {
    renderLicenseUI();
    openLicenseGateModal(err?.message || '授权已失效或被吊销，请重新输入有效序列码', { mandatory: true });
  }
}

appLicense.onChange(renderLicenseUI);
renderLicenseUI();

// 冷启动即刻后台核验（若未激活或已吊销，迎宾加载完立刻强制弹出不可关闭的激活弹窗）
if (appLicense.getStoredCode()) {
  appLicense.verify(true)
    .then(renderLicenseUI)
    .catch(err => {
      renderLicenseUI();
      if (introAnim.done) {
        openLicenseGateModal(err?.message || '授权已失效或被吊销，请重新输入有效序列码', { mandatory: true });
      }
    });
}

// ---------- Signed Delta OTA Hot-Update UI & Auto-Check ----------
const otaUpdater = createOtaUpdater();
const otaVersionText = document.querySelector('#otaVersionText');
const otaCheckBtn = document.querySelector('#otaCheckBtn');
const otaApplyNowBtn = document.querySelector('#otaApplyNowBtn');
const otaResetBtn = document.querySelector('#otaResetBtn');
const otaUpdateModal = document.querySelector('#otaUpdateModal');
const otaModalVerBadge = document.querySelector('#otaModalVerBadge');
const otaModalNotes = document.querySelector('#otaModalNotes');
const otaModalLaterBtn = document.querySelector('#otaModalLaterBtn');
const otaModalApplyBtn = document.querySelector('#otaModalApplyBtn');

function renderOtaVersionUI() {
  const ver = getActiveVersion();
  if (otaVersionText) {
    const source = window.__BUICK_OTA_VERSION__ ? 'OTA' : '内置';
    otaVersionText.textContent = '应用版本 v' + ver + ' · ' + source;
    const badge = document.querySelector('#otaSourceBadge');
    if (badge) badge.textContent = source + ' v' + ver;
  }
}

function showOtaReadyModal(version, notes) {
  if (otaApplyNowBtn) {
    otaApplyNowBtn.hidden = false;
    otaApplyNowBtn.textContent = `立即升级 v${version}`;
  }
  if (otaModalVerBadge) otaModalVerBadge.textContent = `v${version}`;
  if (otaModalNotes) {
    otaModalNotes.textContent = (notes && notes.trim())
      ? `${notes.trim()}\n\n（已通过 Ed25519 签名与 SHA-256 校验）`
      : '新版本已通过 Ed25519 签名与 SHA-256 校验并下载完成。';
  }
  if (otaUpdateModal) otaUpdateModal.hidden = false;
}

async function runOtaCheck() {
  if (state.ready) queueWidgetArtwork();
  if (otaCheckBtn) {
    otaCheckBtn.disabled = true;
    otaCheckBtn.textContent = '检查中…';
  }
  try {
    const res = await otaUpdater.checkAndDownload();
    if (res.status === 'ready') {
      addActionLog(`已下载更新 v${res.version}（已验签）`, 'ok');
      showOtaReadyModal(res.version, res.notes);
    } else if (res.status === 'rolled_back') {
      showToast('管理员已撤回更新，正在恢复内置版本…');
      setTimeout(() => location.reload(), 900);
    } else if (res.status === 'up_to_date') {
      showToast(`当前已是最新版本 v${res.currentVersion}`);
    }
  } catch (err) {
    showToast('检查更新失败：' + (err?.message || '网络异常'));
  } finally {
    if (otaCheckBtn) {
      otaCheckBtn.disabled = false;
      otaCheckBtn.textContent = '检查更新';
    }
  }
}

otaCheckBtn?.addEventListener('click', () => runOtaCheck());
otaApplyNowBtn?.addEventListener('click', () => location.reload());
otaModalApplyBtn?.addEventListener('click', () => location.reload());
otaModalLaterBtn?.addEventListener('click', () => {
  if (otaUpdateModal) otaUpdateModal.hidden = true;
  showToast('已就绪，下次打开 App 将自动升级');
});
otaResetBtn?.addEventListener('click', async () => {
  await otaUpdater.clearBundle();
  showToast('已清除更新缓存，正在恢复内置版本…');
  setTimeout(() => location.reload(), 600);
});

// ---------- 关于 / 致谢：微信讨论群二维码 ----------
const ABOUT_QR = {
  wechat: {
    title: '加入微信讨论群',
    src: './assets/about-wx-group-qr.png',
    hint: '微信扫一扫加入讨论群；二维码过期可联系作者。',
  },
};
const aboutQrModal = document.querySelector('#aboutQrModal');
const aboutQrTitle = document.querySelector('#aboutQrTitle');
const aboutQrImage = document.querySelector('#aboutQrImage');
const aboutQrHint = document.querySelector('#aboutQrHint');

function openAboutQr(kind) {
  const info = ABOUT_QR[kind];
  if (!info || !aboutQrModal) return;
  if (aboutQrTitle) aboutQrTitle.textContent = info.title;
  if (aboutQrHint) aboutQrHint.textContent = info.hint;
  if (aboutQrImage) {
    aboutQrImage.hidden = false;
    aboutQrImage.onerror = () => {
      aboutQrImage.hidden = true;
      if (aboutQrHint) aboutQrHint.textContent = '二维码图片暂未配置，请稍后再试或直接联系作者。';
    };
    aboutQrImage.src = info.src;
  }
  aboutQrModal.hidden = false;
}

document.querySelector('#aboutWxGroupBtn')?.addEventListener('click', () => openAboutQr('wechat'));
document.querySelector('#closeAboutQrBtn')?.addEventListener('click', () => {
  if (aboutQrModal) aboutQrModal.hidden = true;
});
aboutQrModal?.addEventListener('click', (event) => {
  if (event.target === aboutQrModal) aboutQrModal.hidden = true;
});

// ---------- 友情捐赠：收在关于卡底部，只打开底部抽屉，不参与任何功能/授权判断 ----------
const donationModal = document.querySelector('#donationModal');
const donationQrImage = document.querySelector('#donationQrImage');
const donationHint = document.querySelector('#donationHint');
const donationTabs = [...document.querySelectorAll('[data-donation-channel]')];
const DONATION_CHANNELS = {
  wechat: { label: '微信支付', alt: '微信支付捐赠二维码' },
  alipay: { label: '支付宝', alt: '支付宝捐赠二维码' },
};

function setDonationChannel(channel) {
  const info = DONATION_CHANNELS[channel] ? channel : 'wechat';
  const image = DONATION_QR[info];
  if (donationQrImage && image) {
    donationQrImage.src = image;
    donationQrImage.alt = DONATION_CHANNELS[info].alt;
  }
  if (donationHint) donationHint.textContent = '长按图片可保存；扫码前请核对收款方名称。';
  for (const tab of donationTabs) {
    const active = tab.dataset.donationChannel === info;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
}

function openDonation(channel = 'wechat') {
  if (!donationModal) return;
  setDonationChannel(channel);
  donationModal.hidden = false;
}

document.querySelector('#aboutDonateBtn')?.addEventListener('click', () => openDonation('wechat'));
for (const tab of donationTabs) {
  tab.addEventListener('click', () => setDonationChannel(tab.dataset.donationChannel));
}
document.querySelector('#closeDonationBtn')?.addEventListener('click', () => {
  if (donationModal) donationModal.hidden = true;
});
donationModal?.addEventListener('click', (event) => {
  if (event.target === donationModal) donationModal.hidden = true;
});

renderOtaVersionUI();
syncUIState();
markOtaBootSuccess();
