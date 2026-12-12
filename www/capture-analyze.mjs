// 纯前端版的抓包解析：不依赖电脑代理，直接吃 HAR / JSON 导出文件。
// 给 IPA 自签 iOS 用：手机抓包 App（Shadowrocket / Thor / Reqable / Stream）导出 HAR，
// 导入本 App 后用同一套规则还原调用链、抽出钥匙候选。

const STAGE_RULES = [
  ['auth', /(login|logout|oauth|authorize|token|refresh|sso|sms|captcha|password|credential|session)/i],
  ['key', /(digital[-_]?key|ble|bluetooth|nfc|pair|keym|key[-_]?material|vehiclekey|smartkey|virtualkey)/i],
  ['vehicle', /(vehicle|vin|garage|car[-_]?list|bind|owner|profile|subscription)/i],
  ['command', /(command|control|lock|unlock|start|horn|flash|window|trunk|sunroof)/i],
  ['telemetry', /(telemetry|status|snapshot|location|trip|fuel|mileage|diagnos)/i],
];

const FIELD_HINTS = [
  /ble[_-]?(key|token|secret|pin|code|credential)/i,
  /bluetooth[_-]?(key|token|secret|pin|credential)/i,
  /(digital|virtual|smart|vehicle|car|remote)[_-]?key/i,
  /key[_-]?(material|data|value|bytes|content|blob)/i,
  /(secret|private)[_-]?key/i,
  /(aes|rsa|ec|sm2|sm4)[_-]?key/i,
  /(session|access|refresh|perm|device|pair|pairing)[_-]?(key|token|secret)/i,
  /(key|token|secret|credential|pin|sign|signature)$/i,
];

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function stageOf(url) {
  for (const [stage, re] of STAGE_RULES) if (re.test(url)) return stage;
  return 'other';
}

function decodeBase64(text) {
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function base64ToText(text) {
  const bytes = decodeBase64(text);
  if (!bytes) return null;
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

function looksBase64(value) {
  if (value.length < 16 || value.length % 4 !== 0 || !BASE64_RE.test(value)) return false;
  const bytes = decodeBase64(value);
  return Boolean(bytes && bytes.length >= 8);
}

function classify(value) {
  if (/-----BEGIN .*PRIVATE KEY-----/.test(value)) return 'private-key-pem';
  if (/-----BEGIN CERTIFICATE-----/.test(value)) return 'certificate-pem';
  if (/^eyJ[A-Za-z0-9_-]{8,}\./.test(value)) return 'jwt';
  if (/^[0-9a-fA-F]{32,128}$/.test(value)) return 'hex-key';
  if (looksBase64(value)) return 'base64-blob';
  return 'string';
}

/* ------------------------------- protobuf ------------------------------- */

function readVarint(bytes, offset) {
  let result = 0;
  let shift = 0;
  let index = offset;
  while (index < bytes.length && shift < 64) {
    const byte = bytes[index];
    result += (byte & 0x7f) * 2 ** shift;
    index += 1;
    if ((byte & 0x80) === 0) return { value: result, offset: index };
    shift += 7;
  }
  return null;
}

export function tryProtobuf(bytes, depth = 0) {
  if (!bytes || bytes.length < 2 || depth > 3) return null;
  const fields = [];
  let offset = 0;
  let guard = 0;
  while (offset < bytes.length && guard < 64) {
    guard += 1;
    const tag = readVarint(bytes, offset);
    if (!tag) return null;
    offset = tag.offset;
    const fieldNo = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    if (fieldNo <= 0 || fieldNo > 1000) return null;
    if (wire === 0) {
      const value = readVarint(bytes, offset);
      if (!value) return null;
      fields.push({ field: fieldNo, wire: 'varint', value: value.value });
      offset = value.offset;
    } else if (wire === 2) {
      const len = readVarint(bytes, offset);
      if (!len) return null;
      offset = len.offset;
      const end = offset + len.value;
      if (end > bytes.length) return null;
      const chunk = bytes.subarray(offset, end);
      offset = end;
      let text = '';
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(chunk);
      } catch {
        text = '';
      }
      if (text && /^[\x20-\x7e\u4e00-\u9fa5\s]+$/.test(text)) {
        fields.push({ field: fieldNo, wire: 'bytes', value: text.slice(0, 120) });
      } else {
        const nested = tryProtobuf(chunk, depth + 1);
        fields.push({ field: fieldNo, wire: 'bytes', nested: nested || undefined, length: chunk.length });
      }
    } else if (wire === 1) {
      if (offset + 8 > bytes.length) return null;
      fields.push({ field: fieldNo, wire: 'fixed64', value: Array.from(bytes.subarray(offset, offset + 8)).map((b) => b.toString(16).padStart(2, '0')).join('') });
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > bytes.length) return null;
      fields.push({ field: fieldNo, wire: 'fixed32', value: Array.from(bytes.subarray(offset, offset + 4)).map((b) => b.toString(16).padStart(2, '0')).join('') });
      offset += 4;
    } else {
      return null;
    }
  }
  return fields.length ? fields : null;
}

