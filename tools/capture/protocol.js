'use strict';
/**
 * 协议逆向解析层：把抓到的原始流量还原成「iBuick 取钥匙」的调用链。
 *
 * 做四件事：
 *  1. 接口地图：按 host + 路径模板聚合同类请求
 *  2. 调用链：按时间给每条请求打阶段标签（鉴权 → 车辆 → 钥匙 → 其它）
 *  3. 载荷解包：JWT / base64-JSON / 嵌套 JSON 字符串 / protobuf 试探
 *  4. 方案识别：签名头、时间戳、nonce、加密信封（data+ciphertext）、证书钉扎痕迹
 */

const crypto = require('crypto');

/* ------------------------------ 基础工具 ------------------------------ */

const STAGE_RULES = [
  ['auth', /(login|logout|oauth|authorize|token|refresh|sso|sms|captcha|password|credential|session)/i],
  ['key', /(digital[-_]?key|ble|bluetooth|nfc|pair|keym|key[-_]?material|vehiclekey|smartkey|virtualkey)/i],
  ['vehicle', /(vehicle|vin|garage|car[-_]?list|bind|owner|profile|subscription)/i],
  ['command', /(command|control|lock|unlock|start|horn|flash|window|trunk|sunroof)/i],
  ['telemetry', /(telemetry|status|snapshot|location|trip|fuel|mileage|diagnos)/i],
];

