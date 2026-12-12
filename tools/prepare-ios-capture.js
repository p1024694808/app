const fs = require('node:fs');
const path = require('node:path');

// 把 iOS 侧的数字钥匙桥接代码追加到 AppDelegate.swift（与 prepare-ios-map.js 一样的注入方式），
// 避免直接改 Xcode 工程文件。
const appDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'ios', 'App', 'App'));
const delegate = path.join(appDir, 'AppDelegate.swift');
const marker = '// Buick digital key bridge';
const source = fs.readFileSync(path.join(__dirname, 'DigitalKeyBridge.swift'), 'utf8');

if (!fs.existsSync(delegate)) {
  console.log('[ios-capture] 未找到 AppDelegate.swift，跳过（本地没有 iOS 工程时属正常）');
  process.exit(0);
}

const existing = fs.readFileSync(delegate, 'utf8');
const head = existing.split(marker)[0].trimEnd();
fs.writeFileSync(delegate, `${head}\n\n${marker}\n${source}\n`);
console.log('[ios-capture] 已注入 DigitalKeyBridge.swift');
