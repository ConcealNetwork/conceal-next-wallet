import {
  type EncryptedWalletEnvelope,
  encodeAddress,
  type RawWalletV1,
  userKeysFromPriv,
} from "conceal-wallet-sdk";
import { clearPasskeyEnrollment, getPasskeyEnrollment } from "@/lib/auth/biometric-store";
import { signalUnlockRemoved } from "@/lib/auth/platform-unlock";
import { resolveCreationHeight } from "@/lib/config/height-at-version";
import {
  omitMnemonic,
  openEncryptedWallet,
  parseEncryptedWalletJson,
  saveEncryptedWallet,
  stringifyEncryptedWallet,
} from "@/lib/services/real-sdk/envelope";
import { mapWalletInfo } from "@/lib/services/real-sdk/mappers";
import { dropExpiredTtl, readReceivedRecords } from "@/lib/services/real-sdk/messages-store";
import {
  blobOpensWith,
  discardPaused,
  drainPaused,
  setPersistPaused,
  withArgonMutex,
  writeWalletBlob,
} from "@/lib/services/real-sdk/persistence";
import { ensureSdkReady } from "@/lib/services/real-sdk/ready";
import {
  activeWalletId,
  adopt,
  buildDaemon,
  disconnect as disconnectRuntime,
  flushSyncCheckpoint as flushCheckpointRuntime,
  friendlyMessage,
  getRuntime,
  hasUnlockedRuntime,
  listWalletMetas,
  nodeUrlFromRaw,
  removeAllStoredWallets,
  removeStoredWallet,
  removeWalletById,
  renameWallet as renameWalletRuntime,
  requireRuntime,
  hasStoredWallet as runtimeHasStoredWallet,
  switchActiveWallet,
  sync,
  syncRuntime,
  unlockedNonActiveRuntimes,
  unlock as unlockRuntime,
} from "@/lib/services/real-sdk/runtime";
import { hasCoordination, runtimeId } from "@/lib/services/real-sdk/runtime-registry";
import {
  type BuiltWallet,
  buildFromMnemonic,
  buildFromSpendKey,
  buildNewWallet,
  buildViewOnly,
  mnemonicFromSpendKey,
} from "@/lib/services/real-sdk/wallet-build";
import { decodeWalletQr } from "@/lib/services/real-sdk/wallet-qr";
import {
  getActiveWalletStorage,
  takeWalletsIndexRecoveryNotice,
} from "@/lib/services/real-sdk/wallets-index";
import type {
  DownloadWalletBackupInput,
  ExportWalletData,
  FinalizeCreateWalletInput,
  ImportWalletInput,
  PreviewKeysInput,
  WalletService,
} from "@/lib/services/wallet.service";
import type { SecondaryWalletStatus, WalletInfo, WalletSummary } from "@/lib/types";
import { backupDownloadFilename } from "@/lib/ui/download-json-file";

/** In-flight create draft (between `prepareCreateWallet` and `finalizeCreateWallet`). */
let pendingDraft: BuiltWallet | null = null;
/** Mnemonic for the just-created/restored wallet, surfaced once for the export screen. */
let createdMnemonic: string | null = null;

/** Max UTF-8 bytes for a new local Envelope-3 password (SDK write cap). */
const MAX_LOCAL_PW = 1024;

/** Reject oversize new-local passwords with a distinct too-long error. */
function assertLocalPw(password: string): void {
  if (new TextEncoder().encode(password).length > MAX_LOCAL_PW) {
    throw new Error("Password is too long.");
  }
}

/** Map SDK encrypt RangeError to the distinct too-long error (no raw RangeError text). */
function mapPwError(error: unknown): never {
  if (error instanceof RangeError && /password UTF-8 length/i.test(error.message)) {
    throw new Error("Password is too long.");
  }
  throw error;
}

/**
 * Best-effort passkey clear after password assign — must not throw / fail the op.
 * @see wallet-change-password spec
 */
async function clearPasskeysSafe(walletId: string): Promise<void> {
  try {
    const enrollment = getPasskeyEnrollment(walletId);
    clearPasskeyEnrollment(walletId);
    if (!enrollment) return;
    for (const cred of enrollment.credentials) {
      try {
        await signalUnlockRemoved(cred.credentialId);
      } catch {
        // Best-effort provider cleanup.
      }
    }
  } catch {
    // Clear must never fail changePassword after assign.
  }
}

