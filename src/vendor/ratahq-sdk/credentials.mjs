/**
 * Workload Ed25519 credentials with strict 0600 filesystem permission enforcement.
 *
 * Matches `engine/ratahq-consumer-client/src/credential.rs`.
 */

import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const MAX_LOCAL_FILE_BYTES = 64 * 1024;
export const MIN_IDEMPOTENCY_KEY_BYTES = 22;
export const MAX_IDEMPOTENCY_KEY_BYTES = 128;

// ASN.1 DER prefixes for raw 32-byte Ed25519 keys (RFC 8410)
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{22,128}$/;
const CONSUMER_IDENTIFIER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;
const BASE64URL_NO_PAD_RE = /^[A-Za-z0-9_-]+$/;

export class CredentialError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CredentialError';
  }
}

export class CredentialPermissionsError extends CredentialError {
  /**
   * @param {number} mode
   */
  constructor(mode) {
    const octal = mode.toString(8).padStart(3, '0');
    super(`credential file mode ${octal} grants group or other access; restrict it to 0600`);
    this.name = 'CredentialPermissionsError';
    this.mode = mode;
  }
}

export class CredentialAlreadyExistsError extends CredentialError {
  constructor(path) {
    super(`credential file already exists: ${path}`);
    this.name = 'CredentialAlreadyExistsError';
  }
}

/**
 * Validate a RataHQ consumer/workload identifier (client_id, key_id, application_id, account_ref):
 * 1..=128 ASCII bytes, alphanumeric at both ends, `-`, `_`, `.` allowed inside.
 * @param {string} value
 */
export function validateConsumerIdentifier(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || !CONSUMER_IDENTIFIER_RE.test(value)) {
    throw new CredentialError('invalid consumer identifier');
  }
}

/**
 * Validate an Idempotency-Key: 22..=128 URL-safe ASCII characters.
 * @param {string} value
 */
export function validateIdempotencyKey(value) {
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY_RE.test(value)) {
    throw new CredentialError('invalid idempotency key: expected 22 to 128 URL-safe ASCII characters');
  }
}

/**
 * Generate a fresh 128-bit CSPRNG idempotency key (32 lowercase hex characters).
 * @returns {string}
 */
export function generateIdempotencyKey() {
  return randomBytes(16).toString('hex');
}

/**
 * Encode bytes as unpadded base64url.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function toBase64Url(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

/**
 * Strictly decode unpadded base64url into raw bytes.
 * @param {string} encoded
 * @returns {Buffer}
 */
export function fromBase64Url(encoded) {
  if (typeof encoded !== 'string' || encoded.length === 0 || !BASE64URL_NO_PAD_RE.test(encoded)) {
    throw new CredentialError('invalid base64url encoding');
  }
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.toString('base64url') !== encoded) {
    throw new CredentialError('non-canonical base64url encoding');
  }
  return bytes;
}

/**
 * Build a Node.js Ed25519 KeyObject from a 32-byte raw public key.
 * @param {Uint8Array} publicKeyBytes
 */