function stageOf(url, body) {
  for (const [stage, re] of STAGE_RULES) {
    if (re.test(url)) return stage;
  }
  // URL 看不出阶段时，只把强特征（钥匙物料）当成 key，避免被页面里的"登录"字样误判
  if (body && /(digital[-_]?key|ble[-_]?key|key[-_]?material|vehicle[-_]?key|smart[-_]?key)/i.test(body)) {
    return 'key';
  }
  return 'other';
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function tryBase64Json(value) {
  const text = String(value || '').trim();
  if (text.length < 16 || text.length % 4 !== 0 || !BASE64_RE.test(text)) return null;
  try {
    const decoded = Buffer.from(text, 'base64');
    if (decoded.length < 8) return null;
    const asText = decoded.toString('utf8');
    if (!/^[[{]/.test(asText.trim())) {
      // 可能是再套一层的密文或 protobuf
      return { kind: 'binary', bytes: decoded.length, preview: asText.replace(/[^\x20-\x7e]/g, '.').slice(0, 80) };
    }
    return { kind: 'json', value: JSON.parse(asText) };
  } catch {
    return null;
  }
}

function decodeJwt(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
    return { header, payload, signatureBytes: Buffer.from(parts[2], 'base64').length };
  } catch {
    return null;
  }
}

function isPrintable(text) {
  if (!text) return false;
  const sample = text.slice(0, 200);
  let printable = 0;
  for (const ch of sample) {
    const code = ch.codePointAt(0);
    if (code >= 0x20 || code === 9 || code === 10 || code === 13) printable += 1;
  }
  return printable / sample.length > 0.85;
}

/* ---------------------------- protobuf 试探 ---------------------------- */

function readVarint(buf, offset) {
  let result = 0;
  let shift = 0;
  let index = offset;
  while (index < buf.length && shift < 64) {
    const byte = buf[index];
    result += (byte & 0x7f) * Math.pow(2, shift);
    index += 1;
    if ((byte & 0x80) === 0) return { value: result, offset: index };
    shift += 7;
  }
  return null;
}

function tryProtobuf(buffer, depth = 0) {
  if (!buffer || buffer.length < 2 || depth > 3) return null;
  const fields = [];
  let offset = 0;
  let guard = 0;
  while (offset < buffer.length && guard < 64) {
    guard += 1;
    const tag = readVarint(buffer, offset);
    if (!tag) return null;
    offset = tag.offset;
    const fieldNo = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    if (fieldNo <= 0 || fieldNo > 1000) return null;
    if (wire === 0) {
      const val = readVarint(buffer, offset);
      if (!val) return null;
      fields.push({ field: fieldNo, wire: 'varint', value: val.value });
      offset = val.offset;
    } else if (wire === 2) {
      const len = readVarint(buffer, offset);
      if (!len) return null;
      offset = len.offset;
      const end = offset + len.value;
      if (end > buffer.length) return null;
      const chunk = buffer.subarray(offset, end);
      offset = end;
      const asText = chunk.toString('utf8');
      if (isPrintable(asText) && chunk.length) {
        fields.push({ field: fieldNo, wire: 'bytes', value: asText.slice(0, 120) });
      } else {
        const nested = tryProtobuf(chunk, depth + 1);
        fields.push({ field: fieldNo, wire: 'bytes', nested: nested || undefined, length: chunk.length });
      }
    } else if (wire === 1) {
      if (offset + 8 > buffer.length) return null;
      fields.push({ field: fieldNo, wire: 'fixed64', value: buffer.subarray(offset, offset + 8).toString('hex') });
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > buffer.length) return null;
      fields.push({ field: fieldNo, wire: 'fixed32', value: buffer.subarray(offset, offset + 4).toString('hex') });
      offset += 4;
    } else {
      return null;
    }
  }
  if (!fields.length) return null;
  return fields;
}

/* ------------------------------ JSON 体检 ------------------------------ */

const ENVELOPE_HINTS = /(cipher|encrypt|payload|nonce|iv|salt|sign|signature|digest|mac)$/i;
const CRYPTO_HINTS = [
  [/^[A-Za-z0-9+/]{44,}={0,2}$/, '疑似 base64 的 AES 密文/密钥（32B+）'],
  [/^[0-9a-fA-F]{32,128}$/, '疑似 hex 密钥/摘要'],
  [/^-----BEGIN/, 'PEM 物料'],
  [/^eyJ[A-Za-z0-9_-]+\./, 'JWT'],
];

function inspectJson(node, path, out, depth = 0) {
  if (out.length > 80 || depth > 8 || node === null) return;
  if (typeof node === 'string') {
    const text = node.trim();
    if (text.length >= 8) {
      for (const [re, label] of CRYPTO_HINTS) {
        if (re.test(text)) {
          out.push({ path, hint: label, sample: text.length > 64 ? `${text.slice(0, 24)}…` : text });
          break;
        }
      }
      const inner = tryBase64Json(text);
      if (inner && inner.kind === 'json') {
        out.push({ path, hint: 'base64 里套了一层 JSON（要做二次解析）', sample: Object.keys(inner.value).slice(0, 6).join(',') });
        inspectJson(inner.value, `${path}→b64`, out, depth + 1);
      } else if (BASE64_RE.test(text) && text.length % 4 === 0 && text.length >= 16) {
        const fields = tryProtobuf(Buffer.from(text, 'base64'));
        if (fields) {
          out.push({ path, hint: 'base64 载荷是 protobuf', sample: `${fields.length} 个字段`, fields: fields.slice(0, 8) });
        }
      }
    }
    return;
  }
  if (typeof node !== 'object') return;
  const entries = Array.isArray(node) ? node.map((v, i) => [String(i), v]) : Object.entries(node);
  for (const [key, value] of entries) {
    const next = path ? `${path}.${key}` : key;
    if (ENVELOPE_HINTS.test(key) && typeof value === 'string' && value.length >= 16) {
      out.push({ path: next, hint: `信封字段 ${key}（加密/签名材料）`, sample: `${value.slice(0, 16)}…(${value.length})` });
    }
    inspectJson(value, next, out, depth + 1);
  }
}

/* ------------------------------ 请求头体检 ------------------------------ */

const HEADER_HINTS = [
  [/^(x-)?(sign|signature|sig)$/i, '签名头'],
  [/nonce|salt/i, '随机数头（防重放）'],
  [/timestamp|^ts$|date/i, '时间戳头'],
  [/^x-.*token|authorization|cookie/i, '鉴权凭据'],
  [/device|imei|oaid|androidid|idfv/i, '设备指纹'],
  [/app-?version|user-?agent|channel/i, '渠道/版本'],
  [/encrypt|cipher/i, '加密协商'],
];

function inspectHeaders(headers) {
  const out = [];
  for (const name of Object.keys(headers || {})) {
    for (const [re, label] of HEADER_HINTS) {
      if (re.test(name)) {
        out.push({ header: name, label });
        break;
      }
    }
  }
  return out;
}

/* ------------------------------ 接口聚合 ------------------------------ */

function pathTemplate(pathname) {
  return String(pathname || '/')
    .split('?')[0]
    .replace(/\/\d{2,}(?=\/|$)/g, '/:id')
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{20,}(?=\/|$)/gi, '/:uuid')
    .replace(/\/[A-Za-z0-9_-]{24,}(?=\/|$)/g, '/:token');
}