/** Long hex runs in an error likely carry key material — never surface them. */
const SENSITIVE_ERROR_PATTERN = /[0-9a-fA-F]{32,}/;

/** Map any import failure to a user-safe Error (drop messages that could leak keys). */
function toFriendlyImportError(error: unknown): Error {
  const message = friendlyMessage(error);
  if (message && !SENSITIVE_ERROR_PATTERN.test(message)) {
    return new Error(message);
  }
  return new Error("Couldn't import this wallet — double-check the details and try again.");
}

/** Sync the open runtime once and return the mapped {@link WalletInfo}. */
async function syncedInfo(): Promise<WalletInfo> {
  const networkHeight = await sync();
  return mapWalletInfo(requireRuntime(), networkHeight);
}

/**
 * Map the just-unlocked runtime's CURRENT (seeded) state immediately, WITHOUT
 * waiting for a chain scan — so opening a wallet never blocks on sync. An existing
 * wallet is seeded from its legacy blob, so the returned balance is already correct
 * as of `lastHeight`; the shell's `getWalletInfo`/live-sync then closes the
 * `lastHeight`→tip gap in the background (the `WalletSyncingBanner` reflects it).
 * Only a single cheap `getHeight` is awaited, to mark the wallet as syncing.
 */
async function openedInfo(): Promise<WalletInfo> {
  const rt = requireRuntime();
  const networkHeight = await safeNetworkHeight();
  return mapWalletInfo(rt, networkHeight);
}

