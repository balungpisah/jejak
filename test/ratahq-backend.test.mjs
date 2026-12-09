import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  Credential,
  canonicalEvidenceRecordContent,
  canonicalEvidenceTransitionContent,
  decodeHexFixed,
  platformHandle,
  sha256Digest,
  verifyClientAssertion,
  verifyEd25519,
} from '../src/vendor/ratahq-sdk/index.mjs';
import { RatahqTrustBackend } from '../src/trust/ratahq-backend.mjs';

test('RatahqTrustBackend speaks exact Production Consumer API v1 wire contract & canonical Ed25519 signing', async () => {
  const cred = Credential.generate('jejak-workload', 'key-1');
  const pubBytes = cred.publicCredential().verifying_key_bytes;
  const tenantId = 'balungpisah';
  const applicationId = 'jejak-media';
  const expectedPlatformHandle = platformHandle(tenantId, applicationId);
  const now = 1_798_761_000;

  /** @type {Array<{ method: string, path: string, headers: Record<string, string>, body: any }>} */
  const calls = [];

  const mockFetch = async (urlStr, init) => {
    const url = new URL(urlStr);
    const headers = Object.fromEntries(
      Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, path: url.pathname, headers, body });

    // Every API route MUST start with /api/v1 (never /v1)
    assert.ok(url.pathname.startsWith('/api/v1/'), `Non-/api/v1 path: ${url.pathname}`);

    if (url.pathname === '/api/v1/token') {
      const verified = verifyClientAssertion(body.client_assertion, pubBytes);
      assert.equal(verified.valid, true, 'EdDSA private_key_jwt must verify');
      assert.equal(verified.claims.aud, 'https://ratahq.example.org/api/v1/token');
      return new Response(JSON.stringify({
        token_type: 'Bearer',
        access_token: 'rt1_mock_bearer_token',
        expires_at: now + 300,
        scope: ['trust-submit'],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    assert.equal(headers.authorization, 'Bearer rt1_mock_bearer_token');

    if (url.pathname === '/api/v1/evidence/platform-handle') {
      return new Response(JSON.stringify({
        result: { platform_handle: expectedPlatformHandle, tenant_id: tenantId, application_id: applicationId },
      }), { status: 200 });
    }

    if (url.pathname === '/api/v1/memberships') {
      assert.ok(headers['idempotency-key'], 'POST /memberships requires Idempotency-Key header');
      assert.equal(body.idempotency_key, undefined, 'Idempotency-Key forbidden in body');
      const handle = createHash('sha256').update(body.account_ref).digest('hex').slice(0, 32);
      return new Response(JSON.stringify({
        result: { membership_handle: handle, state: 'unclaimed', created: true },
      }), { status: 200 });
    }

    if (url.pathname === '/api/v1/passport/grants') {
      assert.ok(headers['idempotency-key']);
      assert.ok(headers['owner-presentation-grant-id']);
      assert.equal(body.purpose, 'standing_evidence');
      return new Response(JSON.stringify({
        result: { grant_id: headers['owner-presentation-grant-id'], consent_revision: body.expected_consent_revision + 1 },
      }), { status: 200 });
    }

    if (url.pathname === '/api/v1/evidence/records') {
      const kind = body.record.kind;
      const wire = body.record.wire;
      const canonicalBytes = canonicalEvidenceRecordContent(kind, wire.content);
      assert.equal(wire.content_digest, sha256Digest(canonicalBytes));
      assert.equal(headers['idempotency-key'], wire.content.envelope.idempotency_key);
      const sigBytes = decodeHexFixed(body.signature_hex, 64);
      assert.equal(verifyEd25519(canonicalBytes, sigBytes, pubBytes), true);
      assert.equal(wire.signature_sha256, sha256Digest(sigBytes));
      assert.equal(body.provenance.channel, 'consumer-declaration');

      return new Response(JSON.stringify({
        result: {
          record_ref: { kind, id: Object.values(wire.content)[0] },
          content_digest: wire.content_digest,
          outcome: 'accepted',
          ingested_at_unix_seconds: now,
        },
      }), { status: 200 });
    }

    if (url.pathname === '/api/v1/evidence/transitions') {
      const wire = body.transition;
      const canonicalBytes = canonicalEvidenceTransitionContent(wire.content);
      assert.equal(wire.content_digest, sha256Digest(canonicalBytes));
      assert.equal(headers['idempotency-key'], wire.content.idempotency_key);
      const sigBytes = decodeHexFixed(body.signature_hex, 64);
      assert.equal(verifyEd25519(canonicalBytes, sigBytes, pubBytes), true);
      return new Response(JSON.stringify({
        result: {
          transition_id: wire.content.transition_id,
          lifecycle_status: 'disputed',
          outcome: 'accepted',
          ingested_at_unix_seconds: now,
        },
      }), { status: 200 });
    }

    if (url.pathname === '/api/v1/passport/trust-opinion') {
      assert.equal(headers['idempotency-key'], undefined, 'trust-opinion is a read and MUST NOT send Idempotency-Key');
      assert.equal(body.purpose, 'standing_evidence');
      return new Response(JSON.stringify({
        result: {
          subject: body.subject,
          area: body.context_id,
          view: body.view,
          favourable: '0.0000',
          unfavourable: '1.0000',
          evidence: '1.0000',
          expected: '0.3333',
          lower_bound: '0.0513',
          uncertainty: '0.6667',
          band: 'weak',
          contributing_referees: 1,
          distinct_dependencies: 1,
          abstentions: [],
          disputed_excluded: 0,
          lineage: {
            method_id: 'ratahq-evidence-flow-trust/1',
            parameter_source: 'default',
            parameter_set_id: 'ratahq-trust-defaults/1',
          },
        },
      }), { status: 200 });
    }

    throw new Error(`Unexpected path: ${url.pathname}`);
  };

  const backend = new RatahqTrustBackend({
    origin: 'https://ratahq.example.org',
    credential: cred,
    tenantId,
    applicationId,
    clock: () => now,
    fetch: mockFetch,
  });

  const initRes = await backend.init();
  assert.equal(initRes.platformHandle, expectedPlatformHandle);

  const member = await backend.enrolMember('user-abc1234567890abcdef');
  const subject = await backend.enrolMember('acct-x-fedcba9876543210');
  const grant = await backend.ensureSubjectGrant({
    subjectHandle: subject.membershipHandle,
    communitySlug: 'jejak-media',
    currentGrantId: null,
    currentRevision: 0,
  });

  await backend.seedJudge({
    judgeHandle: member.membershipHandle,
    contextId: 'jejak-media-integrity',
    communitySlug: 'jejak-media',
  });

  const asmt = await backend.submitAssessment({
    recordId: 'jejak-media:asmt-001',
    actorHandle: member.membershipHandle,
    subjectHandle: subject.membershipHandle,
    contextId: 'jejak-media-integrity',
    direction: 'adverse',
    meaning: 'observation',
    upstreamFact: 'jejak-media:x-post-12345',
    contentHash: sha256Digest('receipt-json'),
  });

  const ver = await backend.recordVerification({
    assessmentId: asmt.recordId,
    subjectHandle: subject.membershipHandle,
    contextId: 'jejak-media-integrity',
    upstreamFact: 'jejak-media:x-post-12345',
    bearing: 'corroborates',
    justification: 'Full uncut broadcast confirms clip was spliced',
    contentHash: sha256Digest('verify-json'),
    publishPlatformAttestation: true,
    attestedDirection: 'adverse',
  });
  assert.ok(ver.outcomeId.startsWith('jejak-media:out-'));
  assert.ok(ver.resolutionId.startsWith('jejak-media:res-'));
  assert.ok(ver.attestationId.startsWith('jejak-media:att-'));
  assert.ok(ver.attestationDigest.startsWith('sha256:'));

  const op = await backend.getTrustOpinion({
    subjectHandle: subject.membershipHandle,
    contextId: 'jejak-media-integrity',
    view: 'community',
    grantId: grant.grantId,
    communitySlug: 'jejak-media',
  });
  assert.equal(op.result.expected, '0.3333');

  const disp = await backend.disputeRecord({
    targetId: asmt.recordId,
    predecessorDigest: asmt.contentDigest,
    actorHandle: subject.membershipHandle,
    justification: 'Context was provided in reply thread',
  });
  assert.equal(disp.lifecycleStatus, 'disputed');

  assert.ok(calls.some((c) => c.path === '/api/v1/token'));
  assert.ok(calls.some((c) => c.path === '/api/v1/evidence/records'));
  assert.ok(calls.some((c) => c.path === '/api/v1/evidence/transitions'));
  assert.ok(calls.some((c) => c.path === '/api/v1/passport/trust-opinion'));
});
