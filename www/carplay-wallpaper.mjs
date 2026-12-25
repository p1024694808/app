/**
 * Buick Control — CarPlay 壁纸 + DIY 座舱工作室（仅 iOS 展示）
 *
 * 壁纸清单来自 license-server 的 `/api/wallpapers/catalog`。服务器会每次扫描
 * `/root/buick-license/wallpaper`，所以往服务器目录里放图片后重新打开本页面即可看到。
 * 服务不可达时保留本地 23 张原厂壁纸作为离线回退。
 */

import { LICENSE_SERVER_URL } from './license.js';

function getCarPlayPlugin() {
  return window.Capacitor?.Plugins?.CarPlayWallpaper || null;
}

export function isIosPlatform() {
  try {
    const cap = window.Capacitor;
    if (cap?.getPlatform) return cap.getPlatform() === 'ios';
  } catch {}
  return /iP(?:hone|ad|od)/i.test(navigator.userAgent || '');
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);
}

function absoluteUrl(base, value) {
  const text = String(value || '');
  if (!text) return '';
  if (/^(https?:|data:|blob:)/i.test(text)) return text;
  return `${base}${text.startsWith('/') ? '' : '/'}${text}`;
}

function readBlobAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(blob);
  });
}

export function mountCarPlayWallpaper({ showToast = () => {}, licenseServerUrl = LICENSE_SERVER_URL } = {}) {
  const entryBtn = document.querySelector('#openCarPlayWallpaper');
  const entrySub = document.querySelector('#carplayWallpaperSub');
  const modal = document.querySelector('#carplayWallpaperModal');
  if (!entryBtn || !modal) return;

  // 严格平台隔离：安卓端彻底隐藏，仅 iOS 展示
  if (!isIosPlatform()) {
    entryBtn.hidden = true;
    return;
  }
  entryBtn.hidden = false;

  const serverBase = String(licenseServerUrl || LICENSE_SERVER_URL).replace(/\/+$/, '');
  const closeBtn = modal.querySelector('#cpwpCloseBtn');
  const restoreBtn = modal.querySelector('#cpwpRestoreBtn');
  const screenImg = modal.querySelector('#cpwpScreenImg');
  const screenDock = modal.querySelector('#cpwpScreenDock');
  const connBadge = modal.querySelector('#cpwpConnBadge');
  const slotCaption = modal.querySelector('#cpwpSlotCaption');
  const modeDarkBtn = modal.querySelector('#cpwpModeDark');
  const modeLightBtn = modal.querySelector('#cpwpModeLight');
  const diyBtn = modal.querySelector('#cpwpDiyBtn');
  const diyInput = modal.querySelector('#cpwpDiyInput');
  const factoryToggle = modal.querySelector('#cpwpFactoryToggle');
  const factoryBody = modal.querySelector('#cpwpFactoryBody');
  const factoryGrid = modal.querySelector('#cpwpFactoryGrid');
  const applyBtn = modal.querySelector('#cpwpApplyBtn');
  const actionMsg = modal.querySelector('#cpwpActionMsg');
  const refreshStateEl = modal.querySelector('#cpwpRefreshState');
  const pairBtn = modal.querySelector('#cpwpPairBtn');
  const refreshCarPlayBtn = modal.querySelector('#cpwpRefreshCarPlayBtn');
  const openSettingsBtn = modal.querySelector('#cpwpOpenSettingsBtn');
  const cancelPairBtn = modal.querySelector('#cpwpCancelPairBtn');
  const pairCodeEl = modal.querySelector('#cpwpPairCode');
  const pairHintEl = modal.querySelector('#cpwpPairHint');
  const reloadCacheBtn = modal.querySelector('#cpwpReloadCacheBtn');

  const st = {
    mode: 'dark', // 'dark' | 'light'
    connected: false,
    cacheAccessible: false,
    targets: [],
    activeTarget: null,
    selectedImageDataUrl: '',
    selectedPreviewUrl: '',
    selectedTitle: '',
    selectedFactoryId: '',
    wallpapers: [],
    factoryOpen: false,
    busy: false,
    supported: false,
    iosVersion: '',
    appGroup: '',
    nativeMessage: '',
    sourceLoading: false,
    catalogError: '',
    refresh: {
      supported: false,
      paired: false,
      pairingActive: false,
      pairingWorkerRunning: false,
      pairingState: 'idle',
      pairingPin: '',
      pairingMessage: '',
      hostName: 'BuickControl',
    },
    refreshBusy: false,
    refreshLastError: '',
  };
  let sourceRequestSeq = 0;
  let refreshPollTimer = null;
  const refreshStatusGuard = { inFlight: false };
  const writeInteractionLocked = () => st.busy || st.refreshBusy || st.refresh.pairingActive || st.refresh.pairingWorkerRunning;

  const setActionMessage = (text, kind = 'error') => {
    if (!actionMsg) return;
    const message = String(text || '');
    actionMsg.hidden = !message;
    actionMsg.textContent = message;
    actionMsg.classList.toggle('is-success', Boolean(message) && kind === 'success');
    actionMsg.classList.toggle('is-error', Boolean(message) && kind === 'error');
    actionMsg.classList.toggle('is-info', Boolean(message) && kind === 'info');
  };
  const clearActionMessage = () => setActionMessage('', 'info');
  const notify = (text, kind = 'error') => {
    showToast(text);
    setActionMessage(text, kind);
  };
  let announcedPairingPin = '';
  const announcePairingPin = () => {
    const pin = st.refresh.pairingPin;
    if (!pin) {
      announcedPairingPin = '';
      return;
    }
    if (modal.hidden || document.hidden || !st.refresh.pairingActive || pin === announcedPairingPin) return;
    announcedPairingPin = pin;
    notify(`配对码 ${pin} 要填在系统设置，不要在本页输入；如果设置里的配对页已关闭，请取消配对后重新配对`, 'info');
  };

  const renderDockTime = () => {
    const el = modal.querySelector('#cpwpDockTime');
    if (!el) return;
    const d = new Date();
    el.textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  const pickTargetForMode = () => {
    const match = st.targets.find(t => t.mode === st.mode) || st.targets[0] || null;
    st.activeTarget = match;
    return match;
  };

  const renderRefreshState = () => {
    const r = st.refresh;
    if (refreshStateEl) {
      if (!r.supported) {
        refreshStateEl.textContent = '当前安装包未包含本机刷新模块';
      } else if (r.pairingActive) {
        refreshStateEl.textContent = r.pairingMessage || '正在准备本机配对…';
      } else if (r.pairingState === 'failed' && r.pairingMessage) {
        refreshStateEl.textContent = r.pairingMessage;
      } else if (r.pairingWorkerRunning) {
        refreshStateEl.textContent = r.pairingMessage || '正在收尾本机配对…';
      } else if (r.paired) {
        refreshStateEl.textContent = '本机刷新已准备，换壁纸不需要重启 App 或关机';
      } else {
        refreshStateEl.textContent = '首次使用需完成本机配对（仅一次），之后即可免重启刷新';
      }
    }
    if (pairCodeEl) {
      pairCodeEl.hidden = !r.pairingPin;
      pairCodeEl.textContent = r.pairingPin ? `配对码  ${r.pairingPin}` : '';
    }
    if (pairHintEl) {
      pairHintEl.hidden = !r.pairingPin;
    }
    if (pairBtn) {
      pairBtn.hidden = r.pairingActive;
      pairBtn.textContent = r.paired ? '重新配对' : '本机配对';
      pairBtn.disabled = !r.supported || st.busy || st.refreshBusy || r.pairingWorkerRunning;
    }
    if (refreshCarPlayBtn) {
      refreshCarPlayBtn.hidden = !r.paired;
      refreshCarPlayBtn.disabled = !r.supported || !r.paired || st.busy || st.refreshBusy ||
        r.pairingActive || r.pairingWorkerRunning;
      refreshCarPlayBtn.textContent = st.refreshBusy ? '正在刷新 CarPlay…' : '刷新 CarPlay';
    }
    if (openSettingsBtn) {
      const waiting = r.pairingActive && !r.pairingPin && ['waiting', 'confirming'].includes(r.pairingState);
      openSettingsBtn.hidden = !waiting;
      openSettingsBtn.disabled = !waiting || st.busy || st.refreshBusy;
      openSettingsBtn.textContent = '打开系统设置';
    }
    if (cancelPairBtn) {
      cancelPairBtn.hidden = !r.pairingActive;
      cancelPairBtn.disabled = !r.pairingActive || st.busy || st.refreshBusy;
    }
    if (reloadCacheBtn) {
      reloadCacheBtn.disabled = writeInteractionLocked();
    }
  };

  const renderState = () => {
    renderDockTime();
    renderRefreshState();
    if (connBadge) {
      connBadge.classList.toggle('is-online', st.connected);
      connBadge.textContent = st.connected ? '● CarPlay 已连接' : '○ 未连接车机';
    }
    if (entrySub) {
      entrySub.textContent = st.connected ? 'CarPlay 已连接 · 点此更换' : '原厂壁纸与自定义 DIY';
    }
    if (modeDarkBtn) modeDarkBtn.classList.toggle('active', st.mode === 'dark');
    if (modeLightBtn) modeLightBtn.classList.toggle('active', st.mode === 'light');
    if (screenDock) screenDock.classList.toggle('is-light', st.mode === 'light');

    const target = pickTargetForMode();
    const previewSrc = st.selectedPreviewUrl || st.selectedImageDataUrl ||
      target?.preview || st.wallpapers[0]?.previewUrl || './carplay-previews/wp-1-1.jpg';
    if (screenImg && previewSrc) screenImg.src = previewSrc;

    if (slotCaption) {
      const modeLabel = st.mode === 'dark' ? '深色槽位' : '浅色槽位';
      if (target) {
        const g = target.geometry || {};
        const dims = (g.canvasWidth && g.canvasHeight) ? ` · ${g.canvasWidth}×${g.canvasHeight}` : '';
        const selNote = st.selectedTitle ? ` · 预览「${st.selectedTitle}」` : ' · 未选择新壁纸';
        const loadingNote = st.sourceLoading ? ' · 正在加载原图…' : '';
        slotCaption.textContent = `当前读取 · ${modeLabel} ${String(target.index || 1).padStart(2, '0')}${dims}${selNote}${loadingNote}`;
      } else {
        const selNote = st.selectedTitle ? ` · 预览「${st.selectedTitle}」` : ' · 连接 CarPlay 后读取槽位';
        slotCaption.textContent = st.nativeMessage || `${modeLabel}${selNote}`;
      }
    }
    if (restoreBtn) {
      restoreBtn.disabled = !target || !target.hasBackup || writeInteractionLocked();
      restoreBtn.style.opacity = (!target || !target.hasBackup) ? '0.45' : '1';
    }
    if (applyBtn) {
      // 只把真正正在写入/刷新/配对时锁定；图片仍在加载时保留点击反馈。
      applyBtn.disabled = writeInteractionLocked();
      applyBtn.textContent = st.busy ? '正在写入 CarPlay…'
        : st.refreshBusy ? '正在刷新 CarPlay…'
          : (st.refresh.pairingActive || st.refresh.pairingWorkerRunning) ? '正在本机配对…'
            : st.sourceLoading ? '正在加载壁纸…' : '写入 CarPlay 壁纸';
    }
  };

  const renderFactoryGrid = () => {
    if (!factoryGrid) return;
    if (!st.wallpapers.length) {
      const message = st.catalogError || '服务器壁纸目录暂无图片，把图片放到服务器 wallpaper 目录后重新打开本页即可';
      factoryGrid.innerHTML = `<div class="cpwp-slot-caption" style="grid-column:1/-1;text-align:center;">${escapeHtml(message)}</div>`;
      return;
    }
    factoryGrid.innerHTML = st.wallpapers.map((it, index) => {
      const active = st.selectedFactoryId === it.id ? ' active' : '';
      const modeTag = it.mode === 'light' ? '浅色' : it.mode === 'dark' ? '深色' : '通用';
      return `<button type="button" class="cpwp-thumb${active}" data-index="${index}">
        <img src="${escapeHtml(it.previewUrl)}" alt="${escapeHtml(it.title)}" loading="lazy" decoding="async" />
        <div class="cpwp-thumb-meta">
          <span class="cpwp-thumb-title">${escapeHtml(it.title)}</span>
          <span class="cpwp-thumb-tag">${modeTag}</span>
        </div>
      </button>`;
    }).join('');
  };

  const loadCatalog = async () => {
    st.catalogError = '';
    try {
      const res = await fetch(`${serverBase}/api/wallpapers/catalog?ts=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data?.wallpapers)) throw new Error('目录格式异常');
      const wallpapers = data.wallpapers.map(item => {
        const full = absoluteUrl(serverBase, item.url || item.full);
        const preview = absoluteUrl(serverBase, item.previewUrl || item.preview || item.url || item.full);
        if (!full || !preview) return null;
        return {
          id: String(item.id || item.file || full),
          title: String(item.title || '壁纸'),
          mode: item.mode || 'single',
          url: full,
          previewUrl: preview,
        };
      }).filter(Boolean);
      st.wallpapers = wallpapers;
      if (!wallpapers.length) {
        st.catalogError = '服务器 wallpaper 目录暂时没有图片，上传图片后重新打开本页即可';
      }
    } catch (serverError) {
      try {
        const fallback = await fetch('./carplay-wallpaper-catalog.json', { cache: 'no-store' });
        if (!fallback.ok) throw serverError;
        const data = await fallback.json();
        const wallpapers = [];
        for (const theme of (data?.themes || [])) {
          for (const item of (theme.items || [])) {
            const preview = String(item.preview || '');
            if (!preview) continue;
            wallpapers.push({
              id: String(item.id || preview),
              title: String(item.title || '壁纸'),
              mode: item.mode || 'single',
              url: preview,
              previewUrl: preview,
            });
          }
        }
        st.wallpapers = wallpapers;
        st.catalogError = '未能连接 CarPlay 壁纸服务，当前显示本地原厂壁纸';
      } catch (fallbackError) {
        st.wallpapers = [];
        st.catalogError = '未能读取 CarPlay 壁纸目录，请检查网络';
      }
    }

    if (st.selectedFactoryId && !st.wallpapers.some(item => item.id === st.selectedFactoryId)) {
      sourceRequestSeq += 1;
      st.selectedFactoryId = '';
      st.selectedTitle = '';
      st.selectedImageDataUrl = '';
      st.selectedPreviewUrl = '';
      st.sourceLoading = false;
    }
    // 首次加载只显示缩略图，不自动选中，避免误触后写入非预期图片。
    renderFactoryGrid();
    renderState();
    return st.catalogError;
  };

  const selectFactory = async item => {
    sourceRequestSeq += 1;
    const seq = sourceRequestSeq;
    st.selectedFactoryId = item.id;
    st.selectedTitle = item.title;
    st.selectedPreviewUrl = item.previewUrl || '';
    st.selectedImageDataUrl = '';
    st.sourceLoading = true;
    setActionMessage('正在加载完整图片…', 'info');
    renderFactoryGrid();
    renderState();

    try {
      const res = await fetch(item.url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const dataUrl = await readBlobAsDataUrl(blob);
      if (seq !== sourceRequestSeq) return;
      st.selectedImageDataUrl = dataUrl;
      clearActionMessage();
    } catch {
      if (seq !== sourceRequestSeq) return;
      st.selectedImageDataUrl = '';
      notify('加载壁纸原图失败，请检查服务器文件或网络', 'error');
    } finally {
      if (seq === sourceRequestSeq) {
        st.sourceLoading = false;
        renderState();
      }
    }
  };

  const refreshNativeState = async () => {
    const plugin = getCarPlayPlugin();
    st.nativeMessage = '';
    if (!plugin) {
      st.nativeMessage = '当前环境未加载 iOS CarPlay 壁纸原生插件';
      st.targets = [];
      renderState();
      return;
    }
    try {
      const caps = await plugin.getCapabilities();
      st.supported = Boolean(caps?.supported);
      st.connected = Boolean(caps?.carPlayConnected);
      st.cacheAccessible = Boolean(caps?.cacheAccessible);
      st.iosVersion = typeof caps?.iosVersion === 'string' ? caps.iosVersion : '';
      st.appGroup = typeof caps?.appGroup === 'string' ? caps.appGroup : '';
      const capsReason = typeof caps?.reason === 'string' ? caps.reason : '';
      st.nativeMessage = capsReason;

      // 版本或 App Group 不满足时保留能力检查的原因；继续调用 listTargets 会把更底层的“缓存缺失”盖掉。
      if (!st.supported) {
        st.targets = [];
        renderState();
        return;
      }

      const list = await plugin.listTargets();
      st.targets = Array.isArray(list?.targets) ? list.targets : [];
      if (typeof list?.carPlayConnected === 'boolean') st.connected = list.carPlayConnected;
      if (typeof list?.cacheAccessible === 'boolean') st.cacheAccessible = list.cacheAccessible;
      if (typeof list?.error === 'string' && list.error) st.nativeMessage = list.error;
      if (!st.targets.length && !st.nativeMessage) {
        st.nativeMessage = '未读取到 CarPlay 系统壁纸槽位，请先连接 CarPlay 并在车机设置中选择一次系统壁纸';
      }
    } catch (err) {
      st.supported = false;
      st.targets = [];
      st.nativeMessage = err?.message || '读取 CarPlay 壁纸缓存失败';
    }
    renderState();
  };

  const refreshRefreshStatus = async () => {
    if (refreshStatusGuard.inFlight) return;
    refreshStatusGuard.inFlight = true;
    try {
      const plugin = getCarPlayPlugin();
      if (!plugin?.getRefreshStatus) {
        st.refresh.supported = false;
        return;
      }
      st.refresh.supported = true;
      try {
        const status = await plugin.getRefreshStatus();
        st.refresh = {
          supported: true,
          paired: Boolean(status?.paired),
          pairingActive: Boolean(status?.pairingActive),
          pairingWorkerRunning: Boolean(status?.pairingWorkerRunning),
          pairingState: String(status?.pairingState || 'idle'),
          pairingPin: String(status?.pairingPin || ''),
          pairingMessage: String(status?.pairingMessage || ''),
          hostName: String(status?.hostName || 'BuickControl'),
        };
      } catch (err) {
        st.refresh.supported = false;
        st.refresh.pairingMessage = err?.message || '读取本机刷新状态失败';
      }
    } finally {
      refreshStatusGuard.inFlight = false;
      renderRefreshState();
      announcePairingPin();
    }
  };

  const startRefreshPolling = () => {
    if (refreshPollTimer) return;
    refreshPollTimer = setInterval(() => {
      if (modal.hidden) return;
      refreshRefreshStatus();
    }, 1000);
  };

  const stopRefreshPolling = () => {
    if (!refreshPollTimer) return;
    clearInterval(refreshPollTimer);
    refreshPollTimer = null;
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || modal.hidden) return;
    refreshRefreshStatus();
  });

  const performRefreshCarPlay = async ({ quiet = false } = {}) => {
    const plugin = getCarPlayPlugin();
    if (!plugin?.refreshCarPlay) {
      if (!quiet) notify('当前安装包未包含本机刷新模块', 'error');
      return false;
    }
    if (!st.refresh.paired) {
      if (!quiet) {
        setActionMessage('请先点「本机配对」完成一次配对，之后无需重启 App 或关机', 'info');
        notify('请先完成一次本机配对', 'info');
      }
      return false;
    }
    if (st.busy || st.refreshBusy || st.refresh.pairingActive || st.refresh.pairingWorkerRunning) {
      if (!quiet && (st.refresh.pairingActive || st.refresh.pairingWorkerRunning)) {
        notify('本机配对正在进行，请稍候', 'info');
      }
      return false;
    }
    st.refreshBusy = true;
    st.refreshLastError = '';
    setActionMessage('正在刷新 CarPlay 壁纸进程…', 'info');
    renderState();
    try {
      const res = await plugin.refreshCarPlay();
      const message = String(res?.message || 'CarPlay 壁纸进程已刷新，请查看车机桌面');
      setActionMessage(message, 'success');
      if (!quiet) notify(message, 'success');
      return true;
    } catch (err) {
      const message = String(err?.message || '刷新 CarPlay 失败');
      st.refreshLastError = message;
      setActionMessage(message, 'error');
      if (!quiet) notify(message, 'error');
      return false;
    } finally {
      st.refreshBusy = false;
      renderState();
    }
  };

  entryBtn.addEventListener('click', async () => {
    modal.hidden = false;
    clearActionMessage();
    renderState();
    const catalogError = await loadCatalog();
    await Promise.all([refreshNativeState(), refreshRefreshStatus()]);
    startRefreshPolling();
    const message = catalogError || st.nativeMessage;
    if (message) notify(message, 'error');
  });

  closeBtn?.addEventListener('click', () => {
    modal.hidden = true;
    stopRefreshPolling();
  });

  reloadCacheBtn?.addEventListener('click', async () => {
    if (writeInteractionLocked()) return;
    setActionMessage('正在重新读取 CarPlay 缓存…', 'info');
    await refreshNativeState();
    if (st.nativeMessage) {
      notify(st.nativeMessage, 'error');
    } else {
      notify('已重新读取 CarPlay 缓存', 'success');
    }
  });

  pairBtn?.addEventListener('click', async () => {
    if (st.busy || st.refreshBusy || st.refresh.pairingWorkerRunning) return;
    const plugin = getCarPlayPlugin();
    if (!plugin?.startRefreshPairing) {
      notify('当前安装包未包含本机配对模块', 'error');
      return;
    }
    try {
      await plugin.startRefreshPairing();
      await refreshRefreshStatus();
      notify('正在准备本机配对。看到 6 位码后请留在系统设置输入，不要点通知返回本页', 'info');
    } catch (err) {
      notify(err?.message || '启动本机配对失败', 'error');
    }
  });

  openSettingsBtn?.addEventListener('click', async () => {
    const plugin = getCarPlayPlugin();
    if (!plugin?.openRefreshSettings) return;
    try {
      await plugin.openRefreshSettings();
    } catch {
      // 系统没有打开目标页面时，按页面说明手动进入。
    }
  });

  cancelPairBtn?.addEventListener('click', async () => {
    if (st.busy || st.refreshBusy) return;
    const plugin = getCarPlayPlugin();
    if (!plugin?.cancelRefreshPairing) return;
    try {
      await plugin.cancelRefreshPairing();
      await refreshRefreshStatus();
      notify('已取消本机配对', 'info');
    } catch (err) {
      notify(err?.message || '取消配对失败', 'error');
    }
  });

  refreshCarPlayBtn?.addEventListener('click', async () => {
    const ok = await performRefreshCarPlay();
    if (ok) await refreshNativeState();
  });

  modeDarkBtn?.addEventListener('click', () => {
    st.mode = 'dark';
    renderState();
  });

  modeLightBtn?.addEventListener('click', () => {
    st.mode = 'light';
    renderState();
  });

  factoryToggle?.addEventListener('click', () => {
    st.factoryOpen = !st.factoryOpen;
    if (factoryBody) factoryBody.hidden = !st.factoryOpen;
    factoryToggle.setAttribute('aria-expanded', String(st.factoryOpen));
    const chev = factoryToggle.querySelector('.cpwp-chev');
    if (chev) chev.textContent = st.factoryOpen ? '⌃' : '⌄';
  });

  factoryGrid?.addEventListener('click', e => {
    const btn = e.target.closest('.cpwp-thumb');
    if (!btn) return;
    const index = Number(btn.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= st.wallpapers.length) return;
    selectFactory(st.wallpapers[index]);
  });

  diyBtn?.addEventListener('click', () => {
    diyInput?.click();
  });

  diyInput?.addEventListener('change', () => {
    const file = diyInput.files?.[0];
    if (!file) return;
    sourceRequestSeq += 1;
    st.sourceLoading = false;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      st.selectedImageDataUrl = dataUrl;
      st.selectedPreviewUrl = dataUrl;
      st.selectedFactoryId = '';
      st.selectedTitle = '自定义图片';
      renderFactoryGrid();
      renderState();
      notify('已载入 DIY 图片，可在上方车机屏预览', 'success');
    };
    reader.readAsDataURL(file);
    diyInput.value = '';
  });

  applyBtn?.addEventListener('click', async () => {
    if (writeInteractionLocked()) return;
    if (st.sourceLoading) {
      notify('壁纸原图正在加载，请稍候', 'info');
      return;
    }
    const plugin = getCarPlayPlugin();
    if (!plugin?.applyWallpaper) {
      notify('当前环境未加载 iOS CarPlay 壁纸原生插件', 'error');
      return;
    }
    if (!st.selectedImageDataUrl) {
      notify('请先选择一张完整壁纸或自定义图片', 'error');
      return;
    }
    const target = pickTargetForMode();
    if (!target) {
      notify(st.nativeMessage || '未读取到 CarPlay 系统壁纸槽位，请先连接一次 CarPlay', 'error');
      return;
    }
    st.busy = true;
    setActionMessage('正在写入 CarPlay 壁纸…', 'info');
    renderState();
    try {
      const res = await plugin.applyWallpaper({
        targetId: target.id,
        mode: st.mode,
        imageBase64: st.selectedImageDataUrl,
        geometry: target.geometry || {},
      });
      notify(res?.message || '已写入 CarPlay 壁纸', 'success');
      await refreshNativeState();
      st.busy = false;
      renderState();
      if (st.refresh.paired && st.connected) {
        await performRefreshCarPlay();
      } else if (!st.refresh.paired) {
        notify('已写入。首次使用请点「本机配对」完成一次设置，之后免重启刷新', 'info');
      } else {
        notify('已写入。连接 CarPlay 后点击「刷新 CarPlay」即可', 'info');
      }
    } catch (err) {
      notify(err?.message || '写入失败，请确认 App Group 签名与 CarPlay 缓存', 'error');
    } finally {
      st.busy = false;
      renderState();
    }
  });

  restoreBtn?.addEventListener('click', async () => {
    if (writeInteractionLocked()) return;
    const plugin = getCarPlayPlugin();
    if (!plugin?.restoreTarget) {
      notify('当前环境未加载 iOS CarPlay 壁纸原生插件', 'error');
      return;
    }
    const target = pickTargetForMode();
    if (!target) {
      notify(st.nativeMessage || '未读取到 CarPlay 系统壁纸槽位，请先连接一次 CarPlay', 'error');
      return;
    }
    st.busy = true;
    setActionMessage('正在恢复原厂系统壁纸…', 'info');
    renderState();
    try {
      const res = await plugin.restoreTarget({ targetId: target.id });
      sourceRequestSeq += 1;
      st.selectedImageDataUrl = '';
      st.selectedPreviewUrl = '';
      st.selectedFactoryId = '';
      st.selectedTitle = '';
      st.sourceLoading = false;
      notify(res?.message || '已恢复原厂系统壁纸', 'success');
      await refreshNativeState();
      st.busy = false;
      renderState();
      if (st.refresh.paired && st.connected) {
        await performRefreshCarPlay();
      }
    } catch (err) {
      notify(err?.message || '恢复原厂失败', 'error');
    } finally {
      st.busy = false;
      renderState();
    }
  });

  // 打开弹窗时重新向服务器请求目录，服务器目录中新增的图片会立即出现。
}
