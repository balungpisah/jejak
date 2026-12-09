/**
 * SQLite persistence layer using Node.js 22+ built-in `node:sqlite`.
 * Zero external database dependencies; WAL mode enabled for clean concurrency.
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class JejakDb {
  /**
   * @param {string} dbPath File path or ':memory:'
   */
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.dbPath = dbPath;
    this.sqlite = new DatabaseSync(dbPath);
    this.sqlite.exec('PRAGMA foreign_keys = ON;');
    if (dbPath !== ':memory:') {
      this.sqlite.exec('PRAGMA journal_mode = WAL;');
    }
    this.#migrate();
  }

  close() {
    this.sqlite.close();
  }

  #migrate() {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS communities (
        slug TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        scope_label TEXT NOT NULL,
        context_id TEXT NOT NULL,
        charter TEXT NOT NULL,
        receipt_rule TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        handle TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('judge', 'member', 'bot-demo')),
        bio TEXT NOT NULL DEFAULT '',
        account_ref TEXT NOT NULL UNIQUE,
        membership_handle TEXT NOT NULL UNIQUE,
        password_hash TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subjects (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL CHECK(platform IN ('x', 'youtube', 'instagram')),
        account_key TEXT NOT NULL,
        external_handle TEXT,
        external_id TEXT,
        display_name TEXT NOT NULL,
        profile_url TEXT,
        account_created_at INTEGER,
        account_ref TEXT NOT NULL UNIQUE,
        membership_handle TEXT NOT NULL UNIQUE,
        grant_id TEXT,
        consent_revision INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        UNIQUE(platform, account_key)
      );

      CREATE TABLE IF NOT EXISTS receipts (
        id TEXT PRIMARY KEY,
        community_slug TEXT NOT NULL REFERENCES communities(slug),
        subject_id TEXT NOT NULL REFERENCES subjects(id),
        actor_user_id TEXT NOT NULL REFERENCES users(id),
        ratahq_record_id TEXT NOT NULL UNIQUE,
        ratahq_content_digest TEXT NOT NULL,
        ratahq_attestation_id TEXT,
        ratahq_attestation_digest TEXT,
        upstream_fact TEXT NOT NULL,
        direction TEXT NOT NULL CHECK(direction IN ('favorable', 'adverse')),
        meaning TEXT NOT NULL CHECK(meaning IN ('observation', 'inferred-capability', 'collaboration-willingness')),
        category TEXT NOT NULL,
        post_url TEXT,
        post_id TEXT,
        receipt_url TEXT,
        summary TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending-verification', 'corroborated', 'contradicted', 'disputed', 'withdrawn')),
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_receipts_subject ON receipts(subject_id, community_slug);
      CREATE INDEX IF NOT EXISTS idx_receipts_status ON receipts(community_slug, status);
      CREATE INDEX IF NOT EXISTS idx_receipts_post ON receipts(post_id);

      CREATE TABLE IF NOT EXISTS verifications (
        id TEXT PRIMARY KEY,
        receipt_id TEXT NOT NULL REFERENCES receipts(id),
        judge_user_id TEXT NOT NULL REFERENCES users(id),
        bearing TEXT NOT NULL CHECK(bearing IN ('corroborates', 'contradicts')),
        justification TEXT NOT NULL,
        ratahq_outcome_id TEXT NOT NULL,
        ratahq_resolution_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS disputes (
        id TEXT PRIMARY KEY,
        receipt_id TEXT NOT NULL REFERENCES receipts(id),
        disputer_user_id TEXT REFERENCES users(id),
        disputer_name TEXT NOT NULL,
        counter_url TEXT,
        reason TEXT NOT NULL,
        ratahq_transition_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS peer_vouches (
        id TEXT PRIMARY KEY,
        community_slug TEXT NOT NULL REFERENCES communities(slug),
        actor_user_id TEXT NOT NULL REFERENCES users(id),
        target_user_id TEXT NOT NULL REFERENCES users(id),
        ratahq_record_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(community_slug, actor_user_id, target_user_id)
      );

      -- Local preview trust ledger (used only when JEJAK_TRUST_BACKEND=local)
      CREATE TABLE IF NOT EXISTS local_ledger (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        record_id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        actor_handle TEXT NOT NULL,
        subject_handle TEXT NOT NULL,
        context_id TEXT NOT NULL,
        meaning TEXT NOT NULL,
        direction TEXT,
        upstream_fact TEXT NOT NULL,
        assessed_record TEXT,
        outcome_id TEXT,
        justification TEXT,
        content_digest TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        occurred_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_local_ledger_ctx ON local_ledger(context_id, seq);
    `);
  }

  // ---- Communities ----

  upsertCommunity(c) {
    this.sqlite.prepare(`
      INSERT INTO communities (slug, name, scope_label, context_id, charter, receipt_rule, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET
        name = excluded.name,
        scope_label = excluded.scope_label,
        context_id = excluded.context_id,
        charter = excluded.charter,
        receipt_rule = excluded.receipt_rule
    `).run(c.slug, c.name, c.scope_label, c.context_id, c.charter, c.receipt_rule, c.created_at);
  }

  getCommunity(slug) {
    return this.sqlite.prepare('SELECT * FROM communities WHERE slug = ?').get(slug) ?? null;
  }

  listCommunities() {
    return this.sqlite.prepare('SELECT * FROM communities ORDER BY created_at ASC').all();
  }

  // ---- Users ----

  insertUser(u) {
    this.sqlite.prepare(`
      INSERT INTO users (id, handle, display_name, role, bio, account_ref, membership_handle, password_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      u.id,
      u.handle,
      u.display_name,
      u.role,
      u.bio ?? '',
      u.account_ref,
      u.membership_handle,
      u.password_hash ?? null,
      u.created_at,
    );
    return this.getUserById(u.id);
  }

  getUserById(id) {
    return this.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  getUserByHandle(handle) {
    return this.sqlite.prepare('SELECT * FROM users WHERE handle = ?').get(handle.toLowerCase()) ?? null;
  }

  getUserByMembershipHandle(handle) {
    return this.sqlite.prepare('SELECT * FROM users WHERE membership_handle = ?').get(handle) ?? null;
  }

  listUsers() {
    return this.sqlite.prepare('SELECT id, handle, display_name, role, bio, membership_handle, created_at FROM users ORDER BY CASE role WHEN \'judge\' THEN 0 WHEN \'member\' THEN 1 ELSE 2 END, created_at ASC').all();
  }

  listJudges() {
    return this.sqlite.prepare("SELECT id, handle, display_name, role, bio, membership_handle, created_at FROM users WHERE role = 'judge' ORDER BY created_at ASC").all();
  }

  // ---- Sessions ----

  insertSession({ tokenHash, userId, createdAt, expiresAt }) {
    this.sqlite.prepare(`
      INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
      VALUES (?, ?, ?, ?)
    `).run(tokenHash, userId, createdAt, expiresAt);
  }

  getSessionUser(tokenHash, nowUnix) {
    return this.sqlite.prepare(`
      SELECT u.id, u.handle, u.display_name, u.role, u.bio, u.membership_handle, u.created_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?
    `).get(tokenHash, nowUnix) ?? null;
  }

  deleteSession(tokenHash) {
    this.sqlite.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  // ---- Subjects ----

  insertSubject(s) {
    this.sqlite.prepare(`
      INSERT INTO subjects (
        id, platform, account_key, external_handle, external_id, display_name,
        profile_url, account_created_at, account_ref, membership_handle,
        grant_id, consent_revision, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      s.id,
      s.platform,
      s.account_key,
      s.external_handle ?? null,
      s.external_id ?? null,
      s.display_name,
      s.profile_url ?? null,
      s.account_created_at ?? null,
      s.account_ref,
      s.membership_handle,
      s.grant_id ?? null,
      s.consent_revision ?? 0,
      s.created_at,
    );
    return this.getSubjectById(s.id);
  }

  getSubjectById(id) {
    return this.sqlite.prepare('SELECT * FROM subjects WHERE id = ?').get(id) ?? null;
  }

  getSubjectByPlatformKey(platform, accountKey) {
    return this.sqlite.prepare('SELECT * FROM subjects WHERE platform = ? AND account_key = ?').get(platform, accountKey) ?? null;
  }

  getSubjectByMembershipHandle(handle) {
    return this.sqlite.prepare('SELECT * FROM subjects WHERE membership_handle = ?').get(handle) ?? null;
  }

  findSubjectByPostId(platform, postId) {
    return this.sqlite.prepare(`
      SELECT s.*
      FROM receipts r
      JOIN subjects s ON s.id = r.subject_id
      WHERE s.platform = ? AND r.post_id = ?
      ORDER BY r.created_at DESC
      LIMIT 1
    `).get(platform, postId) ?? null;
  }

  updateSubjectGrant(subjectId, grantId, consentRevision) {
    this.sqlite.prepare('UPDATE subjects SET grant_id = ?, consent_revision = ? WHERE id = ?')
      .run(grantId, consentRevision, subjectId);
  }

  updateSubjectAgeIfMissing(subjectId, accountCreatedAt) {
    if (!accountCreatedAt) return;
    this.sqlite.prepare('UPDATE subjects SET account_created_at = COALESCE(account_created_at, ?) WHERE id = ?')
      .run(accountCreatedAt, subjectId);
  }

  listSubjects(limit = 50) {
    return this.sqlite.prepare('SELECT * FROM subjects ORDER BY created_at DESC LIMIT ?').all(limit);
  }

  // ---- Receipts ----

  insertReceipt(r) {
    this.sqlite.prepare(`
      INSERT INTO receipts (
        id, community_slug, subject_id, actor_user_id,
        ratahq_record_id, ratahq_content_digest, ratahq_attestation_id, ratahq_attestation_digest,
        upstream_fact, direction, meaning, category,
        post_url, post_id, receipt_url, summary, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      r.id,
      r.community_slug,
      r.subject_id,
      r.actor_user_id,
      r.ratahq_record_id,
      r.ratahq_content_digest,
      r.ratahq_attestation_id ?? null,
      r.ratahq_attestation_digest ?? null,
      r.upstream_fact,
      r.direction,
      r.meaning,
      r.category,
      r.post_url ?? null,
      r.post_id ?? null,
      r.receipt_url ?? null,
      r.summary,
      r.status,
      r.created_at,
    );
    return this.getReceiptById(r.id);
  }

  getReceiptById(id) {
    return this.sqlite.prepare(`
      SELECT r.*, u.handle AS actor_handle_name, u.display_name AS actor_display_name, u.role AS actor_role,
             s.platform AS subject_platform, s.external_handle AS subject_external_handle, s.display_name AS subject_display_name,
             s.membership_handle AS subject_membership_handle
      FROM receipts r
      JOIN users u ON u.id = r.actor_user_id
      JOIN subjects s ON s.id = r.subject_id
      WHERE r.id = ?
    `).get(id) ?? null;
  }

  listReceiptsForSubject(subjectId, communitySlug) {
    return this.sqlite.prepare(`
      SELECT r.*, u.handle AS actor_handle_name, u.display_name AS actor_display_name, u.role AS actor_role
      FROM receipts r
      JOIN users u ON u.id = r.actor_user_id
      WHERE r.subject_id = ? AND r.community_slug = ?
      ORDER BY r.created_at DESC
    `).all(subjectId, communitySlug);
  }

  listPendingReceipts(communitySlug) {
    return this.sqlite.prepare(`
      SELECT r.*, u.handle AS actor_handle_name, u.display_name AS actor_display_name, u.role AS actor_role,
             s.platform AS subject_platform, s.external_handle AS subject_external_handle,
             s.display_name AS subject_display_name, s.profile_url AS subject_profile_url
      FROM receipts r
      JOIN users u ON u.id = r.actor_user_id
      JOIN subjects s ON s.id = r.subject_id
      WHERE r.community_slug = ? AND r.status = 'pending-verification'
      ORDER BY r.created_at DESC
    `).all(communitySlug);
  }

  updateReceiptVerification(receiptId, status, attestationId, attestationDigest) {
    this.sqlite.prepare(`
      UPDATE receipts
      SET status = ?,
          ratahq_attestation_id = COALESCE(?, ratahq_attestation_id),
          ratahq_attestation_digest = COALESCE(?, ratahq_attestation_digest)
      WHERE id = ?
    `).run(status, attestationId ?? null, attestationDigest ?? null, receiptId);
  }

  updateReceiptStatus(receiptId, status) {
    this.sqlite.prepare('UPDATE receipts SET status = ? WHERE id = ?').run(status, receiptId);
  }

  // ---- Verifications & Disputes & Peer Vouches ----

  insertVerification(v) {
    this.sqlite.prepare(`
      INSERT INTO verifications (id, receipt_id, judge_user_id, bearing, justification, ratahq_outcome_id, ratahq_resolution_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(v.id, v.receipt_id, v.judge_user_id, v.bearing, v.justification, v.ratahq_outcome_id, v.ratahq_resolution_id, v.created_at);
  }

  listVerificationsForReceipt(receiptId) {
    return this.sqlite.prepare(`
      SELECT v.*, u.handle AS judge_handle, u.display_name AS judge_display_name
      FROM verifications v
      JOIN users u ON u.id = v.judge_user_id
      WHERE v.receipt_id = ?
      ORDER BY v.created_at DESC
    `).all(receiptId);
  }

  insertDispute(d) {
    this.sqlite.prepare(`
      INSERT INTO disputes (id, receipt_id, disputer_user_id, disputer_name, counter_url, reason, ratahq_transition_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(d.id, d.receipt_id, d.disputer_user_id ?? null, d.disputer_name, d.counter_url ?? null, d.reason, d.ratahq_transition_id, d.created_at);
  }

  listDisputesForReceipt(receiptId) {
    return this.sqlite.prepare('SELECT * FROM disputes WHERE receipt_id = ? ORDER BY created_at DESC').all(receiptId);
  }

  insertPeerVouch(v) {
    this.sqlite.prepare(`
      INSERT OR IGNORE INTO peer_vouches (id, community_slug, actor_user_id, target_user_id, ratahq_record_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(v.id, v.community_slug, v.actor_user_id, v.target_user_id, v.ratahq_record_id, v.created_at);
  }

  listPeerVouchesByActor(communitySlug, actorUserId) {
    return this.sqlite.prepare(`
      SELECT pv.*, u.handle AS target_handle, u.display_name AS target_display_name, u.role AS target_role
      FROM peer_vouches pv
      JOIN users u ON u.id = pv.target_user_id
      WHERE pv.community_slug = ? AND pv.actor_user_id = ?
      ORDER BY pv.created_at DESC
    `).all(communitySlug, actorUserId);
  }

  // ---- Local preview ledger ----

  insertLocalLedgerRecord(rec) {
    const existing = this.sqlite.prepare('SELECT content_digest FROM local_ledger WHERE record_id = ?').get(rec.record_id);
    if (existing) {
      return { content_digest: existing.content_digest, duplicate: true };
    }
    this.sqlite.prepare(`
      INSERT INTO local_ledger (
        record_id, kind, actor_handle, subject_handle, context_id,
        meaning, direction, upstream_fact, assessed_record, outcome_id,
        justification, content_digest, status, occurred_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rec.record_id,
      rec.kind,
      rec.actor_handle,
      rec.subject_handle,
      rec.context_id,
      rec.meaning,
      rec.direction,
      rec.upstream_fact,
      rec.assessed_record,
      rec.outcome_id,
      rec.justification,
      rec.content_digest,
      rec.status ?? 'active',
      rec.occurred_at,
    );
    return { content_digest: rec.content_digest, duplicate: false };
  }

  markLocalLedgerStatus(recordId, status) {
    this.sqlite.prepare('UPDATE local_ledger SET status = ? WHERE record_id = ?').run(status, recordId);
  }

  listLocalLedgerRecords(contextId) {
    return this.sqlite.prepare('SELECT * FROM local_ledger WHERE context_id = ? ORDER BY seq ASC').all(contextId);
  }

  getLocalLedgerHead() {
    const row = this.sqlite.prepare('SELECT COALESCE(MAX(seq), 0) AS head FROM local_ledger').get();
    return Number(row?.head ?? 0);
  }
}
