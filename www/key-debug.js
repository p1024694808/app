// TEMP_KEY_DEBUG_START
// 临时新老钥匙调试面板：只读分析最新抓包，不写钥匙、不改变连接状态。
export function mountKeyDebug({ plugin, getMaterial, showToast = () => {} } = {}) {
  const buttons = ['dkKeyDebugBtn', 'dkKeyDebugBtnVpn']
    .map((id) => document.getElementById(id))
    .filter(Boolean);
  const modal = document.getElementById('dkKeyDebugModal');
  const output = document.getElementById('dkDebugOutput');
  if (!buttons.length || !modal || !output) return;
  if (typeof plugin?.captureDebugInfo !== 'function') {
    for (const button of buttons) button.hidden = true;
    return;
  }
  // 放到 body 顶层，避免被 content 的 stacking context / 底部导航遮挡。
  if (modal.parentElement !== document.body) document.body.appendChild(modal);
  modal.style.zIndex = '2000';
  modal.style.paddingBottom = 'calc(20px + env(safe-area-inset-bottom))';

  let last = null;

  function bool(value) {
    return value ? '是' : '否';
  }

  function fingerprint(value) {
    const hex = String(value || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    return hex ? `…${hex.slice(-8)}` : '';
  }

  function render() {
    if (!last) return;
    const lines = [];
    lines.push(`App 当前钥匙: ${last.appVkId || '无'}`);
    if (last.appMaterial) {
      const appMaterial = last.appMaterial;
      lines.push(`App 物料 device: ${appMaterial.deviceFingerprint || '无'}`);
      lines.push(`App cardAuth: ${bool(appMaterial.hasCardAuthParam)} · 候选 ${appMaterial.cardAuthCandidateCount || 0}`);
    }
    lines.push(`日志生成时间: ${last.generatedAt || '未知'}`);
    const latest = last.latest;
    if (!latest) {
      lines.push(`最新日志: ${last.error || '没有可分析的最新日志'}`);
    } else {
      lines.push(`最新日志: ${latest.file || '未知'} · ${latest.mtime || '未知'} · ${latest.size || 0} bytes`);
      lines.push(`日志当前 vkId: ${latest.currentVkId || '无'}`);
      if (latest.logDeviceFingerprint) lines.push(`日志当前设备: …${latest.logDeviceFingerprint}`);
      lines.push(`最新添加物料 vkId: ${latest.latestBlockVkId || '无'}`);
      lines.push(`物料是否匹配当前 key: ${bool(latest.materialMatchesCurrent)}`);
      lines.push(`添加钥匙块数量: ${latest.addCount || 0}`);
      const blocks = Array.isArray(latest.blocks) ? latest.blocks : [];
      for (const block of blocks) {
        lines.push([
          `  #${block.index} vkId=${block.vkId}`,
          `当前=${bool(block.matchesCurrent)}`,
          `本机=${bool(block.vkId === last.appVkId)}`,
          `vk=${bool(block.hasVk)}/csk=${bool(block.hasCsk)}/guid=${bool(block.hasGuid)}`,
          `cardAuth=${bool(block.hasCardAuthParam)}`,
          block.deviceFingerprint ? `device=…${block.deviceFingerprint}` : 'device=未知',
          block.vinSuffix ? `vin=…${block.vinSuffix}` : '',
        ].filter(Boolean).join(' '));
      }
    }
    lines.push('');
    lines.push('抓包文件（新→旧）:');
    const files = Array.isArray(last.files) ? last.files : [];
    if (!files.length) lines.push('  无');
    for (const file of files) {
      lines.push(`  ${file.index}. ${file.file} · ${file.mtime} · ${file.size} bytes · 添加块=${file.addCount || 0} · 当前=${file.currentVkId || '无'} · 物料=${file.latestBlockVkId || '无'}${file.error ? ` · 错误=${file.error}` : ''}`);
    }
    output.textContent = lines.join('\n');
  }

  async function analyze() {
    output.textContent = '正在分析最新抓包（只读）…';
    try {
      if (typeof plugin?.captureDebugInfo !== 'function') {
        last = { error: '当前版本没有 captureDebugInfo 调试接口' };
        output.textContent = last.error;
        return;
      }
      const result = await plugin.captureDebugInfo();
      const mat = getMaterial?.();
      last = {
        ...result,
        appVkId: mat?.vkId ? String(mat.vkId).toUpperCase() : '',
        appMaterial: {
          deviceFingerprint: fingerprint(mat?.deviceId),
          hasDeviceId: Boolean(mat?.deviceId),
          hasCardAuthParam: Boolean(mat?.cardAuthParam),
          cardAuthCandidateCount: Array.isArray(mat?.cardAuthCandidates) ? mat.cardAuthCandidates.length : 0,
        },
      };
      render();
    } catch (err) {
      last = { error: String(err?.message || err || '分析失败') };
      output.textContent = last.error;
    }
  }

  async function copyJson() {
    if (!last) {
      showToast('先点一次分析最新日志');
      return;
    }
    const text = JSON.stringify(last, null, 2);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        showToast('脱敏调试 JSON 已复制');
        return;
      }
    } catch { /* 继续走旧复制方式 */ }
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand('copy');
      showToast('脱敏调试 JSON 已复制');
    } catch {
      showToast('复制失败，请长按输出区域手动复制');
    } finally {
      area.remove();
    }
  }

  function open() {
    modal.hidden = false;
    void analyze();
  }

  function close() {
    modal.hidden = true;
  }

  for (const button of buttons) button.addEventListener('click', open);
  document.getElementById('dkDebugRefreshBtn')?.addEventListener('click', () => { void analyze(); });
  document.getElementById('dkDebugCopyBtn')?.addEventListener('click', () => { void copyJson(); });
  document.getElementById('dkKeyDebugCloseBtn')?.addEventListener('click', close);
  modal.addEventListener('click', (event) => {
    if (event.target === modal) close();
  });
}
// TEMP_KEY_DEBUG_END
