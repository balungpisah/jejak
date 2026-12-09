/**
 * Core Jejak domain service orchestrating SQLite metadata and the RataHQ trust backend.
 */

import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import {
  buildAccountRef,
  buildUpstreamFact,
  parseSocialTarget,
  resolveYoutubeOembed,
  sanitizeHttpUrl,
} from './parser.mjs';
import {
  describeAccountAge,
  formatBotReply,
  translateOpinionToVerdict,
} from './verdict.mjs';
import { sha256Digest } from './vendor/ratahq-sdk/index.mjs';

export const DEFAULT_COMMUNITY_SLUG = 'jejak-media';

export const VALID_CATEGORIES = Object.freeze({
  adverse: new Set([
    'clipped-video',
    'misattributed-quote',
    'fabricated-media',
    'missing-crucial-context',
    'coordinated-impersonation',
  ]),
  favorable: new Set([
    'uncut-primary-source',
    'verified-reporting',
    'transparent-correction',
    'community-vouch',
  ]),
});

function shortId(prefix) {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function hashToken(raw) {
  return createHash('sha256').update(raw).digest('hex');
}

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${key}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, expectedHex] = stored.split(':');
  const actual = scryptSync(password, salt, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export class ServiceError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   */
  constructor(status, code, message) {
    super(message);
    this.name = 'ServiceError';
    this.status = status;
    this.code = code;
  }
}

export class JejakService {
  /**
   * @param {{
   *   db: import('./db.mjs').JejakDb,
   *   trust: import('./trust/local-engine.mjs').LocalTrustBackend | import('./trust/ratahq-backend.mjs').RatahqTrustBackend,
   *   config: ReturnType<import('./config.mjs').loadConfig>,
   *   clock?: () => number,
   * }} options
   */
  constructor({ db, trust, config, clock }) {
    this.db = db;
    this.trust = trust;
    this.config = config;
    this.clock = clock ?? (() => Math.floor(Date.now() / 1000));
  }

  async init() {
    await this.trust.init();
    this.ensureDefaultCommunity();
  }

  ensureDefaultCommunity() {
    const existing = this.db.getCommunity(DEFAULT_COMMUNITY_SLUG);
    if (existing) return existing;
    const now = this.clock();
    this.db.upsertCommunity({
      slug: DEFAULT_COMMUNITY_SLUG,
      name: 'Jejak Media',
      scope_label: 'Video & Source Integrity',
      context_id: 'jejak-media-integrity',
      charter:
        'A declared community lens focused on checking whether viral X, YouTube, and Instagram clips and quotes match their uncut primary sources. We do not claim universal objectivity: our named judges and evidence standards are public, anyone may join to submit receipts, and every flagged post can be disputed.',
      receipt_rule:
        'Every adverse flag must link a verifiable receipt (such as the full uncut original video, official transcript, or archived primary source). Opinions without receipts are not corroborated.',
      created_at: now,
    });
    return this.db.getCommunity(DEFAULT_COMMUNITY_SLUG);
  }

  getCommunityOrThrow(slug = DEFAULT_COMMUNITY_SLUG) {
    const community = this.db.getCommunity(slug);
    if (!community) {
      throw new ServiceError(404, 'community-not-found', `Unknown community lens: ${slug}`);
    }
    return community;
  }

  getCharter(slug = DEFAULT_COMMUNITY_SLUG) {
    const community = this.getCommunityOrThrow(slug);
    const judges = this.db.listJudges();
    return {
      community,
      judges,
      trustBackend: this.trust.kind,
      platformHandle: this.trust.platformHandle,
      mode: this.config.mode,
    };
  }

  // ---- Users & Auth ----

