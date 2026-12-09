/**
 * Universal Share-Link & Social Account parser for X, YouTube, and Instagram.
 *
 * Accepts:
 *   - Full share URLs (with tracking query params)
 *   - Mobile share-sheet blobs containing text + a URL
 *   - Direct handles like `@handle` (with a chosen platform) or `x:@handle`, `yt:@handle`, `ig:@handle`
 *
 * Produces deterministic, privacy-preserving RataHQ `account_ref` identifiers
 * matching RataHQ's consumer identifier grammar (`[A-Za-z0-9._-]`, alphanumeric ends, 1..128 bytes)
 * and namespaced `upstream_fact` identifiers (`<application_id>:<local-part>`).
 */

import { createHash } from 'node:crypto';

export const SUPPORTED_PLATFORMS = Object.freeze(['x', 'youtube', 'instagram']);

const X_RESERVED_PATHS = new Set([
  'home', 'explore', 'notifications', 'messages', 'i', 'intent', 'search',
  'settings', 'compose', 'tos', 'privacy', 'hashtag', 'share', 'login', 'signup',
]);

const IG_RESERVED_PATHS = new Set([
  'p', 'reel', 'reels', 'stories', 'explore', 'direct', 'accounts', 'tv', 'about', 'legal',
]);

const YT_RESERVED_PATHS = new Set([
  'watch', 'shorts', 'live', 'embed', 'results', 'feed', 'playlist', 'gaming', 'premium', 'redirect',
]);

const URL_EXTRACT_RE = /https?:\/\/[^\s<>"{}|\\^`[\]]+/i;
const SAFE_HANDLE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Validate a user-supplied URL for receipt/source links (http/https only).
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string') {
    throw new Error('URL must be a string');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new Error('URL must be between 1 and 2048 characters');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid URL format');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http:// and https:// URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed');
  }
  return parsed.href;
}

/**
 * Build a deterministic, opaque RataHQ `account_ref` (no raw PII, always valid grammar).
 * @param {'x' | 'youtube' | 'instagram'} platform
 * @param {string} normalizedKey
 * @returns {string}
 */
export function buildAccountRef(platform, normalizedKey) {
  const digest = createHash('sha256')
    .update(`jejak-account/1:${platform}:${normalizedKey.toLowerCase()}`)
    .digest('hex')
    .slice(0, 24);
  return `acct-${platform}-${digest}`;
}

/**
 * Build a RataHQ namespaced `upstream_fact` (`<application_id>:<local-part>`).
 * Collapses duplicate flags/vouches about the exact same post/clip into one dependency.
 * @param {string} applicationId
 * @param {'x' | 'youtube' | 'instagram'} platform
 * @param {string | null} postId
 * @param {string} fallbackKey
 * @returns {string}
 */
export function buildUpstreamFact(applicationId, platform, postId, fallbackKey) {
  const cleanPost = postId && SAFE_ID_RE.test(postId) ? postId : null;
  if (cleanPost) {
    return `${applicationId}:${platform}-post-${cleanPost}`;
  }
  const digest = createHash('sha256')
    .update(`jejak-fact/1:${platform}:${fallbackKey}`)
    .digest('hex')
    .slice(0, 20);
  return `${applicationId}:${platform}-ref-${digest}`;
}

/**
 * Extract the first URL from a share payload (text + optional url field).
 * @param {{ input?: string, url?: string, text?: string, title?: string }} payload
 * @returns {string | null}
 */
export function extractRawInput(payload) {
  const candidates = [payload?.url, payload?.input, payload?.text, payload?.title]
    .filter((v) => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());

  for (const candidate of candidates) {
    const match = candidate.match(URL_EXTRACT_RE);
    if (match) {
      return match[0].replace(/[),.;!?]+$/, '');
    }
  }
  return candidates[0] ?? null;
}

