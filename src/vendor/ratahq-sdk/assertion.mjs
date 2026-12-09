/**
 * EdDSA `private_key_jwt` client assertion minting and verification.
 *
 * Matches `api/production-consumer-v1/GETTING-STARTED.md` Step 1 and
 * `engine/ratahq-consumer-client/src/credential.rs`.
 */

import {
  CredentialError,
  fromBase64Url,
  generateIdempotencyKey,
  toBase64Url,
  validateIdempotencyKey,
  verifyEd25519,
} from './credentials.mjs';

export const CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
export const DEFAULT_ASSERTION_LIFETIME_SECONDS = 120;
export const MAX_ASSERTION_LIFETIME_SECONDS = 300;

/**
 * Mint a single-use EdDSA `private_key_jwt` assertion for `POST /api/v1/token`.
 *
 * @param {import('./credentials.mjs').Credential} credential
 * @param {string} audience Exact token endpoint URL (e.g. `https://ratahq.internal/api/v1/token`)
 * @param {{ now?: number, lifetimeSeconds?: number, jti?: string }} [options]
 * @returns {string}
 */
export function mintClientAssertion(credential, audience, options = {}) {
  if (typeof audience !== 'string' || audience.length === 0) {
    throw new CredentialError('token audience must be a non-empty string');
  }
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(now) || now < 0) {
    throw new CredentialError('now must be a non-negative integer unix timestamp');
  }
  const lifetime = options.lifetimeSeconds ?? DEFAULT_ASSERTION_LIFETIME_SECONDS;
  if (!Number.isInteger(lifetime) || lifetime <= 0 || lifetime > MAX_ASSERTION_LIFETIME_SECONDS) {
    throw new CredentialError(`assertion lifetime must be between 1 and ${MAX_ASSERTION_LIFETIME_SECONDS} seconds`);
  }
  const jti = options.jti ?? generateIdempotencyKey();
  validateIdempotencyKey(jti);

  const header = {
    alg: 'EdDSA',
    kid: credential.keyId,
    typ: 'JWT',
  };
  const claims = {
    iss: credential.clientId,
    sub: credential.clientId,
    aud: audience,
    iat: now,
    exp: now + lifetime,
    jti,
  };

  const encodedHeader = toBase64Url(Buffer.from(JSON.stringify(header), 'utf8'));
  const encodedClaims = toBase64Url(Buffer.from(JSON.stringify(claims), 'utf8'));
  const signingInput = `${encodedHeader}.${encodedClaims}`;
  const signature = credential.sign(Buffer.from(signingInput, 'ascii'));
  return `${signingInput}.${toBase64Url(signature)}`;
}

/**
 * Verify and decode an EdDSA client assertion using a 32-byte raw Ed25519 public key.
 *
 * @param {string} jwt
 * @param {Uint8Array} publicKeyBytes
 * @returns {{ header: Record<string, unknown>, claims: Record<string, unknown>, valid: boolean }}
 */
export function verifyClientAssertion(jwt, publicKeyBytes) {
  if (typeof jwt !== 'string') {
    throw new CredentialError('assertion must be a string');
  }
  const parts = jwt.split('.');
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    throw new CredentialError('assertion must have three non-empty dot-separated segments');
  }
  const [h, c, s] = parts;
  const header = JSON.parse(fromBase64Url(h).toString('utf8'));
  const claims = JSON.parse(fromBase64Url(c).toString('utf8'));
  const signature = fromBase64Url(s);
  const valid = signature.length === 64
    && header?.alg === 'EdDSA'
    && header?.typ === 'JWT'
    && verifyEd25519(Buffer.from(`${h}.${c}`, 'ascii'), signature, publicKeyBytes);
  return { header, claims, valid };
}
