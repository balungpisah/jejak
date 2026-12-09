/**
 * RataHQ canonical byte rules, platform handle derivation, and canonical
 * evidence JSON serialization.
 *
 * Matches `engine/ratahq-canonical/src/lib.rs` and
 * `engine/ratahq-consumer-client/src/evidence.rs` byte-for-byte.
 */

import { createHash } from 'node:crypto';

export const SHA256_PREFIX = 'sha256:';
export const SHA256_DIGEST_STRING_LEN = SHA256_PREFIX.length + 64;
export const PLATFORM_HANDLE_DOMAIN = 'ratahq-platform-handle/1';

const MAX_U64_BIGINT = (1n << 64n) - 1n;
const MAX_SAFE_U64 = Number.MAX_SAFE_INTEGER;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{22,128}$/;

export class CanonicalError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CanonicalError';
  }
}

export class InvalidEvidenceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidEvidenceError';
  }
}

function toBytes(field) {
  if (typeof field === 'string') {
    return Buffer.from(field, 'utf8');
  }
  if (field instanceof Uint8Array) {
    return Buffer.from(field.buffer, field.byteOffset, field.byteLength);
  }
  throw new CanonicalError('canonical field must be a string or Uint8Array');
}

/**
 * Rule 1: each field as u64 big-endian byte length followed by its raw bytes.
 * @param {Iterable<string | Uint8Array>} fields
 * @returns {Buffer}
 */
export function lengthPrefixed(fields) {
  const chunks = [];
  for (const field of fields) {
    const bytes = toBytes(field);
    const lenBuf = Buffer.allocUnsafe(8);
    lenBuf.writeBigUInt64BE(BigInt(bytes.length), 0);
    chunks.push(lenBuf, bytes);
  }
  return Buffer.concat(chunks);
}

/**
 * Rule 1 with domain separation: domain is the first length-prefixed field.
 * @param {string} domain
 * @param {Iterable<string | Uint8Array>} fields
 * @returns {Buffer}
 */
export function signingMessage(domain, fields = []) {
  if (typeof domain !== 'string') {
    throw new CanonicalError('domain must be a string');
  }
  return lengthPrefixed([domain, ...fields]);
}

/**
 * Rule 2: strict lowercase hex encoding.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function encodeHex(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

/**
 * Rule 2: strict lowercase hex decoding (refuses uppercase, odd length, non-hex).
 * @param {string} text
 * @returns {Buffer}
 */
export function decodeHex(text) {
  if (typeof text !== 'string') {
    throw new CanonicalError('hex text must be a string');
  }
  if (text.length % 2 !== 0) {
    throw new CanonicalError(`hex text of length ${text.length} has the wrong length`);
  }
  if (!/^[0-9a-f]*$/.test(text)) {
    throw new CanonicalError('hex text contains a non-lowercase-hex character');
  }
  return Buffer.from(text, 'hex');
}

/**
 * Rule 2: decode exactly `byteLength` bytes from `2 * byteLength` lowercase hex digits.
 * @param {string} text
 * @param {number} byteLength
 * @returns {Buffer}
 */
export function decodeHexFixed(text, byteLength) {
  if (typeof text !== 'string' || text.length !== byteLength * 2) {
    throw new CanonicalError(`hex text of length ${typeof text === 'string' ? text.length : 'invalid'} has the wrong length`);
  }
  return decodeHex(text);
}

/**
 * Raw 32-byte SHA-256 digest.
 * @param {Uint8Array | string} data
 * @returns {Buffer}
 */
export function sha256(data) {
  return createHash('sha256').update(toBytes(data)).digest();
}

/**
 * 64-digit lowercase hex SHA-256 without prefix.
 * @param {Uint8Array | string} data
 * @returns {string}
 */
export function sha256Hex(data) {
  return sha256(data).toString('hex');
}

/**
 * Rule 3: `sha256:<64 lowercase hex>`.
 * @param {Uint8Array | string} data
 * @returns {string}
 */
export function sha256Digest(data) {
  return `${SHA256_PREFIX}${sha256Hex(data)}`;
}

