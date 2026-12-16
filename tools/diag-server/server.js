// 别克 Control 远程诊断收集服务（部署在自己的阿里云服务器上）
// 功能：
//   POST /diag                 App 上传的 VPN 抓包诊断 JSON
//   POST /capture?name=xxx.bin  App 上传的原始 iBuick 日志上传包（multipart+gzip）
//   GET  /diag/list            列出所有诊断与抓包文件
//   GET  /diag/file/<name>     下载某个文件
//   GET  /diag/text/<name>     直接返回诊断 JSON 文本
// 运行：node server.js  （默认端口 8787，可用 PORT 环境变量改）
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT) || 8787;
const ROOT = path.join(__dirname, 'data');
fs.mkdirSync(ROOT, { recursive: true });

function listFiles() {
  return fs.readdirSync(ROOT).filter((f) => fs.statSync(path.join(ROOT, f)).isFile())
    .map((f) => ({ name: f, size: fs.statSync(path.join(ROOT, f)).size, time: fs.statSync(path.join(ROOT, f)).mtimeMs }))
    .sort((a, b) => b.time - a.time);
}

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
  if (req.method === 'GET') {
    if (url.pathname === '/' || url.pathname === '/diag/list') return send(res, 200, JSON.stringify(listFiles(), null, 2));
    const m = url.pathname.match(/^\/diag\/(file|text)\/(.+)$/);
    if (m) {
      const file = path.join(ROOT, path.basename(decodeURIComponent(m[2])));
      if (!fs.existsSync(file)) return send(res, 404, 'not found', 'text/plain');
      if (m[1] === 'text') return send(res, 200, fs.readFileSync(file), 'text/plain; charset=utf-8');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${path.basename(file)}"` });
      return fs.createReadStream(file).pipe(res);
    }
    return send(res, 404, 'not found', 'text/plain');
  }
  if (req.method === 'POST') {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 64 * 1024 * 1024) { req.destroy(); return; } chunks.push(c); });
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const ver = String(req.headers['x-buick-version'] || 'unknown').replace(/[^\w.\- ()]/g, '').slice(0, 40);
      if (url.pathname === '/diag') {
        const name = `diag-${ts}-${ver}.json`;
        fs.writeFileSync(path.join(ROOT, name), body);
        console.log(`[diag] ${name} ${body.length}B from ${ip}`);
        return send(res, 200, JSON.stringify({ ok: true, name }));
      }
      if (url.pathname === '/capture') {
        const name = `capture-${ts}-${ver}-${path.basename(url.searchParams.get('name') || 'upload.bin')}`;
        fs.writeFileSync(path.join(ROOT, name), body);
        console.log(`[capture] ${name} ${body.length}B from ${ip}`);
        return send(res, 200, JSON.stringify({ ok: true, name }));
      }
      return send(res, 404, 'not found', 'text/plain');
    });
    return;
  }
  send(res, 405, 'method not allowed', 'text/plain');
});

server.listen(PORT, '0.0.0.0', () => console.log(`diag server listening on 0.0.0.0:${PORT}, data dir: ${ROOT}`));
