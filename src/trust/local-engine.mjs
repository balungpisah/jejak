/**
 * Faithful local preview implementation of RataHQ's `ratahq-evidence-flow-trust/1`
 * under `ratahq-trust-defaults/1`.
 *
 * Used ONLY when `JEJAK_TRUST_BACKEND=local` (zero-setup preview & unit tests).
 * Implements the same anti-gaming invariants as `balungpisah/ratahq`:
 *   - Sybil / unvouched accounts carry referee weight `g = 0`
 *   - Praise rings bounded by inbound honest mass (0 when none enters)
 *   - Duplicate reports of the same `upstream_fact` collapse via `max_j(g_j * w_jd)`
 *   - Per-actor pair cap `K = 5` and outgoing row budget `B` (1 independent / 0.25 provisional)
 *   - Judge reliability `q_u = (Wq * q0 + c_u) / (Wq + c_u + x_u)`
 *   - Disputed records excluded and counted in `disputed_excluded`
 *   - Beta(alpha, beta) posterior with certified lower-tail quantile `tau = 0.1`
 *   - Conservative rounding (R, E, L down; N, U up) and strict typed abstentions
 */

import { createHash } from 'node:crypto';
import { platformHandle, sha256Digest } from '../vendor/ratahq-sdk/index.mjs';

export const METHOD_ID = 'ratahq-evidence-flow-trust/1';
export const PARAMETER_SET_ID = 'ratahq-trust-defaults/1';
export const PARAMETER_DIGEST = 'sha256:d72131c852ac5d05b8e4e0516a3569709bd473fd1c177007b8e72c4766ee95f8';

export const DEFAULTS = Object.freeze({
  rho: 0.25,
  delta: 1.0,
  depth: 3,
  W: 2.0,
  beta0: 0.5,
  q0: 0.25,
  Wq: 2.0,
  pairCapK: 5.0,
  clipCapC: 1.0,
  budgetIndependent: 1.0,
  budgetProvisional: 0.25,
  quorum: 1,
  mMin: 0.25,
  bandWeak: 0.5,
  bandModerate: 3.0,
  bandStrong: 10.0,
  tau: 0.1,
  decayRetentionPer30Days: 17 / 18,
  decayBucketSeconds: 86400,
  classWeights: Object.freeze({
    'outcome-verified': 1.0,
    'activity-attested': 0.75,
    vouch: 0.5,
    hearsay: 0.125,
    interaction: 0.05,
  }),
});

// ---------------------------------------------------------------------------
// Beta(a, b) lower-tail quantile via Lanczos log-gamma + Lentz continued fraction
// ---------------------------------------------------------------------------

function logGamma(z) {
  const g = 7;
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm = z - 1;
  let x = p[0];
  for (let i = 1; i < p.length; i += 1) {
    x += p[i] / (zm + i);
  }
  const t = zm + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

function betaContinuedFraction(a, b, x) {
  const maxIter = 200;
  const eps = 3e-12;
  const fpMin = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpMin) d = fpMin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

export function regularizedIncompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betaContinuedFraction(a, b, x)) / a;
  }
  return 1 - (bt * betaContinuedFraction(b, a, 1 - x)) / b;
}

