/**
 * Production RataHQ backend speaking Production Consumer API v1
 * via the vendored zero-dependency `@ratahq/consumer-sdk`.
 *
 * Strictly adheres to:
 *   - `/api/v1` paths only
 *   - `Idempotency-Key` header matching the signed wire's `idempotency_key`
 *   - Canonical Ed25519 signing over `content` bytes
 *   - Strict 0600 credential files via `Credential.load()`
 *   - Namespaced `<application_id>:*` evidence & dependency identifiers
 *   - Zero-config `ratahq-trust-defaults/1` with optional `judge` verifier mode
 */

import { createHash } from 'node:crypto';
import {
  Credential,
  RatahqClient,
  RatahqProblemError,
  generateIdempotencyKey,
  platformHandle,
  sha256Digest,
} from '../vendor/ratahq-sdk/index.mjs';

const VOCABULARY_PACK_ID = 'jejak-media-v1';
const VOCABULARY_PACK_VERSION = 1;
const RECORD_LIFETIME_SECONDS = 365 * 86400;
const GRANT_LIFETIME_SECONDS = 5 * 365 * 86400;

export class RatahqTrustBackend {
  /**
   * @param {{
   *   origin: string,
   *   credential?: import('../vendor/ratahq-sdk/index.mjs').Credential,
   *   credentialFile?: string,
   *   tenantId: string,
   *   applicationId: string,
   *   keyEpoch?: number,
   *   verifierMode?: 'platform' | 'judge',
   *   clock?: () => number,
   *   fetch?: typeof globalThis.fetch,
   * }} options
   */
  constructor(options) {
    this.kind = 'ratahq';
    this.tenantId = options.tenantId;
    this.applicationId = options.applicationId;
    this.keyEpoch = options.keyEpoch ?? 1;
    this.verifierMode = options.verifierMode === 'judge' ? 'judge' : 'platform';
    this.clock = options.clock ?? (() => Math.floor(Date.now() / 1000));
    this.platformHandle = platformHandle(this.tenantId, this.applicationId);

    const credential = options.credential ?? Credential.load(options.credentialFile);
    this.client = new RatahqClient({
      origin: options.origin,
      credential,
      clock: this.clock,
      fetch: options.fetch,
    });
  }

  async init() {
    const res = await this.client.getPlatformHandle();
    if (res?.result?.platform_handle) {
      this.platformHandle = res.result.platform_handle;
    }
    return { platformHandle: this.platformHandle };
  }

  async enrolMember(accountRef) {
    const res = await this.client.enrolMember(accountRef);
    return {
      membershipHandle: res.result.membership_handle,
      state: res.result.state,
      created: Boolean(res.result.created),
    };
  }

  /**
   * Register a standing_evidence presentation grant for the tracked subject so
   * `POST /api/v1/passport/trust-opinion` is authorized under this community lens.
   */
  async ensureSubjectGrant({ subjectHandle, communitySlug, currentGrantId, currentRevision = 0 }) {
    if (currentGrantId) {
      return { grantId: currentGrantId, consentRevision: currentRevision };
    }
    const now = this.clock();
    const grantId = generateIdempotencyKey();
    const recipient = `jejak://community/${communitySlug}`;
    const body = {
      subject: subjectHandle,
      purpose: 'standing_evidence',
      recipient,
      period_starts_at_unix_seconds: 0,
      period_ends_at_unix_seconds: now + GRANT_LIFETIME_SECONDS,
      expected_consent_revision: currentRevision,
    };
    const res = await this.client.registerGrant(body, { ownerPresentationGrantId: grantId });
    const nextRev = res?.result?.consent_revision ?? (currentRevision + 1);
    return { grantId, consentRevision: nextRev };
  }

