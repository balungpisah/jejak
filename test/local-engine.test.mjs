import test from 'node:test';
import assert from 'node:assert/strict';
import { JejakDb } from '../src/db.mjs';
import { LocalTrustBackend, betaQuantile } from '../src/trust/local-engine.mjs';

function makeEnv() {
  const db = new JejakDb(':memory:');
  let now = 1_798_761_000;
  const trust = new LocalTrustBackend({
    db,
    tenantId: 'balungpisah',
    applicationId: 'jejak-media',
    clock: () => now,
  });
  return { db, trust, advance: (s) => { now += s; } };
}

test('betaQuantile matches exact analytic 10th percentiles for Beta(1,1) and Beta(3,1)', () => {
  assert.ok(Math.abs(betaQuantile(0.1, 1, 1) - 0.1) < 1e-6);
  assert.ok(Math.abs(betaQuantile(0.1, 3, 1) - (0.1 ** (1 / 3))) < 1e-6);
  assert.ok(Math.abs(betaQuantile(0.1, 1, 3) - (1 - (0.9 ** (1 / 3)))) < 1e-6);
});

test('unseeded community view abstains with no-platform-attestation and withholds numbers', async () => {
  const { db, trust } = makeEnv();
  const target = (await trust.enrolMember('acct-x-target01')).membershipHandle;
  const op = await trust.getTrustOpinion({
    subjectHandle: target,
    contextId: 'jejak-media-integrity',
    view: 'community',
  });
  assert.deepEqual(op.result.abstentions, ['no-platform-attestation']);
  assert.equal(op.result.expected, undefined);
  assert.equal(op.result.favourable, undefined);
  db.close();
});

test('Attack Bound 1 & 3: 50 unvouched Sybils and a mutual praise ring carry zero weight', async () => {
  const { db, trust } = makeEnv();
  const judge = (await trust.enrolMember('user-judge01')).membershipHandle;
  const target = (await trust.enrolMember('acct-x-target02')).membershipHandle;
  await trust.seedJudge({ judgeHandle: judge, contextId: 'jejak-media-integrity', communitySlug: 'jejak-media' });

  const sybils = [];
  for (let i = 0; i < 50; i += 1) {
    sybils.push((await trust.enrolMember(`user-sybil-${i}`)).membershipHandle);
  }
  // Mutual praise ring among sybils
  for (let i = 0; i < sybils.length; i += 1) {
    const next = sybils[(i + 1) % sybils.length];
    await trust.submitAssessment({
      recordId: `jejak-media:ring-${i}`,
      actorHandle: sybils[i],
      subjectHandle: next,
      contextId: 'jejak-media-integrity',
      direction: 'favorable',
      meaning: 'inferred-capability',
      upstreamFact: `jejak-media:ring-fact-${i}`,
    });
    // Every sybil attacks target
    await trust.submitAssessment({
      recordId: `jejak-media:attack-${i}`,
      actorHandle: sybils[i],
      subjectHandle: target,
      contextId: 'jejak-media-integrity',
      direction: 'adverse',
      meaning: 'observation',
      upstreamFact: `jejak-media:attack-fact-${i}`,
    });
  }

  const op = await trust.getTrustOpinion({
    subjectHandle: target,
    contextId: 'jejak-media-integrity',
    view: 'community',
  });
  assert.deepEqual(op.result.abstentions, ['no-reachable-referee']);
  assert.equal(op.result.contributing_referees, 0);
  assert.equal(op.result.expected, undefined);
  db.close();
});

