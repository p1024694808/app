'use strict';
/**
 * APK 静态逆向扫描：不开模拟器、不装 Frida，直接从 iBuick 的安装包里把
 * 接口域名、数字钥匙相关符号、证书钉扎实现、BLE UUID、权限清单挖出来，
 * 和动态抓到的流量对齐，决定「从哪条接口取钥匙、要不要绕钉扎”。
 *
 * 用法：
 *   node tools/reverse/apk-scan.js iBuick.apk
 *   node tools/reverse/apk-scan.js iBuick.apk --out captures/reverse
 *
 * 手机取包：
 *   adb shell pm path com.shanghaigm.android.ibuick
 *   adb pull /data/app/.../base.apk iBuick.apk
 *   # 有 split APK 时把 base.apk 和 split_config.*.apk 一起拉下来，分别扫
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/* ------------------------------ ZIP 解析 ------------------------------ */

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

function findEocd(buffer) {
  const start = Math.max(0, buffer.length - 0x10000);
  for (let i = buffer.length - 22; i >= start; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      return {
        entries: buffer.readUInt16LE(i + 10),
        centralOffset: buffer.readUInt32LE(i + 16),
      };
    }
  }
  return null;
}

function readCentralDirectory(buffer) {
  const eocd = findEocd(buffer);
  if (!eocd) throw new Error('不是有效的 zip/apk（找不到 EOCD）');
  const files = [];
  let offset = eocd.centralOffset;
  for (let i = 0; i < eocd.entries; i += 1) {
    if (buffer.readUInt32LE(offset) !== CENTRAL_SIG) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    files.push({ name, method, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

function readEntry(buffer, entry) {
  const offset = entry.localOffset;
  if (buffer.readUInt32LE(offset) !== LOCAL_SIG) return null;
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLength + extraLength;
  const raw = buffer.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) return raw;
  if (entry.method === 8) {
    try {
      return zlib.inflateRawSync(raw);
    } catch {
      return null;
    }
  }
  return null;
}

/* ------------------------------- DEX 字符串 ------------------------------- */

function readUleb128(buffer, offset) {
  let result = 0;
  let shift = 0;
  let index = offset;
  while (index < buffer.length) {
    const byte = buffer[index];
    result |= (byte & 0x7f) << shift;
    index += 1;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return { value: result >>> 0, offset: index };
}

function decodeMutf8(bytes) {
  // MUTF-8 与 UTF-8 基本兼容，唯一区别是 U+0000 编码成 C0 80
  const text = bytes.toString('utf8');
  return text.replace(/\u0000/g, '');
}

function extractDexStrings(dex) {
  if (dex.length < 0x70 || dex.subarray(0, 4).toString('latin1') !== 'dex\n') {
    return [];
  }
  const stringIdsSize = dex.readUInt32LE(0x38);
  const stringIdsOff = dex.readUInt32LE(0x3c);
  if (!stringIdsSize || stringIdsOff <= 0 || stringIdsOff + stringIdsSize * 4 > dex.length) {
    return [];
  }
  const strings = [];
  for (let i = 0; i < stringIdsSize; i += 1) {
    const dataOffset = dex.readUInt32LE(stringIdsOff + i * 4);
    if (dataOffset <= 0 || dataOffset >= dex.length) continue;
    const { offset } = readUleb128(dex, dataOffset);
    let end = offset;
    while (end < dex.length && dex[end] !== 0) end += 1;
    const text = decodeMutf8(dex.subarray(offset, end));
    if (text) strings.push(text);
  }
  return strings;
}

/* ------------------------------ 二进制 XML ------------------------------ */

function extractUtf16Strings(buffer) {
  const out = [];
  let index = 0;
  while (index + 1 < buffer.length) {
    if (buffer[index] >= 0x20 && buffer[index] < 0x7f && buffer[index + 1] === 0) {
      let end = index;
      while (end + 1 < buffer.length && buffer[end] >= 0x20 && buffer[end] < 0x7f && buffer[end + 1] === 0) {
        end += 2;
      }
      const text = buffer.subarray(index, end).toString('utf16le');
      if (text.length >= 4) out.push(text);
      index = end + 2;
    } else {
      index += 1;
    }
  }
  return out;
}

/* ------------------------------ 特征提取 ------------------------------ */

const INTERESTING = {
  digitalKey: /(digital[-_]?key|vehicle[-_]?key|smart[-_]?key|virtual[-_]?key|ble[-_]?key|key[-_]?material|bluetooth|pairing|pair[-_]?code)/i,
  pinning: /(certificatepinner|cert[-_]?pinner|trustkit|appmattus|ssl[-_]?pinning|x509trustmanager|network_security_config|pin[-_]?sha256)/i,
  keystore: /(androidkeystore|keychain|keystore|encryptedsharedpreferences|sharedpreferences)/i,
  crypto: /(aes|rsa|ecb|cbc|gcm|sm2|sm4|hmac|sha256)/i,
  endpoints: /https?:\/\/[^\s"'<>\\]+/i,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
};

function classifyStrings(strings) {
  const found = {
    endpoints: new Set(),
    hosts: new Set(),
    digitalKey: new Set(),
    pinning: new Set(),
    keystore: new Set(),
    crypto: new Set(),
    bleUuids: new Set(),
    packages: new Set(),
  };
  for (const text of strings) {
    if (text.length > 400) continue;
    if (INTERESTING.endpoints.test(text)) {
      const urls = text.match(/https?:\/\/[^\s"'<>\\]+/g) || [];
      for (const url of urls) {
        found.endpoints.add(url.slice(0, 200));
        try {
          found.hosts.add(new URL(url).host);
        } catch { /* 不是合法 URL */ }
      }
    }
    if (INTERESTING.digitalKey.test(text) && text.length < 120) found.digitalKey.add(text);
    if (INTERESTING.pinning.test(text) && text.length < 120) found.pinning.add(text);
    if (INTERESTING.keystore.test(text) && text.length < 120) found.keystore.add(text);
    if (INTERESTING.crypto.test(text) && text.length < 60) found.crypto.add(text);
    if (INTERESTING.uuid.test(text)) found.bleUuids.add(text.toLowerCase());
    if (/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){2,}$/i.test(text) && text.length < 80) found.packages.add(text);
  }
  const toArray = (set, limit = 60) => [...set].slice(0, limit);
  return {
    endpoints: toArray(found.endpoints, 80),
    hosts: toArray(found.hosts, 40),
    digitalKey: toArray(found.digitalKey, 60),
    pinning: toArray(found.pinning, 30),
    keystore: toArray(found.keystore, 30),
    crypto: toArray(found.crypto, 30),
    bleUuids: toArray(found.bleUuids, 40),
    packages: toArray(found.packages, 40),
  };
}

/* -------------------------------- 主流程 -------------------------------- */

function scan(apkPath) {
  const buffer = fs.readFileSync(apkPath);
  const entries = readCentralDirectory(buffer);
  const allStrings = [];
  const scanned = [];
  let dexCount = 0;

  for (const entry of entries) {
    if (/^classes\d*\.dex$/.test(entry.name) || entry.name === 'AndroidManifest.xml'
      || /^res\/xml\/.*\.xml$/.test(entry.name)) {
      const data = readEntry(buffer, entry);
      if (!data) continue;
      scanned.push({ name: entry.name, bytes: data.length });
      if (entry.name.endsWith('.dex')) {
        dexCount += 1;
        allStrings.push(...extractDexStrings(data));
      } else {
        allStrings.push(...extractUtf16Strings(data));
      }
    }
  }

  const features = classifyStrings(allStrings);
  const packageGuess = features.packages.find((p) => /shanghaigm|saic|gm|buick|ibuick/i.test(p)) || null;

  return {
    apk: path.resolve(apkPath),
    sizeBytes: buffer.length,
    entries: entries.length,
    dexCount,
    scanned,
    strings: allStrings.length,
    features,
    packageGuess,
    risk: {
      pinning: features.pinning.length > 0,
      keepsKeyPlain: features.keystore.length === 0,
      hasDigitalKeyApi: features.digitalKey.length > 0,
    },
  };
}

function toMarkdown(report) {
  const line = (s = '') => `${s}\n`;
  const list = (items, empty = '（无）') => (items.length ? items.map((i) => `- \`${i}\``).join('\n') : empty);
  let md = '';
  md += line(`# APK 静态解析 · ${path.basename(report.apk)}`);
  md += line();
  md += line(`- 包体积：${(report.sizeBytes / 1024 / 1024).toFixed(1)} MB，zip 条目 ${report.entries} 个`);
  md += line(`- 解析：${report.dexCount} 个 dex，字符串 ${report.strings} 条`);
  md += line(`- 包名线索：${report.packageGuess || '未识别'}`);
  md += line(`- 证书钉扎：${report.risk.pinning ? '有（流量会被拦，需要 Frida 或改包）' : '未发现明显钉扎'}`);
  md += line();
  md += line('## 接口域名与地址');
  md += line(list(report.features.hosts));
  md += line();
  md += line('## 数字钥匙相关符号');
  md += line(list(report.features.digitalKey));
  md += line();
  md += line('## 钉扎 / 网络安全配置');
  md += line(list(report.features.pinning));
  md += line();
  md += line('## BLE 128 位 UUID');
  md += line(list(report.features.bleUuids));
  md += line();
  md += line('## 钥匙存储痕迹');
  md += line(list(report.features.keystore));
  md += line();
  md += line('## 加密算法符号');
  md += line(list(report.features.crypto));
  md += line();
  md += line('## 完整 URL');
  md += line(list(report.features.endpoints));
  return md;
}

function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes('--help')) {
    console.log('node tools/reverse/apk-scan.js <apk> [--out captures/reverse]');
    process.exit(0);
  }
  const apk = args[0];
  const outIndex = args.indexOf('--out');
  const outDir = outIndex >= 0 ? args[outIndex + 1] : path.join(process.cwd(), 'captures', 'reverse');
  const report = scan(apk);
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.basename(apk).replace(/[^\w.-]+/g, '_');
  const jsonPath = path.join(outDir, `${base}.json`);
  const mdPath = path.join(outDir, `${base}.md`);
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  fs.writeFileSync(mdPath, toMarkdown(report));
  console.log(`[apk-scan] dex ${report.dexCount} 个，字符串 ${report.strings} 条`);
  console.log(`[apk-scan] 域名 ${report.features.hosts.length} 个，钥匙符号 ${report.features.digitalKey.length} 个，钉扎 ${report.features.pinning.length} 个`);
  console.log(`[apk-scan] 报告：${mdPath}`);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('[apk-scan] 失败:', err.message);
    process.exit(1);
  }
}

module.exports = { scan, toMarkdown, extractDexStrings, readCentralDirectory };
