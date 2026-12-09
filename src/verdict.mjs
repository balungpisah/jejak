/**
 * Calm 4-state verdict translator & `@jejak` reply formatter.
 *
 * Strictly obeys RataHQ's presentation invariants:
 *   1. An abstention is NEVER a low value or 0 — absent numbers stay absent.
 *   2. Every verdict declares its community lens, scope/context, and view
 *      (`community` vs `personal`), never a universal person-worth score.
 *   3. Compression always opens back up to receipts, lineage, and dispute path.
 */

const WITHHOLDING_ABSTENTIONS = new Set([
  'no-evidence',
  'insufficient-evidence',
  'no-reachable-referee',
  'target-unknown',
  'resource-budget-exceeded',
  'release-unavailable',
  'viewer-control-unknown',
  'no-platform-attestation',
]);

const PLATFORM_LABELS = Object.freeze({
  x: 'X',
  youtube: 'YouTube',
  instagram: 'Instagram',
});

/**
 * Format an optional ISO/Unix account creation date into a clear human age note.
 * @param {number | null | undefined} createdAtUnix
 * @param {number} [nowUnix]
 * @returns {{ label: string, isNewAccount: boolean, ageDays: number } | null}
 */
export function describeAccountAge(createdAtUnix, nowUnix = Math.floor(Date.now() / 1000)) {
  if (!Number.isFinite(createdAtUnix) || createdAtUnix <= 0) return null;
  const ageSeconds = Math.max(0, nowUnix - createdAtUnix);
  const ageDays = Math.floor(ageSeconds / 86400);
  if (ageDays < 1) {
    return { label: 'Account created today', isNewAccount: true, ageDays: 0 };
  }
  if (ageDays < 60) {
    return { label: `Account created ${ageDays} day${ageDays === 1 ? '' : 's'} ago`, isNewAccount: true, ageDays };
  }
  if (ageDays < 365) {
    const months = Math.floor(ageDays / 30);
    return { label: `Account ~${months} month${months === 1 ? '' : 's'} old`, isNewAccount: false, ageDays };
  }
  const years = Math.floor(ageDays / 365);
  return { label: `Account ~${years} year${years === 1 ? '' : 's'} old`, isNewAccount: false, ageDays };
}

/**
 * Translate a raw RataHQ `trust-opinion` result object into Jejak's calm 4-state verdict.
 *
 * @param {Record<string, any>} opinionResult The `.result` object of `POST /api/v1/passport/trust-opinion`
 * @param {{
 *   communityName: string,
 *   scopeLabel: string,
 *   accountAge?: { label: string, isNewAccount: boolean, ageDays: number } | null,
 *   pendingCount?: number,
 *   corroboratedFavourableCount?: number,
 *   corroboratedAdverseCount?: number,
 * }} meta
 */
