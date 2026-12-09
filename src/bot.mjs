/**
 * Universal `@jejak` bot command parser and executor.
 *
 * Works across X `@mentions`, Instagram DM forwards, Telegram/WhatsApp link bots,
 * and the interactive `@Bot Preview` inside Jejak's web UI.
 *
 * Supported messages:
 *   - `@jejak` or `@jejak check <url>` → check account/post trail
 *   - `https://x.com/...` (bare shared link) → check account/post trail
 *   - `@jejak flag <receipt_url> <reason>` (with parentUrl) → submit adverse receipt
 *   - `@jejak vouch <note>` (with parentUrl) → submit favourable vouch
 */

const URL_RE = /https?:\/\/[^\s<>"{}|\\^`[\]]+/gi;

/**
 * Parse a bot mention / DM text into a structured command.
 * @param {{ text: string, parentUrl?: string | null }} input
 */
export function parseBotCommand({ text, parentUrl = null }) {
  const raw = String(text ?? '').trim();
  const stripped = raw.replace(/^@jejak\b[:,]?\s*/i, '').trim();
  const urlsInText = (stripped.match(URL_RE) ?? []).map((u) => u.replace(/[),.;!?]+$/, ''));

  // Flag command: `@jejak flag <reason + receipt_url>`
  if (/^flag\b/i.test(stripped)) {
    const rest = stripped.replace(/^flag\b\s*/i, '').trim();
    const receiptUrl = urlsInText[0] ?? null;
    const summary = rest.replace(URL_RE, '').replace(/\s+/g, ' ').trim();
    return {
      command: 'flag',
      targetUrl: parentUrl ?? urlsInText[1] ?? null,
      receiptUrl,
      summary,
    };
  }

  // Vouch command: `@jejak vouch <note>`
  if (/^vouch\b/i.test(stripped)) {
    const rest = stripped.replace(/^vouch\b\s*/i, '').trim();
    const receiptUrl = urlsInText[0] ?? null;
    const summary = rest.replace(URL_RE, '').replace(/\s+/g, ' ').trim() || 'Community member vouch for primary-source accuracy.';
    return {
      command: 'vouch',
      targetUrl: parentUrl ?? urlsInText[0] ?? null,
      receiptUrl: parentUrl ? receiptUrl : null,
      summary,
    };
  }

  // Default: check command (`@jejak`, `@jejak check <url>`, or bare pasted link/handle)
  const rest = stripped.replace(/^check\b\s*/i, '').trim();
  const targetUrl = urlsInText[0] ?? (rest.length > 0 ? rest : parentUrl);
  return {
    command: 'check',
    targetUrl,
    receiptUrl: null,
    summary: null,
  };
}

/**
 * Execute a bot command through JejakService and return a short, share-ready reply.
 *
 * @param {{
 *   service: import('./service.mjs').JejakService,
 *   text: string,
 *   parentUrl?: string | null,
 *   actorUserId?: string | null,
 *   communitySlug?: string,
 * }} args
 */
export async function executeBotCommand({
  service,
  text,
  parentUrl = null,
  actorUserId = null,
  communitySlug,
}) {
  const cmd = parseBotCommand({ text, parentUrl });

  if (!cmd.targetUrl) {
    return {
      command: cmd.command,
      reply: 'Tag @jejak under a post or paste any X, YouTube, or Instagram link to check its track record.',
      report: null,
    };
  }

  if (cmd.command === 'check') {
    const report = await service.checkTarget({
      input: cmd.targetUrl,
      communitySlug,
      view: 'community',
    });
    if (report.needsAccountResolution) {
      return {
        command: 'check',
        reply: 'Got the clip link — include the account @handle (or open Jejak) so I can check the poster’s trail.',
        report,
      };
    }
    return {
      command: 'check',
      reply: report.botReply,
      report,
    };
  }

  if (!actorUserId) {
    return {
      command: cmd.command,
      reply: 'Join the community on Jejak first so your flags and vouches are tied to your own track record.',
      report: null,
    };
  }

  if (cmd.command === 'flag') {
    if (!cmd.receiptUrl) {
      return {
        command: 'flag',
        reply: 'To flag a post, include a receipt link (e.g. the uncut original video or primary source): `@jejak flag <reason> https://...`',
        report: null,
      };
    }
    const submitted = await service.submitReceipt({
      communitySlug,
      actorUserId,
      targetInput: cmd.targetUrl,
      direction: 'adverse',
      category: 'clipped-video',
      receiptUrl: cmd.receiptUrl,
      summary: cmd.summary.length >= 10 ? cmd.summary : `Flagged misleading post with source receipt (${cmd.receiptUrl}).`,
    });
    const report = await service.checkTarget({
      input: cmd.targetUrl,
      communitySlug,
      view: 'community',
    });
    return {
      command: 'flag',
      reply: `Receipt logged (${submitted.receipt.id}). Pending verification by a community judge — unverified flags do not move the public verdict until corroborated.`,
      report,
      receipt: submitted.receipt,
    };
  }

  if (cmd.command === 'vouch') {
    const submitted = await service.submitReceipt({
      communitySlug,
      actorUserId,
      targetInput: cmd.targetUrl,
      direction: 'favorable',
      category: 'community-vouch',
      receiptUrl: cmd.receiptUrl,
      summary: cmd.summary.length >= 10 ? cmd.summary : 'Vouched for this account’s primary-source accuracy.',
    });
    const report = await service.checkTarget({
      input: cmd.targetUrl,
      communitySlug,
      view: 'community',
    });
    return {
      command: 'vouch',
      reply: `Vouch logged (${submitted.receipt.id}). Recorded in your personal circle and queued for community judges.`,
      report,
      receipt: submitted.receipt,
    };
  }

  return {
    command: 'unknown',
    reply: 'Try `@jejak check <link>`, `@jejak flag <reason> <receipt-url>`, or `@jejak vouch <note>`.',
    report: null,
  };
}
