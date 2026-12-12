const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const handlePattern = /^[A-Za-z0-9_-]{43}$/;

function createOnStarRecovery({ directory, secret, writeFileAtomic }) {
  const masterKey = /^[A-Za-z0-9+/]{43}=$/.test(secret || '') ? Buffer.from(secret, 'base64') : null;

  function address(handle) {
    if (typeof handle !== 'string' || !handlePattern.test(handle)
        || Buffer.from(handle, 'base64url').toString('base64url') !== handle) return null;
    const hash = crypto.createHash('sha256').update(handle).digest('hex');
    return path.join(directory, `${hash}.json`);
  }

  function keyFor(handle) {
    return crypto.hkdfSync('sha256', masterKey, Buffer.from(handle, 'base64url'), 'buick/onstar-recovery/v1', 32);
  }

  function save({ handle, owner, phone, passwordProof }) {
    const file = address(handle);
    if (!file || typeof phone !== 'string' || phone.length < 1 || phone.length > 128 || /[\u0000-\u001f]/.test(phone)
        || typeof passwordProof !== 'string' || !/^[0-9A-F]{64}$/.test(passwordProof)) return false;
    const nonce = crypto.randomBytes(12);
    const encrypt = crypto.createCipheriv('aes-256-gcm', keyFor(handle), nonce);
    encrypt.setAAD(Buffer.from(owner));
    const value = Buffer.concat([encrypt.update(JSON.stringify({ phone, passwordProof }), 'utf8'), encrypt.final()]);
    writeFileAtomic(file, JSON.stringify({ nonce: nonce.toString('base64url'),
      tag: encrypt.getAuthTag().toString('base64url'), value: value.toString('base64url') }));
    return true;
  }

  function recover(handle, owner) {
    const file = address(handle);
    if (!file) return null;
    try {
      const { nonce, tag, value } = JSON.parse(fs.readFileSync(file, 'utf8'));
      const decrypt = crypto.createDecipheriv('aes-256-gcm', keyFor(handle), Buffer.from(nonce, 'base64url'), { authTagLength: 16 });
      decrypt.setAAD(Buffer.from(owner));
      decrypt.setAuthTag(Buffer.from(tag, 'base64url'));
      return JSON.parse(Buffer.concat([decrypt.update(Buffer.from(value, 'base64url')), decrypt.final()]).toString('utf8'));
    } catch (error) {
      if (error.code && !['ENOENT', 'ERR_CRYPTO_INVALID_AUTH_TAG'].includes(error.code)) throw error;
      return null;
    }
  }

  function remove(handle) {
    const file = address(handle);
    if (file) fs.rmSync(file, { force: true });
  }

  return { ready: Boolean(masterKey), save, recover, remove };
}

module.exports = { createOnStarRecovery };
