'use strict';

const LIMIT = 2 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function provider() {
  const crypto = globalThis.crypto;
  if (!crypto || !crypto.subtle || typeof crypto.getRandomValues !== 'function') {
    throw new Error('Secure cryptography is unavailable');
  }
  return crypto;
}

function encode(bytes) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) {
    throw new Error('Invalid sync encoding');
  }
  let raw;
  try {
    raw = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4));
  } catch {
    throw new Error('Invalid sync encoding');
  }
  const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
  if (encode(bytes) !== text) throw new Error('Invalid sync encoding');
  return bytes;
}

function newPairingCode() {
  return encode(provider().getRandomValues(new Uint8Array(32)));
}

async function keyFor(code, usage) {
  let bytes;
  try {
    bytes = decode(code);
  } catch {
    throw new Error('Invalid pairing code');
  }
  if (bytes.length !== 32) throw new Error('Invalid pairing code');
  return provider().subtle.importKey('raw', bytes, 'AES-GCM', false, [usage]);
}

async function seal(code, message, direction) {
  if (!['request', 'response'].includes(direction)) throw new Error('Invalid sync direction');
  const json = JSON.stringify(message);
  if (typeof json !== 'string') throw new Error('Invalid sync message');
  const data = encoder.encode(json);
  if (data.length > LIMIT) throw new Error('Sync message is too large');
  const crypto = provider();
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv: nonce, additionalData: encoder.encode('yachan-sync-v1:' + direction),
  }, await keyFor(code, 'encrypt'), data);
  return JSON.stringify({ version: 1, nonce: encode(nonce), data: encode(new Uint8Array(encrypted)) });
}

async function open(code, envelope, direction) {
  if (!['request', 'response'].includes(direction)) throw new Error('Invalid sync direction');
  if (typeof envelope !== 'string' || envelope.length > Math.ceil((LIMIT + 16) * 4 / 3) + 256) {
    throw new Error('Invalid sync envelope');
  }
  let parsed;
  try {
    parsed = JSON.parse(envelope);
  } catch {
    throw new Error('Invalid sync envelope');
  }
  if (!parsed || parsed.version !== 1) throw new Error('Unsupported sync envelope');
  const nonce = decode(parsed.nonce);
  const encrypted = decode(parsed.data);
  if (nonce.length !== 12 || encrypted.length < 16 || encrypted.length > LIMIT + 16) throw new Error('Invalid sync envelope');
  const key = await keyFor(code, 'decrypt');
  let plaintext;
  try {
    plaintext = await provider().subtle.decrypt({
      name: 'AES-GCM', iv: nonce, additionalData: encoder.encode('yachan-sync-v1:' + direction),
    }, key, encrypted);
  } catch {
    throw new Error('Sync authentication failed');
  }
  try {
    return JSON.parse(decoder.decode(plaintext));
  } catch {
    throw new Error('Invalid sync message');
  }
}

module.exports = { newPairingCode, seal, open };
