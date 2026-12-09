# AGENTS.md — entry point for AI agents working on Jejak

**Jejak** (`balungpisah/jejak`) is a community-anchored social account & clip trust lens for X, YouTube, and Instagram, built as a first-class consumer of **RataHQ** (`balungpisah/ratahq`).

## Architecture in 30 seconds

- **Runtime:** Zero-dependency Node.js 22+ ESM (`node:http`, `node:sqlite`, `node:crypto`, native `fetch`). No build step required.
- **Two trust backends (`src/trust/`):**
  - `ratahq` (`src/trust/ratahq-backend.mjs`): Speaks RataHQ Production Consumer API v1 (`/api/v1/*`) via the vendored `@ratahq/consumer-sdk` (`src/vendor/ratahq-sdk/`).
  - `local` (`src/trust/local-engine.mjs`): Faithful zero-setup preview of `ratahq-evidence-flow-trust/1` under `ratahq-trust-defaults/1` for offline dev/demos and unit testing.
- **Core modules:**
  - `src/parser.mjs` — Universal X/YouTube/Instagram URL & share-text parser + opaque RataHQ `account_ref` and namespaced `upstream_fact` builders.
  - `src/verdict.mjs` — Translates RataHQ opinions into 4 calm user-facing states (`unverified`, `backed`, `mixed`, `flagged`) + `@jejak` bot reply cards.
  - `src/service.mjs` — Check, submit receipt, judge verification, dispute, and personal Web-of-Trust peer vouching.
  - `src/bot.mjs` — Universal `@jejak` command parser (`check`, `flag`, `vouch`) ready for X/Telegram/WhatsApp/IG DM connectors.
  - `src/server.mjs` — HTTP server, JSON API, PWA static assets, and universal `/share` Web Share Target.

## Hard invariants (do not violate)

1. **An abstention is NEVER zero or "untrustworthy".** When RataHQ withholds values (`no-evidence`, `no-reachable-referee`, `insufficient-evidence`, etc.), render `Unverified` and keep withheld numbers absent — never display `0` or "bad".
2. **Declared community lens, never universal character worth.** Every verdict names its community lens, scope (`context_id`), and view (`community` vs `personal`), and opens back up to primary-source receipts and a dispute path.
3. **Adverse flags require primary-source receipts.** Do not allow bare unsubstantiated flags to enter the verification queue.
4. **RataHQ API contract rules:**
   - `/api/v1` paths only.
   - `Idempotency-Key` is a header on writes, never a body field, and NEVER sent on `POST /api/v1/passport/trust-opinion`.
   - `account_ref` is an opaque deterministic identifier matching `^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$` (no raw PII or colons).
   - Every evidence record ID, transition ID, and `upstream_fact` is namespaced `<application_id>:*`.
   - Workload credential files must remain `0600` and never be committed or logged.
5. **Security hygiene:** Never enable `/api/demo/switch` when `JEJAK_MODE=production`. Sanitize all user URLs to `http:` / `https:` only and escape all dynamic HTML in `public/app.js`.

## Verification

```bash
npm test
```
