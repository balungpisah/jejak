# Jejak

**Check the trail before you amplify.**

Jejak (*Indonesian: trail / track record*) is a lightweight, community-anchored trust lens for **X**, **YouTube**, and **Instagram** accounts and viral clips — powered by [**RataHQ**](https://github.com/balungpisah/ratahq).

The attention economy rewards throwaway anonymous accounts, outrage bait, and deceptively clipped videos. Jejak counters that with a simple, verifiable **trust trail**:

- **Universal Share-to-Check UX:** Paste or share any X, YouTube, or Instagram link (including mobile **Share → Jejak** via PWA Web Share Target, or `@jejak` replies/DMs).
- **Declared Community Lens — not fake "absolute objectivity":** Each community openly publishes its charter, evidence standard, and **named judges**. Anyone can join to submit receipts, earn standing as a reliable verifier, or inspect who verified what.
- **Calm 4-state verdict (no math overwhelm):**
  - 🟢 **Backed** — corroborated primary-source track record
  - 🟡 **Mixed / Contested** — both supportive and adverse receipts, or active disputes
  - 🔴 **Flagged** — judge-corroborated misleading/clipped posts with uncut source receipts
  - ⚪ **Unverified** — no trusted trail yet (with optional account-age indicator; **never** shown as `0` or an accusation)
- **Sybil & bot-farm resistant by construction:** Powered by RataHQ's `ratahq-evidence-flow-trust/1` engine. Unvouched burner accounts carry **zero weight** in the public lens, praise rings cannot mint trust out of thin air, and duplicate reports of the same post collapse into one dependency.

---

## Quick start (zero dependencies, 1 command)

Requires **Node.js 22.13+** (uses built-in `node:sqlite`, `node:crypto`, and `fetch` — zero `npm install` needed).

```bash
git clone https://github.com/balungpisah/jejak.git
cd jejak
npm start
```

Open `http://localhost:3080`.

By default, Jejak starts in **Demo Mode** (`JEJAK_MODE=demo`, `JEJAK_TRUST_BACKEND=local`) with a fictional sample community (*Jejak Media — Video & Source Integrity*) showing all four verdict states, a Judge Queue, a `@jejak` Bot simulator, and 5 simulated unvouched bot accounts proving zero-weight Sybil immunity.

Run the test suite:

```bash
npm test
```

---

## Connecting a live RataHQ server

Jejak ships with the first-party zero-dependency `@ratahq/consumer-sdk` vendored in [`src/vendor/ratahq-sdk/`](src/vendor/ratahq-sdk/) and speaks RataHQ's **Production Consumer API v1** (`/api/v1/*`) out of the box.

To switch from the local preview engine to a live RataHQ deployment:

```bash
cp .env.example .env
# Edit .env:
#   JEJAK_TRUST_BACKEND=ratahq
#   JEJAK_MODE=production
#   RATAHQ_ORIGIN=https://your-ratahq-host
#   RATAHQ_CREDENTIAL_FILE=./credentials/jejak-workload.cred.json   # must be chmod 0600!
#   RATAHQ_TENANT_ID=balungpisah
#   RATAHQ_APPLICATION_ID=jejak-media
npm start
```

See [`docs/ratahq-integration.md`](docs/ratahq-integration.md) for the exact RataHQ onboarding ceremony, zero-config `ratahq-trust-defaults/1` flow, and optional multi-judge quorum releases (`ratahq-trust-release/1`).

---

## Project structure

```text
src/
  server.mjs              Zero-dependency HTTP server, API routes, Web Share Target (/share)
  service.mjs             Core workflows: check, submit receipt, judge verify, dispute, peer vouch
  parser.mjs              Universal X / YouTube / Instagram share-link parser & RataHQ ID builders
  verdict.mjs             Calm 4-state verdict translator + @jejak reply formatter
  bot.mjs                 Universal @jejak mention & DM command parser/executor
  db.mjs                  Node 22 node:sqlite persistence layer
  seed.mjs                Fictional demo community & 5-bot Sybil-immunity showcase
  trust/
    ratahq-backend.mjs    Live RataHQ Production Consumer API v1 adapter
    local-engine.mjs      Faithful local preview of ratahq-evidence-flow-trust/1
  vendor/ratahq-sdk/      First-party zero-dep @ratahq/consumer-sdk (from balungpisah/ratahq)
public/
  index.html              Editorial verification journal single-page PWA
  styles.css              Warm archival paper & ink design system
  app.js                  Frontend application
  manifest.webmanifest    PWA manifest with universal share_target
docs/
  architecture.md         System design, anti-gaming properties, and consent/dispute model
  ratahq-integration.md   Live RataHQ deployment & governance guide
```

---

## License

Apache License 2.0 — see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