function normalizeHandle(raw) {
  const cleaned = raw.trim().replace(/^@+/, '').toLowerCase();
  if (!cleaned || !SAFE_HANDLE_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function buildProfileUrl(platform, handle, externalId) {
  if (platform === 'x' && handle) return `https://x.com/${handle}`;
  if (platform === 'instagram' && handle) return `https://www.instagram.com/${handle}/`;
  if (platform === 'youtube') {
    if (handle) return `https://www.youtube.com/@${handle}`;
    if (externalId) return `https://www.youtube.com/channel/${externalId}`;
  }
  return null;
}

/**
 * Parse any X, YouTube, or Instagram URL, share blob, or prefixed handle.
 *
 * @param {string} rawInput
 * @param {{ defaultPlatform?: 'x' | 'youtube' | 'instagram' }} [options]
 * @returns {{
 *   platform: 'x' | 'youtube' | 'instagram',
 *   handle: string | null,
 *   externalId: string | null,
 *   postId: string | null,
 *   postUrl: string | null,
 *   profileUrl: string | null,
 *   accountKey: string | null,
 *   accountRef: string | null,
 *   needsAccountResolution: boolean,
 *   normalizedInput: string,
 * }}
 */
export function parseSocialTarget(rawInput, options = {}) {
  if (typeof rawInput !== 'string' || rawInput.trim().length === 0) {
    throw new Error('Please paste or share an X, YouTube, or Instagram link or handle.');
  }

  const trimmed = rawInput.trim();
  const urlMatch = trimmed.match(URL_EXTRACT_RE);

  // 1. Handle prefixed shorthand like `x:@handle`, `yt:@handle`, `ig:@handle`, or bare `@handle`
  if (!urlMatch) {
    const prefixed = trimmed.match(/^(x|twitter|yt|youtube|ig|instagram)\s*:\s*@?([A-Za-z0-9._-]{1,64})$/i);
    if (prefixed) {
      const pRaw = prefixed[1].toLowerCase();
      const platform = pRaw === 'twitter' ? 'x'
        : pRaw === 'yt' ? 'youtube'
          : pRaw === 'ig' ? 'instagram'
            : /** @type {'x' | 'youtube' | 'instagram'} */ (pRaw);
      const handle = normalizeHandle(prefixed[2]);
      if (!handle) throw new Error('Invalid handle format.');
      const accountKey = `handle:${handle}`;
      return {
        platform,
        handle,
        externalId: null,
        postId: null,
        postUrl: null,
        profileUrl: buildProfileUrl(platform, handle, null),
        accountKey,
        accountRef: buildAccountRef(platform, accountKey),
        needsAccountResolution: false,
        normalizedInput: `${platform}:@${handle}`,
      };
    }

    if (trimmed.startsWith('@') || SAFE_HANDLE_RE.test(trimmed)) {
      const platform = options.defaultPlatform && SUPPORTED_PLATFORMS.includes(options.defaultPlatform)
        ? options.defaultPlatform
        : 'x';
      const handle = normalizeHandle(trimmed);
      if (!handle) throw new Error('Invalid handle format.');
      const accountKey = `handle:${handle}`;
      return {
        platform,
        handle,
        externalId: null,
        postId: null,
        postUrl: null,
        profileUrl: buildProfileUrl(platform, handle, null),
        accountKey,
        accountRef: buildAccountRef(platform, accountKey),
        needsAccountResolution: false,
        normalizedInput: `${platform}:@${handle}`,
      };
    }

    throw new Error('Could not recognize an X, YouTube, or Instagram link or handle.');
  }

  const cleanUrlStr = sanitizeHttpUrl(urlMatch[0].replace(/[),.;!?]+$/, ''));
  const url = new URL(cleanUrlStr);
  const host = url.hostname.toLowerCase().replace(/^(www\.|m\.|mobile\.)/, '');
  const segments = url.pathname.split('/').filter(Boolean);

  // 2. X / Twitter
  if (host === 'x.com' || host === 'twitter.com' || host === 'fxtwitter.com' || host === 'vxtwitter.com') {
    const first = segments[0] ?? '';
    if (!first || X_RESERVED_PATHS.has(first.toLowerCase())) {
      // Special case: https://x.com/i/web/status/<id>
      if (first.toLowerCase() === 'i' && segments[1] === 'web' && segments[2] === 'status' && /^\d+$/.test(segments[3] ?? '')) {
        const postId = segments[3];
        return {
          platform: 'x',
          handle: null,
          externalId: null,
          postId,
          postUrl: `https://x.com/i/web/status/${postId}`,
          profileUrl: null,
          accountKey: null,
          accountRef: null,
          needsAccountResolution: true,
          normalizedInput: `https://x.com/i/web/status/${postId}`,
        };
      }
      throw new Error('This X link does not point to a specific account or post.');
    }

    const handle = normalizeHandle(first);
    if (!handle) throw new Error('Invalid X handle in URL.');
    const isStatus = (segments[1] === 'status' || segments[1] === 'statuses') && /^\d+$/.test(segments[2] ?? '');
    const postId = isStatus ? segments[2] : null;
    const postUrl = postId ? `https://x.com/${handle}/status/${postId}` : null;
    const accountKey = `handle:${handle}`;

    return {
      platform: 'x',
      handle,
      externalId: null,
      postId,
      postUrl,
      profileUrl: buildProfileUrl('x', handle, null),
      accountKey,
      accountRef: buildAccountRef('x', accountKey),
      needsAccountResolution: false,
      normalizedInput: postUrl ?? `https://x.com/${handle}`,
    };
  }

  // 3. YouTube
  if (host === 'youtube.com' || host === 'youtu.be') {
    if (host === 'youtu.be') {
      const videoId = segments[0] ?? '';
      if (!videoId || !SAFE_ID_RE.test(videoId)) {
        throw new Error('This youtu.be link does not include a valid video ID.');
      }
      const postUrl = `https://www.youtube.com/watch?v=${videoId}`;
      return {
        platform: 'youtube',
        handle: null,
        externalId: null,
        postId: videoId,
        postUrl,
        profileUrl: null,
        accountKey: null,
        accountRef: null,
        needsAccountResolution: true,
        normalizedInput: postUrl,
      };
    }

    const first = segments[0] ?? '';
    if (first === 'watch') {
      const videoId = url.searchParams.get('v') ?? '';
      if (!videoId || !SAFE_ID_RE.test(videoId)) {
        throw new Error('This YouTube watch URL is missing a valid video ID.');
      }
      const postUrl = `https://www.youtube.com/watch?v=${videoId}`;
      return {
        platform: 'youtube',
        handle: null,
        externalId: null,
        postId: videoId,
        postUrl,
        profileUrl: null,
        accountKey: null,
        accountRef: null,
        needsAccountResolution: true,
        normalizedInput: postUrl,
      };
    }

    if (first === 'shorts' || first === 'live' || first === 'embed') {
      const videoId = segments[1] ?? '';
      if (!videoId || !SAFE_ID_RE.test(videoId)) {
        throw new Error('This YouTube link does not include a valid video ID.');
      }
      const postUrl = first === 'shorts'
        ? `https://www.youtube.com/shorts/${videoId}`
        : `https://www.youtube.com/watch?v=${videoId}`;
      return {
        platform: 'youtube',
        handle: null,
        externalId: null,
        postId: videoId,
        postUrl,
        profileUrl: null,
        accountKey: null,
        accountRef: null,
        needsAccountResolution: true,
        normalizedInput: postUrl,
      };
    }

    if (first.startsWith('@')) {
      const handle = normalizeHandle(first);
      if (!handle) throw new Error('Invalid YouTube channel handle.');
      const accountKey = `handle:${handle}`;
      return {
        platform: 'youtube',
        handle,
        externalId: null,
        postId: null,
        postUrl: null,
        profileUrl: buildProfileUrl('youtube', handle, null),
        accountKey,
        accountRef: buildAccountRef('youtube', accountKey),
        needsAccountResolution: false,
        normalizedInput: `https://www.youtube.com/@${handle}`,
      };
    }

    if (first === 'channel' && segments[1] && SAFE_ID_RE.test(segments[1])) {
      const channelId = segments[1];
      const accountKey = `id:${channelId}`;
      return {
        platform: 'youtube',
        handle: null,
        externalId: channelId,
        postId: null,
        postUrl: null,
        profileUrl: buildProfileUrl('youtube', null, channelId),
        accountKey,
        accountRef: buildAccountRef('youtube', accountKey),
        needsAccountResolution: false,
        normalizedInput: `https://www.youtube.com/channel/${channelId}`,
      };
    }

    if (first && !YT_RESERVED_PATHS.has(first.toLowerCase())) {
      const handle = normalizeHandle(first);
      if (handle) {
        const accountKey = `handle:${handle}`;
        return {
          platform: 'youtube',
          handle,
          externalId: null,
          postId: null,
          postUrl: null,
          profileUrl: buildProfileUrl('youtube', handle, null),
          accountKey,
          accountRef: buildAccountRef('youtube', accountKey),
          needsAccountResolution: false,
          normalizedInput: `https://www.youtube.com/@${handle}`,
        };
      }
    }

    throw new Error('This YouTube link does not point to a channel or video.');
  }

  // 4. Instagram
  if (host === 'instagram.com' || host === 'instagr.am') {
    const first = segments[0] ?? '';
    if (!first) {
      throw new Error('This Instagram link does not point to an account or post.');
    }

    const firstLower = first.toLowerCase();
    if ((firstLower === 'reel' || firstLower === 'reels' || firstLower === 'p') && segments[1] && SAFE_ID_RE.test(segments[1])) {
      const postId = segments[1];
      const kind = firstLower === 'p' ? 'p' : 'reel';
      const postUrl = `https://www.instagram.com/${kind}/${postId}/`;
      return {
        platform: 'instagram',
        handle: null,
        externalId: null,
        postId,
        postUrl,
        profileUrl: null,
        accountKey: null,
        accountRef: null,
        needsAccountResolution: true,
        normalizedInput: postUrl,
      };
    }

    if (IG_RESERVED_PATHS.has(firstLower)) {
      throw new Error('This Instagram link does not point to an account or post.');
    }

    const handle = normalizeHandle(first);
    if (!handle) throw new Error('Invalid Instagram handle.');
    const secondLower = (segments[1] ?? '').toLowerCase();
    const hasPost = (secondLower === 'reel' || secondLower === 'p') && segments[2] && SAFE_ID_RE.test(segments[2]);
    const postId = hasPost ? segments[2] : null;
    const postUrl = postId ? `https://www.instagram.com/${handle}/${secondLower}/${postId}/` : null;
    const accountKey = `handle:${handle}`;

    return {
      platform: 'instagram',
      handle,
      externalId: null,
      postId,
      postUrl,
      profileUrl: buildProfileUrl('instagram', handle, null),
      accountKey,
      accountRef: buildAccountRef('instagram', accountKey),
      needsAccountResolution: false,
      normalizedInput: postUrl ?? `https://www.instagram.com/${handle}/`,
    };
  }

  throw new Error('Currently Jejak supports X (Twitter), YouTube, and Instagram links.');
}

/**
 * Optional safe read-only YouTube oEmbed lookup to resolve a bare video URL
 * (`youtu.be/<id>` or `youtube.com/watch?v=<id>`) to its channel handle.
 * Only ever calls the hardcoded `https://www.youtube.com/oembed` endpoint.
 *
 * @param {string} videoUrl
 * @param {typeof globalThis.fetch} [fetchImpl]
 * @returns {Promise<{ handle: string | null, externalId: string | null, displayName: string | null, profileUrl: string | null } | null>}
 */
export async function resolveYoutubeOembed(videoUrl, fetchImpl = globalThis.fetch) {
  const endpoint = new URL('https://www.youtube.com/oembed');
  endpoint.searchParams.set('url', videoUrl);
  endpoint.searchParams.set('format', 'json');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetchImpl(endpoint.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data !== 'object' || typeof data.author_url !== 'string') {
      return null;
    }
    const parsedAuthor = parseSocialTarget(data.author_url);
    if (parsedAuthor.platform !== 'youtube') return null;
    return {
      handle: parsedAuthor.handle,
      externalId: parsedAuthor.externalId,
      displayName: typeof data.author_name === 'string' ? data.author_name.slice(0, 120) : null,
      profileUrl: parsedAuthor.profileUrl,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
