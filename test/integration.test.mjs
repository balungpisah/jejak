import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
import { JejakDb } from '../src/db.mjs';
import { createTrustBackend } from '../src/trust/index.mjs';
import { JejakService } from '../src/service.mjs';
import { seedDemoCommunity } from '../src/seed.mjs';
import { createAppServer } from '../src/server.mjs';

async function startTestServer(mode = 'demo') {
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    JEJAK_MODE: mode,
    JEJAK_TRUST_BACKEND: 'local',
    JEJAK_DB_PATH: ':memory:',
  });
  const db = new JejakDb(':memory:');
  const trust = createTrustBackend({ config, db });
  const service = new JejakService({ db, trust, config });
  await service.init();
  if (mode === 'demo') {
    await seedDemoCommunity(service);
  }
  const server = createAppServer({ config, db, service });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    db,
    service,
    close: () => new Promise((r) => server.close(() => { db.close(); r(); })),
  };
}

async function reqJson(baseUrl, path, { method = 'GET', body = null, cookie = '' } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
  const data = res.headers.get('content-type')?.includes('application/json')
    ? await res.json()
    : null;
  return { status: res.status, headers: res.headers, cookie: setCookie, data };
}

test('end-to-end Jejak HTTP flow: 4 seeded states, /share target, bot immunity, judge verify, dispute, and @jejak bot', async () => {
  const app = await startTestServer('demo');
  try {
    // 1. Health & bootstrap
    const health = await reqJson(app.baseUrl, '/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    const boot = await reqJson(app.baseUrl, '/api/bootstrap');
    assert.equal(boot.status, 200);
    assert.equal(boot.data.judges.length, 3);
    assert.equal(boot.data.trackedAccounts.length, 4);

    // 2. Verify all 4 seeded verdict states
    const backed = await reqJson(app.baseUrl, '/api/check?input=' + encodeURIComponent('https://www.youtube.com/@arsip_utuh'));
    assert.equal(backed.data.verdict.state, 'backed');
    const backedExpectedBefore = backed.data.opinion.expected;

    const flagged = await reqJson(app.baseUrl, '/api/check?input=' + encodeURIComponent('https://x.com/potongan_viral/status/189001001001'));
    assert.equal(flagged.data.verdict.state, 'flagged');

    const mixed = await reqJson(app.baseUrl, '/api/check?input=' + encodeURIComponent('https://www.instagram.com/ruang_opini/'));
    assert.equal(mixed.data.verdict.state, 'mixed');
    assert.equal(mixed.data.opinion.disputed_excluded, 1);

    const unverified = await reqJson(app.baseUrl, '/api/check?input=' + encodeURIComponent('https://x.com/info_kilat99'));
    assert.equal(unverified.data.verdict.state, 'unverified');
    assert.equal(unverified.data.verdict.withheld, true);
    assert.equal(unverified.data.subject.accountAge.isNewAccount, true);

    // 3. Universal /share Web Share Target redirects cleanly
    const shareRes = await reqJson(
      app.baseUrl,
      '/share?text=' + encodeURIComponent('Look at this clip https://x.com/potongan_viral/status/189001001001'),
    );
    assert.equal(shareRes.status, 303);
    assert.equal(
      shareRes.headers.get('location'),
      '/?check=' + encodeURIComponent('https://x.com/potongan_viral/status/189001001001'),
    );

    // 4. Unvouched bot flags @arsip_utuh -> score MUST NOT budge
    const botPersona = boot.data.demoPersonas.find((u) => u.role === 'bot-demo');
    const botSwitch = await reqJson(app.baseUrl, '/api/demo/switch', {
      method: 'POST',
      body: { userId: botPersona.id },
    });
    assert.equal(botSwitch.status, 200);

    const botFlag = await reqJson(app.baseUrl, '/api/receipts', {
      method: 'POST',
      cookie: botSwitch.cookie,
      body: {
        direction: 'adverse',
        targetInput: 'https://www.youtube.com/@arsip_utuh',
        category: 'clipped-video',
        receiptUrl: 'https://example.org/bot-fake-receipt',
        summary: 'Another coordinated bot flag trying to lower a backed archive channel.',
      },
    });
    assert.equal(botFlag.status, 201);

    const backedAfterBot = await reqJson(app.baseUrl, '/api/check?input=' + encodeURIComponent('https://www.youtube.com/@arsip_utuh'));
    assert.equal(backedAfterBot.data.verdict.state, 'backed');
    assert.equal(backedAfterBot.data.opinion.expected, backedExpectedBefore);

    // 5. Switch to named judge and corroborate pending flag on @info_kilat99 -> flips Unverified -> Flagged!
    const judgePersona = boot.data.demoPersonas.find((u) => u.handle === 'raka_arsip');
    const judgeSwitch = await reqJson(app.baseUrl, '/api/demo/switch', {
      method: 'POST',
      body: { userId: judgePersona.id },
    });
    const queue = await reqJson(app.baseUrl, '/api/queue', { cookie: judgeSwitch.cookie });
    const kilatPending = queue.data.items.find((r) => r.subject_external_handle === 'info_kilat99' && r.direction === 'adverse');
    assert.ok(kilatPending, 'Expected pending adverse receipt for @info_kilat99');

    const verified = await reqJson(app.baseUrl, `/api/receipts/${kilatPending.id}/verify`, {
      method: 'POST',
      cookie: judgeSwitch.cookie,
      body: {
        bearing: 'corroborates',
        justification: 'Verified full press conference footage; disclaimer was cut out.',
      },
    });
    assert.equal(verified.status, 200);

    const kilatAfterVerify = await reqJson(app.baseUrl, '/api/check?input=' + encodeURIComponent('https://x.com/info_kilat99'));
    assert.equal(kilatAfterVerify.data.verdict.state, 'flagged');

    // 6. Dispute that receipt -> cleanly excludes both assessment and platform attestation!
    const disp = await reqJson(app.baseUrl, `/api/receipts/${kilatPending.id}/dispute`, {
      method: 'POST',
      body: {
        disputerName: '@info_kilat99',
        counterUrl: 'https://example.org/counter-evidence',
        reason: 'Full disclaimer was posted in our pinned follow-up tweet.',
      },
    });
    assert.equal(disp.status, 200);

    const kilatAfterDispute = await reqJson(app.baseUrl, '/api/check?input=' + encodeURIComponent('https://x.com/info_kilat99'));
    assert.equal(kilatAfterDispute.data.verdict.state, 'unverified');
    assert.ok(kilatAfterDispute.data.opinion.disputed_excluded >= 1);

    // 7. @jejak bot command endpoint
    const botCheck = await reqJson(app.baseUrl, '/api/bot/command', {
      method: 'POST',
      body: {
        parentUrl: 'https://x.com/potongan_viral/status/189001001001',
        text: '@jejak',
      },
    });
    assert.equal(botCheck.status, 200);
    assert.match(botCheck.data.reply, /Flagged/);
    assert.ok(botCheck.data.reply.length <= 280);
  } finally {
    await app.close();
  }
});

test('production mode disables /api/demo/switch', async () => {
  const app = await startTestServer('production');
  try {
    const res = await reqJson(app.baseUrl, '/api/demo/switch', {
      method: 'POST',
      body: { userId: 'anything' },
    });
    assert.equal(res.status, 404);
  } finally {
    await app.close();
  }
});
