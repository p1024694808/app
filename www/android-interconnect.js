// HYPERCAR_INTEGRATION
export function mountAndroidInterconnect(showError, confirmOpen) {
  const plugin = window.Capacitor?.Plugins?.AndroidInterconnect;
  const card = document.getElementById('androidInterconnectCard');
  const button = document.getElementById('androidInterconnectBtn');
  if (window.Capacitor?.getPlatform?.() !== 'android' || !plugin || !card || !button) return;

  plugin.availability().then(({ available }) => { card.hidden = !available; }).catch(() => {});
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      if (await confirmOpen()) await plugin.open();
    } catch {
      showError('未能打开安卓互联，请重试');
    } finally {
      button.disabled = false;
    }
  });
}
