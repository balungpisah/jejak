# Connecting Jejak to a Live RataHQ Service

Jejak's production trust backend (`src/trust/ratahq-backend.mjs`) talks directly to RataHQ's **Production Consumer API v1** (`/api/v1/*`) using the vendored zero-dependency `@ratahq/consumer-sdk` (`src/vendor/ratahq-sdk/`).

## 1. Zero-Configuration Path (`ratahq-trust-defaults/1`)

RataHQ serves live trust opinions with **no custom release or continuity roster required**:

1. **Generate a workload Ed25519 credential** (strict `0600` permissions):
   ```bash
   mkdir -p credentials
   node -e "
     import('./src/vendor/ratahq-sdk/index.mjs').then(({ Credential }) => {
       const cred = Credential.generate('jejak-media-workload', 'jejak-key-1');
       cred.saveNew('./credentials/jejak-workload.cred.json');
       console.log(JSON.stringify(cred.publicCredential(), null, 2));
     });
   "
   ```
   Never commit `credentials/` or relax its `0600` file mode.

2. **Onboard the application in RataHQ** (via operator `/operator` console or `POST /api/v1/management/applications`) using the printed `client_id`, `key_id`, and `verifying_key`, granting the `trust-submit` scope for your `(tenant_id, application_id)`.

3. **Configure Jejak's `.env`:**
   ```env
   JEJAK_MODE=production
   JEJAK_TRUST_BACKEND=ratahq
   RATAHQ_ORIGIN=https://your-ratahq-instance.example.org
   RATAHQ_CREDENTIAL_FILE=./credentials/jejak-workload.cred.json
   RATAHQ_TENANT_ID=balungpisah
   RATAHQ_APPLICATION_ID=jejak-media
   RATAHQ_KEY_EPOCH=1
   RATAHQ_VERIFIER_MODE=platform
   ```

4. **Start Jejak:**
   ```bash
   npm start
   ```
   On startup, Jejak verifies its Ed25519 `private_key_jwt` flow against `POST /api/v1/token` and fetches its `platform_handle` from `GET /api/v1/evidence/platform-handle`.

## 2. How Jejak Maps Community Actions to RataHQ Wire Calls

| Jejak action | RataHQ route & wire record |
| --- | --- |
| Enrol member, judge, or tracked social account | `POST /api/v1/memberships` with opaque `account_ref` (`acct-<platform>-<sha256>`) |
| Seed a declared community judge | `POST /api/v1/evidence/records` (`assessment`, `observation`, `favorable`, `actor = platform_handle`) |
| Member submits a flag or vouch | `POST /api/v1/evidence/records` (`assessment`, `observation` or `inferred-capability`, `actor = member_handle`, `upstream_fact = <app>:<platform>-post-<id>`) |
| Community judge corroborates or contradicts | `POST /api/v1/evidence/records` (`outcome` + `resolution` naming the assessment; under `platform` verifier mode, also publishes a corroborated `observation` from `platform_handle` on the **exact same `upstream_fact`** so dependency-max prevents double-counting) |
| Account owner or reader disputes a receipt | `POST /api/v1/evidence/transitions` (`kind: "dispute"` on assessment and any platform attestation) |
| Check a social account's trail | `POST /api/v1/passport/grants` (once per subject) → `POST /api/v1/passport/trust-opinion` (`view: "community"` or `"personal"`, `explain: true`, never with `Idempotency-Key`) |

## 3. Upgrading to Multi-Judge Quorum Governance (`ratahq-trust-release/1`)

When your community grows and wants decentralized multi-judge quorum governance instead of the single default `platform_handle` anchor:

1. Enroll each named judge in Jejak and note their 32-hex `membership_handle`.
2. Ask the RataHQ tenant continuity governor to sign a `ratahq-trust-release/1` naming each judge (or independent judge group) as `anchors` and `verifiers` with `quorum >= 2`.
3. Install the signed release in RataHQ's runtime config and set `RATAHQ_VERIFIER_MODE=judge` in Jejak.

In `judge` verifier mode, Jejak submits `resolution` records authored directly by the verifying judge's `membership_handle` and relies on the governed release anchors rather than platform attestations.