export function translateOpinionToVerdict(opinionResult, meta) {
  const abstentions = Array.isArray(opinionResult?.abstentions) ? opinionResult.abstentions : [];
  const withheld = abstentions.some((code) => WITHHOLDING_ABSTENTIONS.has(code));
  const disputedExcluded = Number(opinionResult?.disputed_excluded ?? 0);
  const referees = Number(opinionResult?.contributing_referees ?? 0);
  const distinctFacts = Number(opinionResult?.distinct_dependencies ?? 0);
  const view = opinionResult?.view === 'personal' ? 'personal' : 'community';
  const pendingCount = Number(meta.pendingCount ?? 0);

  if (withheld) {
    let headline = 'No trusted trail yet';
    let explanation = 'Nobody relied on by this lens has attested to this account yet. Treat viral claims with extra care until primary sources are checked.';

    if (abstentions.includes('no-reachable-referee')) {
      headline = 'Unreviewed submissions only';
      explanation = pendingCount > 0
        ? `${pendingCount} submission${pendingCount === 1 ? '' : 's'} exist, but none come from reviewers trusted by this ${view} lens yet — so they carry zero weight.`
        : `Submissions exist, but none come from reviewers trusted by this ${view} lens yet.`;
    } else if (abstentions.includes('insufficient-evidence')) {
      headline = 'Too early to call';
      explanation = 'Some trusted signal exists, but not enough verified evidence yet to publish a verdict.';
    } else if (abstentions.includes('no-platform-attestation')) {
      headline = 'Community lens not seeded yet';
      explanation = 'This community’s judges have not attested to their initial reviewers in this context yet.';
    } else if (abstentions.includes('release-unavailable')) {
      headline = 'Lens governance unavailable';
      explanation = 'The configured governance release for this lens is currently unavailable.';
    } else if (abstentions.includes('viewer-control-unknown')) {
      headline = 'Personal circle unavailable';
      explanation = 'Your account control status is pending, so a personal circle opinion cannot be computed yet.';
    }

    return {
      state: 'unverified',
      label: 'Unverified',
      emoji: '⚪',
      headline,
      explanation,
      withheld: true,
      abstentions,
      band: null,
      disputedExcluded,
      referees: abstentions.includes('resource-budget-exceeded') ? null : referees,
      distinctFacts: abstentions.includes('resource-budget-exceeded') ? null : distinctFacts,
      accountAge: meta.accountAge ?? null,
      lensLabel: view === 'personal'
        ? `Your personal circle · ${meta.scopeLabel}`
        : `${meta.communityName} · ${meta.scopeLabel}`,
    };
  }

  const favourable = Number(opinionResult.favourable);
  const unfavourable = Number(opinionResult.unfavourable);
  const expected = Number(opinionResult.expected);
  const lowerBound = opinionResult.lower_bound !== undefined ? Number(opinionResult.lower_bound) : null;
  const band = opinionResult.band ?? 'weak';

  let state = 'mixed';
  let label = 'Mixed';
  let emoji = '🟡';
  let headline = 'Mixed or contested trail';
  let explanation = `Trusted reviewers recorded both supportive and adverse receipts across ${distinctFacts} checked item${distinctFacts === 1 ? '' : 's'}. Inspect the receipts before sharing.`;

  if (unfavourable > 0 && (expected <= 0.40 || (unfavourable > favourable * 1.5 && unfavourable >= 0.75))) {
    state = 'flagged';
    label = 'Flagged';
    emoji = '🔴';
    headline = 'Flagged by trusted reviewers';
    explanation = `Verified adverse receipts outweigh supportive evidence across ${distinctFacts} checked item${distinctFacts === 1 ? '' : 's'} from ${referees} trusted reviewer${referees === 1 ? '' : 's'}. Check the original uncut sources below.`;
  } else if (favourable > 0 && expected >= 0.62 && unfavourable < favourable * 0.35 && disputedExcluded === 0) {
    state = 'backed';
    label = 'Backed';
    emoji = '🟢';
    headline = `Backed (${band} evidence)`;
    explanation = `${referees} trusted reviewer${referees === 1 ? '' : 's'} backed this account across ${distinctFacts} checked item${distinctFacts === 1 ? '' : 's'} in ${meta.scopeLabel.toLowerCase()}.`;
  } else if (disputedExcluded > 0) {
    headline = 'Contested record';
    explanation = `${disputedExcluded} receipt${disputedExcluded === 1 ? '' : 's'} on this account ${disputedExcluded === 1 ? 'is' : 'are'} currently disputed and excluded from the calculation until resolved.`;
  }

  return {
    state,
    label,
    emoji,
    headline,
    explanation,
    withheld: false,
    abstentions,
    band,
    expected: opinionResult.expected,
    lowerBound: lowerBound !== null ? opinionResult.lower_bound : null,
    uncertainty: opinionResult.uncertainty,
    disputedExcluded,
    referees,
    distinctFacts,
    accountAge: meta.accountAge ?? null,
    lensLabel: view === 'personal'
      ? `Your personal circle · ${meta.scopeLabel}`
      : `${meta.communityName} · ${meta.scopeLabel}`,
  };
}

/**
 * Format a compact, shareable `@jejak` bot reply (safe for X <= 280 chars or WhatsApp/IG DM).
 *
 * @param {{
 *   verdict: ReturnType<typeof translateOpinionToVerdict>,
 *   platform: 'x' | 'youtube' | 'instagram',
 *   displayHandle: string,
 *   communityName: string,
 *   scopeLabel: string,
 *   proofUrl: string,
 * }} args
 */
export function formatBotReply(args) {
  const { verdict, platform, displayHandle, communityName, scopeLabel, proofUrl } = args;
  const platName = PLATFORM_LABELS[platform] ?? platform;
  const agePart = verdict.accountAge ? ` · ${verdict.accountAge.label}` : '';
  const disputePart = verdict.disputedExcluded > 0 ? ` (${verdict.disputedExcluded} disputed)` : '';

  let body;
  if (verdict.state === 'unverified') {
    body = `${verdict.emoji} ${verdict.label} (${communityName} · ${scopeLabel}) for ${displayHandle} on ${platName}${agePart}. ${verdict.headline}.`;
  } else {
    const bandPart = verdict.band ? `${verdict.band} evidence` : 'evidence';
    body = `${verdict.emoji} ${verdict.label} (${communityName} · ${scopeLabel}) for ${displayHandle} on ${platName}${agePart} — ${bandPart}, ${verdict.distinctFacts} checked item${verdict.distinctFacts === 1 ? '' : 's'}${disputePart}.`;
  }

  const tail = ` Receipts & dispute: ${proofUrl}`;
  const maxBody = 278 - tail.length;
  const compactBody = body.length > maxBody ? `${body.slice(0, Math.max(40, maxBody - 1))}…` : body;
  return `${compactBody}${tail}`;
}