/**
 * Rule 3: parse `sha256:<64 lowercase hex>` into 32 raw bytes.
 * @param {string} text
 * @returns {Buffer}
 */
export function parseSha256Digest(text) {
  if (typeof text !== 'string' || !text.startsWith(SHA256_PREFIX)) {
    throw new CanonicalError(`digest does not start with ${SHA256_PREFIX}`);
  }
  return decodeHexFixed(text.slice(SHA256_PREFIX.length), 32);
}

/**
 * Rule 3: check exact `sha256:<64 lowercase hex>` shape.
 * @param {string} text
 * @returns {boolean}
 */
export function isSha256Digest(text) {
  try {
    parseSha256Digest(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Derive an application's 32-hex platform handle:
 * first 16 bytes of SHA-256(signingMessage("ratahq-platform-handle/1", [tenantId, applicationId])).
 *
 * @param {string} tenantId
 * @param {string} applicationId
 * @returns {string}
 */
export function platformHandle(tenantId, applicationId) {
  const msg = signingMessage(PLATFORM_HANDLE_DOMAIN, [tenantId, applicationId]);
  return sha256(msg).subarray(0, 16).toString('hex');
}

// ---------------------------------------------------------------------------
// Canonical Evidence JSON serialization (matches engine/ratahq-consumer-client/src/evidence.rs)
// ---------------------------------------------------------------------------

const required = (name, shape) => ({ name, shape, optional: false });
const optional = (name, shape) => ({ name, shape, optional: true });
const scalar = (name) => required(name, { kind: 'scalar' });

const CONTEXT_REF = [
  scalar('context_id'),
  scalar('vocabulary_pack_id'),
  scalar('vocabulary_pack_version'),
];

const ENVELOPE = [
  scalar('tenant_id'),
  scalar('application_id'),
  scalar('actor_handle'),
  scalar('idempotency_key'),
  scalar('key_epoch'),
  required('contexts', { kind: 'set', members: CONTEXT_REF }),
  scalar('visibility'),
  scalar('portability'),
  scalar('occurred_at'),
  scalar('expires_at'),
];

const RECORD_REF = [scalar('kind'), scalar('id')];

const SUCCESSOR = [
  required('record', { kind: 'object', members: RECORD_REF }),
  scalar('content_digest'),
];

const CORROBORATION = [scalar('source_handle'), scalar('evidence_sha256')];

const envelopeMember = () => required('envelope', { kind: 'object', members: ENVELOPE });

const RECORD_WIRES = new Map([
  ['event', {
    kind: 'event',
    schemaVersion: 'ratahq-typed-interaction-event/1',
    content: [
      scalar('event_id'),
      envelopeMember(),
      scalar('subject_handle'),
      scalar('room_id'),
      scalar('event_type'),
      scalar('upstream_fact'),
    ],
  }],
  ['assessment', {
    kind: 'assessment',
    schemaVersion: 'ratahq-assessment/1',
    content: [
      scalar('assessment_id'),
      envelopeMember(),
      scalar('subject_handle'),
      scalar('meaning'),
      scalar('direction'),
      scalar('upstream_fact'),
    ],
  }],
  ['outcome', {
    kind: 'outcome',
    schemaVersion: 'ratahq-outcome/1',
    content: [
      scalar('outcome_id'),
      envelopeMember(),
      scalar('subject_handle'),
      scalar('outcome_type'),
      scalar('upstream_fact'),
      optional('assessed_record', { kind: 'scalar' }),
    ],
  }],
  ['resolution', {
    kind: 'resolution',
    schemaVersion: 'ratahq-resolution/1',
    content: [
      scalar('resolution_id'),
      envelopeMember(),
      scalar('assessment_id'),
      scalar('outcome_id'),
      scalar('bearing'),
      scalar('finding_justification'),
    ],
  }],
  ['boundary-action', {
    kind: 'boundary-action',
    schemaVersion: 'ratahq-boundary-action/1',
    content: [
      scalar('boundary_action_id'),
      envelopeMember(),
      scalar('target_handle'),
      scalar('action'),
    ],
  }],
  ['safety-report', {
    kind: 'safety-report',
    schemaVersion: 'ratahq-safety-report/1',
    content: [
      scalar('safety_report_id'),
      envelopeMember(),
      scalar('subject_handle'),
      scalar('justification'),
      required('corroborations', { kind: 'list', members: CORROBORATION }),
    ],
  }],
  ['portable-claim', {
    kind: 'portable-claim',
    schemaVersion: 'ratahq-portable-claim/1',
    content: [
      scalar('portable_claim_id'),
      envelopeMember(),
      scalar('subject_handle'),
      scalar('purpose'),
      scalar('meaning'),
      optional('registered_meaning_id', { kind: 'scalar' }),
    ],
  }],
]);

const TRANSITION_WIRE = {
  kind: 'transition',
  schemaVersion: 'ratahq-evidence-lifecycle-transition/1',
  content: [
    scalar('transition_id'),
    scalar('actor_handle'),
    scalar('idempotency_key'),
    scalar('key_epoch'),
    required('target', { kind: 'object', members: RECORD_REF }),
    scalar('kind'),
    scalar('predecessor_digest'),
    optional('justification', { kind: 'scalar' }),
    optional('successor', { kind: 'object', members: SUCCESSOR }),
    scalar('occurred_at'),
    scalar('expires_at'),
  ],
};

const RECORD_DECLARATIONS = [
  'provenance',
  'authority',
  'protected_references',
  'retention',
];
const TRANSITION_DECLARATIONS = ['provenance'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function escapeCanonicalString(str) {
  let out = '"';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code === 0x22) {
      out += '\\"';
    } else if (code === 0x5c) {
      out += '\\\\';
    } else if (code === 0x08) {
      out += '\\b';
    } else if (code === 0x0c) {
      out += '\\f';
    } else if (code === 0x0a) {
      out += '\\n';
    } else if (code === 0x0d) {
      out += '\\r';
    } else if (code === 0x09) {
      out += '\\t';
    } else if (code < 0x20) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += str[i];
    }
  }
  out += '"';
  return out;
}

function nodeRank(node) {
  switch (node.type) {
    case 'null': return 0;
    case 'unsigned': return 1;
    case 'text': return 2;
    case 'array': return 3;
    case 'object': return 4;
    default: return 5;
  }
}

function compareNodes(left, right) {
  if (left.type === 'text' && right.type === 'text') {
    return Buffer.compare(Buffer.from(left.value, 'utf8'), Buffer.from(right.value, 'utf8'));
  }
  if (left.type === 'unsigned' && right.type === 'unsigned') {
    return left.value < right.value ? -1 : left.value > right.value ? 1 : 0;
  }
  if (left.type === 'object' && right.type === 'object') {
    const len = Math.min(left.entries.length, right.entries.length);
    for (let i = 0; i < len; i += 1) {
      const cmp = compareNodes(left.entries[i][1], right.entries[i][1]);
      if (cmp !== 0) return cmp;
    }
    return 0;
  }
  return nodeRank(left) - nodeRank(right);
}

function canonicalObject(value, members, path) {
  if (!isPlainObject(value)) {
    throw new InvalidEvidenceError(`\`${path}\` must be an object`);
  }
  const at = (name) => (path ? `${path}.${name}` : name);
  const allowedNames = new Set(members.map((m) => m.name));
  for (const key of Object.keys(value)) {
    if (!allowedNames.has(key)) {
      throw new InvalidEvidenceError(`unknown member \`${at(key)}\``);
    }
  }
  const entries = [];
  for (const member of members) {
    const hasKey = Object.prototype.hasOwnProperty.call(value, member.name);
    const raw = hasKey ? value[member.name] : undefined;
    let node;
    if ((raw === undefined || raw === null) && member.optional) {
      node = { type: 'null' };
    } else if (raw === undefined) {
      throw new InvalidEvidenceError(`missing member \`${at(member.name)}\``);
    } else if (raw === null) {
      throw new InvalidEvidenceError(`\`${at(member.name)}\` must not be null`);
    } else {
      node = canonicalValue(raw, member.shape, at(member.name));
    }
    entries.push([member.name, node]);
  }
  return { type: 'object', entries };
}

function canonicalValue(value, shape, path) {
  if (shape.kind === 'scalar') {
    if (typeof value === 'string') {
      return { type: 'text', value };
    }
    if (typeof value === 'number') {
      if (!Number.isInteger(value) || value < 0 || value > MAX_SAFE_U64) {
        throw new InvalidEvidenceError(`\`${path}\` must be an unsigned 64-bit integer`);
      }
      return { type: 'unsigned', value: BigInt(value) };
    }
    if (typeof value === 'bigint') {
      if (value < 0n || value > MAX_U64_BIGINT) {
        throw new InvalidEvidenceError(`\`${path}\` must be an unsigned 64-bit integer`);
      }
      return { type: 'unsigned', value };
    }
    throw new InvalidEvidenceError(`\`${path}\` must be a string or an unsigned integer`);
  }
  if (shape.kind === 'object') {
    return canonicalObject(value, shape.members, path);
  }
  if (shape.kind === 'list' || shape.kind === 'set') {
    if (!Array.isArray(value)) {
      throw new InvalidEvidenceError(`\`${path}\` must be an array`);
    }
    const items = value.map((item, idx) => canonicalObject(item, shape.members, `${path}[${idx}]`));
    if (shape.kind === 'set') {
      items.sort(compareNodes);
      for (let i = 1; i < items.length; i += 1) {
        if (compareNodes(items[i - 1], items[i]) === 0) {
          throw new InvalidEvidenceError(`\`${path}\` holds a duplicate entry`);
        }
      }
    }
    return { type: 'array', items };
  }
  throw new InvalidEvidenceError(`unsupported shape at \`${path}\``);
}

function serializeNode(node) {
  switch (node.type) {
    case 'null':
      return 'null';
    case 'text':
      return escapeCanonicalString(node.value);
    case 'unsigned':
      return node.value.toString(10);
    case 'array':
      return `[${node.items.map(serializeNode).join(',')}]`;
    case 'object':
      return `{${node.entries.map(([k, v]) => `${escapeCanonicalString(k)}:${serializeNode(v)}`).join(',')}}`;
    default:
      throw new InvalidEvidenceError('unknown canonical node');
  }
}

function nodeToPlainJs(node) {
  switch (node.type) {
    case 'null':
      return null;
    case 'text':
      return node.value;
    case 'unsigned':
      return Number(node.value);
    case 'array':
      return node.items.map(nodeToPlainJs);
    case 'object': {
      const obj = {};
      for (const [k, v] of node.entries) {
        obj[k] = nodeToPlainJs(v);
      }
      return obj;
    }
    default:
      throw new InvalidEvidenceError('unknown canonical node');
  }
}

function getRecordWire(kind) {
  const wire = RECORD_WIRES.get(kind);
  if (!wire) {
    throw new InvalidEvidenceError('`kind` is not one of the seven evidence record kinds');
  }
  return wire;
}

/**
 * Produce canonical UTF-8 JSON bytes for one evidence record's `content`.
 * @param {string} kind
 * @param {Record<string, unknown>} content
 * @returns {Buffer}
 */
export function canonicalEvidenceRecordContent(kind, content) {
  const wire = getRecordWire(kind);
  const node = canonicalObject(content, wire.content, 'content');
  return Buffer.from(serializeNode(node), 'utf8');
}

/**
 * Produce canonical UTF-8 JSON bytes for one evidence lifecycle transition's `content`.
 * @param {Record<string, unknown>} content
 * @returns {Buffer}
 */
export function canonicalEvidenceTransitionContent(content) {
  const node = canonicalObject(content, TRANSITION_WIRE.content, 'content');
  return Buffer.from(serializeNode(node), 'utf8');
}

/**
 * Sign canonical evidence content bytes with a Credential's Ed25519 key.
 * Returns 128 lowercase hex characters.
 * @param {{ sign(data: Uint8Array): Buffer }} credential
 * @param {Uint8Array} contentBytes
 * @returns {string}
 */
export function signEvidenceContent(credential, contentBytes) {
  return encodeHex(credential.sign(contentBytes));
}

function closedObject(value, allowed, path) {
  if (!isPlainObject(value)) {
    throw new InvalidEvidenceError(
      path ? `\`${path}\` must be an object` : 'the evidence request must be a JSON object',
    );
  }
  const at = (name) => (path ? `${path}.${name}` : name);
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      throw new InvalidEvidenceError(`unknown member \`${at(key)}\``);
    }
  }
  for (const name of allowed) {
    if (!Object.prototype.hasOwnProperty.call(value, name)) {
      throw new InvalidEvidenceError(`missing member \`${at(name)}\``);
    }
  }
  return value;
}

