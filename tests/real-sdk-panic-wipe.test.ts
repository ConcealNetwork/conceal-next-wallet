// Copyright (c) 2026 Conceal Network, Conceal Devs
// SPDX-License-Identifier: BSD-3-Clause

// @vitest-environment node
import { createAccount, createWalletState, type RawWalletV1 } from "conceal-wallet-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { coinbaseTxsFor } from "./test-helpers";

/**
 * "Erase everything" (panic wipe) must erase EVERY wallet on the device. It used
 * to run the active-wallet delete path, so each non-active wallet's encrypted
 * envelope survived in IndexedDB and the registry kept listing it.
 *
 * Runs in the `node` environment (in-memory storage adapter), like the other
 * real-sdk lifecycle tests.
 */

type Account = ReturnType<typeof createAccount>;

function userKeysOf(account: Account) {
  return {
    pub: { spend: account.keys.spend.pub, view: account.keys.view.pub },
    priv: { spend: account.keys.spend.sec, view: account.keys.view.sec },
  };
}

function rawFor(account: Account): RawWalletV1 {
  return {
    deposits: [],
    withdrawals: [],
    transactions: [],
    lastHeight: 0,
    nonce: "",
    keys: userKeysOf(account),
    creationHeight: 0,
    options: {},
  };
}

function hangDaemon(gate: Promise<void>, onEnter: () => void) {
  const height = 30;
  return {
    nodeUrl: "https://node.test/",
    getHeight: () => Promise.resolve(height),
    getNodeFeeAddress: () => Promise.resolve(""),
    sendRawTransaction: () => Promise.resolve({ status: "OK" }),
    getRandomOuts: () => Promise.resolve([]),
    getWalletSyncData: async (start: number, end: number) => {
      onEnter();
      await gate;
      return coinbaseTxsFor(start, end);
    },
    getTransactionsPool: async () => {
      await gate;
      return [];
    },
  };
}

async function reset() {
  const storage = await import("@/lib/services/real-sdk/storage");
  const index = await import("@/lib/services/real-sdk/wallets-index");
  const runtime = await import("@/lib/services/real-sdk/runtime");
  runtime.lock();
  await index._clearWalletsIndex();
  const raw = storage.getSdkWalletStorage();
  for (const key of await raw.keys()) await raw.removeItem(key);
  storage._resetSdkWalletStorage();
}

beforeEach(reset);
afterEach(reset);

/** Adopt three wallets; the last one adopted is the active runtime. */
async function adoptThree() {
  const runtime = await import("@/lib/services/real-sdk/runtime");
  for (const label of ["Main", "Savings", "Holiday"]) {
    const account = createAccount("english");
    await runtime.adopt({ raw: rawFor(account), keys: userKeysOf(account), password: "pw", label });
  }
  const metas = await runtime.listWalletMetas();
  if (metas.length !== 3) throw new Error("expected three registered wallets");
  return { runtime, metas };
}

describe("real-sdk panic wipe — every wallet is erased", () => {
  it("erases the active wallet, every non-active wallet, and the registry", async () => {
    const index = await import("@/lib/services/real-sdk/wallets-index");
    const storage = await import("@/lib/services/real-sdk/storage");
    const { realSdkWalletService } = await import("@/lib/services/real-sdk/wallet.service");
    const { runtime, metas } = await adoptThree();
    const [main, savings, holiday] = metas;
    if (!main || !savings || !holiday) throw new Error("expected three metas");
    expect(runtime.getRuntime()?.id).toBe(holiday.id); // the non-default wallet is active

    // Precondition: one encrypted envelope per wallet, all in the one SDK store.
    for (const meta of metas) {
      expect(await index.storageForWallet(meta).getItem("wallet")).not.toBeNull();
    }
    expect(await storage.getSdkWalletStorage().getItem("wallets-index")).not.toBeNull();

    await realSdkWalletService.panicWipe();

    for (const meta of metas) {
      // Non-active wallets' envelopes must not survive the wipe.
      expect(await index.storageForWallet(meta).getItem("wallet")).toBeNull();
      expect(await index.storageForWallet(meta).keys()).toEqual([]);
      expect(runtime.hasUnlockedRuntime(meta.id)).toBe(false);
    }
    expect(runtime.getRuntime()).toBeNull();
    // The registry record itself is gone — nothing is listed or recoverable.
    expect(await storage.getSdkWalletStorage().getItem("wallets-index")).toBeNull();
    expect((await index.readWalletsIndex()).wallets).toEqual([]);
    expect(await realSdkWalletService.listWallets()).toEqual([]);
    expect(await realSdkWalletService.hasStoredWallet()).toBe(false);
    // Nothing else lingers in the wallet store (no keyspaces, no outbox leftovers).
    expect((await storage.getSdkWalletStorage().keys()).sort()).toEqual([]);
  });

  it("erases a legacy bare wallet that has no registry record", async () => {
    const storage = await import("@/lib/services/real-sdk/storage");
    const index = await import("@/lib/services/real-sdk/wallets-index");
    const { realSdkWalletService } = await import("@/lib/services/real-sdk/wallet.service");

    // A pre-multi-wallet blob with no registry record at all, plus leftover outbox hex.
    await storage.getSdkWalletStorage().setItem("wallet", '{"data":[1,2],"nonce":"n"}');
    await storage.getSdkWalletStorage().setItem("outbox:deadbeef", "signed-hex");

    await realSdkWalletService.panicWipe();

    expect(await storage.getSdkWalletStorage().getItem("wallet")).toBeNull();
    expect(await storage.getSdkWalletStorage().getItem("outbox:deadbeef")).toBeNull();
    expect((await index.readWalletsIndex()).wallets).toEqual([]);
  });

  it("beats an in-flight sync on the active wallet: no envelope is rewritten after the wipe", async () => {
    const storage = await import("@/lib/services/real-sdk/storage");
    const index = await import("@/lib/services/real-sdk/wallets-index");
    const { realSdkWalletService } = await import("@/lib/services/real-sdk/wallet.service");
    const { runtime, metas } = await adoptThree();
    const activeRt = runtime.getRuntime();
    if (!activeRt) throw new Error("expected an active runtime");

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const enteredScan = new Promise<void>((resolve) => {
      entered = resolve;
    });
    activeRt.state = createWalletState(activeRt.account);
    // biome-ignore lint/suspicious/noExplicitAny: hang the scan until the wipe finishes
    activeRt.daemon = hangDaemon(gate, entered) as any;

    const syncPromise = runtime.syncRuntime(activeRt);
    await enteredScan;
    await realSdkWalletService.panicWipe();
    release();
    await syncPromise;
    await runtime.persistRuntime(activeRt);

    for (const meta of metas) {
      expect(await index.storageForWallet(meta).getItem("wallet")).toBeNull();
    }
    expect((await storage.getSdkWalletStorage().keys()).sort()).toEqual([]);
    expect((await index.readWalletsIndex()).wallets).toEqual([]);
  });
});