  async registerUser({ handle, displayName, role = 'member', bio = '', password = null, communitySlug = DEFAULT_COMMUNITY_SLUG }) {
    const cleanHandle = String(handle ?? '').trim().replace(/^@+/, '').toLowerCase();
    if (!/^[a-z0-9._-]{2,32}$/.test(cleanHandle)) {
      throw new ServiceError(400, 'invalid-handle', 'Handle must be 2–32 letters, numbers, dots, underscores, or hyphens.');
    }
    const cleanName = String(displayName ?? '').trim();
    if (!cleanName || cleanName.length > 80) {
      throw new ServiceError(400, 'invalid-name', 'Display name must be 1–80 characters.');
    }
    const existing = this.db.getUserByHandle(cleanHandle);
    if (existing) {
      throw new ServiceError(409, 'handle-taken', `Handle @${cleanHandle} is already registered.`);
    }

    const accountRef = `user-${createHash('sha256').update(`jejak-user/1:${cleanHandle}`).digest('hex').slice(0, 24)}`;
    const enrolled = await this.trust.enrolMember(accountRef);
    const user = this.db.insertUser({
      id: shortId('usr'),
      handle: cleanHandle,
      display_name: cleanName,
      role,
      bio: String(bio ?? '').slice(0, 280),
      account_ref: accountRef,
      membership_handle: enrolled.membershipHandle,
      password_hash: password ? hashPassword(password) : null,
      created_at: this.clock(),
    });

    if (role === 'judge') {
      const community = this.getCommunityOrThrow(communitySlug);
      await this.trust.seedJudge({
        judgeHandle: user.membership_handle,
        contextId: community.context_id,
        communitySlug: community.slug,
        justification: `Declared community judge @${user.handle}`,
      });
    }

    return this.#sanitizeUser(user);
  }

  loginWithPassword({ handle, password }) {
    const cleanHandle = String(handle ?? '').trim().replace(/^@+/, '').toLowerCase();
    const user = this.db.getUserByHandle(cleanHandle);
    if (!user || !verifyPassword(String(password ?? ''), user.password_hash)) {
      throw new ServiceError(401, 'invalid-credentials', 'Invalid handle or password.');
    }
    return this.createSessionForUser(user.id);
  }