function extractDeliveryKey(route, canonicalObj) {
  const path = route === 'record'
    ? 'content.envelope.idempotency_key'
    : 'content.idempotency_key';
  const key = route === 'record'
    ? canonicalObj.envelope?.idempotency_key
    : canonicalObj.idempotency_key;
  if (typeof key !== 'string') {
    throw new InvalidEvidenceError(`\`${path}\` must be a string`);
  }
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    throw new InvalidEvidenceError(
      `\`${path}\` must be 22 to 128 URL-safe characters (it is the Idempotency-Key)`,
    );
  }
  return key;
}

/**
 * Sign an unsigned evidence record request:
 * `{ kind, content, provenance, authority, protected_references, retention }`.
 *
 * @param {{ sign(data: Uint8Array): Buffer }} credential
 * @param {Record<string, unknown>} unsigned
 * @returns {{ route: 'record', idempotencyKey: string, body: Record<string, unknown> }}
 */
export function signEvidenceRecord(credential, unsigned) {
  const object = closedObject(unsigned, ['kind', 'content', ...RECORD_DECLARATIONS], '');
  if (typeof object.kind !== 'string') {
    throw new InvalidEvidenceError('`kind` must be a string');
  }
  const wire = getRecordWire(object.kind);
  const node = canonicalObject(object.content, wire.content, 'content');
  const bytes = Buffer.from(serializeNode(node), 'utf8');
  const contentDigest = sha256Digest(bytes);
  const canonical = nodeToPlainJs(node);
  const idempotencyKey = extractDeliveryKey('record', canonical);
  const sigBytes = credential.sign(bytes);
  const signatureHex = encodeHex(sigBytes);
  const signatureSha256 = sha256Digest(sigBytes);

  const body = {
    record: {
      kind: object.kind,
      wire: {
        schema_version: wire.schemaVersion,
        content: canonical,
        signature_sha256: signatureSha256,
        content_digest: contentDigest,
      },
    },
    signature_hex: signatureHex,
  };
  for (const name of RECORD_DECLARATIONS) {
    body[name] = object[name];
  }
  return { route: 'record', idempotencyKey, body };
}

