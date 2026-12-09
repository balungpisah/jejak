/**
 * RataHQ Production Consumer API v1 HTTP client.
 *
 * Uses Node.js 22+ native `fetch`, caches bearer tokens with early refresh
 * (`expires_at - 30s`), retries once on 401 with the same `Idempotency-Key` on
 * writes, never follows redirects, and enforces bounded response reads.
 */

import { CLIENT_ASSERTION_TYPE, mintClientAssertion } from './assertion.mjs';
import { signEvidenceRecord, signEvidenceTransition } from './canonical.mjs';
import {
  generateIdempotencyKey,
  validateConsumerIdentifier,
  validateIdempotencyKey,
} from './credentials.mjs';

export const TOKEN_REFRESH_SKEW_SECONDS = 30;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_PASSPORT_SOURCES = 8;

const MEMBERSHIP_HANDLE_RE = /^[0-9a-f]{32}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

export class RatahqError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RatahqError';
  }
}

export class ValidationError extends RatahqError {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class RatahqProblemError extends RatahqError {
  /**
   * @param {{ status: number, code?: string | null, detail?: string | null, requestId?: string | null, retryAfter?: number | null, problem?: unknown }} info
   */
  constructor(info) {
    const codePart = info.code ? ` code=${info.code}` : '';
    const detailPart = info.detail ? ` detail=${info.detail}` : '';
    super(`RataHQ returned HTTP ${info.status}${codePart}${detailPart}`);
    this.name = 'RatahqProblemError';
    this.status = info.status;
    this.code = info.code ?? null;
    this.detail = info.detail ?? null;
    this.requestId = info.requestId ?? null;
    this.retryAfter = info.retryAfter ?? null;
    this.problem = info.problem ?? null;
  }
}

function sanitizeText(value) {
  if (typeof value !== 'string') return null;
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 512);
}

function isLoopbackHost(hostname) {
  return hostname === 'localhost'
    || hostname === '127.0.0.1'
    || hostname === '[::1]'
    || hostname === '::1'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/**
 * Validate a RataHQ origin: `https://host[:port]`, or `http://` to a loopback host.
 * Refuses userinfo, query, fragment, non-root path, or control/whitespace characters.
 * @param {string} input
 * @returns {string} Canonical origin without trailing slash
 */
export function validateOrigin(input) {
  if (typeof input !== 'string' || input.length === 0 || /[\s\u0000-\u001f\u007f]/.test(input)) {
    throw new ValidationError('invalid RataHQ origin');
  }
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new ValidationError('invalid RataHQ origin');
  }
  const stripped = input.endsWith('/') ? input.slice(0, -1) : input;
  const canonical = url.origin;
  if (
    url.username !== ''
    || url.password !== ''
    || url.search !== ''
    || url.hash !== ''
    || url.pathname !== '/'
    || url.port === '0'
    || stripped !== canonical
  ) {
    throw new ValidationError('invalid RataHQ origin');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw new ValidationError('invalid RataHQ origin: expected https or http loopback');
  }
  return canonical;
}

/**
 * Validate an explicit token audience URL against the configured origin.
 * @param {string} origin
 * @param {string} audience
 * @returns {string}
 */
export function validateTokenAudienceFor(origin, audience) {
  if (typeof audience !== 'string' || /[\s\u0000-\u001f\u007f]/.test(audience)) {
    throw new ValidationError('invalid token audience');
  }
  let audUrl;
  let originUrl;
  try {
    audUrl = new URL(audience);
    originUrl = new URL(origin);
  } catch {
    throw new ValidationError('invalid token audience');
  }
  if (
    audUrl.protocol !== 'https:'
    || audUrl.username !== ''
    || audUrl.password !== ''
    || audUrl.search !== ''
    || audUrl.hash !== ''
    || audUrl.pathname !== '/api/v1/token'
    || audUrl.port === '0'
    || audUrl.href !== audience
  ) {
    throw new ValidationError('invalid token audience');
  }
  if (originUrl.protocol === 'https:' && audUrl.origin !== originUrl.origin) {
    throw new ValidationError('token audience origin does not match client origin');
  }
  return audience;
}

