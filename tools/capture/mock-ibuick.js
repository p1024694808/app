'use strict';
/**
 * 模拟 iBuick 的取钥匙接口，用来在没上车、没装官方 App 的情况下把整条链路跑通：
 *   /oauth/token            → 返回 JWT
 *   /vehicle/list           → 车辆列表
 *   /vehicle/digital-key/provision → bleKey / keyMaterial / signature / protobuf
 *   /vehicle/proto          → 二进制 protobuf 响应
 *
 * 同时监听 HTTP 与 HTTPS（用抓包代理同一套 CA 给 localhost 签叶证书），
 * 这样 App 里「HTTPS 解密」也能被真实验证。
 *
 * 用法：
 *   node tools/capture/mock-ibuick.js --port 18901 --https-port 18902
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const path = require('path');
const { loadOrCreateCA, createIssuer } = require('./x509');

function parseArgs(argv) {
  const args = { port: 18901, httpsPort: 0, caDir: path.join(__dirname, 'ca') };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') args.port = Number(argv[++i]);
    else if (argv[i] === '--https-port') args.httpsPort = Number(argv[++i]);
    else if (argv[i] === '--ca-dir') args.caDir = argv[++i];
  }
  return args;
}

function varint(n) {
  const out = [];
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n) byte |= 0x80;
    out.push(byte);
  } while (n);
  return Buffer.from(out);
}

function field(no, payload, wire) {
  const tag = varint((no << 3) | wire);
  return wire === 2 ? Buffer.concat([tag, varint(payload.length), payload]) : Buffer.concat([tag, payload]);
}

function buildProto() {
  return Buffer.concat([
    field(1, varint(42), 0),
    field(2, Buffer.from('bleKey-fixture', 'utf8'), 2),
    field(3, Buffer.concat([field(1, varint(7), 0)]), 2),
  ]);
}

function jwt() {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: 'mock-user', exp: Math.floor(Date.now() / 1000) + 7200, scope: 'digitalKey' })).toString('base64url');
  const signature = crypto.randomBytes(48).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function handler(req, res) {
  const url = String(req.url || '');
  const send = (status, type, body) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
  };
  if (url.startsWith('/oauth/token')) {
    return send(200, 'application/json; charset=utf-8', JSON.stringify({
      code: 0,
      access_token: jwt(),
      token_type: 'Bearer',
      expires_in: 7200,
    }));
  }
  if (url.startsWith('/vehicle/list')) {
    return send(200, 'application/json; charset=utf-8', JSON.stringify({
      code: 0,
      data: { list: [{ vin: 'LSGKB54H7NA123456', model: 'LaCrosse', alias: '模拟君越' }] },
    }));
  }
  if (url.startsWith('/vehicle/digital-key/provision')) {
    return send(200, 'application/json; charset=utf-8', JSON.stringify({
      code: 0,
      message: 'ok',
      data: {
        keyId: 'DK-MOCK-0001',
        vin: 'LSGKB54H7NA123456',
        bleKey: crypto.randomBytes(16).toString('hex'),
        keyMaterial: crypto.randomBytes(32).toString('base64'),
        signature: crypto.randomBytes(64).toString('hex'),
        algorithm: 'AES-128-CBC',
        expiresAt: '2027-12-31T23:59:59Z',
        payloadB64: buildProto().toString('base64'),
      },
    }));
  }
  if (url.startsWith('/vehicle/proto')) {
    return send(200, 'application/octet-stream', buildProto());
  }
  return send(404, 'text/plain; charset=utf-8', 'mock: not found');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const server = http.createServer(handler);
  server.listen(args.port, '127.0.0.1', () => {
    console.log(`[mock] http  http://127.0.0.1:${args.port}`);
  });

  if (args.httpsPort) {
    const ca = loadOrCreateCA(path.resolve(__dirname, args.caDir));
    const leaf = createIssuer(ca).issue('localhost');
    const tlsServer = https.createServer({ key: leaf.keyPem, cert: leaf.certPem }, handler);
    tlsServer.listen(args.httpsPort, '0.0.0.0', () => {
      console.log(`[mock] https https://localhost:${args.httpsPort}`);
    });
  }
}

if (require.main === module) {
  main();
}

module.exports = { buildProto, handler };
