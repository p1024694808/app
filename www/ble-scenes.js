/**
 * 蓝牙创想室（BLE Macro Studio）— iOS & Android 通用
 *
 * 能力：
 *  - 将纯本地蓝牙协议动作（bleUnlock / bleLock / delay）编排为可顺序执行的场景
 *  - 支持三种触发方式：手动点击、靠近触发（蓝牙信号 ≥ 滑条 dBm）、离开触发（蓝牙信号 ≤ 滑条 dBm）
 *  - 实时订阅 window.BuickDigitalKey 的连接态与 RSSI，驱动列表信号标尺、编辑器「车」标尺点与自动触发引擎
 *  - 暴露全局 window.BleScenes = { list, save, remove, run, stop, open }
 */

import { escHtml } from './shared-utils.mjs';

const STORAGE_KEY = 'buick.bleScenes';
const INIT_FLAG_KEY = 'buick.bleScenes.init';
const RSSI_ABS_MIN = 40;
const RSSI_ABS_MAX = 110;
const RSSI_ABS_SPAN = RSSI_ABS_MAX - RSSI_ABS_MIN;
const MAX_STEPS = 10;
const DELAY_PRESETS = [3, 10, 30, 60];
const AUTO_COOLDOWN_MS = 15000;
const HYSTERESIS_DBM = 8;
const AWAY_TICKS_REQUIRED = 3;

const DEFAULT_SCENES = [
  {
    id: 'scene_preset_welcome',
    name: '靠近自动迎宾',
    trigger: { mode: 'near', rssiDbm: -68, enabled: false },
    steps: [{ type: 'bleUnlock' }],
    lastRun: '',
    lastResult: '',
  },
  {
    id: 'scene_preset_away_lock',
    name: '离车安心补锁',
    trigger: { mode: 'away', rssiDbm: -95, enabled: false },
    steps: [{ type: 'delay', seconds: 5 }, { type: 'bleLock' }],
    lastRun: '',
    lastResult: '',
  },
  {
    id: 'scene_preset_temp_stop',
    name: '临时下车',
    trigger: { mode: 'manual', rssiDbm: -68, enabled: false },
    steps: [{ type: 'bleUnlock' }, { type: 'delay', seconds: 30 }, { type: 'bleLock' }],
    lastRun: '',
    lastResult: '',
  },
];

function clamp(val, min, max, fallback) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampRssiDbm(dbm, fallback = -68) {
  const n = Math.round(Number(dbm));
  if (!Number.isFinite(n)) return fallback;
  const neg = n > 0 ? -n : n;
  return Math.max(-RSSI_ABS_MAX, Math.min(-RSSI_ABS_MIN, neg));
}

function rssiToPercent(dbm) {
  const abs = Math.max(RSSI_ABS_MIN, Math.min(RSSI_ABS_MAX, Math.round(Math.abs(Number(dbm) || 68))));
  return ((abs - RSSI_ABS_MIN) / RSSI_ABS_SPAN) * 100;
}

function describeDistance(dbm) {
  const abs = Math.round(Math.abs(Number(dbm) || 68));
  if (abs <= 55) return '约 1 米 · 贴近';
  if (abs <= 70) return '约 2 米 · 较近';
  if (abs <= 85) return '约 5 米 · 适中';
  if (abs <= 98) return '约 8 米 · 较远';
  return '约 12 米+ · 极远';
}

const BLE_ACTION_STEPS = {
  bleUnlock: { label: '蓝牙解锁', sub: '蓝牙直连发送解锁指令', icon: 'unlock', feature: 'VK_All_Door_Ctrl' },
  bleLock: { label: '蓝牙上锁', sub: '蓝牙直连发送上锁指令', icon: 'lock', feature: 'VK_All_Door_Ctrl' },
  bleOpenWindows: { label: '蓝牙降窗', sub: '蓝牙直连四门降窗通风', icon: 'window', feature: 'VK_All_Win_Ctrl' },
  bleCloseWindows: { label: '蓝牙升窗', sub: '蓝牙直连四门升窗闭合', icon: 'window', feature: 'VK_All_Win_Ctrl' },
  bleOpenTrunk: { label: '蓝牙尾门', sub: '蓝牙直连触发电动尾门', icon: 'trunk', feature: 'VK_Power_Rear_Closure_Ctrl' },
  bleStart: { label: '蓝牙启动', sub: '蓝牙直连远程启动引擎', icon: 'power', feature: 'VK_Engine_Ctrl' },
  bleStop: { label: '蓝牙熄火', sub: '蓝牙直连取消远程启动', icon: 'power', feature: 'VK_Engine_Ctrl' },
};

function isBleActionStep(type) {
  return Object.prototype.hasOwnProperty.call(BLE_ACTION_STEPS, type);
}

function normalizeStep(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (isBleActionStep(raw.type)) {
    return { type: raw.type };
  }
  if (raw.type === 'delay') {
    return { type: 'delay', seconds: clamp(raw.seconds, 1, 600, 10) };
  }
  return null;
}

function normalizeTrigger(raw) {
  const mode = raw && (raw.mode === 'near' || raw.mode === 'away' || raw.mode === 'manual')
    ? raw.mode
    : 'manual';
  const defaultDbm = mode === 'away' ? -95 : -68;
  return {
    mode,
    rssiDbm: clampRssiDbm(raw?.rssiDbm, defaultDbm),
    enabled: mode !== 'manual' && Boolean(raw?.enabled),
  };
}

function normalizeScene(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const steps = (Array.isArray(raw.steps) ? raw.steps : [])
    .map(normalizeStep)
    .filter(Boolean)
    .slice(0, MAX_STEPS);
  if (!steps.length) return null;
  const name = String(raw.name || '').trim().slice(0, 24) || '未命名场景';
  return {
    id: String(raw.id || `scene_${Date.now()}_${Math.floor(Math.random() * 10000)}`),
    name,
    trigger: normalizeTrigger(raw.trigger),
    steps,
    lastRun: typeof raw.lastRun === 'string' ? raw.lastRun : '',
    lastResult: typeof raw.lastResult === 'string' ? raw.lastResult : '',
  };
}