test('Attack Bound 4: duplicate reports of the same upstream_fact collapse to max reporter weight', async () => {
  const { db, trust } = makeEnv();
  const judge = (await trust.enrolMember('user-judge02')).membershipHandle;
  const member = (await trust.enrolMember('user-member01')).membershipHandle;
  const target = (await trust.enrolMember('acct-x-target03')).membershipHandle;
  await trust.seedJudge({ judgeHandle: judge, contextId: 'jejak-media-integrity', communitySlug: 'jejak-media' });

  const sharedFact = 'jejak-media:x-post-99999';
  const asmt = await trust.submitAssessment({
    recordId: 'jejak-media:asmt-1',
    actorHandle: member,
    subjectHandle: target,
    contextId: 'jejak-media-integrity',
    direction: 'adverse',
    meaning: 'observation',
    upstreamFact: sharedFact,
  });
  // Verification also publishes platform attestation on the SAME upstream_fact
  await trust.recordVerification({
    assessmentId: asmt.recordId,
    subjectHandle: target,
    contextId: 'jejak-media-integrity',
    upstreamFact: sharedFact,
    bearing: 'corroborates',
    justification: 'Uncut source confirms clip was edited',
    publishPlatformAttestation: true,
    attestedDirection: 'adverse',
  });
  // Add another copy by judge on the same upstream_fact
  await trust.submitAssessment({
    recordId: 'jejak-media:asmt-2',
    actorHandle: judge,
    subjectHandle: target,
    contextId: 'jejak-media-integrity',
    direction: 'adverse',
    meaning: 'observation',
    upstreamFact: sharedFact,
  });

  const op = await trust.getTrustOpinion({
    subjectHandle: target,
    contextId: 'jejak-media-integrity',
    view: 'community',
  });
  assert.deepEqual(op.result.abstentions, []);
  assert.equal(op.result.distinct_dependencies, 1);
  // Counted ONCE at platform weight 1.0 (not 1.0 + judge + member)
  assert.ok(Number(op.result.unfavourable) <= 1.0001 && Number(op.result.unfavourable) >= 0.999);
  db.close();
});

test('disputed record is excluded from evidence and counted in disputed_excluded', async () => {
  const { db, trust } = makeEnv();
  const judge = (await trust.enrolMember('user-judge03')).membershipHandle;
  const target = (await trust.enrolMember('acct-x-target04')).membershipHandle;
  await trust.seedJudge({ judgeHandle: judge, contextId: 'jejak-media-integrity', communitySlug: 'jejak-media' });

  await trust.submitAssessment({
    recordId: 'jejak-media:asmt-disp-1',
    actorHandle: trust.platformHandle,
    subjectHandle: target,
    contextId: 'jejak-media-integrity',
    direction: 'adverse',
    meaning: 'observation',
    upstreamFact: 'jejak-media:x-post-disp-1',
  });

  await trust.disputeRecord({
    targetId: 'jejak-media:asmt-disp-1',
    actorHandle: target,
    justification: 'Full clip was in reply thread',
  });

  const op = await trust.getTrustOpinion({
    subjectHandle: target,
    contextId: 'jejak-media-integrity',
    view: 'community',
  });
  assert.deepEqual(op.result.abstentions, ['no-evidence']);
  assert.equal(op.result.disputed_excluded, 1);
  db.close();
});

test('personal view works from viewer own direct observation without platform seeding', async () => {
  const { db, trust } = makeEnv();
  const viewer = (await trust.enrolMember('user-viewer01')).membershipHandle;
  const target = (await trust.enrolMember('acct-x-target05')).membershipHandle;

  await trust.submitAssessment({
    recordId: 'jejak-media:personal-1',
    actorHandle: viewer,
    subjectHandle: target,
    contextId: 'jejak-media-integrity',
    direction: 'adverse',
    meaning: 'observation',
    upstreamFact: 'jejak-media:x-post-personal-1',
  });

  const op = await trust.getTrustOpinion({
    subjectHandle: target,
    contextId: 'jejak-media-integrity',
    view: 'personal',
    viewerHandle: viewer,
  });
  assert.deepEqual(op.result.abstentions, []);
  assert.equal(op.result.view, 'personal');
  assert.equal(op.result.viewer, viewer);
  assert.ok(Number(op.result.expected) < 0.45);
  db.close();
});
