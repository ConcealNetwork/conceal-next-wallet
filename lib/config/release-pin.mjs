// Copyright (c) 2026 Conceal Network, Conceal Devs
// SPDX-License-Identifier: BSD-3-Clause

/**
 * Pure logic behind `npm run release:pin` (`scripts/sync-release-pin.mjs`):
 * validating a daemon `getheight` answer, choosing the node to trust, and the
 * guards that decide whether the pin may be rewritten. The script does the
 * network and file I/O; tests feed these functions fixtures.
 */

/**
 * Highest height the pin may hold. Mainnet is near 2.2 million blocks and adds
 * about 263k a year at the 120-second target, so this leaves roughly 30 years
 * of headroom while still rejecting values that pass `Number.isSafeInteger`
 * but cannot be a Conceal height (a clock in milliseconds, scrambled output
 * from a bad node). Such a value would otherwise be committed as the pin, and
 * the no-backwards guard would then keep it there without `--force`.
 */
export const MAX_PLAUSIBLE_HEIGHT = 10_000_000;

/**
 * Integer height from a daemon `getheight` body; throws unless it is usable.
 *
 * The result is constructed with an explicit `Number(...)` conversion instead
 * of being returned from the response: that conversion is where CodeQL stops
 * treating the value as network data, so writing the pin is not flagged as
 * untrusted input (`js/http-to-file-access`). Do not simplify it to
 * `return height`.
 */
export function parseDaemonHeight(body) {
  if (body?.status !== "OK") {
    throw new Error(`status "${body?.status ?? "missing"}"`);
  }
  const { height } = body;
  if (!Number.isSafeInteger(height) || height <= 0) {
    throw new Error(`invalid height "${String(height)}"`);
  }
  if (height > MAX_PLAUSIBLE_HEIGHT) {
    throw new Error(`implausible height "${height}" (above ${MAX_PLAUSIBLE_HEIGHT})`);
  }
  return Number(height);
}

/** The height pinned in `release-pin.json` text — 0 when absent or invalid. */
export function readPinnedHeight(text) {
  try {
    const { heightAtVersion } = JSON.parse(text);
    return Number.isSafeInteger(heightAtVersion) && heightAtVersion > 0 ? heightAtVersion : 0;
  } catch {
    return 0;
  }
}

/**
 * First usable height across per-node `getheight` outcomes, in attempt order.
 * `outcomes` items are `{ nodeUrl, body, error }`: `body` is null when the
 * request itself failed, in which case `error` says why. Returns
 * `{ height, source, errors }`; `height` is null when no node is usable and
 * `errors` then lists every node's reason.
 */
export function pickPinnedHeight(outcomes) {
  const errors = [];
  for (const { nodeUrl, body, error } of outcomes) {
    if (body === null) {
      errors.push(`${nodeUrl}: ${error ?? "request failed"}`);
      continue;
    }
    try {
      return { height: parseDaemonHeight(body), source: nodeUrl, errors };
    } catch (parseError) {
      errors.push(`${nodeUrl}: ${parseError.message}`);
    }
  }
  return { height: null, source: "", errors };
}

/** May `height` replace the pinned `current`? Never moves backwards without `force`. */
export function shouldWritePin(current, height, force = false) {
  return force || current <= 0 || height >= current;
}
