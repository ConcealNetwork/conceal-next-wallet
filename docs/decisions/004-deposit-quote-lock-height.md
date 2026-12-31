# 004 — Deposit interest quotes price at the prospective lock height

Status: **Accepted**  
Date: 2026-12-18

## Context

`conceal-wallet-sdk` v0.4.0 ports the V9 interest change from conceal-core.
`calculateDepositInterest({ amount, term, lockHeight })` now picks its frame from
`lockHeight`, in the daemon's order:

1. `term` is clamped to `DEPOSIT_MAX_TERM_V1` (1 296 000 blocks).
2. `lockHeight === 425799` ⇒ `lockHeight += term`.
3. `lockHeight >= DEPOSIT_HEIGHT_V5` (7 883 456) ⇒ 0 (end of interest).
4. `lockHeight >= UPGRADE_HEIGHT_V9` (2 250 000, inclusive) and a 1..12-month
   term ⇒ integer v4, `floor(P × M × (i + M − 1) / 12000)`.
5. Otherwise V3 / V2 / V1, unchanged.

The chain prices a withdrawal at the block that created the deposit. A quote
must therefore use the earliest block that can include the new deposit. The
calculator used a far-future sentinel (`999999999`), which v0.4.0 turns into 0.

Daemon `/getheight` returns `m_blocks.size()`, a block **count**. The top block
index is `count − 1`, so the count is already the first block that can include
a new transaction. A synced wallet's `scannedHeight` ends at that same count
(the sync loop scans up to `endBlock = min(…, height)`).

## Decision

Amended 2026-12-26: one pricing helper owns the height rule (it used to be three
call-site rules, only one of which normalized an unknown height).

- **Every quote goes through `priceDeposit(amountAtomic, termBlocks, height)`**
  (`lib/deposits/interest-calc.ts`). It is the only place that normalizes the
  height: 0, a non-integer, or the `Number.MAX_SAFE_INTEGER` value real mode
  reports for an unreachable daemon counts as unknown. Unknown ⇒
  `UPGRADE_HEIGHT_V9` (display only: previews v4, never 0 or a genesis-era frame).
  Callers pass the height as they know it and never pre-normalize.
- **Real-mode quotes** (`lib/services/real-sdk/deposit.service.ts`):
  `previewCreateDeposit` passes `rt.daemon.getHeight()`; `acceptedDeposit` and the
  parked view pass `rt.state.scannedHeight`. No `+ 1`: that would quote v4 one
  block early at the V9 boundary (count 2 249 999 ⇒ v3).
- **Calculator** (`computeDepositInterest(ccx, months, lockHeight?)`, used by the
  calculator dialog and the Deposits rail): prices through the same
  `priceDeposit`. Callers pass `quoteLockHeight(walletInfo)`: the larger known of
  `networkHeight` / `currentHeight`.
- The EAR / EIR display stays `base + (min(M, 12) − 1) × 0.1%`, which equals the
  v4 nominal rate.

## Consequences

- From V9 the calculator, the rail, the create-deposit preview, the accepted row
  and the parked row show v4 amounts; before V9 they show v3, matching what the
  chain will pay.
- An unknown height prices all of those the same way, so the preview of a deposit
  and its accepted or parked row cannot disagree.
- Mined deposits are priced by the SDK scan at their creating block, so the
  list and withdrawals follow the chain frame without app changes.
- `acceptedDeposit` is a transient, display-only row. If the wallet is behind
  the tip, it can show the older frame until the deposit is mined.
- `tests/real-sdk-deposit-quote.test.ts` pins the V9 boundary for
  `previewCreateDeposit` (V9 boundary and unknown heights) and fails if a
  `999999999`-style sentinel returns to `lib/`, `app/`, or `components/`.

## Alternatives considered

- **Keep a fixed far height.** Rejected: v0.4.0 returns 0 for it.
- **Top index + 1 from `getHeight() + 1`.** Rejected: `getHeight()` is already
  a count, so this is off by one at the V9 boundary.
- **Fall back to the end-of-interest height or 0 when unknown.** Rejected: the
  calculator would show 0 for a valid deposit.