/* -------------------------------- HAR -------------------------------- */

function headersToObject(headers) {
  const out = {};
  if (Array.isArray(headers)) {
    for (const item of headers) {
      if (item && item.name) out[String(item.name).toLowerCase()] = item.value;
    }
  } else if (headers && typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = value;
  }
  return out;
}

export function parseHar(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('文件不是合法 JSON');
  }
  const entries = (data && data.log && Array.isArray(data.log.entries)) ? data.log.entries
    : (Array.isArray(data) ? data : (Array.isArray(data.entries) ? data.entries : null));
  if (!entries) throw new Error('不是 HAR：找不到 log.entries');

  return entries.map((item, index) => {
    const request = item.request || {};
    const response = item.response || {};
    const responseHeaders = headersToObject(response.headers);
    const requestHeaders = headersToObject(request.headers);
    const content = response.content || {};
    let body = '';
    if (content.text) {
      body = content.encoding === 'base64' ? (base64ToText(content.text) || '') : content.text;
    }
    return {
      id: index + 1,
      time: item.startedDateTime || new Date().toISOString(),
      method: String(request.method || 'GET').toUpperCase(),
      url: String(request.url || ''),
      status: Number(response.status) || 0,
      requestHeaders,
      responseHeaders,
      contentType: responseHeaders['content-type'] || (response.content && response.content.mimeType) || '',
      size: Number((response.content && response.content.size) || response.bodySize || 0),
      requestBody: (request.postData && request.postData.text) || '',
      responseBody: body,
      durationMs: Number(item.time) || 0,
    };
  }).filter((entry) => entry.url);
}

/* ------------------------------ 字段体检 ------------------------------ */

function walkJson(node, path, out, depth = 0) {
  if (out.length > 120 || depth > 9 || node === null || typeof node !== 'object') return;
  const entries = Array.isArray(node) ? node.map((value, index) => [String(index), value]) : Object.entries(node);
  for (const [key, value] of entries) {
    const next = path ? `${path}.${key}` : key;
    if (value && typeof value === 'object') {
      walkJson(value, next, out, depth + 1);
      continue;
    }
    const text = typeof value === 'string' ? value : '';
    if (!text || text.length < 8 || text.length > 4096) continue;
    const hinted = FIELD_HINTS.some((re) => re.test(key));
    const strong = /ble[_-]?key|digital|key[_-]?material|vehicle[_-]?key|smart[_-]?key/i.test(key);
    if (hinted || classify(text) !== 'string') {
      const kind = classify(text);
      out.push({
        path: next,
        field: key,
        value: text,
        kind,
        score: (hinted ? 2 : 0) + (strong ? 3 : 0) + (kind === 'hex-key' ? 2 : kind === 'jwt' ? 2 : 1),
      });
    }
  }
}