export function betaQuantile(tau, a, b) {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 64; i += 1) {
    const mid = (lo + hi) / 2;
    const cdf = regularizedIncompleteBeta(mid, a, b);
    if (cdf < tau) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function roundDown4(value) {
  const clamped = Math.max(0, value);
  return (Math.floor(clamped * 10000 + 1e-12) / 10000).toFixed(4);
}

function roundUp4(value) {
  const clamped = Math.max(0, value);
  return (Math.ceil(clamped * 10000 - 1e-12) / 10000).toFixed(4);
}

function bandForEvidence(m) {
  if (m >= DEFAULTS.bandStrong) return 'strong';
  if (m >= DEFAULTS.bandModerate) return 'moderate';
  if (m >= DEFAULTS.bandWeak) return 'weak';
  return 'none';
}

function decayWeight(className, occurredAt, evalAt) {
  const base = DEFAULTS.classWeights[className] ?? 0;
  const ageSec = Math.max(0, evalAt - occurredAt);
  const periods = ageSec / (30 * 86400);
  return base * (DEFAULTS.decayRetentionPer30Days ** periods);
}

function deterministicHandle(tenantId, applicationId, accountRef) {
  return createHash('sha256')
    .update(`jejak-local-member/1:${tenantId}:${applicationId}:${accountRef}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Local RataHQ-compatible backend storing signed-like evidence records inside Jejak's SQLite DB.
 */
export class LocalTrustBackend {
  /**
   * @param {{ db: import('../db.mjs').JejakDb, tenantId: string, applicationId: string, clock?: () => number }} options
   */
  constructor(options) {
    this.kind = 'local';
    this.db = options.db;
    this.tenantId = options.tenantId;
    this.applicationId = options.applicationId;
    this.clock = options.clock ?? (() => Math.floor(Date.now() / 1000));
    this.platformHandle = platformHandle(this.tenantId, this.applicationId);
  }

  async init() {
    return { platformHandle: this.platformHandle };
  }

  async enrolMember(accountRef) {
    const handle = deterministicHandle(this.tenantId, this.applicationId, accountRef);
    return {
      membershipHandle: handle,
      state: 'unclaimed',
      created: true,
    };
  }

  async ensureSubjectGrant({ currentGrantId, currentRevision }) {
    if (currentGrantId) {
      return { grantId: currentGrantId, consentRevision: currentRevision };
    }
    const grantId = `local-grant-${createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 24)}`;
    return { grantId, consentRevision: (currentRevision ?? 0) + 1 };
  }

  async seedJudge({ judgeHandle, contextId, communitySlug }) {
    const now = this.clock();
    const recordId = `${this.applicationId}:seed-${communitySlug}-${judgeHandle.slice(0, 12)}`;
    const upstreamFact = `${this.applicationId}:judge-seed-${communitySlug}-${judgeHandle.slice(0, 12)}`;
    return this.#insertLocalRecord({
      recordId,
      kind: 'assessment',
      actorHandle: this.platformHandle,
      subjectHandle: judgeHandle,
      contextId,
      meaning: 'observation',
      direction: 'favorable',
      upstreamFact,
      occurredAt: now,
    });
  }

  async submitAssessment({
    recordId,
    actorHandle,
    subjectHandle,
    contextId,
    direction,
    meaning,
    upstreamFact,
  }) {
    const now = this.clock();
    return this.#insertLocalRecord({
      recordId,
      kind: 'assessment',
      actorHandle,
      subjectHandle,
      contextId,
      meaning,
      direction,
      upstreamFact,
      occurredAt: now,
    });
  }

  async recordVerification({
    assessmentId,
    subjectHandle,
    contextId,
    upstreamFact,
    bearing,
    justification,
    publishPlatformAttestation = true,
    attestedDirection = null,
  }) {
    const now = this.clock();
    const suffix = createHash('sha256')
      .update(`${assessmentId}:${bearing}:${now}:${Math.random()}`)
      .digest('hex')
      .slice(0, 12);
    const outcomeId = `${this.applicationId}:out-${suffix}`;
    const resolutionId = `${this.applicationId}:res-${suffix}`;

    this.#insertLocalRecord({
      recordId: outcomeId,
      kind: 'outcome',
      actorHandle: this.platformHandle,
      subjectHandle,
      contextId,
      meaning: bearing === 'corroborates' ? 'receipt-corroborated' : 'receipt-contradicted',
      direction: null,
      upstreamFact,
      assessedRecord: assessmentId,
      occurredAt: now,
    });

    this.#insertLocalRecord({
      recordId: resolutionId,
      kind: 'resolution',
      actorHandle: this.platformHandle,
      subjectHandle,
      contextId,
      meaning: bearing,
      direction: null,
      upstreamFact,
      assessedRecord: assessmentId,
      outcomeId,
      justification,
      occurredAt: now,
    });

    let attestationId = null;
    let attestationDigest = null;
    if (bearing === 'corroborates' && publishPlatformAttestation && attestedDirection) {
      attestationId = `${this.applicationId}:att-${suffix}`;
      const att = this.#insertLocalRecord({
        recordId: attestationId,
        kind: 'assessment',
        actorHandle: this.platformHandle,
        subjectHandle,
        contextId,
        meaning: 'observation',
        direction: attestedDirection,
        upstreamFact,
        occurredAt: now,
      });
      attestationDigest = att.contentDigest;
    }

    return { outcomeId, resolutionId, attestationId, attestationDigest };
  }

  async disputeRecord({ targetId, actorHandle, justification }) {
    const now = this.clock();
    const transitionId = `${this.applicationId}:tr-${createHash('sha256').update(`${targetId}:${now}:${Math.random()}`).digest('hex').slice(0, 12)}`;
    this.db.markLocalLedgerStatus(targetId, 'disputed');
    return { transitionId, lifecycleStatus: 'disputed', actorHandle, justification };
  }

  async getTrustOpinion({
    subjectHandle,
    contextId,
    view = 'community',
    viewerHandle = null,
    explain = true,
  }) {
    const now = this.clock();
    const bucket = Math.floor(now / DEFAULTS.decayBucketSeconds);
    const evaluatedAt = (bucket + 1) * DEFAULTS.decayBucketSeconds - 1;
    const rows = this.db.listLocalLedgerRecords(contextId);
    const head = this.db.getLocalLedgerHead();

    const lineageBase = {
      method_id: METHOD_ID,
      parameter_source: 'default',
      parameter_set_id: PARAMETER_SET_ID,
      parameter_digest: PARAMETER_DIGEST,
      evidence_journal_head: head,
      evaluated_at_unix_seconds: evaluatedAt,
    };

    // Separate active assessments, resolutions, and disputed records
    const outcomesById = new Map();
    const resolutionsByAssessment = new Map();
    let disputedExcluded = 0;

    for (const row of rows) {
      if (row.kind === 'outcome' && row.status === 'active') {
        outcomesById.set(row.record_id, row);
      }
    }
    for (const row of rows) {
      if (row.kind === 'resolution' && row.status === 'active' && row.actor_handle === this.platformHandle) {
        const outcome = outcomesById.get(row.outcome_id);
        if (outcome && outcome.subject_handle === row.subject_handle) {
          const list = resolutionsByAssessment.get(row.assessed_record) ?? [];
          list.push(row);
          resolutionsByAssessment.set(row.assessed_record, list);
        }
      }
    }

    /** @type {Array<{ source: string, target: string, polarity: 'favorable'|'adverse', dependency: string, evidenceClass: string, weight: number }>} */
    const atoms = [];
    /** @type {Map<string, { corroborated: number, contradicted: number }>} */
    const judgements = new Map();

    for (const row of rows) {
      if (row.kind !== 'assessment') continue;
      if (row.occurred_at > evaluatedAt) continue;
      if (row.actor_handle === row.subject_handle) continue;
      if (row.subject_handle === this.platformHandle) continue;

      if (row.status === 'disputed') {
        if (row.subject_handle === subjectHandle) {
          disputedExcluded += 1;
        }
        continue;
      }
      if (row.status !== 'active') continue;

      let evidenceClass;
      if (row.meaning === 'observation') {
        if (row.actor_handle === this.platformHandle) {
          evidenceClass = 'outcome-verified';
        } else {
          const resList = resolutionsByAssessment.get(row.record_id) ?? [];
          const bearings = new Set(resList.map((r) => r.meaning).filter((b) => b === 'corroborates' || b === 'contradicts'));
          if (bearings.size === 1 && bearings.has('corroborates')) {
            evidenceClass = 'outcome-verified';
            const j = judgements.get(row.actor_handle) ?? { corroborated: 0, contradicted: 0 };
            j.corroborated += 1;
            judgements.set(row.actor_handle, j);
          } else if (bearings.size === 1 && bearings.has('contradicts')) {
            const j = judgements.get(row.actor_handle) ?? { corroborated: 0, contradicted: 0 };
            j.contradicted += 1;
            judgements.set(row.actor_handle, j);
            continue; // contradicted atom removed
          } else {
            evidenceClass = 'activity-attested';
          }
        }
      } else {
        evidenceClass = 'vouch';
      }

      const w = decayWeight(evidenceClass, row.occurred_at, evaluatedAt);
      if (w <= 0) continue;

      atoms.push({
        source: row.actor_handle,
        target: row.subject_handle,
        polarity: row.direction,
        dependency: row.upstream_fact,
        evidenceClass,
        weight: w,
      });
    }

    // Collapse copies of (source, target, polarity, dependency) to max weight
    const collapsedMap = new Map();
    for (const atom of atoms) {
      const key = `${atom.source}|${atom.target}|${atom.polarity}|${atom.dependency}`;
      const existing = collapsedMap.get(key);
      if (!existing || atom.weight > existing.weight) {
        collapsedMap.set(key, atom);
      }
    }
    const collapsed = [...collapsedMap.values()];

    // Apply per-(source, target) pair cap K across each polarity cleanly
    /** @type {Map<string, Array<typeof atoms[0]>>} */
    const byPair = new Map();
    for (const atom of collapsed) {
      const pairKey = `${atom.source}|${atom.target}`;
      const arr = byPair.get(pairKey) ?? [];
      arr.push(atom);
      byPair.set(pairKey, arr);
    }

    const cappedAtoms = [];
    for (const list of byPair.values()) {
      const totalPairWeight = list.reduce((sum, a) => sum + a.weight, 0);
      const scale = totalPairWeight > DEFAULTS.pairCapK ? DEFAULTS.pairCapK / totalPairWeight : 1.0;
      for (const atom of list) {
        cappedAtoms.push({ ...atom, weight: atom.weight * scale });
      }
    }

    // Build referral matrix P (first-hand classes only: outcome-verified, activity-attested, vouch)
    const pairStats = new Map();
    const allNodes = new Set([this.platformHandle]);
    if (viewerHandle) allNodes.add(viewerHandle);

    for (const atom of cappedAtoms) {
      allNodes.add(atom.source);
      allNodes.add(atom.target);
      if (atom.evidenceClass === 'hearsay' || atom.evidenceClass === 'interaction') continue;
      const pk = `${atom.source}|${atom.target}`;
      const st = pairStats.get(pk) ?? { source: atom.source, target: atom.target, r1: 0, n1: 0 };
      if (atom.polarity === 'favorable') st.r1 += atom.weight;
      else st.n1 += atom.weight;
      pairStats.set(pk, st);
    }

    const judgeReliability = (member) => {
      if (member === this.platformHandle) return 1.0;
      const j = judgements.get(member) ?? { corroborated: 0, contradicted: 0 };
      return (DEFAULTS.Wq * DEFAULTS.q0 + j.corroborated) / (DEFAULTS.Wq + j.corroborated + j.contradicted);
    };

    // Outgoing row scaling bHat_su and omega_su
    /** @type {Map<string, Array<{ target: string, p: number }>>} */
    const outgoing = new Map();
    /** @type {Map<string, number>} */
    const rowHatSum = new Map();
    const rawEdges = [];

    for (const st of pairStats.values()) {
      if (st.r1 <= 0) continue;
      const bHat = st.r1 / (st.r1 + DEFAULTS.W);
      const bSu = st.r1 / (st.r1 + st.n1 + DEFAULTS.W);
      const omega = bSu * judgeReliability(st.target);
      rowHatSum.set(st.source, (rowHatSum.get(st.source) ?? 0) + bHat);
      rawEdges.push({ source: st.source, target: st.target, omega });
    }

    for (const edge of rawEdges) {
      const budget = edge.source === this.platformHandle
        ? DEFAULTS.budgetIndependent
        : DEFAULTS.budgetProvisional;
      const hSum = rowHatSum.get(edge.source) ?? 0;
      const scale = hSum > 0 ? Math.min(1.0, budget / hSum) : 1.0;
      const p = edge.omega * scale;
      if (p <= 0) continue;
      const list = outgoing.get(edge.source) ?? [];
      list.push({ target: edge.target, p });
      outgoing.set(edge.source, list);
    }

    // Check `no-platform-attestation` for community view
    if (view === 'community' && (outgoing.get(this.platformHandle)?.length ?? 0) === 0) {
      return {
        result: {
          subject: subjectHandle,
          area: contextId,
          view: 'community',
          abstentions: ['no-platform-attestation'],
          lineage: lineageBase,
        },
      };
    }

    const seed = view === 'personal' ? viewerHandle : this.platformHandle;
    const baseAnswer = {
      subject: subjectHandle,
      area: contextId,
      view,
      ...(view === 'personal' ? { viewer: viewerHandle } : {}),
    };

    // Run chain iteration x^0 = clip(rho * a), x^k = clip(rho*a + (1-rho)*delta*P^T x^{k-1})
    let x = new Map([[seed, Math.min(DEFAULTS.clipCapC, DEFAULTS.rho)]]);
    /** @type {Map<string, { members: string[], mass: number }>} */
    const strongestPath = new Map([[seed, { members: [seed], mass: DEFAULTS.rho }]]);

    for (let k = 1; k <= DEFAULTS.depth; k += 1) {
      const y = new Map([[seed, DEFAULTS.rho]]);
      for (const [src, mass] of x.entries()) {
        const edges = outgoing.get(src);
        if (!edges) continue;
        for (const { target, p } of edges) {
          const deltaMass = (1 - DEFAULTS.rho) * DEFAULTS.delta * p * mass;
          y.set(target, (y.get(target) ?? 0) + deltaMass);
          const srcPath = strongestPath.get(src);
          if (srcPath && !srcPath.members.includes(target)) {
            const existing = strongestPath.get(target);
            if (!existing || deltaMass > existing.mass) {
              strongestPath.set(target, {
                members: [...srcPath.members, target],
                mass: deltaMass,
              });
            }
          }
        }
      }
      const nextX = new Map();
      for (const [node, val] of y.entries()) {
        nextX.set(node, Math.min(DEFAULTS.clipCapC, val));
      }
      x = nextX;
    }

    const refereeWeight = (member) => {
      if (member === seed) return 1.0;
      const pi = x.get(member) ?? 0;
      return Math.min(1.0, pi / DEFAULTS.rho);
    };

    // Filter atoms about target subject
    const subjectAtoms = cappedAtoms.filter((a) => a.target === subjectHandle);
    if (subjectAtoms.length === 0) {
      return {
        result: {
          ...baseAnswer,
          contributing_referees: 0,
          distinct_dependencies: 0,
          abstentions: ['no-evidence'],
          disputed_excluded: disputedExcluded,
          lineage: lineageBase,
          ...(explain ? { explanation: { withheld_because: ['no-evidence'], referees: [], omitted: 0 } } : {}),
        },
      };
    }

    // Last step: each (dependency, polarity) counted ONCE at max_j(g_j * w_jd)
    /** @type {Map<string, { dependency: string, polarity: 'favorable'|'adverse', reporter: string, g: number, rawWeight: number, weighted: number, evidenceClass: string }>} */
    const bestByFact = new Map();
    for (const atom of subjectAtoms) {
      const g = refereeWeight(atom.source);
      if (g <= 0) continue;
      const weighted = g * atom.weight;
      const key = `${atom.polarity}|${atom.dependency}`;
      const prev = bestByFact.get(key);
      if (!prev || weighted > prev.weighted) {
        bestByFact.set(key, {
          dependency: atom.dependency,
          polarity: atom.polarity,
          reporter: atom.source,
          g,
          rawWeight: atom.weight,
          weighted,
          evidenceClass: atom.evidenceClass,
        });
      }
    }

    if (bestByFact.size === 0) {
      return {
        result: {
          ...baseAnswer,
          contributing_referees: 0,
          distinct_dependencies: 0,
          abstentions: ['no-reachable-referee'],
          disputed_excluded: disputedExcluded,
          lineage: lineageBase,
          ...(explain ? { explanation: { withheld_because: ['no-reachable-referee'], referees: [], omitted: 0 } } : {}),
        },
      };
    }

    let R = 0;
    let N = 0;
    const distinctDeps = new Set();
    /** @type {Map<string, { member: string, g: number, totalWeight: number, byClassPolarity: Map<string, number> }>} */
    const refereeBreakdown = new Map();

    for (const winner of bestByFact.values()) {
      distinctDeps.add(winner.dependency);
      if (winner.polarity === 'favorable') R += winner.weighted;
      else N += winner.weighted;

      const entry = refereeBreakdown.get(winner.reporter) ?? {
        member: winner.reporter,
        g: winner.g,
        totalWeight: 0,
        byClassPolarity: new Map(),
      };
      entry.totalWeight += winner.weighted;
      const cpKey = `${winner.evidenceClass}|${winner.polarity}`;
      entry.byClassPolarity.set(cpKey, (entry.byClassPolarity.get(cpKey) ?? 0) + winner.rawWeight);
      refereeBreakdown.set(winner.reporter, entry);
    }

    const M = R + N;
    if (M < DEFAULTS.mMin) {
      return {
        result: {
          ...baseAnswer,
          contributing_referees: refereeBreakdown.size,
          distinct_dependencies: distinctDeps.size,
          abstentions: ['insufficient-evidence'],
          disputed_excluded: disputedExcluded,
          lineage: lineageBase,
          ...(explain ? { explanation: { withheld_because: ['insufficient-evidence'], referees: [], omitted: 0 } } : {}),
        },
      };
    }

    const alpha = DEFAULTS.W * DEFAULTS.beta0 + R;
    const beta = DEFAULTS.W * (1 - DEFAULTS.beta0) + N;
    const expected = alpha / (alpha + beta);
    const lowerBound = betaQuantile(DEFAULTS.tau, alpha, beta);
    const uncertainty = DEFAULTS.W / (DEFAULTS.W + M);

    const refereesArr = [...refereeBreakdown.values()]
      .sort((a, b) => b.totalWeight - a.totalWeight)
      .slice(0, 16)
      .map((entry) => {
        const evidenceList = [...entry.byClassPolarity.entries()].map(([cpKey, amount]) => {
          const [cls, pol] = cpKey.split('|');
          return {
            class: cls,
            polarity: pol === 'favorable' ? 'favourable' : 'unfavourable',
            amount: roundDown4(amount),
          };
        });
        const path = strongestPath.get(entry.member);
        return {
          member: entry.member,
          referee_weight: roundDown4(entry.g),
          weight: roundDown4(entry.totalWeight),
          evidence: evidenceList,
          ...(path ? { path: { members: path.members, mass: roundDown4(path.mass) } } : {}),
        };
      });

    return {
      result: {
        ...baseAnswer,
        favourable: roundDown4(R),
        unfavourable: roundUp4(N),
        evidence: roundDown4(M),
        expected: roundDown4(expected),
        lower_bound: roundDown4(lowerBound),
        uncertainty: roundUp4(uncertainty),
        band: bandForEvidence(M),
        contributing_referees: refereeBreakdown.size,
        distinct_dependencies: distinctDeps.size,
        abstentions: [],
        disputed_excluded: disputedExcluded,
        lineage: lineageBase,
        ...(explain ? {
          explanation: {
            referees: refereesArr,
            omitted: Math.max(0, refereeBreakdown.size - refereesArr.length),
          },
        } : {}),
      },
    };
  }

  #insertLocalRecord(record) {
    const contentDigest = sha256Digest(JSON.stringify(record));
    const inserted = this.db.insertLocalLedgerRecord({
      record_id: record.recordId,
      kind: record.kind,
      actor_handle: record.actorHandle,
      subject_handle: record.subjectHandle,
      context_id: record.contextId,
      meaning: record.meaning,
      direction: record.direction ?? null,
      upstream_fact: record.upstreamFact,
      assessed_record: record.assessedRecord ?? null,
      outcome_id: record.outcomeId ?? null,
      justification: record.justification ?? null,
      content_digest: contentDigest,
      status: 'active',
      occurred_at: record.occurredAt,
    });
    return {
      recordId: record.recordId,
      contentDigest: inserted.content_digest,
      outcome: inserted.duplicate ? 'duplicate-delivery' : 'accepted',
    };
  }
}
