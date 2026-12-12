'use strict';

const claimButton = document.getElementById('claim');
const copyButton = document.getElementById('copy');
const codeField = document.getElementById('code');
const result = document.getElementById('result');
const terms = document.getElementById('terms');
const status = document.getElementById('status');
const tokenKey = 'buick.claim.token.v1';
let token;

function getToken() {
  if (token) return token;
  let saved;
  try { saved = localStorage.getItem(tokenKey); } catch {}
  if (/^[0-9a-f]{64}$/.test(saved || '')) {
    token = saved;
    return token;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  token = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  try { localStorage.setItem(tokenKey, token); } catch {}
  return token;
}

function showStatus(message, isError = false) {
  status.textContent = message;
  status.classList.toggle('error', isError);
}

claimButton.addEventListener('click', async () => {
  claimButton.disabled = true;
  claimButton.textContent = '正在领取…';
  showStatus('');

  try {
    const response = await fetch('/api/license/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: getToken() }),
    });
    const data = await response.json();
    if (!response.ok || !data.ok || !data.code) {
      showStatus(data.message || '暂时无法领取，请稍后重试。', true);
      return;
    }
    codeField.value = data.code;
    terms.textContent = '首次激活后有效 ' + data.days + ' 天 · 最多 ' + data.maxDevices + ' 台设备';
    result.hidden = false;
    claimButton.hidden = true;
    copyButton.focus();
  } catch {
    showStatus('领取请求未完成，请检查网络后重试。', true);
  } finally {
    claimButton.disabled = false;
    claimButton.textContent = '领取授权码';
  }
});

copyButton.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(codeField.value);
    showStatus('已复制。请到别克 Control App 粘贴并激活。');
  } catch {
    codeField.focus();
    codeField.select();
    showStatus('授权码已选中，请使用设备的复制功能。');
  }
});