export function importEd25519PublicKey(publicKeyBytes) {
  const raw = Buffer.from(publicKeyBytes.buffer, publicKeyBytes.byteOffset, publicKeyBytes.byteLength);
  if (raw.length !== 32) {
    throw new CredentialError('Ed25519 public key must be 32 bytes');
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

/**
 * Verify an Ed25519 signature over `data` using a 32-byte raw public key.
 * @param {Uint8Array} data
 * @param {Uint8Array} signature
 * @param {Uint8Array} publicKeyBytes
 * @returns {boolean}
 */
export function verifyEd25519(data, signature, publicKeyBytes) {
  const pubKey = importEd25519PublicKey(publicKeyBytes);
  return cryptoVerify(
    null,
    Buffer.from(data.buffer, data.byteOffset, data.byteLength),
    pubKey,
    Buffer.from(signature.buffer, signature.byteOffset, signature.byteLength),
  );
}

/**
 * A RataHQ workload credential holding `clientId`, `keyId`, and an Ed25519 private seed.
 * The private seed is kept in a private field so logging/inspection never leaks it.
 */
export class Credential {
  #seedBytes;
  #privateKey;
  #publicKey;
  #publicKeyBytes;

  /**
   * @param {string} clientId
   * @param {string} keyId
   * @param {string | Uint8Array} seed Base64url-encoded 32-byte seed or raw 32-byte Uint8Array
   */
  constructor(clientId, keyId, seed) {
    validateConsumerIdentifier(clientId);
    validateConsumerIdentifier(keyId);
    let seedBytes;
    if (typeof seed === 'string') {
      seedBytes = fromBase64Url(seed);
    } else if (seed instanceof Uint8Array) {
      seedBytes = Buffer.from(seed.buffer, seed.byteOffset, seed.byteLength);
    } else {
      throw new CredentialError('invalid consumer credential seed');
    }
    if (seedBytes.length !== 32) {
      throw new CredentialError('Ed25519 seed must be exactly 32 bytes');
    }

    this.clientId = clientId;
    this.keyId = keyId;
    this.#seedBytes = Buffer.from(seedBytes);
    this.#privateKey = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, this.#seedBytes]),
      format: 'der',
      type: 'pkcs8',
    });
    this.#publicKey = createPublicKey(this.#privateKey);
    const spkiDer = this.#publicKey.export({ format: 'der', type: 'spki' });
    this.#publicKeyBytes = Buffer.from(spkiDer.subarray(spkiDer.length - 32));
  }

  /**
   * Generate a new Ed25519 workload credential with a CSPRNG 32-byte seed.
   * @param {string} clientId
   * @param {string} keyId
   * @returns {Credential}
   */
  static generate(clientId, keyId) {
    validateConsumerIdentifier(clientId);
    validateConsumerIdentifier(keyId);
    return new Credential(clientId, keyId, randomBytes(32));
  }

  /**
   * Parse a strict credential JSON object (`{ client_id, key_id, seed }`).
   * Refuses unknown fields.
   * @param {unknown} obj
   * @returns {Credential}
   */
  static fromJSON(obj) {
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new CredentialError('invalid consumer credential');
    }
    const keys = Object.keys(obj);
    if (
      keys.length !== 3
      || !keys.includes('client_id')
      || !keys.includes('key_id')
      || !keys.includes('seed')
    ) {
      throw new CredentialError('invalid consumer credential: expected exact keys client_id, key_id, seed');
    }
    if (typeof obj.client_id !== 'string' || typeof obj.key_id !== 'string' || typeof obj.seed !== 'string') {
      throw new CredentialError('invalid consumer credential');
    }
    return new Credential(obj.client_id, obj.key_id, obj.seed);
  }

  /**
   * Load a credential JSON file from disk.
   * On Unix, refuses any file whose permissions grant group or other access (`mode & 0o077 !== 0`).
   * Checked on the opened file descriptor to avoid TOCTOU.
   * @param {string} filePath
   * @returns {Credential}
   */
  static load(filePath) {
    const fd = openSync(filePath, fsConstants.O_RDONLY);
    try {
      const stat = fstatSync(fd);
      if (process.platform !== 'win32') {
        const mode = stat.mode & 0o777;
        if ((mode & 0o077) !== 0) {
          throw new CredentialPermissionsError(mode);
        }
      }
      const chunks = [];
      let total = 0;
      const buf = Buffer.allocUnsafe(4096);
      while (true) {
        const bytesRead = readSync(fd, buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_LOCAL_FILE_BYTES) {
          throw new CredentialError(`local file exceeded the client limit of ${MAX_LOCAL_FILE_BYTES} bytes`);
        }
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new CredentialError('invalid consumer credential JSON');
      }
      return Credential.fromJSON(parsed);
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Write the credential JSON to a new file with strict `0600` permissions.
   * Never overwrites an existing file; writes atomically via temp file + hard link.
   * @param {string} filePath
   */
  saveNew(filePath) {
    if (existsSync(filePath)) {
      throw new CredentialAlreadyExistsError(filePath);
    }
    const payload = Buffer.from(
      `${JSON.stringify({
        client_id: this.clientId,
        key_id: this.keyId,
        seed: toBase64Url(this.#seedBytes),
      }, null, 2)}\n`,
      'utf8',
    );
    const parent = dirname(filePath);
    const name = basename(filePath);
    const tmpPath = join(parent, `.${name}.${generateIdempotencyKey()}.tmp`);
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
    const fd = openSync(tmpPath, flags, 0o600);
    try {
      let offset = 0;
      while (offset < payload.length) {
        offset += writeSync(fd, payload, offset, payload.length - offset);
      }
      fsyncSync(fd);
    } catch (err) {
      closeSync(fd);
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      throw err;
    }
    closeSync(fd);
    try {
      linkSync(tmpPath, filePath);
    } catch (err) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      if (err && err.code === 'EEXIST') {
        throw new CredentialAlreadyExistsError(filePath);
      }
      throw err;
    }
    unlinkSync(tmpPath);
  }

  /**
   * Public representation safe for logs and registration requests.
   */
  publicCredential() {
    return {
      client_id: this.clientId,
      key_id: this.keyId,
      verifying_key: toBase64Url(this.#publicKeyBytes),
      verifying_key_bytes: Buffer.from(this.#publicKeyBytes),
    };
  }

  /**
   * Sign arbitrary bytes with this credential's Ed25519 private key.
   * @param {Uint8Array | string} data
   * @returns {Buffer} 64-byte raw Ed25519 signature
   */
  sign(data) {
    const bytes = typeof data === 'string'
      ? Buffer.from(data, 'utf8')
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return cryptoSign(null, bytes, this.#privateKey);
  }

  /**
   * Verify an Ed25519 signature made by this credential.
   * @param {Uint8Array | string} data
   * @param {Uint8Array} signature
   * @returns {boolean}
   */
  verify(data, signature) {
    const bytes = typeof data === 'string'
      ? Buffer.from(data, 'utf8')
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return cryptoVerify(
      null,
      bytes,
      this.#publicKey,
      Buffer.from(signature.buffer, signature.byteOffset, signature.byteLength),
    );
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `Credential { clientId: ${JSON.stringify(this.clientId)}, keyId: ${JSON.stringify(this.keyId)}, seed: "[REDACTED]" }`;
  }

  toJSON() {
    return {
      client_id: this.clientId,
      key_id: this.keyId,
      seed: '[REDACTED]',
    };
  }
}
