// 别克Car · 安卓互联入口：点击后弹出内置 CarPToCarL 连接面板
export function mountAndroidInterconnect(showToast) {
  const card = document.getElementById('androidInterconnectCard');
  if (!card) return;

  if (window.Capacitor?.getPlatform?.() === 'ios') {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  const badge = document.getElementById('aiStageBadge');
  const btn = document.getElementById('androidInterconnectBtn');
  const plugin = window.Capacitor?.Plugins?.AndroidInterconnect;

  const open = async () => {
    if (!plugin?.openBuickCar) {
      showToast?.('当前环境不支持安卓互联');
      return;
    }
    try {
      await plugin.openBuickCar();
    } catch (e) {
      showToast?.(e?.message || '无法打开别克Car');
    }
  };

  const refresh = async () => {
    if (!badge || !plugin?.getStatus) return;
    try {
      const s = await plugin.getStatus();
      if (s?.connected) {
        card.classList.add('is-connected');
        badge.textContent = '别克Car · 已连接';
        badge.style.color = '#1f9d6b';
      } else if (s?.connecting) {
        card.classList.remove('is-connected');
        badge.textContent = '别克Car · 连接中…';
        badge.style.color = '#9cc8ff';
      } else {
        card.classList.remove('is-connected');
        badge.textContent = '别克Car · 未连接';
        badge.style.color = '';
      }
    } catch {}
  };

  btn?.addEventListener('click', open);
  refresh();
  const timer = setInterval(refresh, 3000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
  window.addEventListener('beforeunload', () => clearInterval(timer));
}