  async seedJudge({ judgeHandle, contextId, communitySlug, justification }) {
    const now = this.clock();
    const suffix = createHash('sha256')
      .update(`seed:${communitySlug}:${judgeHandle}`)
      .digest('hex')
      .slice(0, 14);
    const recordId = `${this.applicationId}:seed-${suffix}`;
    const upstreamFact = `${this.applicationId}:judge-seed-${suffix}`;
    const refDigest = sha256Digest(JSON.stringify({
      type: 'community-judge-seed',
      communitySlug,
      judgeHandle,
      justification: justification ?? 'Declared community judge',
    }));

    try {
      return await this.submitAssessment({
        recordId,
        actorHandle: this.platformHandle,
        subjectHandle: judgeHandle,
        contextId,
        direction: 'favorable',
        meaning: 'observation',
        upstreamFact,
        contentHash: refDigest,
        opportunityId: `seed-${communitySlug}`,
        occurredAt: Math.max(1, now - 2),
      });
    } catch (err) {
      if (err instanceof RatahqProblemError && err.code === 'evidence-record-conflict') {
        return { recordId, contentDigest: null, outcome: 'duplicate-delivery' };
      }
      throw err;
    }
  }

  async submitAssessment({
    recordId,
    actorHandle,
    subjectHandle,
    contextId,
    direction,
    meaning,
    upstreamFact,
    contentHash,
    opportunityId = 'jejak-web-submission',
    occurredAt = null,
  }) {
    const now = occurredAt ?? Math.max(1, this.clock() - 2);
    const idempotencyKey = generateIdempotencyKey();
    const res = await this.client.submitEvidenceRecord({
      kind: 'assessment',
      content: {
        assessment_id: recordId,
        envelope: this.#envelope({ actorHandle, contextId, idempotencyKey, occurredAt: now }),
        subject_handle: subjectHandle,
        meaning,
        direction,
        upstream_fact: upstreamFact,
      },
      provenance: {
        channel: 'consumer-declaration',
        observation_opportunity_id: opportunityId,
      },
      authority: {
        purposes: ['standing_evidence'],
        conflicts: [],
        independence_dependencies: [],
      },
      protected_references: contentHash ? [{ content_sha256: contentHash }] : [],
      retention: 'retained-until-expiry',
    });

    return {
      recordId,
      contentDigest: res.result.content_digest,
      outcome: res.result.outcome,
    };
  }

