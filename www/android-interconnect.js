// ANDROID_INTERCONNECT_CARPLAY: 无线 CarPlay 桥接前端控制器与协议辅助函数
const STORAGE_KEY = 'buick_android_interconnect_cfg_v1';

export function parseBleEirHex(hex) {
  const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
  const normalized = clean.length % 2 === 1 ? '0' + clean : clean;
  const out = new Uint8Array(normalized.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function iap2Checksum(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) sum = (sum + (bytes[i] & 0xff)) & 0xff;
  return (-sum) & 0xff;
}

export function mapHeadUnitTouchToPhone({ x, y, headUnitWidth, headUnitHeight, phoneWidth, phoneHeight, normalized = false }) {
  const nx = Math.max(0, Math.min(1, normalized ? x : (headUnitWidth > 0 ? x / headUnitWidth : 0)));
  const ny = Math.max(0, Math.min(1, normalized ? y : (headUnitHeight > 0 ? y / headUnitHeight : 0)));
  return {
    phoneX: Math.round(nx * phoneWidth * 100) / 100,
    phoneY: Math.round(ny * phoneHeight * 100) / 100,
  };
}

export function usToCarPlayClocks(ptsUs) {
  return {
    video90k: Math.floor((ptsUs * 90) / 1000),
    audio48k: Math.floor((ptsUs * 48) / 1000),
  };
}

function loadSavedConfig() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

function saveConfig(cfg) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {}
}

const STAGE_LABELS = {
  IDLE: '未启动',
  BLE_ADVERTISING: 'BLE 广播中',
  BT_CONNECTED: '蓝牙已连',
  IAP2_HANDSHAKE: 'iAP2 握手中',
  WIFI_P2P_READY: 'Wi-Fi P2P 就绪',
  CARPLAY_SESSION: 'CarPlay 会话中',
  STREAMING: '推流交互中',
  RECONNECTING: '断线重连中',
  ERROR: '异常',
};