function aggregate(entries) {
  const map = new Map();
  for (const entry of entries) {
    let url;
    try {
      url = new URL(entry.url);
    } catch {
      continue;
    }
    const key = `${url.host}${pathTemplate(url.pathname)}`;
    if (!map.has(key)) {
      map.set(key, {
        host: url.host,
        path: pathTemplate(url.pathname),
        kind: stageOf(entry.url, entry.responseBody || ''),
        count: 0,
        methods: new Set(),
        statuses: [],
        sampleUrl: entry.url,
        keyCount: 0,
      });
    }
    const item = map.get(key);
    item.count += 1;
    item.methods.add(entry.method);
    item.statuses.push(entry.status);
    item.keyCount += (entry.keys || []).length;
  }
  return [...map.values()].map((item) => Object.assign(item, {
    methods: [...item.methods],
    statuses: [...new Set(item.statuses)],
  })).sort((a, b) => b.count - a.count);
}

/* -------------------------------- 主入口 -------------------------------- */

function analyze(entries, options = {}) {
  const list = Array.isArray(entries) ? entries.slice() : [];
  list.sort((a, b) => a.id - b.id);

  const stages = [];
  const cryptoFindings = [];
  const protoFindings = [];
  const jwtFindings = [];
  const signedHeaders = new Map();

  for (const entry of list) {
    const stage = stageOf(entry.url, entry.responseBody || '');
    const headers = inspectHeaders(entry.responseHeaders && Object.keys(entry.responseHeaders).length
      ? Object.assign({}, entry.requestHeaders, entry.responseHeaders)
      : entry.requestHeaders);
    signedHeaders.set(entry.id, headers);

    const notes = [];
    const responseText = entry.responseBody || '';
    if (responseText.trim().startsWith('{') || responseText.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(responseText);
        const found = [];
        inspectJson(parsed, 'res', found);
        if (found.length) {
          for (const item of found) {
            if (item.fields && item.fields.length) {
              protoFindings.push({ id: entry.id, url: entry.url, embedded: item.path, fields: item.fields });
            }
          }
          cryptoFindings.push({ id: entry.id, url: entry.url, findings: found.slice(0, 12) });
          notes.push(`${found.length} 处加密/嵌套结构`);
        }
      } catch {
        notes.push('响应像 JSON 但解析失败（可能被截断）');
      }
    }

    const jwtMatch = responseText.match(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/);
    if (jwtMatch) {
      const decoded = decodeJwt(jwtMatch[0]);
      if (decoded) {
        jwtFindings.push({
          id: entry.id,
          url: entry.url,
          alg: decoded.header.alg,
          claims: Object.keys(decoded.payload),
          exp: decoded.payload.exp || null,
        });
        notes.push(`JWT alg=${decoded.header.alg}`);
      }
    }

    const base64 = entry.responseBodyBase64;
    if (base64) {
      const buffer = Buffer.from(base64, 'base64');
      const fields = tryProtobuf(buffer);
      if (fields) {
        protoFindings.push({ id: entry.id, url: entry.url, fields: fields.slice(0, 20) });
        notes.push(`protobuf 字段 ${fields.length} 个`);
      }
    }

    if (headers.length) notes.push(`带 ${headers.map((h) => h.label).join('/')}`);
    if ((entry.keys || []).length) notes.push(`命中 ${entry.keys.length} 个钥匙候选`);

    stages.push({
      id: entry.id,
      time: entry.time,
      stage,
      method: entry.method,
      url: entry.url,
      status: entry.status,
      durationMs: entry.durationMs,
      keyCount: (entry.keys || []).length,
      notes,
      headers,
    });
  }

  const endpoints = aggregate(list);
  const keys = [];
  for (const entry of list) {
    for (const key of entry.keys || []) {
      keys.push({
        id: entry.id,
        stage: stageOf(entry.url, ''),
        url: entry.url,
        path: key.path,
        field: key.field,
        kind: key.kind,
        score: key.score,
        digest: key.digest || crypto.createHash('sha1').update(String(key.value)).digest('hex'),
        value: key.value,
      });
    }
  }

  const summary = {
    totalRequests: list.length,
    hosts: [...new Set(endpoints.map((e) => e.host))],
    stages: stages.reduce((acc, s) => { acc[s.stage] = (acc[s.stage] || 0) + 1; return acc; }, {}),
    endpoints: endpoints.length,
    keyCandidates: keys.length,
    jwt: jwtFindings.length,
    protobuf: protoFindings.length,
    encryptedBodies: cryptoFindings.length,
  };

  const flow = buildKeyFlow(stages, keys);

  return {
    generatedAt: new Date().toISOString(),
    summary,
    endpoints,
    stages,
    keyFlow: flow,
    keys,
    crypto: { findings: cryptoFindings, jwt: jwtFindings, protobuf: protoFindings },
    hints: buildHints({ endpoints, keys, jwtFindings, protoFindings, cryptoFindings, stages }),
    ...(options.limit ? { stages: stages.slice(-options.limit) } : {}),
  };
}

