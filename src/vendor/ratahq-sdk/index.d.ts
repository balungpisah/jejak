export const CLIENT_ASSERTION_TYPE: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
export const DEFAULT_ASSERTION_LIFETIME_SECONDS: 120;
export const MAX_ASSERTION_LIFETIME_SECONDS: 300;

export const SHA256_PREFIX: 'sha256:';
export const SHA256_DIGEST_STRING_LEN: 71;
export const PLATFORM_HANDLE_DOMAIN: 'ratahq-platform-handle/1';

export const MAX_LOCAL_FILE_BYTES: 65536;
export const MIN_IDEMPOTENCY_KEY_BYTES: 22;
export const MAX_IDEMPOTENCY_KEY_BYTES: 128;

export const TOKEN_REFRESH_SKEW_SECONDS: 30;
export const MAX_RESPONSE_BYTES: 4194304;
export const DEFAULT_TIMEOUT_MS: 30000;

export class CanonicalError extends Error {}
export class InvalidEvidenceError extends Error {}
export class CredentialError extends Error {}

export class CredentialPermissionsError extends CredentialError {
  readonly mode: number;
  constructor(mode: number);
}

export class CredentialAlreadyExistsError extends CredentialError {
  constructor(path: string);
}

export class RatahqError extends Error {}
export class ValidationError extends RatahqError {}

export interface ProblemInfo {
  status: number;
  code?: string | null;
  detail?: string | null;
  requestId?: string | null;
  retryAfter?: number | null;
  problem?: unknown;
}

export class RatahqProblemError extends RatahqError {
  readonly status: number;
  readonly code: string | null;
  readonly detail: string | null;
  readonly requestId: string | null;
  readonly retryAfter: number | null;
  readonly problem: unknown;
  constructor(info: ProblemInfo);
}

export interface PublicCredential {
  client_id: string;
  key_id: string;
  verifying_key: string;
  verifying_key_bytes: Buffer;
}

export class Credential {
  readonly clientId: string;
  readonly keyId: string;
  constructor(clientId: string, keyId: string, seed: string | Uint8Array);
  static generate(clientId: string, keyId: string): Credential;
  static fromJSON(obj: unknown): Credential;
  static load(filePath: string): Credential;
  saveNew(filePath: string): void;
  publicCredential(): PublicCredential;
  sign(data: Uint8Array | string): Buffer;
  verify(data: Uint8Array | string, signature: Uint8Array): boolean;
  toJSON(): { client_id: string; key_id: string; seed: '[REDACTED]' };
}

export function validateConsumerIdentifier(value: string): void;
export function validateIdempotencyKey(value: string): void;
export function generateIdempotencyKey(): string;
export function toBase64Url(bytes: Uint8Array): string;
export function fromBase64Url(encoded: string): Buffer;
export function verifyEd25519(data: Uint8Array, signature: Uint8Array, publicKeyBytes: Uint8Array): boolean;

export interface AssertionOptions {
  now?: number;
  lifetimeSeconds?: number;
  jti?: string;
}

export interface VerifiedAssertion {
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
  valid: boolean;
}

export function mintClientAssertion(
  credential: Credential,
  audience: string,
  options?: AssertionOptions,
): string;
export function verifyClientAssertion(jwt: string, publicKeyBytes: Uint8Array): VerifiedAssertion;

export type EvidenceRecordKind =
  | 'event'
  | 'assessment'
  | 'outcome'
  | 'resolution'
  | 'boundary-action'
  | 'safety-report'
  | 'portable-claim';

export interface SignedEvidenceRequest {
  route: 'record' | 'transition';
  idempotencyKey: string;
  body: Record<string, unknown>;
}

export function lengthPrefixed(fields: Iterable<string | Uint8Array>): Buffer;
export function signingMessage(domain: string, fields?: Iterable<string | Uint8Array>): Buffer;
export function encodeHex(bytes: Uint8Array): string;
export function decodeHex(text: string): Buffer;
export function decodeHexFixed(text: string, byteLength: number): Buffer;
export function sha256(data: Uint8Array | string): Buffer;
export function sha256Hex(data: Uint8Array | string): string;
export function sha256Digest(data: Uint8Array | string): string;
export function parseSha256Digest(text: string): Buffer;
export function isSha256Digest(text: string): boolean;
export function platformHandle(tenantId: string, applicationId: string): string;