function inspectEnvelope(text, path, findings) {
  const trimmed = String(text || '').trim();
  if (!/^[[{]/.test(trimmed)) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  const out = [];
  walkJson(parsed, path, out);
  for (const item of out) {
    const bytes = item.kind === 'base64-blob' || item.kind === 'hex-key' ? decodeBase64(item.value) : null;
    if (bytes) {
      const fields = tryProtobuf(bytes);
      if (fields) {
        item.fields = fields;
        findings.push({ path: item.path, hint: 'base64 载荷是 protobuf', fields });
      }
    }
  }
  return out;
}

/* ------------------------------- 主分析 ------------------------------- */

export function analyzeEntries(entries) {
  const list = entries.slice().sort((a, b) => a.id - b.id);
  const stages = [];
  const keys = [];
  const jwtList = [];
  const protoList = [];
  const envelope = [];

  for (const entry of list) {
    const stage = stageOf(entry.url);
    const found = inspectEnvelope(entry.responseBody, 'res', envelope) || [];
    for (const item of found) {
      keys.push({ id: entry.id, stage, url: entry.url, path: item.path, field: item.field, kind: item.kind, score: item.score, value: item.value });
      if (item.fields) {
        protoList.push({ id: entry.id, url: entry.url, embedded: item.path, fields: item.fields });
      }
    }
    const jwtMatch = String(entry.responseBody || '').match(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/);
    if (jwtMatch) {
      const payload = base64ToText(jwtMatch[0].split('.')[1].replace(/-/g, '+').replace(/_/g, '/'));
      let claims = [];
      try {
        claims = Object.keys(JSON.parse(payload || '{}'));
      } catch {
        claims = [];
      }
      jwtList.push({ id: entry.id, url: entry.url, claims });
    }
    const b64Body = entry.responseBodyBase64
      || (entry.responseBody && looksBase64(entry.responseBody.trim()) ? entry.responseBody.trim() : '');
    if (b64Body) {
      const fields = tryProtobuf(decodeBase64(b64Body) || new Uint8Array());
      if (fields) protoList.push({ id: entry.id, url: entry.url, fields });
    }
    stages.push({
      id: entry.id,
      time: entry.time,
      stage,
      method: entry.method,
      url: entry.url,
      status: entry.status,
      durationMs: entry.durationMs,
      keyCount: found.length,
      notes: found.length ? [`命中 ${found.length} 个钥匙候选`] : [],
      headers: [],
    });
  }

  const endpointMap = new Map();
  for (const entry of list) {
    let url;
    try {
      url = new URL(entry.url);
    } catch {
      continue;
    }
    const template = url.pathname.replace(/\/\d{2,}(?=\/|$)/g, '/:id')
      .replace(/\/[0-9a-f]{8}-[0-9a-f-]{20,}(?=\/|$)/gi, '/:uuid');
    const key = `${url.host}${template}`;
    if (!endpointMap.has(key)) {
      endpointMap.set(key, { host: url.host, path: template, kind: stageOf(entry.url), count: 0, methods: new Set(), keyCount: 0 });
    }
    const item = endpointMap.get(key);
    item.count += 1;
    item.methods.add(entry.method);
    item.keyCount += keys.filter((k) => k.id === entry.id).length;
  }

  const endpoints = [...endpointMap.values()]
    .map((item) => Object.assign(item, { methods: [...item.methods] }))
    .sort((a, b) => b.count - a.count);

  const byStage = (stage) => stages.filter((s) => s.stage === stage);
  keys.sort((a, b) => b.score - a.score);
  const keyFlow = [
    { name: '登录 / 取 token', stage: 'auth', calls: byStage('auth').map(pick) },
    { name: '拉车辆信息', stage: 'vehicle', calls: byStage('vehicle').map(pick) },
    { name: '数字钥匙签发', stage: 'key', calls: byStage('key').map(pick) },
  ].map((group) => Object.assign(group, { keyCandidates: keys.filter((k) => k.stage === group.stage).length }));

  const hints = [];
  if (!keys.length) hints.push('没在导入的数据里找到钥匙候选：确认导出的是「生成并激活密钥」期间的那段流量');
  else {
    const top = keys.slice().sort((a, b) => b.score - a.score)[0];
    hints.push(`最可能的钥匙字段：${top.path}（${top.kind}，评分 ${top.score}）`);
  }
  if (protoList.length) hints.push(`检测到 ${protoList.length} 条 protobuf，字段号已展开，可用于对齐字段`);
  if (!byStage('key').length) hints.push('没有 key 相关请求：可能只导出了列表页流量，或钥匙走 BLE 本地通道');

  return {
    source: 'har',
    summary: {
      totalRequests: stages.length,
      stages: stages.reduce((acc, s) => { acc[s.stage] = (acc[s.stage] || 0) + 1; return acc; }, {}),
      endpoints: endpoints.length,
      keyCandidates: keys.length,
      jwt: jwtList.length,
      protobuf: protoList.length,
    },
    stages,
    endpoints,
    keyFlow,
    keys,
    crypto: { jwt: jwtList, protobuf: protoList, findings: envelope },
    hints,
  };
}

function pick(stage) {
  return { id: stage.id, method: stage.method, url: stage.url, status: stage.status, time: stage.time };
}

export function analyzeFile(name, text) {
  const lower = String(name || '').toLowerCase();
  let entries;
  if (lower.endsWith('.har') || /"log"\s*:\s*\{\s*"entries"/.test(text.slice(0, 2000))) {
    entries = parseHar(text);
  } else {
    // 兜底：任意 JSON，只要能识别出 url + response 的对象数组
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('文件不是合法 JSON/HAR');
    }
    const list = Array.isArray(data) ? data : (data.entries || data.requests || []);
    if (!Array.isArray(list)) throw new Error('无法识别该导出格式');
    entries = list.map((item, index) => ({
      id: index + 1,
      time: item.time || item.startedDateTime || '',
      method: String(item.method || 'GET').toUpperCase(),
      url: String(item.url || item.requestUrl || ''),
      status: Number(item.status || item.statusCode || 0),
      requestHeaders: {},
      responseHeaders: {},
      requestBody: item.requestBody || '',
      responseBody: typeof item.responseBody === 'string' ? item.responseBody : JSON.stringify(item.response || item.body || ''),
      durationMs: 0,
    })).filter((entry) => entry.url);
  }
  if (!entries.length) throw new Error('HAR 里没有请求记录');
  return { entries, analysis: analyzeEntries(entries) };
}
