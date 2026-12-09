import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeAccountAge,
  formatBotReply,
  translateOpinionToVerdict,
} from '../src/verdict.mjs';

test('abstentions ALWAYS map to Unverified and never manufacture numbers or low trust', () => {
  const opinion = {
    subject: '0123456789abcdef0123456789abcdef',
    area: 'jejak-media-integrity',
    view: 'community',
    contributing_referees: 0,
    distinct_dependencies: 0,
    abstentions: ['no-reachable-referee'],
    disputed_excluded: 0,
  };
  const v = translateOpinionToVerdict(opinion, {
    communityName: 'Jejak Media',
    scopeLabel: 'Video & Source Integrity',
    accountAge: describeAccountAge(1_700_000_000 - 9 * 86400, 1_700_000_000),
    pendingCount: 2,
  });
  assert.equal(v.state, 'unverified');
  assert.equal(v.withheld, true);
  assert.equal(v.expected, undefined);
  assert.equal(v.accountAge.isNewAccount, true);
  assert.match(v.explanation, /zero weight/i);
});

test('translates Backed, Flagged, and Mixed opinions accurately', () => {
  const backed = translateOpinionToVerdict({
    view: 'community',
    favourable: '3.0000',
    unfavourable: '0.0000',
    evidence: '3.0000',
    expected: '0.8000',
    lower_bound: '0.5623',
    uncertainty: '0.4000',
    band: 'moderate',
    contributing_referees: 2,
    distinct_dependencies: 3,
    abstentions: [],
    disputed_excluded: 0,
  }, { communityName: 'Jejak Media', scopeLabel: 'Video & Source Integrity' });
  assert.equal(backed.state, 'backed');

  const flagged = translateOpinionToVerdict({
    view: 'community',
    favourable: '0.0000',
    unfavourable: '2.0000',
    evidence: '2.0000',
    expected: '0.2500',
    lower_bound: '0.0680',
    uncertainty: '0.5000',
    band: 'weak',
    contributing_referees: 2,
    distinct_dependencies: 2,
    abstentions: [],
    disputed_excluded: 0,
  }, { communityName: 'Jejak Media', scopeLabel: 'Video & Source Integrity' });
  assert.equal(flagged.state, 'flagged');

  const mixed = translateOpinionToVerdict({
    view: 'community',
    favourable: '1.0000',
    unfavourable: '1.0000',
    evidence: '2.0000',
    expected: '0.5000',
    lower_bound: '0.2100',
    uncertainty: '0.5000',
    band: 'weak',
    contributing_referees: 2,
    distinct_dependencies: 2,
    abstentions: [],
    disputed_excluded: 1,
  }, { communityName: 'Jejak Media', scopeLabel: 'Video & Source Integrity' });
  assert.equal(mixed.state, 'mixed');
});

test('formatBotReply stays within 280 chars and includes lens + proof URL', () => {
  const verdict = translateOpinionToVerdict({
    view: 'community',
    abstentions: ['no-evidence'],
    disputed_excluded: 0,
  }, {
    communityName: 'Jejak Media',
    scopeLabel: 'Video & Source Integrity',
    accountAge: { label: 'Account created 9 days ago', isNewAccount: true, ageDays: 9 },
  });
  const reply = formatBotReply({
    verdict,
    platform: 'x',
    displayHandle: '@info_kilat99',
    communityName: 'Jejak Media',
    scopeLabel: 'Video & Source Integrity',
    proofUrl: 'https://jejak.example.org/?check=x:@info_kilat99',
  });
  assert.ok(reply.length <= 280, `Reply too long: ${reply.length}`);
  assert.match(reply, /Unverified/);
  assert.match(reply, /Jejak Media/);
  assert.match(reply, /created 9 days ago/);
  assert.match(reply, /https:\/\/jejak\.example\.org/);
});
