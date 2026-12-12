'use strict';
/**
 * 网络体检：告诉你在「手机和电脑不在同一网段」时该填哪个代理地址。
 *
 * 用法：
 *   npm run capture:net
 *
 * 会打印本机所有可用 IPv4、识别 Windows 移动热点 / iPhone 共享网段，
 * 并给出 iPhone Wi-Fi 代理应该填的「主机:端口」和防火墙放行命令。
 */

const os = require('os');
const http = require('http');

const PORT = Number(process.env.CAPTURE_PORT || 8899);

function classify(address) {
  if (address.startsWith('100.')) return { tag: 'Tailscale / CGNAT 地址（异地组网可用）', rank: 0 };
  if (address.startsWith('192.168.137.')) return { tag: 'Windows 移动热点网段', rank: 1 };
  if (address.startsWith('172.20.10.')) return { tag: 'iPhone 个人热点网段（电脑连热点时）', rank: 2 };
  if (/^192\.168\./.test(address)) return { tag: '家用/办公路由器网段', rank: 3 };
  if (/^10\./.test(address)) return { tag: '内网 10.x 网段', rank: 4 };
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return { tag: '内网 172.16-31 网段', rank: 5 };
  return { tag: '公网或特殊网段', rank: 9 };
}

function listAddresses() {
  const rows = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      rows.push({ name, address: item.address, ...classify(item.address) });
    }
  }
  return rows.sort((a, b) => a.rank - b.rank || a.address.localeCompare(b.address));
}

function probe(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/__capture/ping', timeout: 900 }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve(body.includes('"ok":true') ? 'ours' : 'other'));
    });
    req.on('timeout', () => { req.destroy(); resolve('none'); });
    req.on('error', () => resolve('none'));
  });
}

(async () => {
  const rows = listAddresses();
  const state = await probe(PORT);
  console.log('');
  console.log('本机可用 IPv4：');
  if (!rows.length) console.log('  （没有找到局域网地址，检查网卡/连接）');
  for (const row of rows) {
    console.log(`  ${row.address.padEnd(16)} ${row.tag}   [${row.name}]`);
  }
  console.log('');
  if (state === 'ours') {
    console.log(`抓包代理端口 ${PORT}：正在监听（我们的代理）✅`);
  } else if (state === 'other') {
    console.log(`抓包代理端口 ${PORT}：被其它程序占用 ❌`);
    console.log(`  换端口跑：npm run capture:proxy -- --port ${PORT + 1}`);
    console.log(`  iPhone 代理里把端口改成 ${PORT + 1}`);
    console.log(`  查占用：netstat -ano | findstr :${PORT}`);
  } else {
    console.log(`抓包代理端口 ${PORT}：没在监听（先运行 npm run capture:proxy）`);
  }
  const best = rows.find((r) => /热点/.test(r.tag)) || rows[0];
  if (best) {
    console.log('');
    console.log('iPhone Wi-Fi 代理这样填：');
    console.log(`  服务器：${best.address}`);
    console.log(`  端口：  ${PORT}`);
    console.log('  （设置 → Wi-Fi → 当前网络 ⓘ → 配置代理 → 手动）');
    console.log('');
    console.log('如果 iPhone 连不上，先放行防火墙（管理员 PowerShell）：');
    console.log(`  New-NetFirewallRule -DisplayName "Buick Capture ${PORT}" -Direction Inbound -Protocol TCP -LocalPort ${PORT} -Action Allow`);
  }
  console.log('');
  console.log('不在同一网段的三种解法：');
  console.log('  1) 电脑开「移动热点」，iPhone 连电脑 → 手机就在 Wi-Fi 上，代理可用');
  console.log('  2) 异地：装 Tailscale（电脑+iPhone 同一账号），代理填电脑的 100.x.x.x:端口');
  console.log('  3) 都不行：iPhone 用 Shadowrocket/Thor 抓包导出 HAR → App 里「导入抓包文件」，不需要电脑');
  console.log('');
})();