/** A best-effort current network height for a clamp (falls back to a large bound). */
async function safeNetworkHeight(): Promise<number> {
  const rt = getRuntime();
  try {
    const daemon = rt ? rt.daemon : buildDaemon(nodeUrlFromRaw(freshOptionsRaw()));
    return await daemon.getHeight();
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

export const realSdkWalletService: WalletService = {
  async getWalletInfo(): Promise<WalletInfo> {
    await ensureSdkReady();
    // Kick off a catch-up scan but DON'T block on it (coalesced): the shell polls this
    // every few seconds, and syncOnce now publishes `scannedHeight` per batch, so each
    // poll reads the scan's live progress — `currentHeight` climbs block-by-block during
    // a long initial sync or a height-reset re-scan instead of freezing until it ends.
    void sync().catch((error) => console.warn("Background wallet sync failed:", error));
    return openedInfo();
  },

  async refreshWallet(): Promise<WalletInfo> {
    await ensureSdkReady();
    return syncedInfo();
  },

  async hasStoredWallet(): Promise<boolean> {
    await ensureSdkReady();
    return runtimeHasStoredWallet();
  },

  async openWallet(input): Promise<WalletInfo> {
    await ensureSdkReady();
    if (!input?.password) {
      throw new Error("Password is required to open a stored wallet.");
    }
    createdMnemonic = null;
    await unlockRuntime(input.password);
    // Open instantly from seeded state; the shell syncs the gap in the background.
    return openedInfo();
  },

  async prepareCreateWallet() {
    await ensureSdkReady();
    // Seed the draft at the current tip so a new wallet doesn't rescan history.
    const creationHeight = await tipOrPinnedHeight();
    pendingDraft = buildNewWallet(creationHeight);
    return {
      mnemonic: pendingDraft.mnemonic ?? "",
      address: pendingDraft.address,
    };
  },

  async finalizeCreateWallet(input: FinalizeCreateWalletInput): Promise<WalletInfo> {
    await ensureSdkReady();
    if (pendingDraft === null) {
      throw new Error("No wallet draft found. Start creation again.");
    }
    if (!input.password) {
      throw new Error("Password is required to finalize wallet creation.");
    }
    assertLocalPw(input.password);
    const draft = pendingDraft;
    pendingDraft = null;
    createdMnemonic = draft.mnemonic ?? null;
    // One-shot reveal kept in createdMnemonic; long-lived account must not retain phrase.
    const account = omitMnemonic({
      address: draft.address,
      keys: {
        spend: { sec: draft.keys.priv.spend, pub: draft.keys.pub.spend },
        view: { sec: draft.keys.priv.view, pub: draft.keys.pub.view },
      },
      mnemonic: draft.mnemonic,
    });
    try {
      await adopt({
        raw: draft.raw,
        keys: draft.keys,
        password: input.password,
        label: input.label,
      });
    } catch (error) {
      mapPwError(error);
    }
    requireRuntime().account = account;
    // A new wallet is seeded at ~the current tip, so there's little to catch up (just a brief banner
    // if the tip advanced while the user was on the create screen) — return instantly from seeded
    // state rather than awaiting a sync (consistent with import/open; never blocks).
    return openedInfo();
  },

  async abortCreateWallet() {
    pendingDraft = null;
  },

  async deleteStoredWallet() {
    await ensureSdkReady();
    await disconnectRuntime();
    await removeStoredWallet();
    createdMnemonic = null;
  },

  async panicWipe() {
    await ensureSdkReady();
    // Drop every cached runtime and settle in-flight persists before the erase so a
    // mid-flight sync cannot rewrite the blob, then erase EVERY wallet's keyspace and
    // the registry — a non-active wallet must not survive an "erase everything".
    // @see lib/services/real-sdk/persistence.ts
    try {
      await removeAllStoredWallets();
    } catch (error) {
      throw new Error(
        `Panic wipe did not complete — some local data may remain. ${friendlyMessage(error)}`,
      );
    }
    createdMnemonic = null;
  },

  async importWallet(input: ImportWalletInput): Promise<WalletInfo> {
    await ensureSdkReady();
    createdMnemonic = null;
    if (input.method === "open") {
      await unlockRuntime(input.password);
      // Open instantly from seeded state; the shell syncs the gap in the background.
      return openedInfo();
    }

    // Restore from an encrypted backup: backup `password` opens the file only;
    // adopt under `newPassword` as freshly salted Envelope 3. Source file is never written.
    if (input.method === "file") {
      try {
        if (!input.newPassword) {
          throw new Error("A new local password is required to import a wallet file.");
        }
        assertLocalPw(input.newPassword);
        // Strip a UTF-8 BOM + surrounding whitespace from BOTH branches \u2014 a string
        // read via FileReader.readAsText can carry a leading \uFEFF too.
        const decoded =
          typeof input.file === "string" ? input.file : new TextDecoder().decode(input.file);
        const text = decoded.replace(/^\uFEFF/, "").trim();
        const envelope = parseEncryptedWalletJson(text);
        if (envelope === null) {
          throw new Error("The selected file is not valid JSON.");
        }
        const opened = openEncryptedWallet(envelope as EncryptedWalletEnvelope, input.password);
        if (opened === null) {
          throw new Error("Invalid wallet file or password.");
        }
        try {
          await adopt({
            raw: opened.raw,
            keys: opened.keys,
            password: input.newPassword,
            label: input.label,
          });
        } catch (error) {
          mapPwError(error);
        }
        // Land in the wallet IMMEDIATELY from the adopted (seeded) state; the shell's live-sync
        // closes the gap to the tip in the background (WalletSyncingBanner). Awaiting a full
        // `syncedInfo()` here froze the import on "Importing…" for the entire mainnet catch-up.
        return openedInfo();
      } catch (error) {
        throw toFriendlyImportError(error);
      }
    }

    try {
      let built: BuiltWallet;
      switch (input.method) {
        case "mnemonic":
          built = buildFromMnemonic(
            input.mnemonic,
            await importCreationHeight(input),
            input.language === "auto" ? undefined : input.language,
          );
          createdMnemonic = built.mnemonic ?? null;
          break;
        case "keys":
          built = input.viewOnly
            ? buildViewOnly(input.address, input.privateViewKey, await importCreationHeight(input))
            : buildFromSpendKey(
                input.privateSpendKey,
                input.privateViewKey,
                await importCreationHeight(input),
              );
          break;
        case "qr": {
          const decoded = decodeWalletQr(input.payload);
          const height = await clampScanHeight(decoded.height);
          if (decoded.mnemonicSeed) {
            built = buildFromMnemonic(decoded.mnemonicSeed, height);
            createdMnemonic = built.mnemonic ?? null;
          } else if (decoded.spendKey) {
            built = buildFromSpendKey(decoded.spendKey, decoded.viewKey, height);
          } else if (decoded.viewKey && decoded.address) {
            built = buildViewOnly(decoded.address, decoded.viewKey, height);
          } else {
            throw new Error("Unsupported QR wallet payload.");
          }
          break;
        }
        default:
          throw new Error("This import method is not supported by the SDK engine.");
      }
      assertLocalPw(input.password);
      try {
        await adopt({
          raw: built.raw,
          keys: built.keys,
          password: input.password,
          label: input.label,
        });
      } catch (error) {
        mapPwError(error);
      }
      // Seed/QR mnemonic imports: capture for one-shot reveal, strip from long-lived account.
      if (built.mnemonic) {
        createdMnemonic = built.mnemonic;
        requireRuntime().account = omitMnemonic({
          address: built.address,
          keys: {
            spend: { sec: built.keys.priv.spend, pub: built.keys.pub.spend },
            view: { sec: built.keys.priv.view, pub: built.keys.pub.view },
          },
          mnemonic: built.mnemonic,
        });
      }
      // Land in the wallet immediately; the background live-sync catches up from the creation
      // height (mnemonic/keys/qr start with zero balance + a syncing banner, not a frozen screen).
      return openedInfo();
    } catch (error) {
      throw toFriendlyImportError(error);
    }
  },

  async previewKeys(input: PreviewKeysInput) {
    await ensureSdkReady();
    const spend = input.spendKey.trim();
    let view = (input.viewKey ?? "").trim();
    if (view === "") {
      const { crypto } = await import("conceal-wallet-sdk");
      view = crypto.generateKeys(crypto.cnFastHash(spend)).sec;
    }
    const keys = userKeysFromPriv(spend, view);
    return { address: encodeAddress(keys.pub.spend, keys.pub.view), viewKey: view };
  },

  async exportWallet(): Promise<ExportWalletData> {
    await ensureSdkReady();
    const rt = requireRuntime();
    if (rt.viewOnly) {
      // A view-only wallet has no spend secret / mnemonic to export.
      return {
        address: rt.account.address,
        mnemonic: "",
        spendKey: "",
        viewKey: rt.account.keys.view.sec,
        creationHeight: Math.max(0, Number(rt.raw.creationHeight ?? 0) || 0),
      };
    }
    const spendKey = rt.account.keys.spend.sec;
    const mnemonic = createdMnemonic || mnemonicFromSpendKey(spendKey);
    return {
      address: rt.account.address,
      mnemonic,
      spendKey,
      viewKey: rt.account.keys.view.sec,
      creationHeight: Math.max(0, Number(rt.raw.creationHeight ?? 0) || 0),
    };
  },

  async exportWalletPdf() {
    const data = await this.exportWallet();
    const { downloadWalletExportPdf } = await import("@/lib/ui/wallet-export-pdf");
    const filename = await downloadWalletExportPdf(data);
    return { filename };
  },

  async downloadWalletBackup(input: DownloadWalletBackupInput) {
    await ensureSdkReady();
    const rt = requireRuntime();
    if (!input.password) {
      throw new Error("Password is required to download a backup.");
    }
    // Verify the supplied password decrypts the stored wallet before exporting.
    const ok = await this.verifyPassword(input.password);
    if (!ok) {
      throw new Error("Invalid password.");
    }
    // Drop expired TTL message bodies before encrypting so a wallet.json backup
    // never carries mempool-only messages past their expiry.
    const ttlDrop = dropExpiredTtl(rt.raw);
    if (ttlDrop.changed) {
      rt.raw = ttlDrop.raw;
    }
    // Persist + encrypt under the Argon2 mutex (Encrypting… UX waits here).
    return withArgonMutex(async () => {
      await writeWalletBlob(rt, rt.password);
      let envelope: ReturnType<typeof saveEncryptedWallet>;
      try {
        envelope = saveEncryptedWallet(rt.raw, input.password);
      } catch (error) {
        mapPwError(error);
      }
      return {
        filename: backupDownloadFilename(input.filename),
        json: stringifyEncryptedWallet(envelope),
      };
    });
  },

  async changePassword(input) {
    await ensureSdkReady();
    const rt = requireRuntime();
    if (!input.currentPassword || !input.newPassword) {
      throw new Error("Both the current and new password are required.");
    }
    assertLocalPw(input.newPassword);

    const id = runtimeId(rt);
    let hardInconsistent = false;
    let assigned = false;

    try {
      await withArgonMutex(async () => {
        setPersistPaused(id, true);
        const storage = rt.storage ?? (await getActiveWalletStorage());

        // Verify current via lock-free typed parse/open (not the service helper).
        const stored = await storage.getItem("wallet");
        if (stored === null) {
          throw new Error("Current password is incorrect.");
        }
        let currentOk = false;
        try {
          const text = stored.replace(/^\uFEFF/, "").trim();
          const envelope = parseEncryptedWalletJson(text);
          currentOk =
            envelope !== null &&
            openEncryptedWallet(envelope as EncryptedWalletEnvelope, input.currentPassword) !==
              null;
        } catch {
          currentOk = false;
        }
        if (!currentOk) {
          throw new Error("Current password is incorrect.");
        }

        // Encrypt+write with newPassword as explicit arg — do NOT assign rt.password first.
        try {
          await writeWalletBlob(rt, input.newPassword);
        } catch (error) {
          mapPwError(error);
        }

        // Verify reopen FROM STORAGE with newPassword.
        if (!(await blobOpensWith(storage, input.newPassword))) {
          // Keep old rt.password; do NOT drain yet — verified rollback with old password.
          try {
            await writeWalletBlob(rt, input.currentPassword);
            if (!(await blobOpensWith(storage, input.currentPassword))) {
              throw new Error("rollback reopen failed");
            }
          } catch {
            // Failed rollback → discard queue only (keep pause while mutex held).
            discardPaused(id);
            hardInconsistent = true;
            throw new Error(
              "Wallet blob is inconsistent after a failed password change. Unlock may require the new password.",
            );
          }
          throw new Error(
            "Password change failed — storage could not be verified with the new password.",
          );
        }

        // Last in-memory commit.
        rt.password = input.newPassword;
        assigned = true;
      });
    } finally {
      // Release order: mutex already dropped → clear pause → drain (or not).
      // Never await drain while holding either lock. Hard-inconsistent: clear pause
      // only here (after mutex), discard any stragglers, never drain/write.
      // If delete/lock dropped coordination mid-flight, paused waiters were already
      // rejected on drop — do not recreate an empty entry via coordinationFor.
      if (hasCoordination(id)) {
        if (hardInconsistent) {
          discardPaused(id);
          setPersistPaused(id, false);
        } else {
          setPersistPaused(id, false);
          await drainPaused(id);
        }
      }
    }

    if (!assigned) {
      throw new Error("Password change failed.");
    }
    // Best-effort passkey clear AFTER both locks are released — a hung Cordova/
    // WebAuthn signal must never wedge persistPaused or the Argon2 FIFO.
    void clearPasskeysSafe(id);
    return { ok: true as const };
  },

  async verifyPassword(password) {
    await ensureSdkReady();
    if (!password) return false;
    // Verify against the ACTIVE wallet's keyspace (#95). Typed parse only —
    // never ad-hoc parse of ciphertext; device migrate stays in openStoredWallet.
    const stored = await (await getActiveWalletStorage()).getItem("wallet");
    if (stored === null) return false;
    try {
      const text = stored.replace(/^\uFEFF/, "").trim();
      const envelope = parseEncryptedWalletJson(text);
      if (envelope === null) return false;
      return openEncryptedWallet(envelope as EncryptedWalletEnvelope, password) !== null;
    } catch {
      return false;
    }
  },

  async listWallets(): Promise<WalletSummary[]> {
    await ensureSdkReady();
    const [metas, active] = await Promise.all([listWalletMetas(), activeWalletId()]);
    // `balanceTotal` is intentionally omitted: non-active wallets are locked, so
    // their balance isn't loaded. The switcher shows the active wallet's balance
    // from the live `getWalletInfo` instead.
    return metas.map((meta) => ({
      id: meta.id,
      label: meta.label,
      ...(meta.address ? { address: meta.address } : {}),
      isActive: meta.id === active,
    }));
  },

  async switchWallet(id: string): Promise<WalletInfo | null> {
    await ensureSdkReady();
    pendingDraft = null;
    createdMnemonic = null;
    // Set the active id (instant when the target is already cached). switchActiveWallet
    // never locks/clears, so an already-unlocked target stays unlocked.
    await switchActiveWallet(id);
    if (!hasUnlockedRuntime(id)) {
      // Not cached — the caller must unlock the target in place. Returning null (not
      // throwing) lets the UI distinguish "needs unlock" from a hard failure.
      return null;
    }
    // Cached → map the (already-synced) active runtime immediately. The shell's
    // live-sync then advances any gap in the background, like a fresh open.
    return mapWalletInfo(requireRuntime(), await safeNetworkHeight());
  },

  async renameWallet(id: string, label: string): Promise<void> {
    await ensureSdkReady();
    const trimmed = label.trim();
    if (!trimmed) {
      throw new Error("A wallet name is required.");
    }
    await renameWalletRuntime(id, trimmed);
  },

  async deleteWallet(id: string): Promise<void> {
    await ensureSdkReady();
    await removeWalletById(id);
    createdMnemonic = null;
  },

  async syncSecondaryWallets(): Promise<SecondaryWalletStatus[]> {
    await ensureSdkReady();
    const entries = unlockedNonActiveRuntimes();
    if (entries.length === 0) return [];
    const [metas, active] = await Promise.all([listWalletMetas(), activeWalletId()]);
    const labelById = new Map(metas.map((meta) => [meta.id, meta.label]));
    const networkHeight = await safeNetworkHeight();

    const statuses: SecondaryWalletStatus[] = [];
    for (const { id, runtime: rt } of entries) {
      // The snapshot can go stale mid-loop: a wallet may have become active (it now syncs in
      // the foreground — notifying for it would alert the wallet the user is viewing) or been
      // locked/removed (its keys are gone; don't keep scanning it). Re-check the live state
      // before AND after the scan (#108 review — GLM/Gemini/Codex).
      if (id === active || !hasUnlockedRuntime(id)) continue;
      try {
        // Bound to THIS runtime (never `requireRuntime()`), so a foreground wallet switch
        // mid-loop can't redirect the scan into the wrong keyspace.
        await syncRuntime(rt);
        if (!hasUnlockedRuntime(id)) continue; // locked during the scan — don't surface it
        statuses.push({
          id,
          label: labelById.get(id) ?? "",
          balanceTotal: mapWalletInfo(rt, networkHeight).balanceTotal,
          receivedCount: readReceivedRecords(rt.raw).length,
        });
      } catch {
        // Best-effort per wallet — one wallet's daemon error must not abort the others.
      }
    }
    return statuses;
  },

  takeRegistryRecoveryNotice(): boolean {
    return takeWalletsIndexRecoveryNotice();
  },

  async disconnect() {
    pendingDraft = null;
    createdMnemonic = null;
    await disconnectRuntime();
  },

  async flushSyncCheckpoint() {
    await flushCheckpointRuntime();
  },
};

/** A minimal blob carrying default options — used only to resolve the default node URL. */
function freshOptionsRaw(): RawWalletV1 {
  const rt = getRuntime();
  if (rt) return rt.raw;
  return {
    deposits: [],
    withdrawals: [],
    transactions: [],
    lastHeight: 0,
    nonce: "",
    options: { customNode: false, nodeUrl: "" },
  };
}

/**
 * The current daemon tip, or the pinned release height when `getheight` fails or
 * returns nothing usable — never 0 while the pin is set (no genesis scan).
 */
async function tipOrPinnedHeight(): Promise<number> {
  let daemonHeight: number | undefined;
  try {
    daemonHeight = await buildDaemon(nodeUrlFromRaw(freshOptionsRaw())).getHeight();
  } catch {
    daemonHeight = undefined;
  }
  return resolveCreationHeight(daemonHeight);
}

/** Clamp a requested scan height to `[0, networkTip]`; default to the current tip. */
async function clampScanHeight(requested: number | undefined): Promise<number> {
  if (requested === undefined) {
    // Default to the current tip (a fresh import starts scanning from "now").
    try {
      return await buildDaemon(nodeUrlFromRaw(freshOptionsRaw())).getHeight();
    } catch {
      return 0;
    }
  }
  if (requested < 0) return 0;
  return Math.min(requested, await safeNetworkHeight());
}

/** Clamp a requested import scan height to `[0, networkHeight]`. */
async function importCreationHeight(input: ImportWalletInput): Promise<number> {
  const requested =
    "scanHeight" in input && typeof input.scanHeight === "number" ? input.scanHeight : undefined;
  return clampScanHeight(requested);
}
