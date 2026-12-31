// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createAccount, createWalletState, type RawWalletV1 } from "conceal-wallet-sdk";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Deposit quotes price at the prospective lock height. `/getheight` is a block count
 * (top index + 1), which is already the first block that can include a new deposit.
 */

function emptyRaw(): RawWalletV1 {
  return { deposits: [], withdrawals: [], transactions: [], lastHeight: 0, nonce: "", options: {} };
}

async function previewAt(daemonHeight: number, amount: number, durationMonths: number) {
  const alice = createAccount("english");
  const daemon = { nodeUrl: "https://node.test/", getHeight: () => Promise.resolve(daemonHeight) };
  const runtimeMod = await import("@/lib/services/real-sdk/runtime");
  runtimeMod._setRuntimeForTest({
    account: alice,
    raw: emptyRaw(),
    state: { ...createWalletState(alice), scannedHeight: daemonHeight },
    // biome-ignore lint/suspicious/noExplicitAny: minimal daemon stub for the test
    daemon: daemon as any,
    password: "pw",
    viewOnly: false,
  });
  const { realSdkDepositService } = await import("@/lib/services/real-sdk/deposit.service");
  return realSdkDepositService.previewCreateDeposit({ amount, durationMonths });
}

afterEach(async () => {
  const { _setRuntimeForTest } = await import("@/lib/services/real-sdk/runtime");
  _setRuntimeForTest(null);
});

describe("previewCreateDeposit lock height", () => {
  it("quotes v3 when the next block is the last pre-V9 block", async () => {
    const quote = await previewAt(2_249_999, 20_001, 12);
    expect(quote.interestCcx).toBe(1_200.059904);
  });

  it("quotes v4 when the next block is the V9 block", async () => {
    const quote = await previewAt(2_250_000, 20_001, 12);
    expect(quote.interestCcx).toBe(1_200.06);
  });

  it.each([0, Number.NaN, Number.MAX_SAFE_INTEGER])(
    "quotes v4 (UPGRADE_HEIGHT_V9) when the height is unknown (%s)",
    async (daemonHeight) => {
      const quote = await previewAt(daemonHeight, 20_001, 12);
      expect(quote.interestCcx).toBe(1_200.06);
    },
  );
});

describe("no sentinel lock height", () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.(ts|tsx)$/.test(name) ? [path] : [];
    });
  }

  it("keeps far-future lock heights out of app code", () => {
    const roots = ["lib", "app", "components"].map((dir) => join(process.cwd(), dir));
    const offenders = roots
      .flatMap(sources)
      .filter((path) => /999_?999_?999/.test(readFileSync(path, "utf8")));
    expect(offenders).toEqual([]);
  });
});
