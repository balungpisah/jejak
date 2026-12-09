import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAccountRef,
  buildUpstreamFact,
  extractRawInput,
  parseSocialTarget,
  sanitizeHttpUrl,
} from '../src/parser.mjs';

const CONSUMER_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;

test('parses X post URLs, strips tracking params, and builds valid RataHQ identifiers', () => {
  const res = parseSocialTarget('Look at this clip! https://x.com/Potongan_Viral/status/189001001001?s=20&t=abc');
  assert.equal(res.platform, 'x');
  assert.equal(res.handle, 'potongan_viral');
  assert.equal(res.postId, '189001001001');
  assert.equal(res.postUrl, 'https://x.com/potongan_viral/status/189001001001');
  assert.equal(res.profileUrl, 'https://x.com/potongan_viral');
  assert.equal(res.needsAccountResolution, false);
  assert.match(res.accountRef, CONSUMER_ID_RE);

  const fact = buildUpstreamFact('jejak-media', res.platform, res.postId, 'fallback');
  assert.equal(fact, 'jejak-media:x-post-189001001001');
});

test('parses YouTube handles, channel IDs, and marks bare youtu.be video links for resolution', () => {
  const ch = parseSocialTarget('https://www.youtube.com/@Arsip_Utuh');
  assert.equal(ch.platform, 'youtube');
  assert.equal(ch.handle, 'arsip_utuh');
  assert.equal(ch.needsAccountResolution, false);
  assert.match(ch.accountRef, CONSUMER_ID_RE);

  const cid = parseSocialTarget('https://www.youtube.com/channel/UC1234567890abcdef');
  assert.equal(cid.platform, 'youtube');
  assert.equal(cid.externalId, 'UC1234567890abcdef');
  assert.equal(cid.needsAccountResolution, false);

  const bare = parseSocialTarget('https://youtu.be/dQw4w9WgXcQ?si=xyz');
  assert.equal(bare.platform, 'youtube');
  assert.equal(bare.postId, 'dQw4w9WgXcQ');
  assert.equal(bare.needsAccountResolution, true);
});

test('parses Instagram account reels and bare reel links', () => {
  const withHandle = parseSocialTarget('https://www.instagram.com/ruang_opini/reel/Cx89AbCd12/?igsh=123');
  assert.equal(withHandle.platform, 'instagram');
  assert.equal(withHandle.handle, 'ruang_opini');
  assert.equal(withHandle.postId, 'Cx89AbCd12');
  assert.equal(withHandle.needsAccountResolution, false);

  const bareReel = parseSocialTarget('https://www.instagram.com/reel/Cx89AbCd12/');
  assert.equal(bareReel.platform, 'instagram');
  assert.equal(bareReel.postId, 'Cx89AbCd12');
  assert.equal(bareReel.needsAccountResolution, true);
});

test('handles prefixed shorthands and mobile share-sheet payloads', () => {
  const ig = parseSocialTarget('ig:@ruang_opini');
  assert.equal(ig.platform, 'instagram');
  assert.equal(ig.handle, 'ruang_opini');

  const extracted = extractRawInput({
    title: 'Shared post',
    text: 'Check whether this is clipped: https://x.com/foo/status/42!',
  });
  assert.equal(extracted, 'https://x.com/foo/status/42');
});

test('account_ref is opaque, deterministic, and always satisfies RataHQ consumer grammar', () => {
  const ref = buildAccountRef('x', 'handle:trailing_underscore_');
  assert.match(ref, CONSUMER_ID_RE);
  assert.ok(!ref.includes('trailing_underscore'));
  assert.equal(ref, buildAccountRef('x', 'handle:TRAILING_UNDERSCORE_'));
});

test('sanitizeHttpUrl rejects javascript: and non-http protocols', () => {
  assert.throws(() => sanitizeHttpUrl('javascript:alert(1)'));
  assert.throws(() => sanitizeHttpUrl('data:text/html,hi'));
  assert.throws(() => sanitizeHttpUrl('https://user:pass@example.com'));
  assert.equal(sanitizeHttpUrl('https://example.org/uncut'), 'https://example.org/uncut');
});
