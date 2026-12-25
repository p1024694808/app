/**
 * Buick Control — CarPlay 原厂壁纸 + DIY 座舱工作室（仅 iOS 展示）
 * 遵循 Section 2.6：以目标 .cpbitmap 实测几何坐标为准，支持深/浅双主题与可折叠原厂库。
 */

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

export function mountCarPlayWallpaper({ showToast = () => {} } = {}) {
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

  const st = {
    mode: 'dark', // 'dark' | 'light'
    connected: false,
    cacheAccessible: false,
    targets: [],
    activeTarget: null,
    selectedImageDataUrl: '',
    selectedTitle: '',
    selectedFactoryId: '',
    catalog: null,
    factoryOpen: false,
    busy: false,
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

  const renderState = () => {
    renderDockTime();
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
    const previewSrc = st.selectedImageDataUrl || target?.preview || './carplay-previews/wp-1-1.jpg';
    if (screenImg && previewSrc) screenImg.src = previewSrc;

    if (slotCaption) {
      const modeLabel = st.mode === 'dark' ? '深色槽位' : '浅色槽位';
      if (target) {
        const g = target.geometry || {};
        const dims = (g.canvasWidth && g.canvasHeight) ? ` · ${g.canvasWidth}×${g.canvasHeight}` : '';
        const selNote = st.selectedTitle ? ` · 预览「${st.selectedTitle}」` : '';
        slotCaption.textContent = `当前读取 · ${modeLabel} ${String(target.index || 1).padStart(2, '0')}${dims}${selNote}`;
      } else {
        const selNote = st.selectedTitle ? ` · 预览「${st.selectedTitle}」` : ' · 连接 CarPlay 后读取槽位坐标';
        slotCaption.textContent = `${modeLabel}${selNote}`;
      }
    }
    if (restoreBtn) {
      restoreBtn.disabled = !target || !target.hasBackup || st.busy;
      restoreBtn.style.opacity = (!target || !target.hasBackup) ? '0.45' : '1';
    }
    if (applyBtn) {
      applyBtn.disabled = st.busy;
      applyBtn.textContent = st.busy ? '正在写入 CarPlay…' : '写入 CarPlay 壁纸';
    }
  };

  const renderFactoryGrid = () => {
    if (!factoryGrid || !st.catalog?.themes) return;
    const items = [];
    for (const theme of st.catalog.themes) {
      for (const it of (theme.items || [])) {
        items.push({ ...it, themeName: theme.name });
      }
    }
    factoryGrid.innerHTML = items.map(it => {
      const active = st.selectedFactoryId === it.id ? ' active' : '';
      const modeTag = it.mode === 'light' ? '浅色' : '深色';
      return `<button type="button" class="cpwp-thumb${active}" data-id="${it.id}" data-preview="${it.preview}" data-title="${it.title}">
        <img src="${it.preview}" alt="${it.title}" loading="lazy" />
        <div class="cpwp-thumb-meta">
          <span class="cpwp-thumb-title">${it.title}</span>
          <span class="cpwp-thumb-tag">${modeTag}</span>
        </div>
      </button>`;
    }).join('');
  };

  const loadCatalog = async () => {
    if (st.catalog) return;
    try {
      const res = await fetch('./carplay-wallpaper-catalog.json');
      if (res.ok) {
        st.catalog = await res.json();
        renderFactoryGrid();
      }
    } catch {}
  };

  const refreshNativeState = async () => {
    const plugin = getCarPlayPlugin();
    if (!plugin) {
      renderState();
      return;
    }
    try {
      const caps = await plugin.getCapabilities();
      st.connected = Boolean(caps?.carPlayConnected);
      st.cacheAccessible = Boolean(caps?.cacheAccessible);
      const list = await plugin.listTargets();
      st.targets = Array.isArray(list?.targets) ? list.targets : [];
      if (typeof list?.carPlayConnected === 'boolean') st.connected = list.carPlayConnected;
    } catch {}
    renderState();
  };

  entryBtn.addEventListener('click', async () => {
    modal.hidden = false;
    await loadCatalog();
    await refreshNativeState();
  });

  closeBtn?.addEventListener('click', () => {
    modal.hidden = true;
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

  factoryGrid?.addEventListener('click', async e => {
    const btn = e.target.closest('.cpwp-thumb');
    if (!btn) return;
    const previewUrl = btn.dataset.preview || '';
    st.selectedFactoryId = btn.dataset.id || '';
    st.selectedTitle = btn.dataset.title || '';
    try {
      const res = await fetch(previewUrl);
      const blob = await res.blob();
      const reader = new FileReader();
      reader.onload = () => {
        st.selectedImageDataUrl = String(reader.result || '');
        renderFactoryGrid();
        renderState();
      };
      reader.readAsDataURL(blob);
    } catch {
      st.selectedImageDataUrl = previewUrl;
      renderFactoryGrid();
      renderState();
    }
  });

  diyBtn?.addEventListener('click', () => diyInput?.click());
  diyInput?.addEventListener('change', () => {
    const file = diyInput.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      st.selectedImageDataUrl = String(reader.result || '');
      st.selectedFactoryId = '';
      st.selectedTitle = '自定义图片';
      renderFactoryGrid();
      renderState();
      showToast('已载入 DIY 图片，可在上方车机屏预览');
    };
    reader.readAsDataURL(file);
    diyInput.value = '';
  });

  applyBtn?.addEventListener('click', async () => {
    if (st.busy) return;
    const plugin = getCarPlayPlugin();
    if (!plugin?.applyWallpaper) {
      showToast('当前环境未加载 iOS CarPlay 壁纸原生插件');
      return;
    }
    if (!st.selectedImageDataUrl) {
      showToast('请先选择一张原厂壁纸或自定义图片');
      return;
    }
    const target = pickTargetForMode();
    if (!target) {
      showToast('未读取到 CarPlay 系统壁纸槽位，请先连接一次 CarPlay');
      return;
    }
    st.busy = true;
    renderState();
    try {
      const res = await plugin.applyWallpaper({
        targetId: target.id,
        mode: st.mode,
        imageBase64: st.selectedImageDataUrl,
        geometry: target.geometry || {},
      });
      showToast(res?.message || '已写入 CarPlay 壁纸，重启 iPhone 或重连车机后生效');
      await refreshNativeState();
    } catch (err) {
      showToast(err?.message || '写入失败，请确认 App Group 签名与 CarPlay 缓存');
    } finally {
      st.busy = false;
      renderState();
    }
  });

  restoreBtn?.addEventListener('click', async () => {
    if (st.busy) return;
    const plugin = getCarPlayPlugin();
    const target = pickTargetForMode();
    if (!plugin?.restoreTarget || !target) return;
    st.busy = true;
    renderState();
    try {
      const res = await plugin.restoreTarget({ targetId: target.id });
      st.selectedImageDataUrl = '';
      st.selectedFactoryId = '';
      st.selectedTitle = '';
      showToast(res?.message || '已恢复原厂系统壁纸');
      await refreshNativeState();
    } catch (err) {
      showToast(err?.message || '恢复原厂失败');
    } finally {
      st.busy = false;
      renderState();
    }
  });

  // Lazy refresh only when user opens CarPlay Wallpaper page
}