  createSessionForUser(userId) {
    const user = this.db.getUserById(userId);
    if (!user) throw new ServiceError(404, 'user-not-found', 'User not found.');
    const rawToken = randomBytes(24).toString('base64url');
    const now = this.clock();
    this.db.insertSession({
      tokenHash: hashToken(rawToken),
      userId: user.id,
      createdAt: now,
      expiresAt: now + 7 * 86400,
    });
    return { token: rawToken, user: this.#sanitizeUser(user) };
  }

  getUserFromSessionToken(rawToken) {
    if (!rawToken) return null;
    const user = this.db.getSessionUser(hashToken(rawToken), this.clock());
    return user ? this.#sanitizeUser(user) : null;
  }

  logout(rawToken) {
    if (rawToken) this.db.deleteSession(hashToken(rawToken));
  }

  // ---- Universal Share / Link Check ----

  async checkTarget({
    input,
    defaultPlatform = 'x',
    manualHandle = null,
    communitySlug = DEFAULT_COMMUNITY_SLUG,
    view = 'community',
    viewerUserId = null,
  }) {
    const community = this.getCommunityOrThrow(communitySlug);
    let parsed;
    try {
      parsed = parseSocialTarget(input, { defaultPlatform });
    } catch (err) {
      throw new ServiceError(400, 'invalid-target', err.message);
    }

    // Resolve bare video/reel URLs via DB, manual handle, or optional safe YouTube oEmbed
    if (parsed.needsAccountResolution) {
      if (manualHandle) {
        const manualParsed = parseSocialTarget(manualHandle, { defaultPlatform: parsed.platform });
        parsed = {
          ...parsed,
          handle: manualParsed.handle,
          externalId: manualParsed.externalId,
          profileUrl: manualParsed.profileUrl,
          accountKey: manualParsed.accountKey,
          accountRef: manualParsed.accountRef,
          needsAccountResolution: false,
        };
      } else if (parsed.postId) {
        const known = this.db.findSubjectByPostId(parsed.platform, parsed.postId);
        if (known) {
          parsed = {
            ...parsed,
            handle: known.external_handle,
            externalId: known.external_id,
            profileUrl: known.profile_url,
            accountKey: known.account_key,
            accountRef: known.account_ref,
            needsAccountResolution: false,
          };
        } else if (parsed.platform === 'youtube' && parsed.postUrl && this.config.enableOembed) {
          const oembed = await resolveYoutubeOembed(parsed.postUrl);
          if (oembed && (oembed.handle || oembed.externalId)) {
            const key = oembed.handle ? `handle:${oembed.handle}` : `id:${oembed.externalId}`;
            parsed = {
              ...parsed,
              handle: oembed.handle,
              externalId: oembed.externalId,
              profileUrl: oembed.profileUrl,
              accountKey: key,
              accountRef: buildAccountRef('youtube', key),
              needsAccountResolution: false,
            };
          }
        }
      }
    }

    if (parsed.needsAccountResolution) {
      return {
        needsAccountResolution: true,
        parsed,
        community: {
          slug: community.slug,
          name: community.name,
          scopeLabel: community.scope_label,
          contextId: community.context_id,
        },
        message: 'We captured this post link! Enter the posting account handle so Jejak can check its track record.',
      };
    }

    const effectiveView = view === 'personal' ? 'personal' : 'community';
    let viewer = null;
    if (effectiveView === 'personal') {
      if (!viewerUserId) {
        throw new ServiceError(400, 'viewer-required', 'Select or sign in to a member account to use Personal Circle view.');
      }
      viewer = this.db.getUserById(viewerUserId);
      if (!viewer) {
        throw new ServiceError(404, 'viewer-not-found', 'Viewer account not found.');
      }
    }

    const subject = this.db.getSubjectByPlatformKey(parsed.platform, parsed.accountKey);
    const displayHandle = parsed.handle ? `@${parsed.handle}` : (parsed.externalId ?? parsed.normalizedInput);
    const proofUrl = `${this.config.publicUrl}/?check=${encodeURIComponent(parsed.profileUrl ?? parsed.normalizedInput)}`;

    // Untracked account: instant Unverified answer without polluting RataHQ membership state
    if (!subject) {
      const syntheticOpinion = {
        subject: '00000000000000000000000000000000',
        area: community.context_id,
        view: effectiveView,
        ...(viewer ? { viewer: viewer.membership_handle } : {}),
        contributing_referees: 0,
        distinct_dependencies: 0,
        abstentions: ['no-evidence'],
        disputed_excluded: 0,
        lineage: {
          method_id: 'ratahq-evidence-flow-trust/1',
          parameter_source: 'default',
          parameter_set_id: 'ratahq-trust-defaults/1',
        },
      };
      const verdict = translateOpinionToVerdict(syntheticOpinion, {
        communityName: community.name,
        scopeLabel: community.scope_label,
        accountAge: null,
        pendingCount: 0,
      });

      return {
        needsAccountResolution: false,
        tracked: false,
        parsed,
        subject: {
          id: null,
          platform: parsed.platform,
          handle: parsed.handle,
          displayHandle,
          displayName: displayHandle,
          profileUrl: parsed.profileUrl,
          accountCreatedAt: null,
          accountAge: null,
          membershipHandle: null,
        },
        community: {
          slug: community.slug,
          name: community.name,
          scopeLabel: community.scope_label,
          contextId: community.context_id,
        },
        verdict,
        botReply: formatBotReply({
          verdict,
          platform: parsed.platform,
          displayHandle,
          communityName: community.name,
          scopeLabel: community.scope_label,
          proofUrl,
        }),
        receipts: [],
        opinion: syntheticOpinion,
        refereeDirectory: this.#buildRefereeDirectory(),
      };
    }

    return this.#buildTrackedSubjectReport({
      subject,
      parsed,
      community,
      view: effectiveView,
      viewer,
      proofUrl,
    });
  }

  async listTrackedAccounts(communitySlug = DEFAULT_COMMUNITY_SLUG) {
    const community = this.getCommunityOrThrow(communitySlug);
    const subjects = this.db.listSubjects(30);
    const items = [];
    for (const subject of subjects) {
      const displayHandle = subject.external_handle ? `@${subject.external_handle}` : subject.display_name;
      const report = await this.#buildTrackedSubjectReport({
        subject,
        parsed: {
          platform: subject.platform,
          handle: subject.external_handle,
          externalId: subject.external_id,
          postId: null,
          postUrl: null,
          profileUrl: subject.profile_url,
          accountKey: subject.account_key,
          accountRef: subject.account_ref,
          needsAccountResolution: false,
          normalizedInput: subject.profile_url ?? displayHandle,
        },
        community,
        view: 'community',
        viewer: null,
        proofUrl: `${this.config.publicUrl}/?check=${encodeURIComponent(subject.profile_url ?? `${subject.platform}:${displayHandle}`)}`,
      });
      items.push({
        id: subject.id,
        platform: subject.platform,
        displayHandle,
        displayName: subject.display_name,
        profileUrl: subject.profile_url,
        accountAge: report.subject.accountAge,
        verdict: report.verdict,
        receiptCount: report.receipts.length,
      });
    }
    return items;
  }

  // ---- Submit Receipt (Flag or Vouch) ----

  async submitReceipt({
    communitySlug = DEFAULT_COMMUNITY_SLUG,
    actorUserId,
    targetInput,
    defaultPlatform = 'x',
    manualHandle = null,
    accountCreatedAt = null,
    direction,
    category,
    receiptUrl = null,
    summary,
  }) {
    const community = this.getCommunityOrThrow(communitySlug);
    const actor = this.db.getUserById(actorUserId);
    if (!actor) {
      throw new ServiceError(401, 'auth-required', 'Sign in or select a participant account to submit a receipt.');
    }

    if (direction !== 'favorable' && direction !== 'adverse') {
      throw new ServiceError(400, 'invalid-direction', 'Direction must be favorable or adverse.');
    }
    const allowedCats = VALID_CATEGORIES[direction];
    const resolvedCategory = category && allowedCats.has(category)
      ? category
      : (direction === 'adverse' ? 'clipped-video' : 'uncut-primary-source');

    const cleanSummary = String(summary ?? '').trim();
    if (cleanSummary.length < 10 || cleanSummary.length > 600) {
      throw new ServiceError(400, 'invalid-summary', 'Please describe what you checked in 10–600 characters.');
    }

    let cleanReceiptUrl = null;
    if (receiptUrl && String(receiptUrl).trim().length > 0) {
      try {
        cleanReceiptUrl = sanitizeHttpUrl(String(receiptUrl));
      } catch (err) {
        throw new ServiceError(400, 'invalid-receipt-url', `Receipt link invalid: ${err.message}`);
      }
    }

    // Community standard: adverse flags MUST provide a primary-source receipt link
    if (direction === 'adverse' && !cleanReceiptUrl) {
      throw new ServiceError(
        400,
        'receipt-required',
        'Flagging an account requires a receipt link (e.g. uncut original video, full transcript, or primary source).',
      );
    }

    let parsed;
    try {
      parsed = parseSocialTarget(targetInput, { defaultPlatform });
    } catch (err) {
      throw new ServiceError(400, 'invalid-target', err.message);
    }

    if (parsed.needsAccountResolution) {
      if (!manualHandle) {
        throw new ServiceError(400, 'account-handle-required', 'Please also provide the posting account handle for this post link.');
      }
      const manualParsed = parseSocialTarget(manualHandle, { defaultPlatform: parsed.platform });
      parsed = {
        ...parsed,
        handle: manualParsed.handle,
        externalId: manualParsed.externalId,
        profileUrl: manualParsed.profileUrl,
        accountKey: manualParsed.accountKey,
        accountRef: manualParsed.accountRef,
        needsAccountResolution: false,
      };
    }

    const subject = await this.#ensureSubject(parsed, community.slug, accountCreatedAt);
    const receiptId = shortId('rcpt');
    const meaning = (parsed.postUrl || cleanReceiptUrl) ? 'observation' : 'inferred-capability';
    const upstreamFact = buildUpstreamFact(
      this.config.ratahq.applicationId,
      parsed.platform,
      parsed.postId,
      `${parsed.accountKey}:${cleanReceiptUrl ?? receiptId}`,
    );
    const ratahqRecordId = `${this.config.ratahq.applicationId}:asmt-${receiptId.slice(5)}`;
    const contentHash = sha256Digest(JSON.stringify({
      receiptId,
      communitySlug: community.slug,
      platform: parsed.platform,
      accountKey: parsed.accountKey,
      postUrl: parsed.postUrl,
      receiptUrl: cleanReceiptUrl,
      direction,
      category: resolvedCategory,
      summary: cleanSummary,
    }));

    const submitted = await this.trust.submitAssessment({
      recordId: ratahqRecordId,
      actorHandle: actor.membership_handle,
      subjectHandle: subject.membership_handle,
      contextId: community.context_id,
      direction,
      meaning,
      upstreamFact,
      contentHash,
      opportunityId: `jejak-${community.slug}`,
    });

    const receipt = this.db.insertReceipt({
      id: receiptId,
      community_slug: community.slug,
      subject_id: subject.id,
      actor_user_id: actor.id,
      ratahq_record_id: submitted.recordId,
      ratahq_content_digest: submitted.contentDigest,
      upstream_fact: upstreamFact,
      direction,
      meaning,
      category: resolvedCategory,
      post_url: parsed.postUrl,
      post_id: parsed.postId,
      receipt_url: cleanReceiptUrl,
      summary: cleanSummary,
      status: 'pending-verification',
      created_at: this.clock(),
    });

    return {
      receipt,
      subject,
      note: actor.role === 'judge'
        ? 'Recorded in RataHQ. A second community judge can corroborate this receipt to elevate it to outcome-verified.'
        : 'Recorded in RataHQ. Until a trusted community judge verifies the receipt, unvouched submissions carry zero weight in the public lens.',
    };
  }

  // ---- Judge Verification (Corroborate / Contradict) ----

  async verifyReceipt({ receiptId, judgeUserId, bearing, justification }) {
    const receipt = this.db.getReceiptById(receiptId);
    if (!receipt) {
      throw new ServiceError(404, 'receipt-not-found', 'Receipt not found.');
    }
    if (receipt.status !== 'pending-verification') {
      throw new ServiceError(409, 'receipt-not-pending', `Receipt is already ${receipt.status}.`);
    }
    const judge = this.db.getUserById(judgeUserId);
    if (!judge || judge.role !== 'judge') {
      throw new ServiceError(403, 'judge-required', 'Only a declared community judge can verify receipts.');
    }
    if (judge.id === receipt.actor_user_id) {
      throw new ServiceError(409, 'self-verification-forbidden', 'A judge cannot verify their own submission; another judge must review it.');
    }
    if (bearing !== 'corroborates' && bearing !== 'contradicts') {
      throw new ServiceError(400, 'invalid-bearing', 'Bearing must be corroborates or contradicts.');
    }
    const cleanJustification = String(justification ?? '').trim();
    if (cleanJustification.length < 5 || cleanJustification.length > 500) {
      throw new ServiceError(400, 'invalid-justification', 'Please provide a brief judge justification (5–500 characters).');
    }

    const community = this.getCommunityOrThrow(receipt.community_slug);
    const contentHash = sha256Digest(JSON.stringify({
      receiptId: receipt.id,
      judgeHandle: judge.handle,
      bearing,
      justification: cleanJustification,
    }));

    const res = await this.trust.recordVerification({
      assessmentId: receipt.ratahq_record_id,
      subjectHandle: receipt.subject_membership_handle,
      contextId: community.context_id,
      upstreamFact: receipt.upstream_fact,
      bearing,
      justification: `[judge @${judge.handle}] ${cleanJustification}`,
      contentHash,
      verifierHandle: judge.membership_handle,
      publishPlatformAttestation: true,
      attestedDirection: receipt.direction,
    });

    const newStatus = bearing === 'corroborates' ? 'corroborated' : 'contradicted';
    this.db.updateReceiptVerification(receipt.id, newStatus, res.attestationId, res.attestationDigest);
    this.db.insertVerification({
      id: shortId('ver'),
      receipt_id: receipt.id,
      judge_user_id: judge.id,
      bearing,
      justification: cleanJustification,
      ratahq_outcome_id: res.outcomeId,
      ratahq_resolution_id: res.resolutionId,
      created_at: this.clock(),
    });

    return {
      receipt: this.db.getReceiptById(receipt.id),
      verification: {
        bearing,
        judgeHandle: judge.handle,
        outcomeId: res.outcomeId,
        resolutionId: res.resolutionId,
      },
    };
  }

  // ---- Dispute / Contest Path ----

  async disputeReceipt({ receiptId, disputerUserId = null, disputerName, counterUrl = null, reason }) {
    const receipt = this.db.getReceiptById(receiptId);
    if (!receipt) {
      throw new ServiceError(404, 'receipt-not-found', 'Receipt not found.');
    }
    if (receipt.status === 'disputed' || receipt.status === 'withdrawn') {
      throw new ServiceError(409, 'already-disputed', `Receipt is already ${receipt.status}.`);
    }

    const cleanReason = String(reason ?? '').trim();
    if (cleanReason.length < 10 || cleanReason.length > 600) {
      throw new ServiceError(400, 'invalid-reason', 'Please explain why this receipt is disputed (10–600 characters).');
    }

    let cleanCounterUrl = null;
    if (counterUrl && String(counterUrl).trim().length > 0) {
      try {
        cleanCounterUrl = sanitizeHttpUrl(String(counterUrl));
      } catch (err) {
        throw new ServiceError(400, 'invalid-counter-url', `Counter-source link invalid: ${err.message}`);
      }
    }

    let actorHandle;
    let resolvedDisputerName = String(disputerName ?? '').trim() || 'Affected party';
    if (disputerUserId) {
      const user = this.db.getUserById(disputerUserId);
      if (user) {
        actorHandle = user.membership_handle;
        resolvedDisputerName = `${user.display_name} (@${user.handle})`;
      }
    }
    if (!actorHandle) {
      // Dispute is filed on behalf of the subject handle (always an active member of this app)
      actorHandle = receipt.subject_membership_handle;
    }

    const transition = await this.trust.disputeRecord({
      targetKind: 'assessment',
      targetId: receipt.ratahq_record_id,
      predecessorDigest: receipt.ratahq_content_digest,
      actorHandle,
      justification: cleanReason,
    });

    // If a community platform attestation was published on the same fact, dispute it too
    if (receipt.ratahq_attestation_id && receipt.ratahq_attestation_digest) {
      await this.trust.disputeRecord({
        targetKind: 'assessment',
        targetId: receipt.ratahq_attestation_id,
        predecessorDigest: receipt.ratahq_attestation_digest,
        actorHandle,
        justification: cleanReason,
      });
    }

    this.db.updateReceiptStatus(receipt.id, 'disputed');
    this.db.insertDispute({
      id: shortId('dsp'),
      receipt_id: receipt.id,
      disputer_user_id: disputerUserId,
      disputer_name: resolvedDisputerName.slice(0, 120),
      counter_url: cleanCounterUrl,
      reason: cleanReason,
      ratahq_transition_id: transition.transitionId,
      created_at: this.clock(),
    });

    return {
      receipt: this.db.getReceiptById(receipt.id),
      transitionId: transition.transitionId,
    };
  }

  // ---- Personal Web-of-Trust Peer Vouch ----

  async vouchPeer({ communitySlug = DEFAULT_COMMUNITY_SLUG, actorUserId, targetUserId }) {
    const community = this.getCommunityOrThrow(communitySlug);
    const actor = this.db.getUserById(actorUserId);
    const target = this.db.getUserById(targetUserId);
    if (!actor || !target) {
      throw new ServiceError(404, 'user-not-found', 'User not found.');
    }
    if (actor.id === target.id) {
      throw new ServiceError(400, 'self-vouch-forbidden', 'You cannot vouch for yourself.');
    }
    const id = shortId('vch');
    const recordId = `${this.config.ratahq.applicationId}:vouch-${id.slice(4)}`;
    const upstreamFact = `${this.config.ratahq.applicationId}:peer-vouch-${actor.handle}-${target.handle}`;
    await this.trust.submitAssessment({
      recordId,
      actorHandle: actor.membership_handle,
      subjectHandle: target.membership_handle,
      contextId: community.context_id,
      direction: 'favorable',
      meaning: 'inferred-capability',
      upstreamFact,
      contentHash: sha256Digest(JSON.stringify({ actor: actor.handle, target: target.handle, community: community.slug })),
      opportunityId: `peer-vouch-${community.slug}`,
    });

    this.db.insertPeerVouch({
      id,
      community_slug: community.slug,
      actor_user_id: actor.id,
      target_user_id: target.id,
      ratahq_record_id: recordId,
      created_at: this.clock(),
    });

    return { ok: true, recordId };
  }

  // ---- Internal helpers ----

  async #ensureSubject(parsed, communitySlug, accountCreatedAt = null) {
    let subject = this.db.getSubjectByPlatformKey(parsed.platform, parsed.accountKey);
    if (!subject) {
      const enrolled = await this.trust.enrolMember(parsed.accountRef);
      const grant = await this.trust.ensureSubjectGrant({
        subjectHandle: enrolled.membershipHandle,
        communitySlug,
        currentGrantId: null,
        currentRevision: 0,
      });
      const displayName = parsed.handle ? `@${parsed.handle}` : (parsed.externalId ?? parsed.accountKey);
      subject = this.db.insertSubject({
        id: shortId('sub'),
        platform: parsed.platform,
        account_key: parsed.accountKey,
        external_handle: parsed.handle,
        external_id: parsed.externalId,
        display_name: displayName,
        profile_url: parsed.profileUrl,
        account_created_at: accountCreatedAt ?? null,
        account_ref: parsed.accountRef,
        membership_handle: enrolled.membershipHandle,
        grant_id: grant.grantId,
        consent_revision: grant.consentRevision,
        created_at: this.clock(),
      });
    } else {
      if (!subject.grant_id) {
        const grant = await this.trust.ensureSubjectGrant({
          subjectHandle: subject.membership_handle,
          communitySlug,
          currentGrantId: null,
          currentRevision: subject.consent_revision,
        });
        this.db.updateSubjectGrant(subject.id, grant.grantId, grant.consentRevision);
        subject = this.db.getSubjectById(subject.id);
      }
      if (accountCreatedAt) {
        this.db.updateSubjectAgeIfMissing(subject.id, accountCreatedAt);
        subject = this.db.getSubjectById(subject.id);
      }
    }
    return subject;
  }

  async #buildTrackedSubjectReport({ subject, parsed, community, view, viewer, proofUrl }) {
    if (!subject.grant_id) {
      const grant = await this.trust.ensureSubjectGrant({
        subjectHandle: subject.membership_handle,
        communitySlug: community.slug,
        currentGrantId: null,
        currentRevision: subject.consent_revision,
      });
      this.db.updateSubjectGrant(subject.id, grant.grantId, grant.consentRevision);
      subject = this.db.getSubjectById(subject.id);
    }

    const opinionResp = await this.trust.getTrustOpinion({
      subjectHandle: subject.membership_handle,
      contextId: community.context_id,
      view,
      viewerHandle: viewer?.membership_handle ?? null,
      grantId: subject.grant_id,
      communitySlug: community.slug,
      explain: true,
    });
    const opinion = opinionResp.result;

    const rawReceipts = this.db.listReceiptsForSubject(subject.id, community.slug);
    const receipts = rawReceipts.map((r) => ({
      ...r,
      verifications: this.db.listVerificationsForReceipt(r.id),
      disputes: this.db.listDisputesForReceipt(r.id),
    }));

    const pendingCount = receipts.filter((r) => r.status === 'pending-verification').length;
    const accountAge = describeAccountAge(subject.account_created_at, this.clock());
    const verdict = translateOpinionToVerdict(opinion, {
      communityName: community.name,
      scopeLabel: community.scope_label,
      accountAge,
      pendingCount,
    });
    const displayHandle = subject.external_handle ? `@${subject.external_handle}` : subject.display_name;

    return {
      needsAccountResolution: false,
      tracked: true,
      parsed,
      subject: {
        id: subject.id,
        platform: subject.platform,
        handle: subject.external_handle,
        displayHandle,
        displayName: subject.display_name,
        profileUrl: subject.profile_url,
        accountCreatedAt: subject.account_created_at,
        accountAge,
        membershipHandle: subject.membership_handle,
      },
      community: {
        slug: community.slug,
        name: community.name,
        scopeLabel: community.scope_label,
        contextId: community.context_id,
      },
      verdict,
      botReply: formatBotReply({
        verdict,
        platform: subject.platform,
        displayHandle,
        communityName: community.name,
        scopeLabel: community.scope_label,
        proofUrl,
      }),
      receipts,
      opinion,
      refereeDirectory: this.#buildRefereeDirectory(),
    };
  }

  #buildRefereeDirectory() {
    /** @type {Record<string, { label: string, role: string }>} */
    const map = {
      [this.trust.platformHandle]: {
        label: 'Community Anchor (Verified Judge Consensus)',
        role: 'platform-anchor',
      },
    };
    for (const u of this.db.listUsers()) {
      map[u.membership_handle] = {
        label: `${u.display_name} (@${u.handle})`,
        role: u.role,
      };
    }
    return map;
  }

  #sanitizeUser(u) {
    return {
      id: u.id,
      handle: u.handle,
      display_name: u.display_name,
      role: u.role,
      bio: u.bio,
      membership_handle: u.membership_handle,
      created_at: u.created_at,
    };
  }
}
