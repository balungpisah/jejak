# Jejak Architecture

## 1. Core Design Principles

1. **Declared perspective instead of fake universal objectivity.**
   Global moderation and fact-checking systems routinely collapse under accusations of bias because they claim to speak for everyone. Jejak takes the opposite stance: each community explicitly declares its **charter**, its **scope** (for example, *Video & Source Integrity*), its **receipt standard**, and its **named judges**. Anyone can join, submit receipts, build a personal trust circle, or audit the exact evidence trail.
2. **Flip the asymmetry against throwaway anonymous accounts.**
   Trying to blacklist disposable burner accounts loses to whitewashing (a banned burner opens a new handle in seconds). Jejak makes **earned, receipt-backed trust visible** and displays brand-new unvouched accounts honestly as **Unverified** alongside account age metadata — without falsely accusing legitimate newcomers.
3. **Keep the user surface tiny; let RataHQ handle the math.**
   Users want two things: *"Is this account worth my attention?"* and *"Let me flag a misleading clip (or back a reliable source) with proof."* Jejak compresses RataHQ's posterior into 4 calm states (`Backed`, `Mixed`, `Flagged`, `Unverified`) while keeping the full receipts, dispute path, and RataHQ referral lineage one click away.

## 2. How Anti-Gaming Works End to End

| Attack | What happens in Jejak + RataHQ |
| --- | --- |
| **Bot farm flags an honest journalist** | Unvouched bots have referee weight `g = 0` in RataHQ. Their submissions sit in the pending queue with zero effect on the public verdict. |
| **Praise ring boosts a propaganda account** | Mutual vouches inside an unanchored ring have `g = 0`; the flagged account stays `Flagged` (or `Unverified`). |
| **1,000 reposts of the same fake clip** | All reports pointing to the same post share one `upstream_fact` (`<app_id>:x-post-<id>`). RataHQ's last step counts each `(dependency, polarity)` once at the weight of the highest-weight reporter (`max_j`). |
| **Single judge self-approves their own flags** | Jejak enforces separation of duties: a judge cannot verify a receipt they authored. |
| **Wrongful or out-of-context flag** | Anyone (including the account owner) can file a dispute with counter-evidence. Jejak sends a RataHQ `dispute` lifecycle transition, immediately excluding the record from calculations and exposing `disputed_excluded`. |

## 3. Universal Share Surface

Jejak covers **X**, **YouTube**, and **Instagram** through one unified URL parser (`src/parser.mjs`) and three thin intake channels:

1. **Web & PWA Share Target (`/share`):** Installing Jejak on mobile registers it as a native Share Target. Tapping *Share → Jejak* from X, YouTube, or Instagram opens the verdict card directly.
2. **Direct link paste (`/`):** Works on any desktop or mobile browser with zero install.
3. **`@jejak` Bot Command (`POST /api/bot/command`):** Parses `@jejak`, `@jejak check <url>`, `@jejak flag <reason> <receipt-url>`, and `@jejak vouch <note>` — ready to connect to X mention webhooks, Instagram DM messaging webhooks, Telegram bots, or WhatsApp Cloud API.

## 4. Data Boundary (Jejak SQLite vs. RataHQ Ledger)

- **RataHQ holds the immutable trust ledger:** opaque `account_ref` enrollments, signed `assessment` / `outcome` / `resolution` records, `dispute` transitions, digest-only `protected_references` (`sha256:`), and trust-opinion computation.
- **Jejak's SQLite holds the human surface:** platform handles, profile/post URLs, human-written summaries, primary-source receipt URLs, community charter text, and optional account-age metadata.

This separation keeps external social URLs and free-form text out of RataHQ's canonical ledger while proving integrity via `protected_references` digests.