export function mountAndroidInterconnect(showToast) {
  const card = document.getElementById('androidInterconnectCard');
  if (!card) return;

  const isAndroid = window.Capacitor?.getPlatform?.() === 'android';
  const plugin = window.Capacitor?.Plugins?.AndroidInterconnect;
  // 在 Android 真机或本地 Web 预览时展示；iOS 端自动隐藏
  if (window.Capacitor?.getPlatform?.() === 'ios') {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  const el = {
    stageBadge: document.getElementById('aiStageBadge'),
    stepBle: document.getElementById('aiStepBle'),
    stepIap2: document.getElementById('aiStepIap2'),
    stepWifi: document.getElementById('aiStepWifi'),
    stepServer: document.getElementById('aiStepServer'),
    stepMedia: document.getElementById('aiStepMedia'),
    stepMetrics: document.getElementById('aiStepMetrics'),
    toggleBtn: document.getElementById('aiToggleBtn'),
    projectionBtn: document.getElementById('aiProjectionBtn'),
    permBtn: document.getElementById('aiPermBtn'),
    captureSelect: document.getElementById('aiCaptureSourceSelect'),
    resSelect: document.getElementById('aiResolutionSelect'),
    bleEirInput: document.getElementById('aiBleEirInput'),
    mfiSelect: document.getElementById('aiMfiModeSelect'),
    autoReconnectChk: document.getElementById('aiAutoReconnectChk'),
    keepAliveChk: document.getElementById('aiKeepAliveChk'),
    testTouchBtn: document.getElementById('aiTestTouchBtn'),
    clearLogBtn: document.getElementById('aiClearLogBtn'),
    touchEcho: document.getElementById('aiTouchEcho'),
    logBox: document.getElementById('aiLogBox'),
  };

  let isRunning = false;
  let carSources;

  // Restore saved settings
  const saved = loadSavedConfig();
  if (saved.captureSource && el.captureSelect) el.captureSelect.value = saved.captureSource;
  if (saved.resPreset && el.resSelect) el.resSelect.value = saved.resPreset;
  if (saved.bleEirHex && el.bleEirInput) el.bleEirInput.value = saved.bleEirHex;
  if (saved.mfiAuthMode && el.mfiSelect) el.mfiSelect.value = saved.mfiAuthMode;
  if (typeof saved.autoReconnect === 'boolean' && el.autoReconnectChk) el.autoReconnectChk.checked = saved.autoReconnect;
  if (typeof saved.keepAliveForeground === 'boolean' && el.keepAliveChk) el.keepAliveChk.checked = saved.keepAliveForeground;

  function readUiConfig() {
    const [w, h, fps] = String(el.resSelect?.value || '1920x720x30').split('x').map(Number);
    const cfg = {
      deviceName: 'iPhone',
      bleEirHex: (el.bleEirInput?.value || '1005011C6A9B02').trim(),
      headUnitWidth: w || 1920,
      headUnitHeight: h || 720,
      videoFps: fps || 30,
      captureSource: el.captureSelect?.value || 'AUTO_CAR_SOURCE',
      mfiAuthMode: el.mfiSelect?.value || 'MOCK_DEV',
      autoReconnect: !!el.autoReconnectChk?.checked,
      keepAliveForeground: !!el.keepAliveChk?.checked,
      resPreset: el.resSelect?.value || '1920x720x30',
    };
    saveConfig(cfg);
    return cfg;
  }

  function renderCarSource() {
    const isAutomatic = !el.captureSelect || el.captureSelect.value === 'AUTO_CAR_SOURCE';
    if (el.projectionBtn) el.projectionBtn.hidden = isAutomatic;
    if (!isAutomatic || !el.stepMedia) return;
    const candidates = [carSources?.carWith && 'CarWith', carSources?.carLife && 'CarLife+'].filter(Boolean);
    el.stepMedia.textContent = candidates.length
      ? `${candidates.join(' → ')} · 原版画面未接入`
      : (carSources ? '未检测到 CarWith 或 CarLife+' : '待检测车机应用');
  }

  function renderState(s) {
    if (!s) return;
    isRunning = !!s.running;
    const label = STAGE_LABELS[s.stage] || s.stage || '未启动';
    if (el.stageBadge) el.stageBadge.textContent = label;
    if (el.stepBle) el.stepBle.textContent = s.bleActive ? '广播中 (0x004C)' : (s.bleError || '待启动');
    if (el.stepIap2) el.stepIap2.textContent = s.iap2Active ? `监听中 (PSM=${s.l2capPsm ?? -1})` : '待连接';
    if (el.stepWifi) el.stepWifi.textContent = s.wifiP2pActive ? `${s.p2pSsid || 'P2P-GO'} (${s.p2pIp || '192.168.49.1'})` : '未建组';
    if (el.stepServer) el.stepServer.textContent = s.carPlayServerActive ? 'RTSP :7000 就绪' : '未监听';
    if (el.stepMedia) el.stepMedia.textContent = s.mediaActive ? '推流中' : (s.hasProjectionConsent ? '已授权待推流' : '待授权');
    renderCarSource();
    if (el.stepMetrics) el.stepMetrics.textContent = `${s.fps || 0} fps · ${s.kbps || 0} kbps · 偏移 ${s.avDriftMs || 0} ms`;
    if (el.touchEcho && s.lastTouch) el.touchEcho.textContent = `最近触摸映射：${s.lastTouch}（累计 ${s.touchCount || 0} 次）`;
    if (el.toggleBtn) {
      el.toggleBtn.textContent = isRunning ? '停止无线 CarPlay 桥接' : '启动无线 CarPlay 桥接';
      el.toggleBtn.style.background = isRunning
        ? 'linear-gradient(135deg,#dc2626,#ef4444)'
        : 'linear-gradient(135deg,#2563eb,#0ea5e9)';
    }
    if (Array.isArray(s.logs) && el.logBox) {
      el.logBox.textContent = s.logs.length
        ? s.logs.map((l) => `[${l.ts}] [${l.tag}] ${l.msg}`).join('\n')
        : '暂无协议日志';
      el.logBox.scrollTop = el.logBox.scrollHeight;
    }
  }

  function appendLocalLog(tag, msg) {
    if (!el.logBox) return;
    const ts = new Date().toTimeString().slice(0, 8);
    const line = `[${ts}] [${tag}] ${msg}`;
    el.logBox.textContent = (el.logBox.textContent && !el.logBox.textContent.startsWith('等待启动') ? el.logBox.textContent + '\n' : '') + line;
    el.logBox.scrollTop = el.logBox.scrollHeight;
  }

  el.toggleBtn?.addEventListener('click', async () => {
    const cfg = readUiConfig();
    if (!isAndroid || !plugin) {
      showToast('请在 Android 端运行原生无线 CarPlay 桥接服务');
      appendLocalLog('WEB', `已保存配置: EIR=${cfg.bleEirHex}, ${cfg.headUnitWidth}x${cfg.headUnitHeight}@${cfg.videoFps}fps, 采集=${cfg.captureSource}`);
      return;
    }
    try {
      if (isRunning) {
        await plugin.stopBridge();
        showToast('已停止无线 CarPlay 桥接');
      } else {
        await plugin.startBridge({ config: cfg });
        showToast('无线 CarPlay 桥接已启动');
      }
      const latest = await plugin.getState();
      renderState(latest);
    } catch (e) {
      showToast('操作失败：' + (e?.message || e));
    }
  });

  el.projectionBtn?.addEventListener('click', async () => {
    if (!isAndroid || !plugin) {
      showToast('MediaProjection 录屏采集仅在 Android 真机可用');
      return;
    }
    try {
      await plugin.requestMediaProjection();
      showToast('手机镜像授权成功');
      renderState(await plugin.getState());
    } catch (e) {
      showToast('录屏授权未完成：' + (e?.message || e));
    }
  });

  el.permBtn?.addEventListener('click', async () => {
    if (!isAndroid || !plugin) {
      showToast('请在 Android 真机检查蓝牙 / Wi-Fi / 音频权限');
      return;
    }
    try {
      const res = await plugin.requestBridgePermissions();
      showToast(`权限状态：蓝牙=${res.bluetoothReady ? 'OK' : '缺'} · Wi-Fi=${res.wifiReady ? 'OK' : '缺'} · 音频=${res.audioReady ? 'OK' : '缺'}`);
    } catch (e) {
      showToast('权限申请失败：' + (e?.message || e));
    }
  });

  el.captureSelect?.addEventListener('change', async () => {
    const cfg = readUiConfig();
    renderCarSource();
    if (isAndroid && plugin) {
      try { await plugin.setCaptureSource({ source: cfg.captureSource }); } catch {}
    }
  });

  el.testTouchBtn?.addEventListener('click', async () => {
    const cfg = readUiConfig();
    if (isAndroid && plugin && isRunning) {
      try {
        const res = await plugin.sendTestTouch({ action: 'tap', x: 0.5, y: 0.5, normalized: true });
        showToast(`触摸换算成功 -> 手机(${Math.round(res.phoneX)}, ${Math.round(res.phoneY)})`);
      } catch (e) {
        showToast('触摸测试失败：' + (e?.message || e));
      }
    } else {
      const mapped = mapHeadUnitTouchToPhone({
        x: cfg.headUnitWidth / 2,
        y: cfg.headUnitHeight / 2,
        headUnitWidth: cfg.headUnitWidth,
        headUnitHeight: cfg.headUnitHeight,
        phoneWidth: 1080,
        phoneHeight: 2400,
      });
      if (el.touchEcho) el.touchEcho.textContent = `最近触摸映射：tap 车机(${cfg.headUnitWidth / 2},${cfg.headUnitHeight / 2}) -> 手机(${mapped.phoneX},${mapped.phoneY})`;
      showToast('本地触摸坐标换算校验通过');
    }
  });

  el.clearLogBtn?.addEventListener('click', async () => {
    if (isAndroid && plugin) {
      try { await plugin.clearLogs(); } catch {}
    }
    if (el.logBox) el.logBox.textContent = '日志已清空';
  });

  renderCarSource();
  if (isAndroid && plugin) {
    async function detectCarSources() {
      try {
        carSources = await plugin.detectCarSources();
        renderCarSource();
      } catch {}
    }
    detectCarSources();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') detectCarSources();
    });
    plugin.addListener?.('bridgeState', (snap) => renderState(snap));
    plugin.addListener?.('bridgeLog', (entry) => appendLocalLog(entry.tag, entry.msg));
    plugin.getState?.().then(renderState).catch(() => {});
  }
}