/**
 * Sign an unsigned evidence lifecycle transition request:
 * `{ content, provenance }`.
 *
 * @param {{ sign(data: Uint8Array): Buffer }} credential
 * @param {Record<string, unknown>} unsigned
 * @returns {{ route: 'transition', idempotencyKey: string, body: Record<string, unknown> }}
 */
export function signEvidenceTransition(credential, unsigned) {
  const object = closedObject(unsigned, ['content', ...TRANSITION_DECLARATIONS], '');
  const node = canonicalObject(object.content, TRANSITION_WIRE.content, 'content');
  const bytes = Buffer.from(serializeNode(node), 'utf8');
  const contentDigest = sha256Digest(bytes);
  const canonical = nodeToPlainJs(node);
  const idempotencyKey = extractDeliveryKey('transition', canonical);
  const sigBytes = credential.sign(bytes);
  const signatureHex = encodeHex(sigBytes);
  const signatureSha256 = sha256Digest(sigBytes);

  const body = {
    transition: {
      schema_version: TRANSITION_WIRE.schemaVersion,
      content: canonical,
      signature_sha256: signatureSha256,
      content_digest: contentDigest,
    },
    signature_hex: signatureHex,
  };
  for (const name of TRANSITION_DECLARATIONS) {
    body[name] = object[name];
  }
  return { route: 'transition', idempotencyKey, body };
}
