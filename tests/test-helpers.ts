/**
 * Shared test helpers (not a test file — excluded from the `*.test.ts` run pattern).
 */
import { DaemonRequestError, type DaemonRequestErrorCode } from "conceal-wallet-sdk";

/** A typed SDK daemon failure on `sendrawtransaction`; `status` applies to `http` only. */
export function daemonError(code: DaemonRequestErrorCode, status?: number): DaemonRequestError {
  const path = "sendrawtransaction";
  return new DaemonRequestError(code, `Daemon request to "${path}" failed (${code}).`, {
    path,
    status,
    timeoutMs: code === "timeout" ? 10000 : undefined,
  });
}

/** The typed error the SDK daemon client throws when a request exceeds its timeout. */
export function daemonTimeout(): DaemonRequestError {
  return daemonError("timeout");
}

/**
 * A coinbase-shaped daemon tx (a single `gen` input) for each block in HALF-OPEN `[start, end)`.
 *
 * The real-mode sync now VERIFIES range coverage by forcing `include_miner_txs` on (every block
 * carries a coinbase = a universal coverage marker) — see `fetchVerifiedRange`. So a daemon mock
 * driving `syncOnce` must return a coinbase per block or coverage verification rightly throws.
 * These coinbases are filtered out before folding (a non-mining wallet), so they never affect
 * balances/messages — merge any owned/special txs alongside them.
 */
export function coinbaseTxsFor(start: number, end: number) {
  const out = [];
  for (let h = start; h < end; h++) {
    out.push({
      transaction: { extra: "", vout: [], vin: [{ gen: { height: h } }] },
      timestamp: 1_700_000_000 + h,
      outputIndexes: [],
      height: h,
      blockHash: "bb".repeat(32),
      hash: `cb${h}`,
      fee: 0,
    });
  }
  return out;
}
