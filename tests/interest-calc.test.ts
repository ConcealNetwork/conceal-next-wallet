import {
  COIN_UNIT_PLACES,
  calculateDepositInterest,
  DEPOSIT_HEIGHT_V5,
  DEPOSIT_MIN_TERM_BLOCK,
  UPGRADE_HEIGHT_V9,
} from "conceal-wallet-sdk";
import { describe, expect, it } from "vitest";
import {
  computeDepositInterest,
  getDepositTierIndex,
  priceDeposit,
  quoteLockHeight,
} from "@/lib/deposits/interest-calc";

const ATOMIC = 10 ** COIN_UNIT_PLACES;

describe("priceDeposit", () => {
  const amount = 20_001 * ATOMIC;
  const term = 12 * DEPOSIT_MIN_TERM_BLOCK;
  const v4 = calculateDepositInterest({ amount, term, lockHeight: UPGRADE_HEIGHT_V9 });

  it("prices a known height as given (no +1, no sentinel)", () => {
    expect(priceDeposit(amount, term, 2_249_999)).toBe(
      calculateDepositInterest({ amount, term, lockHeight: 2_249_999 }),
    );
    expect(priceDeposit(amount, term, 2_250_000)).toBe(v4);
  });

  it("is the one place that normalizes the height, so callers never pre-normalize", () => {
    const unknown = [undefined, 0, -1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER];
    for (const height of unknown) {
      expect(priceDeposit(amount, term, height)).toBe(v4);
    }
    expect(priceDeposit(amount, term, quoteLockHeight({ currentHeight: 0 }))).toBe(v4);
  });

  it("is what computeDepositInterest prices with", () => {
    for (const lockHeight of [undefined, 2_000_000, DEPOSIT_HEIGHT_V5 - 1]) {
      expect(computeDepositInterest(20_001, 12, lockHeight).interestCcx).toBe(
        priceDeposit(amount, term, lockHeight) / ATOMIC,
      );
    }
  });
});

describe("getDepositTierIndex", () => {
  it("bands by principal", () => {
    expect(getDepositTierIndex(0)).toBe(0);
    expect(getDepositTierIndex(9999)).toBe(0);
    expect(getDepositTierIndex(10000)).toBe(1);
    expect(getDepositTierIndex(19999)).toBe(1);
    expect(getDepositTierIndex(20000)).toBe(2);
  });
});

describe("computeDepositInterest", () => {
  it("returns a positive estimate for a valid principal + term", () => {
    const r = computeDepositInterest(1000, 12);
    expect(r.interestCcx).toBeGreaterThan(0);
    expect(r.earPct).toBeGreaterThan(0);
    expect(r.eirPct).toBeGreaterThan(0);
  });

  it("zeroes a non-whole / non-positive principal", () => {
    expect(computeDepositInterest(0, 12)).toEqual({ interestCcx: 0, earPct: 0, eirPct: 0 });
    expect(computeDepositInterest(-5, 12)).toEqual({ interestCcx: 0, earPct: 0, eirPct: 0 });
    expect(computeDepositInterest(10.5, 12)).toEqual({ interestCcx: 0, earPct: 0, eirPct: 0 });
  });

  it("zeroes a non-positive / non-finite term (never returns a negative rate)", () => {
    expect(computeDepositInterest(1000, 0)).toEqual({ interestCcx: 0, earPct: 0, eirPct: 0 });
    expect(computeDepositInterest(1000, -3)).toEqual({ interestCcx: 0, earPct: 0, eirPct: 0 });
    expect(computeDepositInterest(1000, Number.NaN)).toEqual({
      interestCcx: 0,
      earPct: 0,
      eirPct: 0,
    });
  });

  it("prices at the given lock height (v3 before V9, v4 from V9)", () => {
    expect(computeDepositInterest(20_001, 12, 2_249_999).interestCcx).toBe(1_200.059904);
    expect(computeDepositInterest(20_001, 12, 2_250_000).interestCcx).toBe(1_200.06);
  });

  it("previews v4 at UPGRADE_HEIGHT_V9 when the lock height is unknown", () => {
    const v4 = computeDepositInterest(20_001, 12, UPGRADE_HEIGHT_V9);
    expect(computeDepositInterest(20_001, 12)).toEqual(v4);
    for (const unknown of [0, -1, Number.NaN, Number.MAX_SAFE_INTEGER]) {
      expect(computeDepositInterest(20_001, 12, unknown)).toEqual(v4);
    }
  });

  it("keeps the EAR/EIR display on the v4 nominal rates", () => {
    const r = computeDepositInterest(20_001, 12, UPGRADE_HEIGHT_V9);
    expect(r.earPct).toBeCloseTo(6.0, 10);
    expect(r.eirPct).toBeCloseTo(6.0, 10);
  });

  it("never quotes 0 for a valid 1..12-month term below DEPOSIT_HEIGHT_V5", () => {
    const heights = [undefined, 2_000_000, UPGRADE_HEIGHT_V9, DEPOSIT_HEIGHT_V5 - 1];
    for (const lockHeight of heights) {
      for (let months = 1; months <= 12; months++) {
        for (const ccx of [1, 9_999, 10_000, 20_000, 1_000_000]) {
          expect(computeDepositInterest(ccx, months, lockHeight).interestCcx).toBeGreaterThan(0);
        }
      }
    }
  });
});

describe("quoteLockHeight", () => {
  it("uses the known network height (a block count = first includable block)", () => {
    expect(quoteLockHeight({ networkHeight: 2_250_000, currentHeight: 2_249_990 })).toBe(2_250_000);
  });

  it("falls back to the scanned height when the network height is unknown", () => {
    expect(quoteLockHeight({ networkHeight: 0, currentHeight: 2_100_000 })).toBe(2_100_000);
    expect(
      quoteLockHeight({ networkHeight: Number.MAX_SAFE_INTEGER, currentHeight: 2_100_000 }),
    ).toBe(2_100_000);
  });

  it("falls back to UPGRADE_HEIGHT_V9 when no height is known", () => {
    expect(quoteLockHeight(undefined)).toBe(UPGRADE_HEIGHT_V9);
    expect(quoteLockHeight({ networkHeight: 0, currentHeight: 0 })).toBe(UPGRADE_HEIGHT_V9);
    expect(quoteLockHeight({ networkHeight: Number.MAX_SAFE_INTEGER, currentHeight: 0 })).toBe(
      UPGRADE_HEIGHT_V9,
    );
  });
});
