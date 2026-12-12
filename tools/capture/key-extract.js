'use strict';
// 抓包关键物料识别：从抓到的请求/响应里挑出蓝牙钥匙、数字钥匙、令牌、证书等候选值。
// 只做启发式标注，不负责解密任何被系统保护的存储。

const crypto = require('crypto');

const FIELD_HINTS = [
  /ble[_-]?(key|token|secret|pin|code|credential)/i,
  /bluetooth[_-]?(key|token|secret|pin|credential)/i,
  /(digital|virtual|smart|vehicle|car|remote)[_-]?key/i,
  /key[_-]?(material|data|value|bytes|content|blob)/i,
  /(secret|private)[_-]?key/i,
  /(aes|rsa|ec|sm2|sm4)[_-]?key/i,
  /(session|access|refresh|perm|device|pair|pairing)[_-]?(key|token|secret)/i,
  /(key|token|secret|credential|pin|sign|signature|cert|certificate)$/i,
];

const PEM_RE = /-----BEGIN [A-Z0-9 ]*?(PRIVATE KEY|PUBLIC KEY|CERTIFICATE)-----[\s\S]{40,}?-----END [A-Z0-9 ]*?\1-----/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const HEX_RE = /\b[0-9a-fA-F]{32,128}\b/g;
const B64_RE = /\b[A-Za-z0-9+/]{24,}={0,2}\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

function looksBase64(value) {
  if (value.length < 24 || value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  try {
    const decoded = Buffer.from(value, 'base64');
    return decoded.length >= 16;
  } catch {
    return false;
  }
}

function fieldScore(field) {
  if (!field) return 0;
  for (const hint of FIELD_HINTS) if (hint.test(field)) return 2;
  return 0;
}

function valueScore(value, field) {
  let score = fieldScore(field);
  if (PEM_RE.test(value)) score += 3;
  PEM_RE.lastIndex = 0;
  if (/eyJ[A-Za-z0-9_-]{8,}\./.test(value)) score += 2;
  if (/^[0-9a-fA-F]{32,128}$/.test(value)) score += 2;
  if (looksBase64(value)) score += 1;
  if (value.length > 512) score -= 1;
  return score;
}

function safeString(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/**
 * 递归遍历 JSON，挑出可疑字段。
 */
function walkJson(node, path, out, depth = 0) {
  if (out.length >= 300 || depth > 10 || node === null || typeof node !== 'object') return;
  const entries = Array.isArray(node) ? node.map((v, i) => [String(i), v]) : Object.entries(node);
  for (const [key, value] of entries) {
    const nextPath = path ? `${path}.${key}` : key;
    if (value && typeof value === 'object') {
      walkJson(value, nextPath, out, depth + 1);
      continue;
    }
    const text = safeString(value);
    if (!text || text.length < 8 || text.length > 4096) continue;
    const score = valueScore(text, key);
    if (score >= 2) {
      out.push({
        source: 'json',
        path: nextPath,
        field: key,
        value: text,
        score,
        kind: classify(text, key),
      });
    }
  }
}

function classify(value, field = '') {
  if (/-----BEGIN .*PRIVATE KEY-----/.test(value)) return 'private-key-pem';
  if (/-----BEGIN CERTIFICATE-----/.test(value)) return 'certificate-pem';
  if (/eyJ[A-Za-z0-9_-]{8,}\./.test(value)) return 'jwt';
  if (/^[0-9a-fA-F]{32,128}$/.test(value)) return 'hex-key';
  if (looksBase64(value)) return 'base64-blob';
  if (UUID_RE.test(value)) return 'uuid';
  if (/key|secret|pin/i.test(field)) return 'named-secret';
  return 'string';
}

function scanText(text, out) {
  if (out.length >= 300 || !text) return;
  let match;
  PEM_RE.lastIndex = 0;
  while ((match = PEM_RE.exec(text)) && out.length < 300) {
    out.push({ source: 'body', path: '(pem)', field: 'pem', value: match[0], score: 5, kind: classify(match[0]) });
  }
  JWT_RE.lastIndex = 0;
  while ((match = JWT_RE.exec(text)) && out.length < 300) {
    out.push({ source: 'body', path: '(jwt)', field: 'jwt', value: match[0], score: 3, kind: 'jwt' });
  }
}

function dedupe(items) {
  const seen = new Map();
  for (const item of items) {
    const digest = crypto.createHash('sha1').update(item.value).digest('hex');
    const prev = seen.get(digest);
    if (prev) {
      prev.score = Math.max(prev.score, item.score);
      prev.sources = prev.sources || [prev.path];
      if (!prev.sources.includes(item.path)) prev.sources.push(item.path);
      continue;
    }
    seen.set(digest, Object.assign({}, item, { digest, sources: [item.path] }));
  }
  return [...seen.values()].sort((a, b) => b.score - a.score);
}

/**
 * @param {{url?: string, method?: string, responseBody?: string, requestBody?: string}} entry
 * @returns {Array<{path:string, field:string, value:string, kind:string, score:number}>}
 */
function extractKeys(entry) {
  const found = [];
  const tryJson = (text, scope) => {
    if (!text) return;
    const trimmed = text.trim();
    if (!/^[[{]/.test(trimmed)) return;
    try {
      const parsed = JSON.parse(trimmed);
      const out = [];
      walkJson(parsed, scope, out);
      for (const item of out) found.push(item);
    } catch {
      /* 不是合法 JSON，走文本扫描 */
    }
  };
  tryJson(entry.responseBody, 'res');
  tryJson(entry.requestBody, 'req');
  scanText(entry.responseBody, found);
  scanText(entry.requestBody, found);
  return dedupe(found).slice(0, 120);
}

module.exports = { extractKeys, classify };
