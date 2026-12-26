import {
  COIN_UNIT_PLACES,
  calculateDepositInterest,
  DEPOSIT_MIN_TERM_BLOCK,
  DEPOSIT_RATE_V3,
  UPGRADE_HEIGHT_V9,
} from "conceal-wallet-sdk";

// Shared deposit-interest estimator. Extracted from the calculator dialog so the
// dialog and the Deposits rail compute identically, and the one place that decides
// which chain height frames a deposit quote (see priceDeposit).

/** Tier index (0–2) for a CCX principal — selects the base-APR band. */
export function getDepositTierIndex(ccx: number): number {
  if (ccx >= 20000) return 2;
  if (ccx >= 10000) return 1;
  return 0;
}

/** A real chain height; rejects 0 and the `MAX_SAFE_INTEGER` unreachable-daemon value. */
function isKnownHeight(height: number | undefined): height is number {
  return (
    typeof height === "number" &&
    Number.isSafeInteger(height) &&
    height > 0 &&
    height < Number.MAX_SAFE_INTEGER
  );
}

/**
 * The height a quote is priced at: a real chain height, else `UPGRADE_HEIGHT_V9`
 * (display only: previews v4, never 0 or a genesis-era frame).
 */
function pricingHeight(height: number | undefined): number {
  return isKnownHeight(height) ? height : UPGRADE_HEIGHT_V9;
}

/**
 * Prospective lock height for a quote. Heights are block counts, i.e. the first block
 * that can include a new deposit. Unknown ⇒ `UPGRADE_HEIGHT_V9` (display only).
 */
export function quoteLockHeight(heights?: {
  networkHeight?: number;
  currentHeight?: number;
}): number {
  const known = [heights?.networkHeight, heights?.currentHeight].filter(isKnownHeight);
  return pricingHeight(known.length > 0 ? Math.max(...known) : undefined);
}

/**
 * Interest (atomic units) a deposit of `amountAtomic` over `termBlocks` earns when it
 * is created at `height`. The single owner of the quote lock height: `height` is passed
 * as the caller knows it (`/getheight` count, scanned height, or {@link quoteLockHeight})
 * and is normalized here, so no caller needs to pre-normalize.
 */
export function priceDeposit(
  amountAtomic: number,
  termBlocks: number,
  height: number | undefined,
): number {
  return calculateDepositInterest({
    amount: amountAtomic,
    term: termBlocks,
    lockHeight: pricingHeight(height),
  });
}

export interface DepositInterestEstimate {
  /** Estimated interest in CCX. */
  interestCcx: number;
  /** Effective annual rate (percent). */
  earPct: number;
  /** Period (term) rate (percent). */
  eirPct: number;
}

/**
 * Estimate deposit interest. `ccx` must be a whole, positive number and `months`
 * a positive number; anything else yields a zeroed estimate (matches the form's
 * validation). Guarding `months` too keeps the exported contract safe for callers
 * that don't pre-clamp the term (a non-positive term would otherwise drive `ear`
 * below `base` and return a negative period rate). `lockHeight` picks the interest
 * frame (see {@link priceDeposit}).
 */
export function computeDepositInterest(
  ccx: number,
  months: number,
  lockHeight?: number,
): DepositInterestEstimate {
  if (
    !Number.isFinite(ccx) ||
    ccx <= 0 ||
    !Number.isInteger(ccx) ||
    !Number.isFinite(months) ||
    months <= 0
  ) {
    return { interestCcx: 0, earPct: 0, eirPct: 0 };
  }

  const mCoin = 10 ** COIN_UNIT_PLACES;
  const atomic = ccx * mCoin;
  const termBlocks = months * DEPOSIT_MIN_TERM_BLOCK;

  const interestCcx = priceDeposit(atomic, termBlocks, lockHeight) / mCoin;

  const base = DEPOSIT_RATE_V3[getDepositTierIndex(ccx)];
  const ear = base + (Math.min(months, 12) - 1) * 0.001;
  const eir = (ear / 12) * months;

  return { interestCcx, earPct: ear * 100, eirPct: eir * 100 };
}