function validateMembershipHandle(handle) {
  if (typeof handle !== 'string' || !MEMBERSHIP_HANDLE_RE.test(handle)) {
    throw new ValidationError('invalid membership handle: expected 32 lowercase hexadecimal characters');
  }
}

function validateContributionReference(value, maxBytes, label) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || Buffer.byteLength(value, 'utf8') > maxBytes
    || CONTROL_CHAR_RE.test(value)
    || value === '.'
    || value === '..'
  ) {
    throw new ValidationError(`invalid ${label}`);
  }
}

function validateParticipationEpoch(epoch) {
  if (!Number.isInteger(epoch) || epoch <= 0) {
    throw new ValidationError('invalid expected participation epoch');
  }
}

function validateProjectionBinding(value, label) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || Buffer.byteLength(value, 'utf8') > 512
    || CONTROL_CHAR_RE.test(value)
  ) {
    throw new ValidationError(`invalid passport projection binding: ${label}`);
  }
}

function resolveWriteKey(supplied) {
  if (supplied === undefined || supplied === null) {
    return generateIdempotencyKey();
  }
  try {
    validateIdempotencyKey(supplied);
  } catch (err) {
    throw new ValidationError(err.message);
  }
  return supplied;
}

async function readResponseBounded(response, limit = MAX_RESPONSE_BYTES) {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > limit) {
      throw new RatahqError('RataHQ response exceeded the client limit');
    }
  }
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new RatahqError('RataHQ response exceeded the client limit');
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function parseResponse(response) {
  const retryHeader = response.headers.get('retry-after');
  let retryAfter = null;
  if (retryHeader !== null && /^\d+$/.test(retryHeader.trim())) {
    retryAfter = Number(retryHeader.trim());
  }
  const bytes = await readResponseBounded(response, MAX_RESPONSE_BYTES);
  const text = bytes.toString('utf8');
  if (response.ok) {
    try {
      return JSON.parse(text);
    } catch {
      throw new RatahqError('RataHQ response was not valid JSON');
    }
  }
  let problem = null;
  try {
    problem = JSON.parse(text);
  } catch {
    problem = null;
  }
  throw new RatahqProblemError({
    status: response.status,
    code: problem && typeof problem === 'object' ? sanitizeText(problem.code) : null,
    detail: problem && typeof problem === 'object' ? sanitizeText(problem.detail) : null,
    requestId: problem && typeof problem === 'object' ? sanitizeText(problem.request_id) : null,
    retryAfter,
    problem,
  });
}

export class RatahqClient {
  #origin;
  #tokenAudience;
  #credential;
  #timeoutMs;
  #clock;
  #fetchImpl;
  #cachedToken = null;
  #lastGeneration = 0;
  #refreshPromise = null;

