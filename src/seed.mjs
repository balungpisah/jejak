/**
 * Demo community seed showcasing all 4 calm verdict states + RataHQ's Sybil resistance.
 *
 * All seeded accounts, handles, and posts are strictly FICTIONAL examples.
 */

import { DEFAULT_COMMUNITY_SLUG } from './service.mjs';

/**
 * Populate a realistic sample community if the database has no users yet.
 * @param {import('./service.mjs').JejakService} service
 */
export async function seedDemoCommunity(service) {
  if (service.db.listUsers().length > 0) {
    return { seeded: false };
  }

  const now = service.clock();
  const DAY = 86400;

  // 1. Named community judges (declared anchors)
  const judgeRaka = await service.registerUser({
    handle: 'raka_arsip',
    displayName: 'Raka Pratama',
    role: 'judge',
    bio: 'Documentary editor & public footage archivist. Verifies uncut video timestamps against viral clips.',
  });
  const judgeNadia = await service.registerUser({
    handle: 'nadia_cek',
    displayName: 'Nadia Kusuma',
    role: 'judge',
    bio: 'Local civic researcher tracking public hearings and primary policy documents.',
  });
  const judgeBima = await service.registerUser({
    handle: 'bima_osint',
    displayName: 'Bima Santoso',
    role: 'judge',
    bio: 'Open-source media verifier specializing in geolocation and original broadcast lookup.',
  });

  // 2. Ordinary community members who joined in
  const memberSari = await service.registerUser({
    handle: 'sari_warga',
    displayName: 'Sari Wulandari',
    role: 'member',
    bio: 'Regular reader who checks clips before forwarding them to family groups.',
  });
  const memberDimas = await service.registerUser({
    handle: 'dimas_reader',
    displayName: 'Dimas Wijaya',
    role: 'member',
    bio: 'Community contributor submitting uncut primary links.',
  });

  // 3. Five unvouched burner accounts (to prove Sybil/brigade immunity live!)
  const bots = [];
  for (let i = 1; i <= 5; i += 1) {
    bots.push(await service.registerUser({
      handle: `buzzer_akun0${i}`,
      displayName: `Unvouched Burner #${i}`,
      role: 'bot-demo',
      bio: 'Simulated freshly-created anonymous account with zero trusted vouchers.',
    }));
  }

  // Personal Web-of-Trust setup for Sari: she personally vouches for Nadia and Dimas
  await service.vouchPeer({ actorUserId: memberSari.id, targetUserId: judgeNadia.id });
  await service.vouchPeer({ actorUserId: memberSari.id, targetUserId: memberDimas.id });

  // -------------------------------------------------------------------------
  // Case 1 (🟢 Backed): @arsip_utuh on YouTube — reliable uncut footage archive
  // -------------------------------------------------------------------------
  const back1 = await service.submitReceipt({
    actorUserId: memberSari.id,
    targetInput: 'https://www.youtube.com/@arsip_utuh',
    accountCreatedAt: now - 4 * 365 * DAY,
    direction: 'favorable',
    category: 'uncut-primary-source',
    receiptUrl: 'https://example.org/archive/city-budget-hearing-2026-full',
    summary: 'Published the full 48-minute uncut municipal budget hearing with timestamps and official PDF minutes attached.',
  });
  await service.verifyReceipt({
    receiptId: back1.receipt.id,
    judgeUserId: judgeRaka.id,
    bearing: 'corroborates',
    justification: 'Checked full runtime against official council livestream archive; no omitted segments.',
  });

  const back2 = await service.submitReceipt({
    actorUserId: memberDimas.id,
    targetInput: 'https://www.youtube.com/@arsip_utuh',
    direction: 'favorable',
    category: 'verified-reporting',
    receiptUrl: 'https://example.org/archive/port-tariff-briefing-transcript',
    summary: 'Cited direct primary transcript and issued a visible pinned correction within 2 hours for a slide typo.',
  });
  await service.verifyReceipt({
    receiptId: back2.receipt.id,
    judgeUserId: judgeNadia.id,
    bearing: 'corroborates',
    justification: 'Confirmed transcript match and visible correction log.',
  });

  const back3 = await service.submitReceipt({
    actorUserId: judgeBima.id,
    targetInput: 'https://www.youtube.com/@arsip_utuh',
    direction: 'favorable',
    category: 'uncut-primary-source',
    receiptUrl: 'https://example.org/archive/flood-response-press-briefing',
    summary: 'Uploaded raw unedited Q&A footage with original audio track intact.',
  });
  await service.verifyReceipt({
    receiptId: back3.receipt.id,
    judgeUserId: judgeRaka.id,
    bearing: 'corroborates',
    justification: 'Audio waveform and timecodes match press pool feed.',
  });

  // Five unvouched bots try to dogpile @arsip_utuh — RataHQ gives them 0 weight!
  for (let i = 0; i < bots.length; i += 1) {
    await service.submitReceipt({
      actorUserId: bots[i].id,
      targetInput: 'https://www.youtube.com/@arsip_utuh',
      direction: 'adverse',
      category: 'missing-crucial-context',
      receiptUrl: `https://example.org/bot-spam/fake-attack-${i + 1}`,
      summary: `Coordinated unvouched bot brigade claim #${i + 1} trying to tank a trusted channel.`,
    });
  }

  // -------------------------------------------------------------------------
  // Case 2 (🔴 Flagged): @potongan_viral on X — deceptively clipped videos
  // -------------------------------------------------------------------------
  const flag1 = await service.submitReceipt({
    actorUserId: memberSari.id,
    targetInput: 'https://x.com/potongan_viral/status/189001001001',
    accountCreatedAt: now - 42 * DAY,
    direction: 'adverse',
    category: 'clipped-video',
    receiptUrl: 'https://example.org/archive/townhall-full-speech-minute-14',
    summary: 'Cut a 12-second snippet mid-sentence to make the speaker appear to endorse a fee hike, omitting the immediately following clause where they rejected it.',
  });
  await service.verifyReceipt({
    receiptId: flag1.receipt.id,
    judgeUserId: judgeRaka.id,
    bearing: 'corroborates',
    justification: 'Verified against minute 14:08–14:45 of the uncut townhall video; key negation was spliced out.',
  });

  const flag2 = await service.submitReceipt({
    actorUserId: memberDimas.id,
    targetInput: 'https://x.com/potongan_viral/status/189001009944',
    direction: 'adverse',
    category: 'fabricated-media',
    receiptUrl: 'https://example.org/archive/2019-harbor-drill-original-footage',
    summary: 'Recycled 2019 coastal drill footage with cropped date watermark and captioned it as a breaking incident today.',
  });
  await service.verifyReceipt({
    receiptId: flag2.receipt.id,
    judgeUserId: judgeBima.id,
    bearing: 'corroborates',
    justification: 'Reverse frame match confirms footage was originally broadcast in October 2019.',
  });

  // Bots try to artificially boost @potongan_viral — RataHQ gives them 0 weight!
  for (let i = 0; i < bots.length; i += 1) {
    await service.submitReceipt({
      actorUserId: bots[i].id,
      targetInput: 'https://x.com/potongan_viral',
      direction: 'favorable',
      category: 'community-vouch',
      summary: `Astroturf praise ring vouch #${i + 1} attempting to inflate a flagged clip account.`,
    });
  }

  // -------------------------------------------------------------------------
  // Case 3 (🟡 Mixed / Contested): @ruang_opini on Instagram
  // -------------------------------------------------------------------------
  const mix1 = await service.submitReceipt({
    actorUserId: memberSari.id,
    targetInput: 'https://www.instagram.com/ruang_opini/reel/Cx89AbCd12/',
    accountCreatedAt: now - 2 * 365 * DAY,
    direction: 'favorable',
    category: 'verified-reporting',
    receiptUrl: 'https://example.org/archive/public-transit-audit-2026',
    summary: 'Accurately cited the regional transit ridership audit with correct page references.',
  });
  await service.verifyReceipt({
    receiptId: mix1.receipt.id,
    judgeUserId: judgeNadia.id,
    bearing: 'corroborates',
    justification: 'Numbers match Table 4 of the published audit.',
  });

  const mix2 = await service.submitReceipt({
    actorUserId: memberDimas.id,
    targetInput: 'https://www.instagram.com/ruang_opini/reel/Cx99EfGh77/',
    direction: 'adverse',
    category: 'misattributed-quote',
    receiptUrl: 'https://example.org/archive/ministry-press-note-2026',
    summary: 'Attributed a draft proposal quote to the final regulation without noting it had been removed in committee.',
  });
  await service.verifyReceipt({
    receiptId: mix2.receipt.id,
    judgeUserId: judgeRaka.id,
    bearing: 'corroborates',
    justification: 'Confirmed draft wording differed from final signed decree.',
  });

  // One additional disputed receipt to demonstrate RataHQ's transparent contest path
  const mix3 = await service.submitReceipt({
    actorUserId: memberDimas.id,
    targetInput: 'https://www.instagram.com/ruang_opini/reel/Cx99ZzQq55/',
    direction: 'adverse',
    category: 'clipped-video',
    receiptUrl: 'https://example.org/archive/panel-clip-check',
    summary: 'Shortened a 3-minute panel answer to 20 seconds without showing the moderator question.',
  });
  await service.disputeReceipt({
    receiptId: mix3.receipt.id,
    disputerName: '@ruang_opini (Account owner)',
    counterUrl: 'https://example.org/archive/panel-pinned-caption-link',
    reason: 'The moderator question was shown in the pinned caption and full video link was included in slide 2.',
  });

  // -------------------------------------------------------------------------
  // Case 4 (⚪ Unverified): @info_kilat99 on X — brand-new 9-day burner account
  // Only unverified pending submission exists -> `no-reachable-referee`!
  // -------------------------------------------------------------------------
  await service.submitReceipt({
    actorUserId: bots[0].id,
    targetInput: 'https://x.com/info_kilat99/status/189999888777',
    accountCreatedAt: now - 9 * DAY,
    direction: 'favorable',
    category: 'community-vouch',
    summary: 'Brand-new account self-promoted by another unvouched burner account.',
  });

  // One pending real-looking receipt in the Judge Queue ready to test verifying!
  await service.submitReceipt({
    actorUserId: memberDimas.id,
    targetInput: 'https://x.com/info_kilat99/status/189999991234',
    direction: 'adverse',
    category: 'clipped-video',
    receiptUrl: 'https://example.org/archive/original-press-conference-full',
    summary: 'Edited out the speaker’s disclaimer ("this is a hypothetical stress test") to make a viral panic clip.',
  });

  return {
    seeded: true,
    community: DEFAULT_COMMUNITY_SLUG,
  };
}
