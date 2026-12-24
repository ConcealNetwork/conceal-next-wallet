import type { SecondaryWalletStatus, WalletInfo, WalletSummary } from "@/lib/types";

export type FinalizeCreateWalletInput = {
  password: string;
  /** Optional wallet label (multi-wallet #95); defaults applied by the engine. */
  label?: string;
};

export type PrepareCreateWalletResult = {
  mnemonic: string;
  address: string;
};

export type OpenWalletInput = {
  password?: string;
  label?: string;
};

export type ImportWalletInput =
  | {
      method: "mnemonic";
      mnemonic: string;
      password: string;
      scanHeight?: number;
      language?: string;
      label?: string;
    }
  | {
      method: "keys";
      address: string;
      viewOnly: boolean;
      privateViewKey: string;
      privateSpendKey: string;
      password: string;
      scanHeight?: number;
      label?: string;
    }
  | {
      method: "file";
      file: ArrayBuffer | string;
      /** Backup password — opens the selected Envelope 1/2/3 file only. */
      password: string;
      /** New local password — first persist is freshly salted Envelope 3. */
      newPassword: string;
      label?: string;
    }
  | { method: "qr"; payload: string; password: string; label?: string }
  | { method: "open"; password: string; label?: string };

export type PreviewKeysInput = {
  spendKey: string;
  viewKey?: string;
};

export type PreviewKeysResult = {
  address: string;
  viewKey: string;
};

export type ExportWalletData = {
  address: string;
  mnemonic: string;
  spendKey: string;
  viewKey: string;
  creationHeight: number;
};

export type DownloadWalletBackupInput = {
  filename: string;
  password: string;
};

export type DownloadWalletBackupResult = {
  filename: string;
  /** Backup file text, written as-is (real: SDK `stringifyEncryptedWallet`). */
  json: string;
};

export interface WalletService {
  getWalletInfo(): Promise<WalletInfo>;
  refreshWallet(): Promise<WalletInfo>;
  hasStoredWallet(): Promise<boolean>;
  openWallet(input?: OpenWalletInput): Promise<WalletInfo>;
  prepareCreateWallet(): Promise<PrepareCreateWalletResult>;
  finalizeCreateWallet(input: FinalizeCreateWalletInput): Promise<WalletInfo>;
  deleteStoredWallet(): Promise<void>;
  /**
   * Panic wipe: erase EVERY stored wallet on the device (all keyspaces + the wallet
   * registry, not just the active one) and all persisted wallet-engine state
   * (settings, custom node, …), terminating any sync workers. The UI layer
   * additionally clears mode-agnostic local data (tx notes, prefs).
   */
  panicWipe(): Promise<void>;
  abortCreateWallet(): Promise<void>;
  importWallet(input: ImportWalletInput): Promise<WalletInfo>;
  /** Derive the public address (and effective view key) from a spend key, locally. */
  previewKeys(input: PreviewKeysInput): Promise<PreviewKeysResult>;
  exportWallet(): Promise<ExportWalletData>;
  exportWalletPdf(): Promise<{ filename: string }>;
  downloadWalletBackup(input: DownloadWalletBackupInput): Promise<DownloadWalletBackupResult>;
  changePassword(input: { currentPassword: string; newPassword: string }): Promise<{ ok: true }>;
  /**
   * Verify a password against the stored wallet WITHOUT opening it — used to
   * confirm the password before encrypting it for a newly added passkey. Returns
   * false on a wrong password rather than throwing.
   */
  verifyPassword(password: string): Promise<boolean>;
  disconnect?(): Promise<void>;
  /**
   * Persist in-memory deep-sync progress if `scannedHeight` is ahead of the
   * last durable write. No-op when locked or nothing advanced. Used on tab
   * hide / lock so a mid-catch-up kill does not rewind the scan cursor.
   */
  flushSyncCheckpoint(): Promise<void>;
  /**
   * Multi-wallet (#95). The engine can hold several encrypted wallets on one
   * device; these manage the switcher + Settings list. Creating/importing a wallet
   * (`finalizeCreateWallet` / `importWallet`) ADDS a wallet rather than replacing
   * the current one. `deleteStoredWallet` / `panicWipe` target the active wallet.
   */
  /** All wallets registered on this device, with the active one flagged. */
  listWallets(): Promise<WalletSummary[]>;
  /**
   * Make `id` the active wallet (smooth switching). When the target wallet is
   * ALREADY unlocked (cached in memory), the switch is instant and the mapped
   * {@link WalletInfo} is returned so the UI can update without a route change or a
   * password prompt. When it is NOT cached, returns `null` — the caller must then
   * drive an in-place unlock for the target (no decrypted keys are created here).
   */
  switchWallet(id: string): Promise<WalletInfo | null>;
  /** Rename a wallet (label only). */
  renameWallet(id: string, label: string): Promise<void>;
  /** Delete a wallet by id (erases its keyspace + drops it from the registry). */
  deleteWallet(id: string): Promise<void>;
  /**
   * Real mode only: consume a one-shot notice that the wallet registry was rebuilt from
   * local storage envelopes. Mock mode always returns false.
   */
  takeRegistryRecoveryNotice(): boolean;
  /**
   * Background-sync every UNLOCKED non-active wallet and report its mined balance +
   * received-message count, so the UI can detect funds/messages arriving on a wallet the
   * user isn't viewing and fire a cross-wallet notification (#108). Best-effort per
   * wallet. Real mode returns one entry per unlocked non-active wallet; mock mode returns
   * `[]` (no real background sync).
   */
  syncSecondaryWallets(): Promise<SecondaryWalletStatus[]>;
}
