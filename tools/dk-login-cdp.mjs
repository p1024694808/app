// 通过 WebView 调试端口填表并点击登录（仅调试用）
const list = await (await fetch('http://127.0.0.1:9222/json')).json();
const page = list.find((p) => p.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
const expr = `(() => {
  const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); };
  document.getElementById('onstarAccountCard').open = true;
  set('onstarPhoneInput', '${process.env.PHONE}');
  set('onstarPwdInput', '${process.env.PWD}');
  set('onstarLoginPinInput', '${process.env.PIN}');
  const btn = document.getElementById('pwdLoginBtn');
  btn.click();
  return 'clicked:' + (btn ? btn.textContent.trim() : 'none');
})()`;
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
const msg = await new Promise((r) => (ws.onmessage = (e) => r(JSON.parse(e.data))));
console.log(JSON.stringify(msg.result));
ws.close();