function buildKeyFlow(stages, keys) {
  const relevant = stages.filter((s) => s.stage === 'auth' || s.stage === 'key' || s.stage === 'vehicle');
  const step = (stage) => relevant.filter((s) => s.stage === stage);
  return [
    { name: '登录 / 取 token', stage: 'auth', calls: step('auth').map(pick) },
    { name: '拉车辆信息', stage: 'vehicle', calls: step('vehicle').map(pick) },
    { name: '数字钥匙签发', stage: 'key', calls: step('key').map(pick) },
  ].map((group) => Object.assign(group, {
    keyCandidates: keys.filter((k) => k.stage === group.stage).length,
  }));
}

function pick(s) {
  return { id: s.id, method: s.method, url: s.url, status: s.status, time: s.time };
}

function buildHints({ endpoints, keys, jwtFindings, protoFindings, cryptoFindings, stages }) {
  const hints = [];
  if (!stages.length) hints.push('还没有抓包数据，先把 iBuick 的流量导到代理上。');
  if (stages.length && !jwtFindings.length && !cryptoFindings.length) {
    hints.push('没识别到 JWT / 加密信封：可能流量被证书钉扎挡住，或全部走二进制通道。');
  }
  if (keys.length) {
    const top = keys.slice().sort((a, b) => b.score - a.score)[0];
    hints.push(`最可能的钥匙字段：${top.path}（${top.kind}，评分 ${top.score}）`);
  } else if (stages.length) {
    hints.push('没有钥匙候选：先确认「数字钥匙」相关请求确实被抓到（看接口地图里有没有 digitalKey/ble 路径）。');
  }
  if (protoFindings.length) hints.push(`检测到 ${protoFindings.length} 条 protobuf 响应，字段结构已展开，可用于对齐字段号。`);
  if (endpoints.some((e) => /key/i.test(e.path))) hints.push('接口地图里已出现 key 相关路径，优先点开那几条看响应结构。');
  return hints;
}

module.exports = { analyze, stageOf, tryProtobuf, decodeJwt, pathTemplate, tryBase64Json };
