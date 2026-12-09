/**
 * Zero-dependency HTTP server for Jejak (Node.js 22+ `node:http`).
 * Serves the PWA frontend, universal `/share` Web Share Target, and JSON API.
 */

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadDotEnv } from './config.mjs';
import { JejakDb } from './db.mjs';
import { createTrustBackend } from './trust/index.mjs';
import { DEFAULT_COMMUNITY_SLUG, JejakService, ServiceError } from './service.mjs';
import { seedDemoCommunity } from './seed.mjs';
import { extractRawInput } from './parser.mjs';
import { executeBotCommand } from './bot.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC_DIR = resolve(__dirname, '../public');
const MAX_JSON_BYTES = 64 * 1024;
const SESSION_COOKIE = 'jejak_session';

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
});

function parseCookies(header) {
  const map = {};
  if (!header || typeof header !== 'string') return map;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    try {
      map[key] = decodeURIComponent(val);
    } catch {
      map[key] = val;
    }
  }
  return map;
}

function readJsonBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BYTES) {
        req.destroy();
        rejectPromise(new ServiceError(413, 'payload-too-large', 'Request body exceeded 64 KiB limit.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectPromise(new ServiceError(400, 'invalid-json', 'Request body must be a JSON object.'));
          return;
        }
        resolvePromise(parsed);
      } catch {
        rejectPromise(new ServiceError(400, 'invalid-json', 'Request body was not valid JSON.'));
      }
    });
    req.on('error', (err) => rejectPromise(err));
  });
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function sendJson(res, status, payload, extraHeaders = {}) {
  setSecurityHeaders(res);
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function makeSessionCookie(token, maxAgeSeconds = 7 * 86400) {
  const value = token ? encodeURIComponent(token) : '';
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function loadStaticAssets() {
  const files = ['index.html', 'styles.css', 'app.js', 'manifest.webmanifest', 'sw.js', 'icon.svg'];
  const cache = new Map();
  for (const name of files) {
    const full = join(PUBLIC_DIR, name);
    const content = readFileSync(full);
    const ext = extname(name);
    cache.set(`/${name}`, {
      content,
      mime: MIME_TYPES[ext] ?? 'application/octet-stream',
    });
  }
  return cache;
}

/**
 * Create a Jejak HTTP server wired to the given config/service.
 * @param {{
 *   config: ReturnType<typeof loadConfig>,
 *   db: JejakDb,
 *   service: JejakService,
 * }} deps
 */
export function createAppServer({ config, db, service }) {
  const staticAssets = loadStaticAssets();

  const server = createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const pathname = url.pathname;
      const cookies = parseCookies(req.headers.cookie);
      const sessionToken = cookies[SESSION_COOKIE] ?? null;
      const currentUser = service.getUserFromSessionToken(sessionToken);

      // ---- Health ----
      if (method === 'GET' && pathname === '/healthz') {
        return sendJson(res, 200, {
          ok: true,
          service: 'jejak',
          mode: config.mode,
          trust_backend: service.trust.kind,
          platform_handle: service.trust.platformHandle,
        });
      }

      // ---- Universal Web Share Target (/share?url=...&text=...&title=...) ----
      if (method === 'GET' && pathname === '/share') {
        const extracted = extractRawInput({
          url: url.searchParams.get('url') ?? undefined,
          text: url.searchParams.get('text') ?? undefined,
          title: url.searchParams.get('title') ?? undefined,
        });
        setSecurityHeaders(res);
        const target = extracted ? `/?check=${encodeURIComponent(extracted)}` : '/';
        res.writeHead(303, { Location: target });
        res.end();
        return;
      }

      // ---- API: Bootstrap ----
      if (method === 'GET' && pathname === '/api/bootstrap') {
        const communitySlug = url.searchParams.get('community') || DEFAULT_COMMUNITY_SLUG;
        const charter = service.getCharter(communitySlug);
        const tracked = await service.listTrackedAccounts(communitySlug);
        const pendingQueue = db.listPendingReceipts(communitySlug);
        const peerVouches = currentUser
          ? db.listPeerVouchesByActor(communitySlug, currentUser.id)
          : [];

        return sendJson(res, 200, {
          ...charter,
          currentUser,
          peerVouches,
          trackedAccounts: tracked,
          pendingCount: pendingQueue.length,
          ...(config.mode === 'demo' ? { demoPersonas: db.listUsers() } : {}),
        });
      }

      // ---- API: Check link or handle ----
      if (method === 'GET' && pathname === '/api/check') {
        const input = url.searchParams.get('input') ?? '';
        const defaultPlatform = /** @type {'x'|'youtube'|'instagram'} */ (url.searchParams.get('platform') || 'x');
        const manualHandle = url.searchParams.get('handle') || null;
        const communitySlug = url.searchParams.get('community') || DEFAULT_COMMUNITY_SLUG;
        const view = url.searchParams.get('view') === 'personal' ? 'personal' : 'community';

        const report = await service.checkTarget({
          input,
          defaultPlatform,
          manualHandle,
          communitySlug,
          view,
          viewerUserId: currentUser?.id ?? null,
        });
        return sendJson(res, 200, report);
      }

      // ---- API: Judge Queue ----
      if (method === 'GET' && pathname === '/api/queue') {
        const communitySlug = url.searchParams.get('community') || DEFAULT_COMMUNITY_SLUG;
        service.getCommunityOrThrow(communitySlug);
        const items = db.listPendingReceipts(communitySlug);
        return sendJson(res, 200, { items });
      }

      // ---- API: Submit Receipt (Flag or Vouch) ----
      if (method === 'POST' && pathname === '/api/receipts') {
        if (!currentUser) {
          throw new ServiceError(401, 'auth-required', 'Sign in (or pick a demo persona) to submit a receipt.');
        }
        const body = await readJsonBody(req);
        const accountCreatedAt = body.accountAgeDays !== undefined && body.accountAgeDays !== null && body.accountAgeDays !== ''
          ? Math.max(1, service.clock() - Math.max(0, Number(body.accountAgeDays)) * 86400)
          : null;

        const created = await service.submitReceipt({
          communitySlug: body.communitySlug || DEFAULT_COMMUNITY_SLUG,
          actorUserId: currentUser.id,
          targetInput: body.targetInput,
          defaultPlatform: body.defaultPlatform || 'x',
          manualHandle: body.manualHandle || null,
          accountCreatedAt: Number.isFinite(accountCreatedAt) ? accountCreatedAt : null,
          direction: body.direction,
          category: body.category,
          receiptUrl: body.receiptUrl || null,
          summary: body.summary,
        });
        return sendJson(res, 201, created);
      }

      // ---- API: Judge Verify Receipt ----
      const verifyMatch = pathname.match(/^\/api\/receipts\/([A-Za-z0-9_-]+)\/verify$/);
      if (method === 'POST' && verifyMatch) {
        if (!currentUser) {
          throw new ServiceError(401, 'auth-required', 'Sign in as a declared community judge to verify receipts.');
        }
        const body = await readJsonBody(req);
        const result = await service.verifyReceipt({
          receiptId: verifyMatch[1],
          judgeUserId: currentUser.id,
          bearing: body.bearing,
          justification: body.justification,
        });
        return sendJson(res, 200, result);
      }

      // ---- API: Dispute Receipt ----
      const disputeMatch = pathname.match(/^\/api\/receipts\/([A-Za-z0-9_-]+)\/dispute$/);
      if (method === 'POST' && disputeMatch) {
        const body = await readJsonBody(req);
        const result = await service.disputeReceipt({
          receiptId: disputeMatch[1],
          disputerUserId: currentUser?.id ?? null,
          disputerName: body.disputerName || 'Affected account / reader',
          counterUrl: body.counterUrl || null,
          reason: body.reason,
        });
        return sendJson(res, 200, result);
      }

      // ---- API: Personal Web-of-Trust Peer Vouch ----
      if (method === 'POST' && pathname === '/api/vouches/peer') {
        if (!currentUser) {
          throw new ServiceError(401, 'auth-required', 'Sign in to vouch for reviewers in your personal circle.');
        }
        const body = await readJsonBody(req);
        const result = await service.vouchPeer({
          communitySlug: body.communitySlug || DEFAULT_COMMUNITY_SLUG,
          actorUserId: currentUser.id,
          targetUserId: body.targetUserId,
        });
        return sendJson(res, 201, result);
      }

      // ---- API: Universal @jejak Bot Command ----
      if (method === 'POST' && pathname === '/api/bot/command') {
        const body = await readJsonBody(req);
        const result = await executeBotCommand({
          service,
          text: body.text,
          parentUrl: body.parentUrl || null,
          actorUserId: currentUser?.id ?? null,
          communitySlug: body.communitySlug || DEFAULT_COMMUNITY_SLUG,
        });
        return sendJson(res, 200, result);
      }

      // ---- API: Auth (Join / Login / Logout / Demo Persona Switch) ----
      if (method === 'POST' && pathname === '/api/auth/register') {
        const body = await readJsonBody(req);
        const password = typeof body.password === 'string' && body.password.length >= 6 ? body.password : null;
        if (config.mode === 'production' && !password) {
          throw new ServiceError(400, 'password-required', 'Password must be at least 6 characters.');
        }
        const user = await service.registerUser({
          handle: body.handle,
          displayName: body.displayName,
          role: 'member',
          bio: body.bio || '',
          password,
        });
        const session = service.createSessionForUser(user.id);
        return sendJson(res, 201, { user: session.user }, {
          'Set-Cookie': makeSessionCookie(session.token),
        });
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const session = service.loginWithPassword({
          handle: body.handle,
          password: body.password,
        });
        return sendJson(res, 200, { user: session.user }, {
          'Set-Cookie': makeSessionCookie(session.token),
        });
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        service.logout(sessionToken);
        return sendJson(res, 200, { ok: true }, {
          'Set-Cookie': makeSessionCookie('', 0),
        });
      }

      if (method === 'POST' && pathname === '/api/demo/switch') {
        if (config.mode !== 'demo') {
          throw new ServiceError(404, 'not-found', 'Demo persona switching is disabled in production mode.');
        }
        const body = await readJsonBody(req);
        if (!body.userId) {
          service.logout(sessionToken);
          return sendJson(res, 200, { user: null }, {
            'Set-Cookie': makeSessionCookie('', 0),
          });
        }
        const session = service.createSessionForUser(body.userId);
        return sendJson(res, 200, { user: session.user }, {
          'Set-Cookie': makeSessionCookie(session.token),
        });
      }

      // ---- Static PWA Assets ----
      if (method === 'GET') {
        const assetKey = pathname === '/' ? '/index.html' : pathname;
        const asset = staticAssets.get(assetKey);
        if (asset) {
          setSecurityHeaders(res);
          res.writeHead(200, {
            'Content-Type': asset.mime,
            'Content-Length': asset.content.length,
            'Cache-Control': assetKey === '/index.html' || assetKey === '/sw.js' ? 'no-cache' : 'public, max-age=300',
          });
          res.end(asset.content);
          return;
        }
      }

      return sendJson(res, 404, { error: { code: 'not-found', message: 'Route not found.' } });
    } catch (err) {
      if (err instanceof ServiceError) {
        return sendJson(res, err.status, {
          error: { code: err.code, message: err.message },
        });
      }
      // Never leak credential secrets or stack traces to clients
      const safeMessage = err instanceof Error ? err.message : 'Internal server error';
      return sendJson(res, 500, {
        error: { code: 'internal-error', message: safeMessage },
      });
    }
  });

  return server;
}

/**
 * Boot Jejak end-to-end when invoked directly (`node src/server.mjs`).
 */
export async function startFromEnv(env = process.env) {
  loadDotEnv();
  const config = loadConfig(env);
  const db = new JejakDb(config.dbPath);
  const trust = createTrustBackend({ config, db });
  const service = new JejakService({ db, trust, config });
  await service.init();
  if (config.mode === 'demo') {
    await seedDemoCommunity(service);
  }
  const server = createAppServer({ config, db, service });

  await new Promise((resolvePromise) => {
    server.listen(config.port, config.host, resolvePromise);
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
  console.log(
    `jejak listening on http://${config.host}:${boundPort} `
    + `(mode=${config.mode}, trust=${trust.kind}, platform_handle=${trust.platformHandle})`,
  );

  return { server, db, trust, service, config, port: boundPort };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startFromEnv().catch((err) => {
    console.error('Failed to start jejak:', err?.message ?? err);
    process.exit(1);
  });
}