  async recordVerification({
    assessmentId,
    subjectHandle,
    contextId,
    upstreamFact,
    bearing,
    justification,
    contentHash,
    verifierHandle = null,
    publishPlatformAttestation = true,
    attestedDirection = null,
  }) {
    const now = Math.max(1, this.clock() - 2);
    const suffix = createHash('sha256')
      .update(`${assessmentId}:${bearing}:${now}:${Math.random()}`)
      .digest('hex')
      .slice(0, 14);
    const outcomeId = `${this.applicationId}:out-${suffix}`;
    const resolutionId = `${this.applicationId}:res-${suffix}`;
    const protectedRefs = contentHash ? [{ content_sha256: contentHash }] : [];

    // 1. Outcome authored by platform handle
    await this.client.submitEvidenceRecord({
      kind: 'outcome',
      content: {
        outcome_id: outcomeId,
        envelope: this.#envelope({
          actorHandle: this.platformHandle,
          contextId,
          idempotencyKey: generateIdempotencyKey(),
          occurredAt: now,
        }),
        subject_handle: subjectHandle,
        outcome_type: bearing === 'corroborates' ? 'receipt-corroborated' : 'receipt-contradicted',
        upstream_fact: upstreamFact,
        assessed_record: assessmentId,
      },
      provenance: {
        channel: 'consumer-declaration',
        observation_opportunity_id: `judge-outcome-${suffix}`,
      },
      authority: {
        purposes: ['standing_evidence'],
        conflicts: [],
        independence_dependencies: [],
      },
      protected_references: protectedRefs,
      retention: 'retained-until-expiry',
    });

    // 2. Resolution authored by verifier (platform handle under defaults, or judge under custom release)
    const resolutionActor = this.verifierMode === 'judge' && verifierHandle
      ? verifierHandle
      : this.platformHandle;

    await this.client.submitEvidenceRecord({
      kind: 'resolution',
      content: {
        resolution_id: resolutionId,
        envelope: this.#envelope({
          actorHandle: resolutionActor,
          contextId,
          idempotencyKey: generateIdempotencyKey(),
          occurredAt: now,
        }),
        assessment_id: assessmentId,
        outcome_id: outcomeId,
        bearing,
        finding_justification: String(justification || 'Verified by community judge').trim().slice(0, 1024),
      },
      provenance: {
        channel: 'consumer-declaration',
        observation_opportunity_id: `judge-resolution-${suffix}`,
      },
      authority: {
        purposes: ['standing_evidence'],
        conflicts: [],
        independence_dependencies: [],
      },
      protected_references: protectedRefs,
      retention: 'retained-until-expiry',
    });

    // 3. In zero-config default mode, also publish the platform handle's corroborated
    //    observation on the EXACT SAME `upstream_fact` (dependency-max guarantees zero
    //    double-counting while ensuring the community anchor carries verified receipts).
    let attestationId = null;
    let attestationDigest = null;
    if (
      bearing === 'corroborates'
      && this.verifierMode === 'platform'
      && publishPlatformAttestation
      && attestedDirection
    ) {
      attestationId = `${this.applicationId}:att-${suffix}`;
      const att = await this.submitAssessment({
        recordId: attestationId,
        actorHandle: this.platformHandle,
        subjectHandle,
        contextId,
        direction: attestedDirection,
        meaning: 'observation',
        upstreamFact,
        contentHash,
        opportunityId: `community-attestation-${suffix}`,
        occurredAt: now,
      });
      attestationDigest = att.contentDigest;
    }

    return { outcomeId, resolutionId, attestationId, attestationDigest };
  }

  async disputeRecord({ targetKind = 'assessment', targetId, predecessorDigest, actorHandle, justification }) {
    const now = Math.max(1, this.clock() - 2);
    const suffix = createHash('sha256')
      .update(`${targetId}:${actorHandle}:${now}:${Math.random()}`)
      .digest('hex')
      .slice(0, 14);
    const transitionId = `${this.applicationId}:tr-${suffix}`;

    const res = await this.client.submitEvidenceTransition({
      content: {
        transition_id: transitionId,
        actor_handle: actorHandle,
        idempotency_key: generateIdempotencyKey(),
        key_epoch: this.keyEpoch,
        target: {
          kind: targetKind,
          id: targetId,
        },
        kind: 'dispute',
        predecessor_digest: predecessorDigest,
        justification: justification ? String(justification).trim().slice(0, 1024) : null,
        successor: null,
        occurred_at: now,
        expires_at: now + RECORD_LIFETIME_SECONDS,
      },
      provenance: {
        channel: 'consumer-declaration',
        observation_opportunity_id: `dispute-${suffix}`,
      },
    });

    return {
      transitionId,
      lifecycleStatus: res.result.lifecycle_status,
    };
  }

  async getTrustOpinion({
    subjectHandle,
    contextId,
    view = 'community',
    viewerHandle = null,
    grantId,
    communitySlug,
    explain = true,
  }) {
    const now = this.clock();
    const body = {
      subject: subjectHandle,
      context_id: contextId,
      view,
      ...(view === 'personal' ? { viewer: viewerHandle } : {}),
      owner_presentation_grant_id: grantId,
      purpose: 'standing_evidence',
      recipient: `jejak://community/${communitySlug}`,
      period: {
        starts_at_unix_seconds: Math.max(0, now - 3600),
        ends_at_unix_seconds: now + 3600,
      },
      explain: Boolean(explain),
    };
    return this.client.getTrustOpinion(body);
  }

  #envelope({ actorHandle, contextId, idempotencyKey, occurredAt }) {
    return {
      tenant_id: this.tenantId,
      application_id: this.applicationId,
      actor_handle: actorHandle,
      idempotency_key: idempotencyKey,
      key_epoch: this.keyEpoch,
      contexts: [
        {
          context_id: contextId,
          vocabulary_pack_id: VOCABULARY_PACK_ID,
          vocabulary_pack_version: VOCABULARY_PACK_VERSION,
        },
      ],
      visibility: 'purpose-bound-recipient',
      portability: 'portable-passport-evidence',
      occurred_at: occurredAt,
      expires_at: occurredAt + RECORD_LIFETIME_SECONDS,
    };
  }
}
