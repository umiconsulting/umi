# Loyalty Reward Engine Architecture

**Status:** Approved via `/grill-me` (2026-12-02) · Implemented on `fix/cash-receipt-and-reward-policy` (PR #340)

## Why the previous design failed

The 2026-10-07 single-cycle rollout introduced two structural problems:

1. **Bimodal state engine:** merchants without a policy computed rewards via scalar arithmetic (`rewards_earned - COUNT(redemptions)` and `total_visits % threshold`), while `single_cycle` used discrete rows in `merchant.loyalty_reward_entitlement`. Converting between the two required fragile reconciliation scripts.
2. **Over-coupled single flag + hardcoded `7/9`:** a single `mode = 'single_cycle'` flag coupled four independent merchant decisions (visit blocking at cycle cap, reward expiration, mandatory receipt on redeem, and a hardcoded `7/9` two-tier ladder for one café).
3. **Duplicated UI business rules:** `umi-cash` and `umi-dashboard` each re-implemented eligibility, mutual exclusion, action names, and receipt requirements from raw card fields, causing production regressions (empty `externalReceiptNumber: ""` failing DTO `@MinLength(1)` in Kalala Café, and `'BIRTHDAY'` instead of `'BIRTHDAY_REDEEM'` in `cash-scan.jsx`).

## Target Architecture (5 Decisions)

### 1. Single unified engine on `RewardEntitlement`

- Every stamp reward earned by any merchant creates a row in `merchant.loyalty_reward_entitlement`.
- `expires_at` is **nullable** (`NULL` = never expires, `timestamptz` = expires at that instant).
- Reward metadata resolves through the immutable versioned `merchant.loyalty_reward` rows (`base_reward_id` / `top_reward_id`) instead of duplicating snapshot text columns.
- Existing merchants' unredeemed rewards are backfilled once in migration `069` with `expires_at = NULL`, preserving the original promise.
- Redemption consumes entitlements FIFO (`expires_at ASC NULLS LAST, created_at ASC, id ASC`) under a per-card row lock. Reversals restore the exact linked entitlement with its original `expires_at`.

### 2. Three orthogonal merchant policy controls (`merchant.loyalty_reward_policy`)

Instead of a monolithic `accumulate | single_cycle` toggle, each merchant independently configures:

- **`accumulation_policy`:** `'accumulate'` _(default — customer can keep earning stamps while holding rewards)_ or `'block_at_cap'` _(stops visits once the cycle cap is reached until redemption or expiry)_.
- **`expiry_days`:** `NULL` _(default — rewards never expire)_ or `1..365` _(countdown starts when a reward unlocks)_.
- **`require_receipt_on_redeem`:** `false` _(default — receipt input hidden/optional)_ or `true` _(mandatory folio when redeeming)_.

`mode` (`'accumulate' | 'single_cycle'`) is kept in sync with `accumulation_policy` for backward compatibility with existing readers and contracts.

### 3. Two-tier ladder semantics (exclusive choice per cycle)

- A merchant may configure 1 tier (e.g. Kalala: `10`) or 2 tiers (e.g. El Gran Ribera: `7` base / `9` top) — never hardcoded.
- On a 2-tier ladder, reaching the base threshold unlocks the cycle reward (and starts `expires_at` if `expiry_days` is set). Reaching the top threshold upgrades that same cycle reward without issuing a second one and preserves its original deadline.
- Redeeming the base tier consumes `base_visits_required` stamps and retains surplus stamps for the next cycle; redeeming the top tier consumes `top_visits_required`.
- Under `accumulation_policy = 'accumulate'`, reaching the top threshold banks the entitlement and starts the next cycle from `0`. Under `'block_at_cap'`, visits pause at the top threshold until redemption or expiry.

### 4. Forward-only policy changes

- Updating `expiry_days`, `accumulation_policy`, or `require_receipt_on_redeem` is a single-row update on `merchant.loyalty_reward_policy`.
- Already-earned entitlements keep their original `expires_at` (`NULL` or their original deadline); new settings apply strictly to newly earned rewards.

### 5. Server-Driven Actions in `POST /admin/scan/preview`

- The API computes `availableActions[]` once in `apps/umi-api/src/shared/loyalty/scan-actions.ts`:
  `{ action, label, sublabel, enabled, disabledReason, defaultSelected, exclusiveWith, requiresReceipt, maxQuantity, tint }`.
- `umi-cash` and `umi-dashboard` render those actions directly, enforce `exclusiveWith` and `requiresReceipt` from the server payload, and never invent action names or send empty optional fields.
- `POST /admin/scan` still enforces every invariant authoritatively under the card lock and normalizes empty optional strings in `ScanDto`.