function formatLastRun(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return `今天 ${hh}:${mm}`;
  const yest = new Date(now.getTime() - 86400000);
  const isYest = d.getFullYear() === yest.getFullYear() && d.getMonth() === yest.getMonth() && d.getDate() === yest.getDate();
  if (isYest) return `昨天 ${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

function formatResultLabel(res) {
  if (!res) return '';
  if (res === 'ok') return '成功';
  const mFail = /^failed@(\d+)$/.exec(res);
  if (mFail) return `第 ${mFail[1]} 步失败`;
  const mStop = /^stopped@(\d+)$/.exec(res);
  if (mStop) return `第 ${mStop[1]} 步已停止`;
  return res;
}

function stepLabel(step) {
  const meta = BLE_ACTION_STEPS[step.type];
  if (meta) return meta.label;
  return `等待 ${step.seconds}s`;
}

function stepSubLabel(step) {
  const meta = BLE_ACTION_STEPS[step.type];
  if (meta) return meta.sub;
  return `顺序延时 ${step.seconds} 秒后执行下一步`;
}

const ICONS = {
  unlock: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4.5" y="10.5" width="15" height="9.5" rx="2.4"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 6.7-1.4"/></svg>',
  lock: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4.5" y="10.5" width="15" height="9.5" rx="2.4"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/></svg>',
  window: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2.5"/><path d="M4 12h16"/></svg>',
  trunk: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 16h18v-3l-2-5H7l-4 5z"/><path d="M16 8l3-3"/></svg>',
  power: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v9"/><path d="M18.36 6.64a9 9 0 1 1-12.73 0"/></svg>',
  delay: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 1.8"/><path d="M9.5 3h5"/></svg>',
  check: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 12.5 10 17.5 19 7.5"/></svg>',
  play: '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5.2v13.6c0 .9 1 1.4 1.8.9l10.6-6.8c.7-.4.7-1.4 0-1.8L8.8 4.3C8 3.8 7 4.3 7 5.2z"/></svg>',
  stop: '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2.5"/></svg>',
  grip: '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>',
  signal: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6.5 6.5l11 11L12 22V2l5.5 4.5-11 11"/></svg>',
};

function stepIcon(type) {
  const meta = BLE_ACTION_STEPS[type];
  if (meta && ICONS[meta.icon]) return ICONS[meta.icon];
  return ICONS.delay;
}

export function mountBleScenes({ showToast = () => {}, addActionLog = () => {} } = {}) {
  const $ = (id) => document.getElementById(id);

  // 数据存储
  let scenes = loadScenes();
  let bleState = { hasKey: false, connected: false, rssi: null, phase: 'off', keyEnabled: false, connectDbm: -90 };
  let sheetOpen = false;
  let sheetMode = 'list'; // 'list' | 'edit'
  let editDraft = null;
  let expandedDelayIdx = -1;
  let customDelayOpen = false;

  // 运行时状态（模块级单活）
  let runCtx = null; // { sceneId, stepIndex, totalSteps, delayLeft, delayTotal, aborted, timerId, intervalId, resolveWait, auto }
  // 自动触发防抖与迟滞状态（全局跨场景防冲突冷却）
  const triggerRuntime = new Map(); // sceneId -> { armed, awayStreak, lastFiredAt }
  let lastGlobalAutoFiredAt = 0;
  let lastGlobalAutoMode = '';
  let pendingAutoCheck = false;

  function loadScenes() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw !== null) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed.map(normalizeScene).filter(Boolean);
        }
      }
      if (localStorage.getItem(INIT_FLAG_KEY) !== '1') {
        const starters = DEFAULT_SCENES.map((s) => normalizeScene(JSON.parse(JSON.stringify(s)))).filter(Boolean);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(starters));
        localStorage.setItem(INIT_FLAG_KEY, '1');
        return starters;
      }
    } catch { /* ignore */ }
    return [];
  }

  function persistScenes() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(scenes));
      localStorage.setItem(INIT_FLAG_KEY, '1');
    } catch { /* ignore */ }
  }

  function getDkApi() {
    return window.BuickDigitalKey || null;
  }

  function syncRssiDemand() {
    const dk = getDkApi();
    if (!dk || typeof dk.setRssiDemand !== 'function') return;
    const hasAuto = scenes.some((s) => s.trigger && s.trigger.mode !== 'manual' && s.trigger.enabled);
    dk.setRssiDemand('ble-scenes-auto', hasAuto);
    dk.setRssiDemand('ble-scenes-ui', sheetOpen);
  }

  function list() {
    return scenes.map((s) => JSON.parse(JSON.stringify(s)));
  }

  function save(sceneInput) {
    const clean = normalizeScene(sceneInput);
    if (!clean) throw new Error('场景至少需要 1 个有效步骤');
    const idx = scenes.findIndex((s) => s.id === clean.id);
    if (idx >= 0) {
      clean.lastRun = clean.lastRun || scenes[idx].lastRun || '';
      clean.lastResult = clean.lastResult || scenes[idx].lastResult || '';
      scenes[idx] = clean;
    } else {
      scenes.unshift(clean);
    }
    triggerRuntime.delete(clean.id);
    persistScenes();
    syncRssiDemand();
    renderAll();
    return JSON.parse(JSON.stringify(clean));
  }

  function remove(id) {
    const before = scenes.length;
    if (runCtx && runCtx.sceneId === id) stop();
    scenes = scenes.filter((s) => s.id !== id);
    triggerRuntime.delete(id);
    if (scenes.length !== before) {
      persistScenes();
      syncRssiDemand();
      renderAll();
      return true;
    }
    return false;
  }

  function stop() {
    if (!runCtx) return false;
    const ctx = runCtx;
    ctx.aborted = true;
    if (ctx.timerId) { clearTimeout(ctx.timerId); ctx.timerId = null; }
    if (ctx.intervalId) { clearInterval(ctx.intervalId); ctx.intervalId = null; }
    if (typeof ctx.resolveWait === 'function') {
      const fn = ctx.resolveWait;
      ctx.resolveWait = null;
      fn();
    }
    renderAll();
    return true;
  }

  function cancellableDelay(ctx, seconds) {
    return new Promise((resolve) => {
      const total = clamp(seconds, 1, 600, 1);
      ctx.delayTotal = total;
      ctx.delayLeft = total;
      renderAll();
      const startedAt = Date.now();
      const finish = () => {
        if (ctx.timerId) { clearTimeout(ctx.timerId); ctx.timerId = null; }
        if (ctx.intervalId) { clearInterval(ctx.intervalId); ctx.intervalId = null; }
        ctx.resolveWait = null;
        resolve();
      };
      ctx.resolveWait = finish;
      ctx.intervalId = setInterval(() => {
        if (ctx.aborted) { finish(); return; }
        const elapsed = Math.floor((Date.now() - startedAt) / 1000);
        const left = Math.max(0, total - elapsed);
        if (left !== ctx.delayLeft) {
          ctx.delayLeft = left;
          renderAll();
        }
      }, 250);
      ctx.timerId = setTimeout(finish, total * 1000);
    });
  }

  async function run(id, { onStep, auto = false } = {}) {
    if (runCtx) {
      if (!auto) showToast('已有场景正在执行，请先停止');
      return false;
    }
    const scene = scenes.find((s) => s.id === id);
    if (!scene) return false;

    const dk = getDkApi();
    const ready = dk && typeof dk.bleReadyState === 'function' ? dk.bleReadyState() : bleState;
    if (!ready.hasKey) {
      if (!auto) showToast('请先在「我的」导入蓝牙数字钥匙');
      return false;
    }
    if (ready.phase === 'bt-off') {
      if (!auto) showToast('手机蓝牙未开启，请先前往系统设置打开蓝牙');
      return false;
    }

    const ctx = {
      sceneId: scene.id,
      stepIndex: 0,
      totalSteps: scene.steps.length,
      delayLeft: 0,
      delayTotal: 0,
      aborted: false,
      timerId: null,
      intervalId: null,
      resolveWait: null,
      auto,
    };
    runCtx = ctx;
    dk?.setSceneRunning?.(true);
    if (auto) {
      addActionLog(`蓝牙创想室自动触发「${scene.name}」(${bleState.rssi} dBm)`, 'info');
    }
    renderAll();

    let finalResult = 'ok';
    try {
      for (let i = 0; i < scene.steps.length; i += 1) {
        if (ctx.aborted) {
          finalResult = `stopped@${i + 1}`;
          break;
        }
        const step = scene.steps[i];
        ctx.stepIndex = i;
        ctx.delayLeft = 0;
        ctx.delayTotal = 0;
        if (typeof onStep === 'function') {
          try { onStep(i, step); } catch { /* ignore */ }
        }
        renderAll();

        if (step.type === 'delay') {
          await cancellableDelay(ctx, step.seconds);
          if (ctx.aborted) {
            finalResult = `stopped@${i + 1}`;
            break;
          }
        } else if (isBleActionStep(step.type)) {
          if (auto && dk?.bleReadyState?.().automaticKeyControl) {
            finalResult = 'stopped@key';
            break;
          }
          let ok = false;
          let errMsg = '';
          try {
            if (!dk || typeof dk.runBleAction !== 'function') {
              throw new Error('蓝牙引擎未就绪');
            }
            ok = await dk.runBleAction(step.type);
          } catch (err) {
            errMsg = String(err?.message || err || '');
            ok = false;
          }
          if (ctx.aborted) {
            finalResult = `stopped@${i + 1}`;
            break;
          }
          if (!ok) {
            finalResult = `failed@${i + 1}`;
            const hint = errMsg ? `：${errMsg}` : '：车辆未确认执行结果';
            showToast(`第 ${i + 1} 步失败${hint}`);
            addActionLog(`蓝牙创想室「${scene.name}」第 ${i + 1} 步失败${hint}`, 'error');
            break;
          }
        }
      }
    } finally {
      scene.lastRun = new Date().toISOString();
      scene.lastResult = finalResult;
      persistScenes();
      runCtx = null;
      dk?.setSceneRunning?.(false);
      renderAll();
    }

    if (finalResult === 'ok') {
      showToast(`${auto ? '自动触发完成' : '场景执行完成'}：${scene.name}`);
      addActionLog(`蓝牙创想室「${scene.name}」执行成功`, 'ok');
      return true;
    }
    if (finalResult.startsWith('stopped@')) {
      showToast(`已停止「${scene.name}」`);
    }
    return false;
  }

  /* ---------------- 自动 RSSI 信号触发引擎 ---------------- */
  function evaluateAutoTriggers(snap) {
    // 钥匙卡片接管自动操作，避免两个监听器在同一轮内重复发送或相互覆盖。
    if (!snap.hasKey || snap.automaticKeyControl) return;
    const now = Date.now();
    const validRssi = snap.connected && typeof snap.rssi === 'number' && snap.rssi < 0 && snap.rssi !== 127;
    const dk = getDkApi();

    for (const scene of scenes) {
      const tr = scene.trigger;
      if (!tr || tr.mode === 'manual' || !tr.enabled) continue;

      let rt = triggerRuntime.get(scene.id);
      if (!rt) {
        rt = { armed: true, awayStreak: 0, lastFiredAt: 0 };
        triggerRuntime.set(scene.id, rt);
      }

      if (!validRssi) {
        rt.awayStreak = 0;
        continue;
      }

      const rssi = snap.rssi;
      const threshold = tr.rssiDbm;
      // 跨场景互斥冷却：刚触发靠近/离开后的 15 秒内禁止反方向自动场景冲突
      const crossBlocked = lastGlobalAutoMode && lastGlobalAutoMode !== tr.mode && (now - lastGlobalAutoFiredAt < AUTO_COOLDOWN_MS);

      if (tr.mode === 'near') {
        if (rssi <= threshold - HYSTERESIS_DBM) {
          rt.armed = true;
        } else if (rssi >= threshold && rt.armed && !runCtx && !pendingAutoCheck && !crossBlocked && now - rt.lastFiredAt >= AUTO_COOLDOWN_MS) {
          pendingAutoCheck = true;
          Promise.resolve(dk?.isDrivingBlocked?.()).then((blocked) => {
            if (blocked || runCtx || !rt.armed) return;
            const fireAt = Date.now();
            rt.armed = false;
            rt.lastFiredAt = fireAt;
            lastGlobalAutoFiredAt = fireAt;
            lastGlobalAutoMode = 'near';
            void run(scene.id, { auto: true });
          }).catch(() => {
            if (runCtx || !rt.armed) return;
            const fireAt = Date.now();
            rt.armed = false;
            rt.lastFiredAt = fireAt;
            lastGlobalAutoFiredAt = fireAt;
            lastGlobalAutoMode = 'near';
            void run(scene.id, { auto: true });
          }).finally(() => {
            pendingAutoCheck = false;
          });
          break;
        }
      } else if (tr.mode === 'away') {
        if (rssi >= threshold + HYSTERESIS_DBM) {
          rt.armed = true;
          rt.awayStreak = 0;
        } else if (rssi <= threshold) {
          rt.awayStreak += 1;
          if (rt.awayStreak >= AWAY_TICKS_REQUIRED && rt.armed && !runCtx && !pendingAutoCheck && !crossBlocked && now - rt.lastFiredAt >= AUTO_COOLDOWN_MS) {
            pendingAutoCheck = true;
            Promise.resolve(dk?.isDrivingBlocked?.()).then((blocked) => {
              if (blocked || runCtx || !rt.armed) return;
              const fireAt = Date.now();
              rt.armed = false;
              rt.awayStreak = 0;
              rt.lastFiredAt = fireAt;
              lastGlobalAutoFiredAt = fireAt;
              lastGlobalAutoMode = 'away';
              void run(scene.id, { auto: true });
            }).catch(() => {
              if (runCtx || !rt.armed) return;
              const fireAt = Date.now();
              rt.armed = false;
              rt.awayStreak = 0;
              rt.lastFiredAt = fireAt;
              lastGlobalAutoFiredAt = fireAt;
              lastGlobalAutoMode = 'away';
              void run(scene.id, { auto: true });
            }).finally(() => {
              pendingAutoCheck = false;
            });
            break;
          }
        } else {
          rt.awayStreak = 0;
        }
      }
    }
  }

  /* ---------------- 弹层控制 ---------------- */
  function open(mode = 'list', sceneToEdit = null) {
    const backdrop = $('bleSceneBackdrop');
    if (!backdrop) return;
    sheetOpen = true;
    if (mode === 'edit') {
      startEdit(sceneToEdit);
    } else {
      sheetMode = 'list';
      editDraft = null;
      expandedDelayIdx = -1;
      customDelayOpen = false;
    }
    backdrop.hidden = false;
    requestAnimationFrame(() => backdrop.classList.add('is-open'));
    syncRssiDemand();
    renderAll();
  }

  function close() {
    const backdrop = $('bleSceneBackdrop');
    if (!backdrop) return;
    sheetOpen = false;
    backdrop.classList.remove('is-open');
    setTimeout(() => {
      if (!sheetOpen) backdrop.hidden = true;
    }, 220);
    syncRssiDemand();
  }

  function startEdit(scene = null) {
    sheetMode = 'edit';
    expandedDelayIdx = -1;
    customDelayOpen = false;
    if (scene) {
      editDraft = JSON.parse(JSON.stringify(scene));
      editDraft._isNew = false;
    } else {
      editDraft = {
        id: `scene_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
        name: '',
        trigger: { mode: 'manual', rssiDbm: -68, enabled: false },
        steps: [{ type: 'bleUnlock' }],
        lastRun: '',
        lastResult: '',
        _isNew: true,
      };
    }
    renderSheet();
  }

  /* ---------------- 渲染：入口（车控快轨 + 我的 Bento） ---------------- */
  function renderEntries() {
    const rail = $('bleSceneRail');
    const railStatus = $('bleSceneRailStatus');
    const bentoSub = $('bleStudioBentoSub');
    const validRssi = bleState.connected && typeof bleState.rssi === 'number';

    if (railStatus) {
      if (!bleState.hasKey) {
        railStatus.textContent = '待导入钥匙';
        railStatus.className = 'bs-rail-ble';
      } else if (validRssi) {
        railStatus.textContent = `蓝牙直连 ${bleState.rssi} dBm`;
        railStatus.className = 'bs-rail-ble is-on';
      } else if (bleState.connected) {
        railStatus.textContent = '蓝牙已连';
        railStatus.className = 'bs-rail-ble is-on';
      } else {
        railStatus.textContent = '蓝牙待机';
        railStatus.className = 'bs-rail-ble';
      }
    }

    if (bentoSub) {
      const autoCount = scenes.filter((s) => s.trigger && s.trigger.mode !== 'manual' && s.trigger.enabled).length;
      if (runCtx) {
        const runningScene = scenes.find((s) => s.id === runCtx.sceneId);
        bentoSub.textContent = `执行中 · ${runningScene ? runningScene.name : ''}`;
      } else if (autoCount > 0 && bleState.automaticKeyControl) {
        bentoSub.textContent = '钥匙优先 · 自动场景暂停';
      } else if (autoCount > 0) {
        bentoSub.textContent = `${scenes.length} 个场景 · ${autoCount} 个自动监听`;
      } else {
        bentoSub.textContent = `${scenes.length} 个蓝牙场景`;
      }
    }

    if (!rail) return;
    const pills = scenes.slice(0, 8).map((s) => {
      const isRunning = Boolean(runCtx && runCtx.sceneId === s.id);
      const isAutoOn = s.trigger.mode !== 'manual' && s.trigger.enabled;
      const firstType = s.steps[0]?.type || 'bleUnlock';
      let badgeHtml = '';
      let progressPct = 0;

      if (isRunning) {
        if (runCtx.delayTotal > 0) {
          badgeHtml = `<span class="bs-pill-badge is-live">${runCtx.delayLeft}s</span>`;
          progressPct = Math.round(((runCtx.delayTotal - runCtx.delayLeft) / runCtx.delayTotal) * 100);
        } else {
          badgeHtml = `<span class="bs-pill-badge is-live">${runCtx.stepIndex + 1}/${runCtx.totalSteps}</span>`;
          progressPct = Math.round(((runCtx.stepIndex + 0.5) / Math.max(1, runCtx.totalSteps)) * 100);
        }
      } else if (s.trigger.mode !== 'manual') {
        const sym = s.trigger.mode === 'near' ? '≥' : '≤';
        badgeHtml = `<span class="bs-pill-badge${isAutoOn ? ' is-auto' : ''}">${sym}${s.trigger.rssiDbm}</span>`;
      }

      return `
        <button type="button" class="bs-rail-pill${isRunning ? ' is-running' : ''}${isAutoOn ? ' is-auto-on' : ''}" data-bs-rail-id="${escHtml(s.id)}">
          <span class="bs-pill-ico">${s.trigger.mode !== 'manual' ? ICONS.signal : stepIcon(firstType)}</span>
          <span class="bs-pill-name">${escHtml(s.name)}</span>
          ${badgeHtml}
          ${isRunning ? `<span class="bs-pill-prog" style="width:${Math.max(10, progressPct)}%"></span>` : ''}
        </button>`;
    }).join('');

    rail.innerHTML = `${pills}
      <button type="button" class="bs-rail-pill bs-rail-add" data-bs-open-edit="1">
        <span>+ 编排</span>
      </button>`;
  }

  /* ---------------- 渲染：底部抽屉（列表态 / 编辑态） ---------------- */
  function renderSheetTelemetry() {
    const validRssi = bleState.connected && typeof bleState.rssi === 'number';
    if (!bleState.hasKey) {
      return '<div class="bs-telemetry is-warn"><span class="bs-dot"></span><span>尚未导入蓝牙数字钥匙 · 请先在「我的」完成导入</span></div>';
    }
    if (validRssi) {
      return `<div class="bs-telemetry is-ok"><span class="bs-dot"></span><span>蓝牙钥匙已连接 · 实时信号 ${bleState.rssi} dBm · 本地零延迟</span></div>`;
    }
    if (bleState.connected) {
      return '<div class="bs-telemetry is-ok"><span class="bs-dot"></span><span>蓝牙钥匙已连接 · 本地协议就绪</span></div>';
    }
    if (bleState.phase === 'bt-off') {
      return '<div class="bs-telemetry is-warn"><span class="bs-dot"></span><span>系统蓝牙已关闭 · 请先开启蓝牙</span></div>';
    }
    return '<div class="bs-telemetry"><span class="bs-dot"></span><span>蓝牙待命 · 靠近车辆自动建链或点击场景直连</span></div>';
  }

  function renderGaugeBar(scene) {
    const tr = scene.trigger;
    const threshPct = rssiToPercent(tr.rssiDbm);
    const hasLive = bleState.connected && typeof bleState.rssi === 'number';
    const livePct = hasLive ? rssiToPercent(bleState.rssi) : null;
    const isNear = tr.mode === 'near';

    let deltaText = `${describeDistance(tr.rssiDbm)}`;
    let inZone = false;
    if (hasLive) {
      if (isNear) {
        if (bleState.rssi >= tr.rssiDbm) {
          inZone = true;
          deltaText = '已在触发范围内';
        } else {
          deltaText = `差 ${tr.rssiDbm - bleState.rssi} dBm 触发`;
        }
      } else {
        if (bleState.rssi <= tr.rssiDbm) {
          inZone = true;
          deltaText = '已低于离开阈值';
        } else {
          deltaText = `再远离 ${bleState.rssi - tr.rssiDbm} dBm 触发`;
        }
      }
    }

    const fillStyle = isNear
      ? `left:0;width:${threshPct}%`
      : `left:${threshPct}%;width:${100 - threshPct}%`;

    return `
      <div class="bs-gauge-box">
        <div class="bs-gauge-track">
          <div class="bs-gauge-zone ${isNear ? 'is-near' : 'is-away'}" style="${fillStyle}"></div>
          <span class="bs-gauge-tick" style="left:${threshPct}%">
            <em class="bs-gauge-tick-label">${tr.rssiDbm} dBm</em>
          </span>
          ${livePct !== null ? `<span class="bs-gauge-car${inZone ? ' is-in' : ''}" style="left:${livePct}%"><em class="bs-gauge-car-label">${bleState.rssi} dBm</em></span>` : ''}
        </div>
        <span class="bs-gauge-delta${inZone ? ' is-in' : ''}">${escHtml(deltaText)}</span>
      </div>`;
  }

  function renderNodePipeline(scene, isRunning) {
    return scene.steps.map((step, idx) => {
      let cls = 'bs-node';
      let ico = stepIcon(step.type);
      let label = stepLabel(step);

      if (isRunning) {
        if (idx < runCtx.stepIndex) {
          cls += ' is-done';
          ico = ICONS.check;
        } else if (idx === runCtx.stepIndex) {
          cls += ' is-active';
          if (step.type === 'delay' && runCtx.delayTotal > 0) {
            label = `等待 ${runCtx.delayLeft}s / ${runCtx.delayTotal}s`;
          }
        } else {
          cls += ' is-pending';
        }
      }

      const lineCls = isRunning && idx < runCtx.stepIndex ? 'bs-arrow is-done' : 'bs-arrow';
      const connector = idx < scene.steps.length - 1 ? `<span class="${lineCls}" aria-hidden="true">→</span>` : '';
      return `<span class="${cls}"><span class="bs-node-ico">${ico}</span><span>${escHtml(label)}</span></span>${connector}`;
    }).join('');
  }

  function renderListView() {
    const cardsHtml = scenes.length
      ? scenes.map((s) => {
          const isRunning = Boolean(runCtx && runCtx.sceneId === s.id);
          const isAuto = s.trigger.mode !== 'manual';
          const isAutoOn = isAuto && s.trigger.enabled;
          const trigBadge = isAuto
            ? `<span class="bs-trig-pill ${s.trigger.mode === 'near' ? 'is-near' : 'is-away'}">${s.trigger.mode === 'near' ? '靠近 ≥' : '离开 ≤'} ${s.trigger.rssiDbm} dBm</span>`
            : '';
          const runBadge = isRunning ? '<span class="bs-run-pill">执行中</span>' : '';

          let rightCtrl = '';
          if (isRunning) {
            rightCtrl = `<button type="button" class="bs-stop-btn" data-bs-stop="1">${ICONS.stop}<span>停止</span></button>`;
          } else if (isAuto) {
            rightCtrl = `
              <label class="dk-toggle dk-toggle-sm bs-auto-toggle" aria-label="启用自动触发">
                <input type="checkbox" data-bs-toggle-auto="${escHtml(s.id)}" ${isAutoOn ? 'checked' : ''}>
                <span class="dk-toggle-track" aria-hidden="true"></span>
              </label>`;
          } else {
            rightCtrl = `<button type="button" class="bs-play-btn" data-bs-run="${escHtml(s.id)}">${ICONS.play}<span>运行</span></button>`;
          }

          let footHtml = '';
          if (isRunning) {
            const cur = s.steps[runCtx.stepIndex];
            const desc = cur && cur.type === 'delay'
              ? `正在执行第 ${runCtx.stepIndex + 1} 步 · 倒计时 ${runCtx.delayLeft}s 后自动继续`
              : `正在执行第 ${runCtx.stepIndex + 1} 步 · ${cur ? stepLabel(cur) : ''}`;
            footHtml = `<div class="bs-card-foot is-live">${escHtml(desc)}</div>`;
          } else {
            const lastTime = formatLastRun(s.lastRun);
            const lastRes = formatResultLabel(s.lastResult);
            const dotCls = s.lastResult === 'ok' ? 'is-ok' : (s.lastResult.startsWith('failed') ? 'is-err' : '');
            const meta = lastTime
              ? `<span class="bs-meta-txt"><i class="bs-meta-dot ${dotCls}"></i>上次${isAuto ? '触发' : '运行'} ${escHtml(lastTime)} · ${escHtml(lastRes)}</span>`
              : `<span class="bs-meta-txt">点击卡片编辑 · 长按可删除</span>`;
            const testBtn = isAuto
              ? `<button type="button" class="bs-test-btn" data-bs-run="${escHtml(s.id)}">试跑</button>`
              : '';
            footHtml = `<div class="bs-card-foot">${meta}${testBtn}</div>`;
          }

          return `
            <div class="bs-card${isRunning ? ' is-running' : ''}${isAutoOn ? ' is-auto-on' : ''}" data-bs-card="${escHtml(s.id)}">
              <div class="bs-card-head">
                <div class="bs-card-title-wrap">
                  <span class="bs-card-title">${escHtml(s.name)}</span>
                  ${trigBadge}${runBadge}
                </div>
                ${rightCtrl}
              </div>
              ${isAuto ? renderGaugeBar(s) : ''}
              <div class="bs-pipeline">${renderNodePipeline(s, isRunning)}</div>
              ${footHtml}
            </div>`;
        }).join('')
      : `<div class="bs-empty">
          <div class="bs-empty-title">还没有蓝牙场景</div>
          <div class="bs-empty-sub">点击右上角「+ 新建」，自由编排蓝牙解锁、延时与信号距离自动触发</div>
        </div>`;

    return `
      <div class="bs-sheet-head">
        <div class="bs-title-block">
          <div class="bs-title-row">
            <span class="bs-brand-ico" aria-hidden="true">${ICONS.signal}</span>
            <span class="bs-sheet-title">蓝牙创想室</span>
          </div>
          ${renderSheetTelemetry()}
        </div>
        <div class="bs-head-actions">
          <button type="button" class="bs-new-btn" data-bs-new="1">+ 新建</button>
          <button type="button" class="bs-close-btn" data-bs-close="1" aria-label="关闭">×</button>
        </div>
      </div>
      <div class="bs-sheet-body">${cardsHtml}</div>
      <div class="bs-sheet-hint">滑动设定蓝牙信号距离 · 纯本地 BLE 协议顺序执行 · 长按卡片可删除</div>
    `;
  }

  function renderEditorView() {
    const d = editDraft;
    if (!d) return '';
    const tr = d.trigger;
    const isSignal = tr.mode !== 'manual';
    const absDbm = Math.round(Math.abs(tr.rssiDbm));
    const pct = rssiToPercent(tr.rssiDbm);
    const hasLive = bleState.connected && typeof bleState.rssi === 'number';
    const livePct = hasLive ? rssiToPercent(bleState.rssi) : null;
    const liveInZone = hasLive && (tr.mode === 'near' ? bleState.rssi >= tr.rssiDbm : bleState.rssi <= tr.rssiDbm);

    const sliderBlock = isSignal ? `
      <div class="bs-rssi-readout">
        <div class="bs-rssi-main">
          <span class="bs-rssi-num" id="bsEditorDbmVal">${tr.rssiDbm}</span>
          <span class="bs-rssi-unit">dBm</span>
          <span class="bs-rssi-dist" id="bsEditorDistVal">${escHtml(describeDistance(tr.rssiDbm))}</span>
        </div>
        <span class="bs-live-car-chip${hasLive ? ' is-on' : ''}" id="bsEditorLiveChip">
          <i></i>${hasLive ? `当前车信号 ${bleState.rssi} dBm` : '等待车辆信号'}
        </span>
      </div>
      <div class="bs-slider-labels">
        <span>近 -40</span>
        <span>远 -110</span>
      </div>
      <div class="bs-slider-stage">
        <input type="range" class="dk-slider bs-rssi-slider ${tr.mode === 'away' ? 'is-away' : 'is-near'}" id="bsEditorRssiSlider"
          min="${RSSI_ABS_MIN}" max="${RSSI_ABS_MAX}" step="1" value="${absDbm}" style="--fill:${pct}%"
          aria-label="蓝牙信号触发距离">
        <span class="bs-editor-car-dot${liveInZone ? ' is-in' : ''}" id="bsEditorCarDot" ${livePct === null ? 'hidden' : `style="left:${livePct}%"`}>
          <em>车</em>
        </span>
      </div>
      <div class="bs-rssi-caption" id="bsEditorRssiCaption">
        ${tr.mode === 'near'
          ? `当手机靠近车辆、信号强于 ${tr.rssiDbm} dBm 时自动按序执行`
          : `当手机离开车辆、信号连续弱于 ${tr.rssiDbm} dBm 时自动按序执行`}
      </div>` : `
      <div class="bs-rssi-caption">点击车控页快捷胶囊或创想室「运行」按钮时立即顺序执行</div>`;

    const stepsHtml = d.steps.map((step, idx) => {
      const isDelay = step.type === 'delay';
      const isExpanded = isDelay && expandedDelayIdx === idx;
      const delayEditor = isExpanded ? `
        <div class="bs-delay-presets">
          ${DELAY_PRESETS.map((sec) => `<button type="button" class="bs-sec-pill${step.seconds === sec && !customDelayOpen ? ' is-active' : ''}" data-bs-delay-set="${idx}:${sec}">${sec}秒</button>`).join('')}
          <button type="button" class="bs-sec-pill${customDelayOpen || !DELAY_PRESETS.includes(step.seconds) ? ' is-active' : ''}" data-bs-delay-custom="${idx}">自定义</button>
        </div>
        ${customDelayOpen || !DELAY_PRESETS.includes(step.seconds) ? `
          <div class="bs-delay-custom-row">
            <input type="number" class="bs-delay-input" data-bs-delay-input="${idx}" min="1" max="600" inputmode="numeric" value="${step.seconds}" placeholder="1-600 秒">
            <span class="bs-delay-unit">秒（1–600）</span>
          </div>` : ''}` : '';

      const connector = idx < d.steps.length - 1
        ? '<div class="bs-step-link" aria-hidden="true"><span>↓</span></div>'
        : '';

      return `
        <div class="bs-step-card${isExpanded ? ' is-selected' : ''}" data-bs-step-idx="${idx}">
          <div class="bs-step-row">
            <span class="bs-drag-handle" data-bs-drag="${idx}" title="拖动排序" aria-label="拖动排序">${ICONS.grip}</span>
            <span class="bs-step-num">${idx + 1}</span>
            <span class="bs-step-ico is-${step.type}">${stepIcon(step.type)}</span>
            <div class="bs-step-copy" ${isDelay ? `data-bs-toggle-delay="${idx}"` : ''}>
              <div class="bs-step-title-line">
                <span class="bs-step-name">${step.type === 'delay' ? '等待延时' : stepLabel(step)}</span>
                ${isDelay ? `<span class="bs-step-sec-tag">${step.seconds} 秒</span>` : ''}
              </div>
              <div class="bs-step-sub">${stepSubLabel(step)}</div>
            </div>
            <button type="button" class="bs-step-del" data-bs-del-step="${idx}" aria-label="删除步骤">×</button>
          </div>
          ${delayEditor}
        </div>
        ${connector}`;
    }).join('');

    return `
      <div class="bs-edit-head">
        <button type="button" class="bs-txt-btn" data-bs-edit-cancel="1">取消</button>
        <span class="bs-edit-title">${d._isNew ? '新建场景' : '编辑场景'}</span>
        <button type="button" class="bs-save-btn" data-bs-edit-save="1">保存</button>
      </div>
      <div class="bs-sheet-body bs-edit-body">
        <div class="bs-field-label">场景名称</div>
        <div class="bs-name-box">
          <input type="text" id="bsEditorName" class="bs-name-input" maxlength="24" placeholder="例如：靠近自动迎宾 / 临时下车" value="${escHtml(d.name)}">
          ${d.name ? '<button type="button" class="bs-name-clear" data-bs-clear-name="1" aria-label="清空">×</button>' : ''}
        </div>

        <div class="bs-trigger-box${isSignal ? ' is-signal' : ''}">
          <div class="bs-trigger-head">
            <span class="bs-trigger-title">触发方式 · 蓝牙信号距离</span>
            ${isSignal ? `<button type="button" class="bs-snap-btn" data-bs-snap-rssi="1"${hasLive ? '' : ' disabled'}>设为当前距离</button>` : ''}
          </div>
          <div class="bs-seg-row" role="tablist">
            <button type="button" class="bs-seg-btn${tr.mode === 'manual' ? ' is-active' : ''}" data-bs-trig-mode="manual">手动触发</button>
            <button type="button" class="bs-seg-btn${tr.mode === 'near' ? ' is-active' : ''}" data-bs-trig-mode="near">靠近触发</button>
            <button type="button" class="bs-seg-btn${tr.mode === 'away' ? ' is-active' : ''}" data-bs-trig-mode="away">离开触发</button>
          </div>
          ${sliderBlock}
        </div>

        <div class="bs-flow-head">
          <span class="bs-flow-title">动作流程 · ${d.steps.length}/${MAX_STEPS} 步</span>
          <span class="bs-flow-hint">↕ 拖动排序</span>
        </div>
        <div class="bs-step-list" id="bsStepList">${stepsHtml}</div>

        ${!d._isNew ? `<button type="button" class="bs-delete-scene-btn" data-bs-delete-scene="${escHtml(d.id)}">删除该场景</button>` : ''}
      </div>

      <div class="bs-tray">
        <div class="bs-tray-label">添加动作积木</div>
        <div class="bs-tray-grid">
          ${[
            ['bleUnlock', '+ 蓝牙解锁'],
            ['bleLock', '+ 蓝牙上锁'],
            ['delay', '+ 等待延时'],
            ['bleOpenWindows', '+ 蓝牙降窗'],
            ['bleCloseWindows', '+ 蓝牙升窗'],
            ['bleOpenTrunk', '+ 蓝牙尾门'],
            ['bleStart', '+ 蓝牙启动'],
            ['bleStop', '+ 蓝牙熄火'],
          ].filter(([type]) => {
            const feat = BLE_ACTION_STEPS[type]?.feature;
            return !feat || !window.BuickVehicleFeatures || window.BuickVehicleFeatures.has(feat);
          }).map(([type, text]) => `<button type="button" class="bs-tray-btn" data-bs-add-step="${type}">${stepIcon(type)}<span>${text}</span></button>`).join('')}
        </div>
      </div>
    `;
  }

  function renderSheet() {
    const sheet = $('bleSceneSheet');
    if (!sheet || !sheetOpen) return;
    // 编辑模式下若用户正在输入框打字，仅局部更新实时信号，避免打断输入法焦点
    const active = document.activeElement;
    if (sheetMode === 'edit' && active && (active.id === 'bsEditorName' || active.classList.contains('bs-delay-input'))) {
      updateEditorLiveRssiOnly();
      return;
    }
    sheet.innerHTML = `<div class="bs-handle" aria-hidden="true"></div>${sheetMode === 'edit' ? renderEditorView() : renderListView()}`;
  }

  function updateEditorLiveRssiOnly() {
    if (!editDraft || editDraft.trigger.mode === 'manual') return;
    const hasLive = bleState.connected && typeof bleState.rssi === 'number';
    const chip = $('bsEditorLiveChip');
    const dot = $('bsEditorCarDot');
    if (chip) {
      chip.classList.toggle('is-on', hasLive);
      chip.innerHTML = `<i></i>${hasLive ? `当前车信号 ${bleState.rssi} dBm` : '等待车辆信号'}`;
    }
    if (dot) {
      if (hasLive) {
        const liveInZone = editDraft.trigger.mode === 'near'
          ? bleState.rssi >= editDraft.trigger.rssiDbm
          : bleState.rssi <= editDraft.trigger.rssiDbm;
        dot.hidden = false;
        dot.style.left = `${rssiToPercent(bleState.rssi)}%`;
        dot.classList.toggle('is-in', liveInZone);
      } else {
        dot.hidden = true;
      }
    }
  }

  function renderAll() {
    renderEntries();
    renderSheet();
  }

  /* ---------------- 拖拽排序（兼容 iOS WKWebView & Android WebView） ---------------- */
  let dragState = null;
  function beginStepDrag(e, handle) {
    const idx = Number(handle.getAttribute('data-bs-drag'));
    const listEl = $('bsStepList');
    if (!editDraft || !listEl || !Number.isInteger(idx)) return;
    e.preventDefault();
    const cards = Array.from(listEl.querySelectorAll('.bs-step-card'));
    const card = cards[idx];
    if (!card) return;
    card.classList.add('is-dragging');
    dragState = { idx, startY: e.clientY, curIdx: idx };

    const onMove = (ev) => {
      if (!dragState) return;
      ev.preventDefault();
      const y = ev.clientY;
      const freshCards = Array.from(listEl.querySelectorAll('.bs-step-card'));
      let targetIdx = dragState.curIdx;
      for (let i = 0; i < freshCards.length; i += 1) {
        const r = freshCards[i].getBoundingClientRect();
        if (y >= r.top && y <= r.bottom) {
          targetIdx = i;
          break;
        }
      }
      if (targetIdx !== dragState.curIdx) {
        const [moved] = editDraft.steps.splice(dragState.curIdx, 1);
        editDraft.steps.splice(targetIdx, 0, moved);
        if (expandedDelayIdx === dragState.curIdx) expandedDelayIdx = targetIdx;
        dragState.curIdx = targetIdx;
        renderSheet();
        const newCards = Array.from(($('bsStepList')?.querySelectorAll('.bs-step-card')) || []);
        newCards[targetIdx]?.classList.add('is-dragging');
      }
    };

    const onEnd = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      dragState = null;
      renderSheet();
    };

    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  }

  /* ---------------- 长按删除（列表卡片） ---------------- */
  let longPressTimer = null;
  let longPressTriggered = false;
  let longPressOrigin = null;

  function cancelLongPress() {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    longPressOrigin = null;
  }

  /* ---------------- 事件委托绑定 ---------------- */
  function bindEvents() {
    $('bleSceneManageBtn')?.addEventListener('click', () => open('list'));
    $('bleStudioBentoBtn')?.addEventListener('click', () => open('list'));

    // 车控页顶部快捷场景胶囊点击
    $('bleSceneRail')?.addEventListener('click', (e) => {
      const addBtn = e.target.closest('[data-bs-open-edit]');
      if (addBtn) { open('edit', null); return; }
      const pill = e.target.closest('[data-bs-rail-id]');
      if (!pill) return;
      const id = pill.getAttribute('data-bs-rail-id');
      if (runCtx && runCtx.sceneId === id) {
        stop();
        return;
      }
      const scene = scenes.find((s) => s.id === id);
      if (!scene) return;
      if (scene.trigger.mode !== 'manual') {
        open('list');
      } else {
        void run(id);
      }
    });

    // 底部抽屉遮罩点击关闭
    const backdrop = $('bleSceneBackdrop');
    backdrop?.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });

    const sheet = $('bleSceneSheet');
    if (!sheet) return;

    // 拖拽手柄 + 长按删除监听
    sheet.addEventListener('pointerdown', (e) => {
      const handle = e.target.closest('[data-bs-drag]');
      if (handle && sheetMode === 'edit') {
        beginStepDrag(e, handle);
        return;
      }
      if (sheetMode !== 'list') return;
      if (e.target.closest('button, label, input')) return;
      const card = e.target.closest('[data-bs-card]');
      if (!card) return;
      const id = card.getAttribute('data-bs-card');
      longPressTriggered = false;
      longPressOrigin = { x: e.clientX, y: e.clientY };
      longPressTimer = setTimeout(() => {
        longPressTriggered = true;
        const target = scenes.find((s) => s.id === id);
        if (!target) return;
        if (window.confirm(`确定删除蓝牙场景「${target.name}」吗？`)) {
          remove(id);
          showToast(`已删除「${target.name}」`);
        }
      }, 620);
    });

    sheet.addEventListener('pointermove', (e) => {
      if (!longPressOrigin) return;
      if (Math.hypot(e.clientX - longPressOrigin.x, e.clientY - longPressOrigin.y) > 10) {
        cancelLongPress();
      }
    });
    sheet.addEventListener('pointerup', cancelLongPress);
    sheet.addEventListener('pointercancel', cancelLongPress);

    // 输入类交互（名字、滑条、自定义秒数）
    sheet.addEventListener('input', (e) => {
      if (!editDraft) return;
      if (e.target.id === 'bsEditorName') {
        editDraft.name = e.target.value;
        return;
      }
      if (e.target.id === 'bsEditorRssiSlider') {
        const abs = clamp(e.target.value, RSSI_ABS_MIN, RSSI_ABS_MAX, 68);
        editDraft.trigger.rssiDbm = -abs;
        const pct = rssiToPercent(-abs);
        e.target.style.setProperty('--fill', `${pct}%`);
        const numEl = $('bsEditorDbmVal');
        const distEl = $('bsEditorDistVal');
        const capEl = $('bsEditorRssiCaption');
        if (numEl) numEl.textContent = String(-abs);
        if (distEl) distEl.textContent = describeDistance(-abs);
        if (capEl) {
          capEl.textContent = editDraft.trigger.mode === 'near'
            ? `当手机靠近车辆、信号强于 ${-abs} dBm 时自动按序执行`
            : `当手机离开车辆、信号连续弱于 ${-abs} dBm 时自动按序执行`;
        }
        updateEditorLiveRssiOnly();
        return;
      }
      const delayIdx = e.target.getAttribute('data-bs-delay-input');
      if (delayIdx !== null) {
        const idx = Number(delayIdx);
        const step = editDraft.steps[idx];
        if (step && step.type === 'delay') {
          const val = clamp(e.target.value, 1, 600, step.seconds);
          step.seconds = val;
          const card = e.target.closest('.bs-step-card');
          const tag = card?.querySelector('.bs-step-sec-tag');
          const sub = card?.querySelector('.bs-step-sub');
          if (tag) tag.textContent = `${val} 秒`;
          if (sub) sub.textContent = stepSubLabel(step);
        }
      }
    });

    // 自动触发开关切换
    sheet.addEventListener('change', async (e) => {
      const id = e.target.getAttribute('data-bs-toggle-auto');
      if (!id) return;
      const scene = scenes.find((s) => s.id === id);
      if (!scene) return;
      const wantOn = Boolean(e.target.checked);
      const dk = getDkApi();
      const ready = dk && typeof dk.bleReadyState === 'function' ? dk.bleReadyState() : bleState;
      if (wantOn && !ready.hasKey) {
        e.target.checked = false;
        showToast('请先在「我的」导入蓝牙数字钥匙');
        return;
      }
      scene.trigger.enabled = wantOn;
      triggerRuntime.delete(scene.id);
      persistScenes();
      if (wantOn && dk && typeof dk.ensureKeyEnabled === 'function') {
        await dk.ensureKeyEnabled().catch(() => {});
      }
      syncRssiDemand();
      renderAll();
      showToast(wantOn
        ? `已开启「${scene.name}」（${scene.trigger.mode === 'near' ? '靠近 ≥' : '离开 ≤'} ${scene.trigger.rssiDbm} dBm）`
        : `已关闭「${scene.name}」自动触发`);
    });

    // 按钮点击事件委托
    sheet.addEventListener('click', (e) => {
      if (e.target.closest('[data-bs-close]')) { close(); return; }
      if (e.target.closest('[data-bs-new]')) { startEdit(null); return; }
      if (e.target.closest('[data-bs-stop]')) { stop(); return; }

      const runBtn = e.target.closest('[data-bs-run]');
      if (runBtn) {
        e.stopPropagation();
        void run(runBtn.getAttribute('data-bs-run'));
        return;
      }

      // 编辑页事件
      if (e.target.closest('[data-bs-edit-cancel]')) {
        sheetMode = 'list';
        editDraft = null;
        renderSheet();
        return;
      }
      if (e.target.closest('[data-bs-edit-save]')) {
        if (!editDraft) return;
        const nameInput = $('bsEditorName');
        const name = String(nameInput ? nameInput.value : editDraft.name).trim();
        if (!name) {
          showToast('请输入场景名称');
          nameInput?.focus();
          return;
        }
        if (!editDraft.steps.length) {
          showToast('请至少添加 1 个蓝牙动作步骤');
          return;
        }
        editDraft.name = name;
        // 新建信号触发场景时，若已导入钥匙则默认自动开启监听
        if (editDraft._isNew && editDraft.trigger.mode !== 'manual' && bleState.hasKey) {
          editDraft.trigger.enabled = true;
          void getDkApi()?.ensureKeyEnabled?.().catch(() => {});
        }
        try {
          save(editDraft);
          sheetMode = 'list';
          editDraft = null;
          renderSheet();
          showToast(`已保存场景「${name}」`);
        } catch (err) {
          showToast(String(err?.message || err));
        }
        return;
      }
      if (e.target.closest('[data-bs-clear-name]')) {
        if (!editDraft) return;
        editDraft.name = '';
        renderSheet();
        $('bsEditorName')?.focus();
        return;
      }

      const trigBtn = e.target.closest('[data-bs-trig-mode]');
      if (trigBtn && editDraft) {
        const mode = trigBtn.getAttribute('data-bs-trig-mode');
        editDraft.trigger.mode = mode;
        if (mode === 'near' && editDraft.trigger.rssiDbm < -85) editDraft.trigger.rssiDbm = -68;
        if (mode === 'away' && editDraft.trigger.rssiDbm > -80) editDraft.trigger.rssiDbm = -95;
        if (mode === 'manual') editDraft.trigger.enabled = false;
        renderSheet();
        return;
      }

      if (e.target.closest('[data-bs-snap-rssi]') && editDraft) {
        if (bleState.connected && typeof bleState.rssi === 'number') {
          editDraft.trigger.rssiDbm = clampRssiDbm(bleState.rssi, editDraft.trigger.rssiDbm);
          renderSheet();
          showToast(`已将触发距离设为当前实测 ${editDraft.trigger.rssiDbm} dBm`);
        } else {
          showToast('尚未获取到实时车辆信号，请靠近车辆');
        }
        return;
      }

      const addStepBtn = e.target.closest('[data-bs-add-step]');
      if (addStepBtn && editDraft) {
        if (editDraft.steps.length >= MAX_STEPS) {
          showToast(`每个场景最多添加 ${MAX_STEPS} 步`);
          return;
        }
        const type = addStepBtn.getAttribute('data-bs-add-step');
        const step = type === 'delay' ? { type: 'delay', seconds: 30 } : { type };
        editDraft.steps.push(step);
        if (type === 'delay') {
          expandedDelayIdx = editDraft.steps.length - 1;
          customDelayOpen = false;
        }
        renderSheet();
        return;
      }

      const delStepBtn = e.target.closest('[data-bs-del-step]');
      if (delStepBtn && editDraft) {
        const idx = Number(delStepBtn.getAttribute('data-bs-del-step'));
        if (editDraft.steps.length <= 1) {
          showToast('至少保留 1 个步骤');
          return;
        }
        editDraft.steps.splice(idx, 1);
        if (expandedDelayIdx === idx) expandedDelayIdx = -1;
        else if (expandedDelayIdx > idx) expandedDelayIdx -= 1;
        renderSheet();
        return;
      }

      const toggleDelay = e.target.closest('[data-bs-toggle-delay]');
      if (toggleDelay && editDraft) {
        const idx = Number(toggleDelay.getAttribute('data-bs-toggle-delay'));
        expandedDelayIdx = expandedDelayIdx === idx ? -1 : idx;
        customDelayOpen = false;
        renderSheet();
        return;
      }

      const delaySet = e.target.closest('[data-bs-delay-set]');
      if (delaySet && editDraft) {
        const [idxStr, secStr] = delaySet.getAttribute('data-bs-delay-set').split(':');
        const step = editDraft.steps[Number(idxStr)];
        if (step && step.type === 'delay') {
          step.seconds = clamp(secStr, 1, 600, 30);
          customDelayOpen = false;
          renderSheet();
        }
        return;
      }

      const delayCustom = e.target.closest('[data-bs-delay-custom]');
      if (delayCustom && editDraft) {
        expandedDelayIdx = Number(delayCustom.getAttribute('data-bs-delay-custom'));
        customDelayOpen = true;
        renderSheet();
        sheet.querySelector(`[data-bs-delay-input="${expandedDelayIdx}"]`)?.focus();
        return;
      }

      const delSceneBtn = e.target.closest('[data-bs-delete-scene]');
      if (delSceneBtn && editDraft) {
        const id = delSceneBtn.getAttribute('data-bs-delete-scene');
        const name = editDraft.name || '该场景';
        if (window.confirm(`确定删除蓝牙场景「${name}」吗？`)) {
          remove(id);
          sheetMode = 'list';
          editDraft = null;
          renderSheet();
          showToast(`已删除「${name}」`);
        }
        return;
      }

      // 列表卡片点击进入编辑（忽略刚触发完长按删除的点击）
      if (sheetMode === 'list') {
        if (longPressTriggered) { longPressTriggered = false; return; }
        if (e.target.closest('button, label, input')) return;
        const card = e.target.closest('[data-bs-card]');
        if (!card) return;
        const id = card.getAttribute('data-bs-card');
        if (runCtx && runCtx.sceneId === id) return;
        const target = scenes.find((s) => s.id === id);
        if (target) startEdit(target);
      }
    });
  }

  // 订阅蓝牙钥匙实时状态与 RSSI
  const dk = getDkApi();
  if (dk && typeof dk.subscribeBleState === 'function') {
    dk.subscribeBleState((snap) => {
      bleState = snap;
      evaluateAutoTriggers(snap);
      renderAll();
    });
  }

  bindEvents();
  syncRssiDemand();
  renderAll();

  const api = { list, save, remove, run, stop, open, close };
  window.BleScenes = api;
  return api;
}