  /**
   * @param {{
   *   origin: string,
   *   credential: import('./credentials.mjs').Credential,
   *   tokenAudience?: string,
   *   timeoutMs?: number,
   *   clock?: () => number,
   *   fetch?: typeof globalThis.fetch,
   * }} options
   */
  constructor(options) {
    if (!options || typeof options !== 'object') {
      throw new ValidationError('RatahqClient requires an options object');
    }
    this.#origin = validateOrigin(options.origin);
    if (!options.credential || typeof options.credential.sign !== 'function') {
      throw new ValidationError('RatahqClient requires a valid Credential');
    }
    this.#credential = options.credential;
    this.#tokenAudience = options.tokenAudience
      ? validateTokenAudienceFor(this.#origin, options.tokenAudience)
      : `${this.#origin}/api/v1/token`;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#clock = options.clock ?? (() => Math.floor(Date.now() / 1000));
    this.#fetchImpl = options.fetch ?? globalThis.fetch;
  }

  get origin() {
    return this.#origin;
  }

  get tokenAudience() {
    return this.#tokenAudience;
  }

  async #fetchWithTimeout(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      return await this.#fetchImpl(url, {
        ...init,
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof RatahqError) throw err;
      throw new RatahqError(`HTTP transport failed: ${err?.message ?? String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  #getValidCachedToken(now) {
    if (
      this.#cachedToken !== null
      && now + TOKEN_REFRESH_SKEW_SECONDS < this.#cachedToken.expiresAt
    ) {
      return {
        accessToken: this.#cachedToken.accessToken,
        generation: this.#cachedToken.generation,
      };
    }
    return null;
  }

  #invalidateGeneration(generation) {
    if (this.#cachedToken !== null && this.#cachedToken.generation === generation) {
      this.#cachedToken = null;
    }
  }

  async #getToken() {
    const now = this.#clock();
    const cached = this.#getValidCachedToken(now);
    if (cached) return cached;

    if (!this.#refreshPromise) {
      this.#refreshPromise = this.#exchangeAndStore().finally(() => {
        this.#refreshPromise = null;
      });
    }
    return this.#refreshPromise;
  }

  async #exchangeAndStore() {
    const now = this.#clock();
    const cached = this.#getValidCachedToken(now);
    if (cached) return cached;

    const assertion = mintClientAssertion(this.#credential, this.#tokenAudience, { now });
    const response = await this.#fetchWithTimeout(`${this.#origin}/api/v1/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        client_id: this.#credential.clientId,
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: assertion,
      }),
    });
    const token = await parseResponse(response);
    if (
      !token
      || typeof token !== 'object'
      || token.token_type !== 'Bearer'
      || typeof token.access_token !== 'string'
      || token.access_token.length === 0
      || token.access_token.length > 256
      || !Array.isArray(token.scope)
      || token.scope.length === 0
      || token.scope.length > 32
      || !Number.isInteger(token.expires_at)
      || token.expires_at <= now
    ) {
      throw new RatahqError('RataHQ token response was invalid');
    }
    this.#lastGeneration += 1;
    const generation = this.#lastGeneration;
    this.#cachedToken = {
      accessToken: token.access_token,
      expiresAt: token.expires_at,
      generation,
    };
    return { accessToken: token.access_token, generation };
  }

  async #sendGet(url, accessToken) {
    const response = await this.#fetchWithTimeout(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
    return parseResponse(response);
  }

  async #sendPost(url, body, headers, accessToken) {
    const reqHeaders = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (headers.idempotencyKey !== undefined) {
      reqHeaders['Idempotency-Key'] = headers.idempotencyKey;
    }
    if (headers.expectedEpoch !== undefined) {
      reqHeaders['Expected-Participation-Epoch'] = String(headers.expectedEpoch);
    }
    if (headers.ownerPresentationGrantId !== undefined) {
      reqHeaders['Owner-Presentation-Grant-Id'] = headers.ownerPresentationGrantId;
    }
    const response = await this.#fetchWithTimeout(url, {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify(body),
    });
    return parseResponse(response);
  }

  async #getWithRetry(url) {
    const issued = await this.#getToken();
    try {
      return await this.#sendGet(url, issued.accessToken);
    } catch (err) {
      if (err instanceof RatahqProblemError && err.status === 401) {
        this.#invalidateGeneration(issued.generation);
        const refreshed = await this.#getToken();
        return this.#sendGet(url, refreshed.accessToken);
      }
      throw err;
    }
  }

  async #postWithRetry(url, body, headers) {
    const issued = await this.#getToken();
    try {
      return await this.#sendPost(url, body, headers, issued.accessToken);
    } catch (err) {
      if (err instanceof RatahqProblemError && err.status === 401) {
        this.#invalidateGeneration(issued.generation);
        const refreshed = await this.#getToken();
        return this.#sendPost(url, body, headers, refreshed.accessToken);
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Memberships
  // -------------------------------------------------------------------------

  /**
   * `POST /api/v1/memberships` — enrol an application-local account reference.
   * @param {string} accountRef
   * @param {{ idempotencyKey?: string }} [options]
   */
  async enrolMember(accountRef, options = {}) {
    try {
      validateConsumerIdentifier(accountRef);
    } catch {
      throw new ValidationError('invalid membership account reference');
    }
    const idempotencyKey = resolveWriteKey(options.idempotencyKey);
    return this.#postWithRetry(
      `${this.#origin}/api/v1/memberships`,
      { account_ref: accountRef },
      { idempotencyKey },
    );
  }

  /**
   * `GET /api/v1/memberships/{handle}` — read membership state and lifecycle.
   * @param {string} handle
   */
  async getMembership(handle) {
    validateMembershipHandle(handle);
    return this.#getWithRetry(
      `${this.#origin}/api/v1/memberships/${encodeURIComponent(handle)}`,
    );
  }

  /**
   * `POST /api/v1/memberships/{handle}/invitations` — issue a first-binding invitation.
   * @param {string} handle
   * @param {Record<string, unknown>} body
   * @param {{ idempotencyKey?: string }} [options]
   */
  async issueMembershipInvitation(handle, body, options = {}) {
    validateMembershipHandle(handle);
    const idempotencyKey = resolveWriteKey(options.idempotencyKey);
    return this.#postWithRetry(
      `${this.#origin}/api/v1/memberships/${encodeURIComponent(handle)}/invitations`,
      body,
      { idempotencyKey },
    );
  }

  // -------------------------------------------------------------------------
  // Contribution claims & lifecycle
  // -------------------------------------------------------------------------

  /**
   * `POST /api/v1/contribution/typed-claims`
   * @param {Record<string, unknown>} body
   * @param {{ expectedParticipationEpoch: number, ownerPresentationGrantId: string, idempotencyKey?: string }} options
   */
  async submitTypedClaim(body, options) {
    if (!options || typeof options !== 'object') {
      throw new ValidationError('submitTypedClaim requires options with expectedParticipationEpoch and ownerPresentationGrantId');
    }
    validateParticipationEpoch(options.expectedParticipationEpoch);
    try {
      validateIdempotencyKey(options.ownerPresentationGrantId);
    } catch {
      throw new ValidationError('invalid owner presentation grant id');
    }
    const idempotencyKey = resolveWriteKey(options.idempotencyKey);
    return this.#postWithRetry(
      `${this.#origin}/api/v1/contribution/typed-claims`,
      body,
      {
        idempotencyKey,
        expectedEpoch: options.expectedParticipationEpoch,
        ownerPresentationGrantId: options.ownerPresentationGrantId,
      },
    );
  }

  /**
   * `POST /api/v1/contribution/lifecycle-events`
   * @param {Record<string, unknown>} body
   * @param {{ expectedParticipationEpoch: number, idempotencyKey?: string }} options
   */
  async submitLifecycleEvent(body, options) {
    if (!options || typeof options !== 'object') {
      throw new ValidationError('submitLifecycleEvent requires options with expectedParticipationEpoch');
    }
    validateParticipationEpoch(options.expectedParticipationEpoch);
    const idempotencyKey = resolveWriteKey(options.idempotencyKey);
    return this.#postWithRetry(
      `${this.#origin}/api/v1/contribution/lifecycle-events`,
      body,
      {
        idempotencyKey,
        expectedEpoch: options.expectedParticipationEpoch,
      },
    );
  }

  /**
   * `GET /api/v1/contribution/claims/{claim_id}/dispute-state`
   * @param {string} claimId
   */
  async getDisputeState(claimId) {
    validateContributionReference(claimId, 128, 'claim identifier');
    return this.#getWithRetry(
      `${this.#origin}/api/v1/contribution/claims/${encodeURIComponent(claimId)}/dispute-state`,
    );
  }

  // -------------------------------------------------------------------------
  // Evidence intake & platform handle
  // -------------------------------------------------------------------------

  /**
   * Sign and submit an evidence record to `POST /api/v1/evidence/records`.
   * The `Idempotency-Key` header is set to `content.envelope.idempotency_key`.
   * @param {Record<string, unknown>} unsigned
   */
  async submitEvidenceRecord(unsigned) {
    const signed = signEvidenceRecord(this.#credential, unsigned);
    return this.#postWithRetry(
      `${this.#origin}/api/v1/evidence/records`,
      signed.body,
      { idempotencyKey: signed.idempotencyKey },
    );
  }

  /**
   * Sign and submit an evidence lifecycle transition to `POST /api/v1/evidence/transitions`.
   * The `Idempotency-Key` header is set to `content.idempotency_key`.
   * @param {Record<string, unknown>} unsigned
   */
  async submitEvidenceTransition(unsigned) {
    const signed = signEvidenceTransition(this.#credential, unsigned);
    return this.#postWithRetry(
      `${this.#origin}/api/v1/evidence/transitions`,
      signed.body,
      { idempotencyKey: signed.idempotencyKey },
    );
  }

  /**
   * `GET /api/v1/evidence/platform-handle`
   */
  async getPlatformHandle() {
    return this.#getWithRetry(`${this.#origin}/api/v1/evidence/platform-handle`);
  }

  // -------------------------------------------------------------------------
  // Passport projection, trust opinion & owner presentation grants
  // -------------------------------------------------------------------------

  /**
   * `GET /api/v1/passport/subjects/{subject}/projection`
   * @param {{
   *   subject: string,
   *   ownerPresentationGrantId: string,
   *   purpose: string,
   *   recipient: string,
   *   periodStartsAtUnixSeconds: number,
   *   periodEndsAtUnixSeconds: number,
   *   afterClaimId?: string,
   *   limit?: number,
   *   sources?: string[],
   * }} query
   */
  async getPassportProjection(query) {
    if (!query || typeof query !== 'object') {
      throw new ValidationError('getPassportProjection requires a query object');
    }
    validateContributionReference(query.subject, 512, 'subject identifier');
    validateProjectionBinding(query.ownerPresentationGrantId, 'ownerPresentationGrantId');
    validateProjectionBinding(query.purpose, 'purpose');
    validateProjectionBinding(query.recipient, 'recipient');
    if (
      !Number.isInteger(query.periodStartsAtUnixSeconds)
      || !Number.isInteger(query.periodEndsAtUnixSeconds)
      || query.periodStartsAtUnixSeconds < 0
      || query.periodEndsAtUnixSeconds < 0
      || query.periodStartsAtUnixSeconds > query.periodEndsAtUnixSeconds
    ) {
      throw new ValidationError('invalid passport projection period');
    }
    const url = new URL(
      `${this.#origin}/api/v1/passport/subjects/${encodeURIComponent(query.subject)}/projection`,
    );
    url.searchParams.set('owner_presentation_grant_id', query.ownerPresentationGrantId);
    url.searchParams.set('purpose', query.purpose);
    url.searchParams.set('recipient', query.recipient);
    url.searchParams.set('period_starts_at_unix_seconds', String(query.periodStartsAtUnixSeconds));
    url.searchParams.set('period_ends_at_unix_seconds', String(query.periodEndsAtUnixSeconds));

    if (query.afterClaimId !== undefined && query.afterClaimId !== null) {
      validateContributionReference(query.afterClaimId, 768, 'after_claim_id');
      url.searchParams.set('after_claim_id', query.afterClaimId);
    }
    if (query.sources !== undefined && query.sources.length > 0) {
      if (!Array.isArray(query.sources) || query.sources.length > MAX_PASSPORT_SOURCES) {
        throw new ValidationError('invalid passport source applications: expected up to 8 canonical application ids');
      }
      for (const src of query.sources) {
        try {
          validateConsumerIdentifier(src);
        } catch {
          throw new ValidationError('invalid passport source applications: expected canonical application ids');
        }
      }
      url.searchParams.set('sources', query.sources.join(','));
    }
    if (query.limit !== undefined && query.limit !== null) {
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200) {
        throw new ValidationError('invalid passport page limit: expected 1..=200');
      }
      url.searchParams.set('limit', String(query.limit));
    }
    return this.#getWithRetry(url.toString());
  }

  /**
   * `POST /api/v1/passport/trust-opinion` — read-only POST (never sends `Idempotency-Key`).
   * Preserves abstentions and absent values verbatim.
   * @param {Record<string, unknown>} body
   */
  async getTrustOpinion(body) {
    return this.#postWithRetry(
      `${this.#origin}/api/v1/passport/trust-opinion`,
      body,
      {},
    );
  }

  /**
   * `POST /api/v1/passport/grants`
   * @param {Record<string, unknown>} body
   * @param {{ ownerPresentationGrantId: string, idempotencyKey?: string }} options
   */
  async registerGrant(body, options) {
    if (!options || typeof options !== 'object') {
      throw new ValidationError('registerGrant requires options with ownerPresentationGrantId');
    }
    try {
      validateIdempotencyKey(options.ownerPresentationGrantId);
    } catch {
      throw new ValidationError('invalid owner presentation grant id');
    }
    const idempotencyKey = resolveWriteKey(options.idempotencyKey);
    return this.#postWithRetry(
      `${this.#origin}/api/v1/passport/grants`,
      body,
      {
        idempotencyKey,
        ownerPresentationGrantId: options.ownerPresentationGrantId,
      },
    );
  }

  /**
   * `GET /api/v1/passport/grants/{id}?subject={subject}`
   * @param {string} ownerPresentationGrantId
   * @param {string} subject
   */
  async inspectGrant(ownerPresentationGrantId, subject) {
    try {
      validateIdempotencyKey(ownerPresentationGrantId);
    } catch {
      throw new ValidationError('invalid owner presentation grant id');
    }
    validateContributionReference(subject, 512, 'subject identifier');
    const url = new URL(
      `${this.#origin}/api/v1/passport/grants/${encodeURIComponent(ownerPresentationGrantId)}`,
    );
    url.searchParams.set('subject', subject);
    return this.#getWithRetry(url.toString());
  }

  async #grantLifecycle(action, body, options) {
    if (!options || typeof options !== 'object') {
      throw new ValidationError(`${action}Grant requires options with ownerPresentationGrantId`);
    }
    try {
      validateIdempotencyKey(options.ownerPresentationGrantId);
    } catch {
      throw new ValidationError('invalid owner presentation grant id');
    }
    const idempotencyKey = resolveWriteKey(options.idempotencyKey);
    return this.#postWithRetry(
      `${this.#origin}/api/v1/passport/grants/${encodeURIComponent(options.ownerPresentationGrantId)}/${action}`,
      body,
      {
        idempotencyKey,
        ownerPresentationGrantId: options.ownerPresentationGrantId,
      },
    );
  }

  /**
   * `POST /api/v1/passport/grants/{id}/withdraw`
   * @param {Record<string, unknown>} body
   * @param {{ ownerPresentationGrantId: string, idempotencyKey?: string }} options
   */
  async withdrawGrant(body, options) {
    return this.#grantLifecycle('withdraw', body, options);
  }

  /**
   * `POST /api/v1/passport/grants/{id}/supersede`
   * @param {Record<string, unknown>} body
   * @param {{ ownerPresentationGrantId: string, idempotencyKey?: string }} options
   */
  async supersedeGrant(body, options) {
    return this.#grantLifecycle('supersede', body, options);
  }

  /**
   * `POST /api/v1/passport/grants/{id}/narrow`
   * @param {Record<string, unknown>} body
   * @param {{ ownerPresentationGrantId: string, idempotencyKey?: string }} options
   */
  async narrowGrant(body, options) {
    return this.#grantLifecycle('narrow', body, options);
  }

  // -------------------------------------------------------------------------
  // Business history (read-only POSTs — NEVER send Idempotency-Key)
  // -------------------------------------------------------------------------

  /**
   * `POST /api/v1/history` — read-only POST (never sends `Idempotency-Key`).
   * @param {Record<string, unknown>} [filter]
   */
  async getHistory(filter = {}) {
    if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) {
      throw new ValidationError('invalid business history query');
    }
    return this.#postWithRetry(
      `${this.#origin}/api/v1/history`,
      filter,
      {},
    );
  }

  /**
   * `POST /api/v1/history/detail` — read-only POST (never sends `Idempotency-Key`).
   * @param {string} eventId
   */
  async getHistoryDetail(eventId) {
    validateContributionReference(eventId, 256, 'history event id');
    return this.#postWithRetry(
      `${this.#origin}/api/v1/history/detail`,
      { event_id: eventId },
      {},
    );
  }
}