export function canonicalEvidenceRecordContent(
  kind: EvidenceRecordKind,
  content: Record<string, unknown>,
): Buffer;
export function canonicalEvidenceTransitionContent(content: Record<string, unknown>): Buffer;
export function signEvidenceContent(credential: Credential, contentBytes: Uint8Array): string;
export function signEvidenceRecord(
  credential: Credential,
  unsigned: Record<string, unknown>,
): SignedEvidenceRequest;
export function signEvidenceTransition(
  credential: Credential,
  unsigned: Record<string, unknown>,
): SignedEvidenceRequest;

export function validateOrigin(input: string): string;
export function validateTokenAudienceFor(origin: string, audience: string): string;

export interface RatahqClientOptions {
  origin: string;
  credential: Credential;
  tokenAudience?: string;
  timeoutMs?: number;
  clock?: () => number;
  fetch?: typeof globalThis.fetch;
}

export interface WriteOptions {
  idempotencyKey?: string;
}

export interface TypedClaimOptions extends WriteOptions {
  expectedParticipationEpoch: number;
  ownerPresentationGrantId: string;
}

export interface LifecycleEventOptions extends WriteOptions {
  expectedParticipationEpoch: number;
}

export interface GrantOptions extends WriteOptions {
  ownerPresentationGrantId: string;
}

export interface PassportProjectionQuery {
  subject: string;
  ownerPresentationGrantId: string;
  purpose: 'living_record' | 'standing_evidence' | 'safety' | string;
  recipient: string;
  periodStartsAtUnixSeconds: number;
  periodEndsAtUnixSeconds: number;
  afterClaimId?: string;
  limit?: number;
  sources?: string[];
}

export class RatahqClient {
  readonly origin: string;
  readonly tokenAudience: string;
  constructor(options: RatahqClientOptions);

  enrolMember(accountRef: string, options?: WriteOptions): Promise<Record<string, unknown>>;
  getMembership(handle: string): Promise<Record<string, unknown>>;
  issueMembershipInvitation(
    handle: string,
    body: Record<string, unknown>,
    options?: WriteOptions,
  ): Promise<Record<string, unknown>>;

  submitTypedClaim(
    body: Record<string, unknown>,
    options: TypedClaimOptions,
  ): Promise<Record<string, unknown>>;
  submitLifecycleEvent(
    body: Record<string, unknown>,
    options: LifecycleEventOptions,
  ): Promise<Record<string, unknown>>;
  getDisputeState(claimId: string): Promise<Record<string, unknown>>;

  submitEvidenceRecord(unsigned: Record<string, unknown>): Promise<Record<string, unknown>>;
  submitEvidenceTransition(unsigned: Record<string, unknown>): Promise<Record<string, unknown>>;
  getPlatformHandle(): Promise<Record<string, unknown>>;

  getPassportProjection(query: PassportProjectionQuery): Promise<Record<string, unknown>>;
  getTrustOpinion(body: Record<string, unknown>): Promise<Record<string, unknown>>;

  registerGrant(
    body: Record<string, unknown>,
    options: GrantOptions,
  ): Promise<Record<string, unknown>>;
  inspectGrant(
    ownerPresentationGrantId: string,
    subject: string,
  ): Promise<Record<string, unknown>>;
  withdrawGrant(
    body: Record<string, unknown>,
    options: GrantOptions,
  ): Promise<Record<string, unknown>>;
  supersedeGrant(
    body: Record<string, unknown>,
    options: GrantOptions,
  ): Promise<Record<string, unknown>>;
  narrowGrant(
    body: Record<string, unknown>,
    options: GrantOptions,
  ): Promise<Record<string, unknown>>;

  getHistory(filter?: Record<string, unknown>): Promise<Record<string, unknown>>;
  getHistoryDetail(eventId: string): Promise<Record<string, unknown>>;
}
