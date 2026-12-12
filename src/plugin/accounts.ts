import { formatRefreshParts, parseRefreshParts } from "./auth";
import { loadAccounts, saveAccountsReplace, type AccountStorageV4, type AccountMetadataV3, type RateLimitStateV3, type ModelFamily, type HeaderStyle, type CooldownReason, type AccountModelCatalog } from "./storage";
import type { OAuthAuthDetails, RefreshParts } from "./types";
import type { AccountSelectionStrategy } from "./config/schema";
import { getHealthTracker, getTokenTracker, selectHybridAccount, type AccountWithMetrics } from "./rotation";
import { generateFingerprint, updateFingerprintVersion, type Fingerprint, type FingerprintVersion, MAX_FINGERPRINT_HISTORY } from "./fingerprint";
import type { QuotaGroup, QuotaGroupSummary } from "./quota";
import { getModelFamily } from "./transform/model-resolver";
import { catalogAllowsModel } from "./model-entitlements";
import { debugLogToFile } from "./debug";
import { formatAccountLabel } from "./logging-utils";


export type { ModelFamily, HeaderStyle, CooldownReason } from "./storage";
export type { AccountSelectionStrategy } from "./config/schema";


export type RateLimitReason = 
  | "QUOTA_EXHAUSTED"
  | "RATE_LIMIT_EXCEEDED" 
  | "MODEL_CAPACITY_EXHAUSTED"
  | "SERVER_ERROR"
  | "UNKNOWN";

export interface RateLimitBackoffResult {
  backoffMs: number;
  reason: RateLimitReason;
}

const QUOTA_EXHAUSTED_BACKOFFS = [60_000, 300_000, 1_800_000, 7_200_000] as const;
const RATE_LIMIT_EXCEEDED_BACKOFF = 30_000;
// Increased from 15s to 45s base + jitter to reduce retry pressure on capacity errors
const MODEL_CAPACITY_EXHAUSTED_BASE_BACKOFF = 45_000;
const MODEL_CAPACITY_EXHAUSTED_JITTER_MAX = 30_000; // ±15s jitter range
const SERVER_ERROR_BACKOFF = 20_000;
const UNKNOWN_BACKOFF = 60_000;
const MIN_BACKOFF_MS = 2_000;
export const MAX_RPM_RETRY_AFTER_MS = 60_000;
const DEFAULT_QUOTA_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * A cached quota group only counts as drained when its remaining fraction is at
 * or below this margin.
 *
 * The backend reports float noise (e.g. 0.9999999) and weekly-only buckets
 * (Gemini 4 Argon) always carry a resetTime in the future, so gating exhaustion
 * on resetTime alone declared the model blocked for the whole window even at
 * 100% remaining. The margin still flags a truly empty bucket as dry.
 */
const QUOTA_EXHAUSTED_EPSILON = 0.01;

/**
 * Remaining fraction of a cached quota group when it is actually exhausted.
 *
 * Returns `undefined` when the group still has quota OR when the data is
 * missing: an unmeasured window is unknown, not empty, so callers must fail
 * open instead of turning a whole model off.
 */
function exhaustedRemainingFraction(groupData: QuotaGroupSummary | undefined): number | undefined {
  const fraction = groupData?.remainingFraction;
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) {
    return undefined;
  }
  const clamped = Math.max(0, Math.min(1, fraction));
  return clamped <= QUOTA_EXHAUSTED_EPSILON ? clamped : undefined;
}

/**
 * Generate a random jitter value for backoff timing.
 * Helps prevent thundering herd problem when multiple clients retry simultaneously.
 */
function generateJitter(maxJitterMs: number): number {
  return Math.random() * maxJitterMs - (maxJitterMs / 2);
}

export function parseRateLimitReason(
  reason: string | undefined, 
  message: string | undefined, 
  status?: number
): RateLimitReason {
  // 1. Status Code Checks (Rust parity)
  // 529 = Site Overloaded, 503 = Service Unavailable -> Capacity issues
  if (status === 529 || status === 503) return "MODEL_CAPACITY_EXHAUSTED";
  // 500 = Internal Server Error -> Treat as Server Error (soft wait)
  if (status === 500) return "SERVER_ERROR";

  // 2. Explicit Reason String
  if (reason) {
    switch (reason.toUpperCase()) {
      case "QUOTA_EXHAUSTED": return "QUOTA_EXHAUSTED";
      case "RATE_LIMIT_EXCEEDED": return "RATE_LIMIT_EXCEEDED";
      case "MODEL_CAPACITY_EXHAUSTED": return "MODEL_CAPACITY_EXHAUSTED";
    }
  }
  
  // 3. Message Text Scanning (Rust Regex parity)
  if (message) {
    const lower = message.toLowerCase();
    
    // Capacity / Overloaded (Transient) - Check FIRST before "exhausted"
    if (lower.includes("capacity") || lower.includes("overloaded") || lower.includes("resource exhausted")) {
      return "MODEL_CAPACITY_EXHAUSTED";
    }

    // RPM / TPM (Short Wait)
    // "per minute", "rate limit", "too many requests"
    // "presque" (French: almost) - retained for i18n parity with Rust reference
    if (lower.includes("per minute") || lower.includes("rate limit") || lower.includes("too many requests") || lower.includes("presque")) {
      return "RATE_LIMIT_EXCEEDED";
    }

    // Quota (Long Wait)
    if (lower.includes("exhausted") || lower.includes("quota")) {
      return "QUOTA_EXHAUSTED";
    }
  }
  
  // Default fallback for 429 without clearer info
  if (status === 429) {
    return "UNKNOWN"; 
  }
  
  return "UNKNOWN";
}

function shouldCapRetryAfter(reason: RateLimitReason, remainingFraction?: number | null): boolean {
  if (reason !== "QUOTA_EXHAUSTED") {
    return true;
  }
  return remainingFraction != null && remainingFraction > 0;
}

export function calculateBackoffMs(
  reason: RateLimitReason,
  consecutiveFailures: number,
  retryAfterMs?: number | null,
  remainingFraction?: number | null,
): number {
  // Respect explicit Retry-After header if reasonable, but never persist a
  // weekly/5h reset as an RPM cooldown — Antigravity often returns weekly
  // RetryInfo even when the 5h Claude bar is still LIVE.
  if (retryAfterMs && retryAfterMs > 0) {
    const raw = Math.max(retryAfterMs, MIN_BACKOFF_MS);
    if (shouldCapRetryAfter(reason, remainingFraction)) {
      return Math.min(raw, MAX_RPM_RETRY_AFTER_MS);
    }
    return raw;
  }
  
  switch (reason) {
    case "QUOTA_EXHAUSTED": {
      const index = Math.min(consecutiveFailures, QUOTA_EXHAUSTED_BACKOFFS.length - 1);
      return QUOTA_EXHAUSTED_BACKOFFS[index] ?? UNKNOWN_BACKOFF;
    }
    case "RATE_LIMIT_EXCEEDED":
      return RATE_LIMIT_EXCEEDED_BACKOFF; // 30s
    case "MODEL_CAPACITY_EXHAUSTED":
      // Apply jitter to prevent thundering herd on capacity errors
      return MODEL_CAPACITY_EXHAUSTED_BASE_BACKOFF + generateJitter(MODEL_CAPACITY_EXHAUSTED_JITTER_MAX);
    case "SERVER_ERROR":
      return SERVER_ERROR_BACKOFF; // 20s
    case "UNKNOWN":
    default:
      return UNKNOWN_BACKOFF; // 60s
  }
}

export type BaseQuotaKey = "claude" | "gemini-antigravity";
export type QuotaKey = BaseQuotaKey | `${BaseQuotaKey}:${string}`;

export interface ManagedAccount {
  index: number;
  email?: string;
  addedAt: number;
  lastUsed: number;
  parts: RefreshParts;
  access?: string;
  expires?: number;
  enabled: boolean;
  rateLimitResetTimes: RateLimitStateV3;
  lastSwitchReason?: "rate-limit" | "initial" | "rotation";
  coolingDownUntil?: number;
  cooldownReason?: CooldownReason;
  touchedForQuota: Record<string, number>;
  consecutiveFailures?: number;
  /** Timestamp of last failure for TTL-based reset of consecutiveFailures */
  lastFailureTime?: number;
  /** Per-account device fingerprint for rate limit mitigation */
  fingerprint?: import("./fingerprint").Fingerprint;
  /** History of previous fingerprints for this account */
  fingerprintHistory?: FingerprintVersion[];
  /** Cached quota data from last checkAccountsQuota() call */
  cachedQuota?: Partial<Record<QuotaGroup, QuotaGroupSummary>>;
  cachedQuotaUpdatedAt?: number;
  /** Models this account can reach; `undefined` means "not measured yet". */
  modelCatalog?: AccountModelCatalog;
  verificationRequired?: boolean;
  verificationRequiredAt?: number;
  verificationRequiredReason?: string;
  verificationUrl?: string;
  /** 403 ToS suspension: permanent for this process until the user re-enables it. */
  suspended?: boolean;
  suspendedAt?: number;
  suspendedReason?: string;
  /** Model families blocked when the suspension only covers part of the account. */
  suspendedFamilies?: ModelFamily[];
  /** Counter of consecutive high safety risk evaluations (Account Shield) */
  consecutiveHighRiskTriggers?: number;
}

function nowMs(): number {
  return Date.now();
}

/** Account-level suspension or a suspension that names this model family. */
function isSuspendedForFamily(account: ManagedAccount, family: ModelFamily): boolean {
  return account.suspended === true || Boolean(account.suspendedFamilies?.includes(family));
}

function clampNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return value < 0 ? 0 : Math.floor(value);
}

function getQuotaKey(family: ModelFamily, headerStyle: HeaderStyle = "antigravity", model?: string | null): QuotaKey {
  if (family === "claude") {
    return "claude";
  }
  const base = "gemini-antigravity";
  if (model) {
    return `${base}:${model}`;
  }
  return base;
}

/**
 * True when the account's measured catalog proves it cannot serve this model.
 *
 * Unmeasured or stale catalogs return `false` (do not block), so a pool that
 * never refreshed its catalog keeps the previous behaviour. This is what stops
 * rotation from handing a Gemini 4 "Argon" request to a Free/AI Plus account
 * that answers 404 NOT_FOUND, while still letting that same account serve
 * `gemini-3.8-flash`, which every plan has.
 */
function accountLacksModel(
  account: ManagedAccount,
  model: string | null | undefined,
  ttlMs: number,
): boolean {
  if (!model) return false;
  return catalogAllowsModel(account.modelCatalog, model, ttlMs) === false;
}

function getFreshRemainingFraction(
  account: ManagedAccount,
  family: ModelFamily,
  cacheTtlMs: number,
  model?: string | null,
): number | undefined {
  if (!account.cachedQuota) return undefined;
  if (account.cachedQuotaUpdatedAt == null) return undefined;
  const age = nowMs() - account.cachedQuotaUpdatedAt;
  if (age > cacheTtlMs) return undefined;

  const quotaGroup = resolveQuotaGroup(family, model);
  const fraction = account.cachedQuota[quotaGroup]?.remainingFraction;
  if (fraction == null || !Number.isFinite(fraction)) return undefined;
  return Math.max(0, Math.min(1, fraction));
}

function isRateLimitedForQuotaKey(
  account: ManagedAccount,
  key: QuotaKey,
  family: ModelFamily,
  cacheTtlMs: number = DEFAULT_QUOTA_CACHE_TTL_MS,
  model?: string | null,
): boolean {
  const resetTime = account.rateLimitResetTimes[key];
  if (resetTime === undefined || nowMs() >= resetTime) {
    return false;
  }
  // A short reset is normally an RPM guard, but a guard must never switch off
  // an account that still has quota: when the cached group proves there is
  // room, the account stays eligible. Missing data still blocks, as before.
  const remaining = getFreshRemainingFraction(account, family, cacheTtlMs, model);
  if (remaining !== undefined && remaining > 0) {
    return false;
  }
  return true;
}

function isRateLimitedForFamily(
  account: ManagedAccount,
  family: ModelFamily,
  model?: string | null,
  cacheTtlMs: number = DEFAULT_QUOTA_CACHE_TTL_MS,
): boolean {
  if (family === "claude") {
    return isRateLimitedForQuotaKey(account, "claude", family, cacheTtlMs, model);
  }
  
  return isRateLimitedForHeaderStyle(account, family, "antigravity", model, cacheTtlMs);
}

function isRateLimitedForHeaderStyle(
  account: ManagedAccount,
  family: ModelFamily,
  headerStyle: HeaderStyle,
  model?: string | null,
  cacheTtlMs: number = DEFAULT_QUOTA_CACHE_TTL_MS,
): boolean {
  clearExpiredRateLimits(account);
  
  if (family === "claude") {
    return isRateLimitedForQuotaKey(account, "claude", family, cacheTtlMs, model);
  }

  // Check model-specific quota first if provided
  if (model) {
    const modelKey = getQuotaKey(family, headerStyle, model);
    if (isRateLimitedForQuotaKey(account, modelKey, family, cacheTtlMs, model)) {
      return true;
    }
  }

  // Then check base family quota
  const baseKey = getQuotaKey(family, headerStyle);
  return isRateLimitedForQuotaKey(account, baseKey, family, cacheTtlMs, model);
}

function clearExpiredRateLimits(account: ManagedAccount): void {
  const now = nowMs();
  const keys = Object.keys(account.rateLimitResetTimes) as QuotaKey[];
  for (const key of keys) {
    const resetTime = account.rateLimitResetTimes[key];
    if (resetTime !== undefined && now >= resetTime) {
      delete account.rateLimitResetTimes[key];
    }
  }
}

/**
 * Resolve the quota group for soft quota checks.
 * 
 * When a model string is available, we can precisely determine the quota group.
 * When model is null/undefined, we fall back based on family:
 * - Claude → "claude" quota group
 * - Gemini → "gemini-pro" (conservative fallback; may misclassify flash models)
 * 
 * @param family - The model family ("claude" | "gemini")
 * @param model - Optional model string for precise resolution
 * @returns The QuotaGroup to use for soft quota checks
 */
export function resolveQuotaGroup(family: ModelFamily, model?: string | null): QuotaGroup {
  if (model) {
    // Gemini 4 (Argon) has its own weekly bucket, so soft-quota checks must read
    // it instead of the Gemini Pro bucket that `getModelFamily` reports.
    if (model.toLowerCase().includes("argon")) {
      return "argon";
    }
    return getModelFamily(model);
  }
  return family === "claude" ? "claude" : "gemini-pro";
}

function isOverSoftQuotaThreshold(
  account: ManagedAccount,
  family: ModelFamily,
  thresholdPercent: number,
  cacheTtlMs: number,
  model?: string | null
): boolean {
  if (thresholdPercent >= 100) return false;
  if (!account.cachedQuota) return false;
  
  if (account.cachedQuotaUpdatedAt == null) return false;
  const age = nowMs() - account.cachedQuotaUpdatedAt;
  if (age > cacheTtlMs) return false;
  
  const quotaGroup = resolveQuotaGroup(family, model);
  
  const groupData = account.cachedQuota[quotaGroup];
  if (groupData?.remainingFraction == null) return false;
  
  const remainingFraction = Math.max(0, Math.min(1, groupData.remainingFraction));
  const usedPercent = (1 - remainingFraction) * 100;
  const isOverThreshold = usedPercent >= thresholdPercent;
  
  if (isOverThreshold) {
    const accountLabel = formatAccountLabel(account.email, account.index);
    const resetSuffix = groupData.resetTime ? ` (resets: ${groupData.resetTime})` : "";
    const message = `[SoftQuota] Skipping ${accountLabel}: ${quotaGroup} usage ${usedPercent.toFixed(1)}% >= threshold ${thresholdPercent}%${resetSuffix}`;
    debugLogToFile(message);
  }
  
  return isOverThreshold;
}

export function computeSoftQuotaCacheTtlMs(
  ttlConfig: "auto" | number,
  refreshIntervalMinutes: number
): number {
  if (ttlConfig === "auto") {
    return Math.max(2 * refreshIntervalMinutes, 10) * 60 * 1000;
  }
  return ttlConfig * 60 * 1000;
}

/**
 * In-memory multi-account manager with sticky account selection.
 *
 * Uses the same account until it hits a rate limit (429), then switches.
 * Rate limits are tracked per-model-family (claude/gemini) so an account
 * rate-limited for Claude can still be used for Gemini.
 *
 * Source of truth for the pool is `antigravity-accounts.json`.
 */
export class AccountManager {
  private accounts: ManagedAccount[] = [];
  private cursor = 0;
  private currentAccountIndexByFamily: Record<ModelFamily, number> = {
    claude: -1,
    gemini: -1,
  };
  private sessionOffsetApplied: Record<ModelFamily, boolean> = {
    claude: false,
    gemini: false,
  };
  private lastToastAccountIndex = -1;
  private lastToastTime = 0;

  private savePending = false;
  private saveTimeout: ReturnType<typeof setTimeout> | null = null;
  private savePromiseResolvers: Array<() => void> = [];

  static async loadFromDisk(authFallback?: OAuthAuthDetails): Promise<AccountManager> {
    const stored = await loadAccounts();
    return new AccountManager(authFallback, stored);
  }

  constructor(authFallback?: OAuthAuthDetails, stored?: AccountStorageV4 | null) {
    const authParts = authFallback ? parseRefreshParts(authFallback.refresh) : null;

    if (stored && stored.accounts.length === 0) {
      this.accounts = [];
      this.cursor = 0;
      return;
    }

    if (stored && stored.accounts.length > 0) {
      const baseNow = nowMs();
      this.accounts = stored.accounts
        .map((acc, index): ManagedAccount | null => {
          if (!acc.refreshToken || typeof acc.refreshToken !== "string") {
            return null;
          }
          const matchesFallback = !!(
            authFallback &&
            authParts &&
            authParts.refreshToken &&
            acc.refreshToken === authParts.refreshToken
          );

          return {
            index,
            email: acc.email,
            addedAt: clampNonNegativeInt(acc.addedAt, baseNow),
            lastUsed: clampNonNegativeInt(acc.lastUsed, 0),
            parts: {
              refreshToken: acc.refreshToken,
              projectId: acc.projectId,
              managedProjectId: acc.managedProjectId,
            },
            access: matchesFallback ? authFallback?.access : undefined,
            expires: matchesFallback ? authFallback?.expires : undefined,
            // A ToS suspension or a pending account verification keeps the
            // account out of rotation until the user lifts it explicitly; a
            // stale `enabled: true` on disk must not put it back.
            enabled:
              acc.enabled !== false &&
              acc.suspended !== true &&
              acc.verificationRequired !== true,
            rateLimitResetTimes: acc.rateLimitResetTimes ?? {},
            lastSwitchReason: acc.lastSwitchReason,
            coolingDownUntil: acc.coolingDownUntil,
            cooldownReason: acc.cooldownReason,
            touchedForQuota: {},
            fingerprint: acc.fingerprint ?? generateFingerprint(),
            fingerprintHistory: acc.fingerprintHistory ?? [],
            cachedQuota: acc.cachedQuota as Partial<Record<QuotaGroup, QuotaGroupSummary>> | undefined,
            cachedQuotaUpdatedAt: acc.cachedQuotaUpdatedAt,
            modelCatalog: acc.modelCatalog,
            verificationRequired: acc.verificationRequired,
            verificationRequiredAt: acc.verificationRequiredAt,
            verificationRequiredReason: acc.verificationRequiredReason,
            verificationUrl: acc.verificationUrl,
            suspended: acc.suspended,
            suspendedAt: acc.suspendedAt,
            suspendedReason: acc.suspendedReason,
            suspendedFamilies: acc.suspendedFamilies,
          };
        })
        .filter((a): a is ManagedAccount => a !== null);

      // Update fingerprint versions to match the current runtime version.
      // Saved fingerprints may carry an older version string; this ensures
      // they always reflect the latest fetched (or fallback) version.
      let fingerprintVersionChanged = false;
      for (const acc of this.accounts) {
        if (acc.fingerprint && updateFingerprintVersion(acc.fingerprint)) {
          fingerprintVersionChanged = true;
        }
      }

      this.cursor = clampNonNegativeInt(stored.activeIndex, 0);
      if (this.accounts.length > 0) {
        this.cursor = this.cursor % this.accounts.length;
        const defaultIndex = this.cursor;
        this.currentAccountIndexByFamily.claude = clampNonNegativeInt(
          stored.activeIndexByFamily?.claude,
          defaultIndex
        ) % this.accounts.length;
        this.currentAccountIndexByFamily.gemini = clampNonNegativeInt(
          stored.activeIndexByFamily?.gemini,
          defaultIndex
        ) % this.accounts.length;
      }

      // Persist updated fingerprint versions to disk
      if (fingerprintVersionChanged) {
        this.requestSaveToDisk();
      }

      return;
    }

    // If we have stored accounts, check if we need to add the current auth
    if (authFallback && this.accounts.length > 0) {
      const authParts = parseRefreshParts(authFallback.refresh);
      const hasMatching = this.accounts.some(acc => acc.parts.refreshToken === authParts.refreshToken);
      if (!hasMatching && authParts.refreshToken) {
        const now = nowMs();
        const newAccount: ManagedAccount = {
          index: this.accounts.length,
          email: undefined,
          addedAt: now,
          lastUsed: 0,
          parts: authParts,
          access: authFallback.access,
          expires: authFallback.expires,
          enabled: true,
          rateLimitResetTimes: {},
          touchedForQuota: {},
        };
        this.accounts.push(newAccount);
        // Update indices to include the new account
        this.currentAccountIndexByFamily.claude = Math.min(this.currentAccountIndexByFamily.claude, this.accounts.length - 1);
        this.currentAccountIndexByFamily.gemini = Math.min(this.currentAccountIndexByFamily.gemini, this.accounts.length - 1);
      }
    }

    if (authFallback) {
      const parts = parseRefreshParts(authFallback.refresh);
      if (parts.refreshToken) {
        const now = nowMs();
        this.accounts = [
          {
            index: 0,
            email: undefined,
            addedAt: now,
            lastUsed: 0,
            parts,
            access: authFallback.access,
            expires: authFallback.expires,
            enabled: true,
            rateLimitResetTimes: {},
            touchedForQuota: {},
          },
        ];
        this.cursor = 0;
        this.currentAccountIndexByFamily.claude = 0;
        this.currentAccountIndexByFamily.gemini = 0;
      }
    }
  }

  getAccountCount(): number {
    return this.getEnabledAccounts().length;
  }

  getTotalAccountCount(): number {
    return this.accounts.length;
  }

  getEnabledAccounts(): ManagedAccount[] {
    return this.accounts.filter((account) => account.enabled !== false);
  }

  getAccountsSnapshot(): ManagedAccount[] {
    return this.accounts.map((a) => ({ ...a, parts: { ...a.parts }, rateLimitResetTimes: { ...a.rateLimitResetTimes } }));
  }

  getCurrentAccountForFamily(family: ModelFamily): ManagedAccount | null {
    const currentIndex = this.currentAccountIndexByFamily[family];
    if (currentIndex >= 0 && currentIndex < this.accounts.length) {
      const account = this.accounts[currentIndex] ?? null;
      // Only return account if it's enabled and not suspended for this family
      if (account && account.enabled !== false && !isSuspendedForFamily(account, family)) {
        return account;
      }
    }
    return null;
  }

  markSwitched(account: ManagedAccount, reason: "rate-limit" | "initial" | "rotation", family: ModelFamily): void {
    account.lastSwitchReason = reason;
    this.currentAccountIndexByFamily[family] = account.index;
  }

  /**
   * Check if we should show an account switch toast.
   * Debounces repeated toasts for the same account.
   */
  shouldShowAccountToast(accountIndex: number, debounceMs = 30000): boolean {
    const now = nowMs();
    if (accountIndex !== this.lastToastAccountIndex) {
      return true;
    }
    return now - this.lastToastTime >= debounceMs;
  }

  markToastShown(accountIndex: number): void {
    this.lastToastAccountIndex = accountIndex;
    this.lastToastTime = nowMs();
  }

  getCurrentOrNextForFamily(
    family: ModelFamily, 
    model?: string | null,
    strategy: AccountSelectionStrategy = 'sticky',
    headerStyle: HeaderStyle = 'antigravity',
    pidOffsetEnabled: boolean = false,
    softQuotaThresholdPercent: number = 100,
    softQuotaCacheTtlMs: number = 10 * 60 * 1000,
  ): ManagedAccount | null {
    const quotaKey = getQuotaKey(family, headerStyle, model);

    if (strategy === 'round-robin') {
      const next = this.getNextForFamily(family, model, headerStyle, softQuotaThresholdPercent, softQuotaCacheTtlMs);
      if (next) {
        this.markTouchedForQuota(next, quotaKey);
        this.currentAccountIndexByFamily[family] = next.index;
      }
      return next;
    }

    if (strategy === 'hybrid') {
      const healthTracker = getHealthTracker();
      const tokenTracker = getTokenTracker();
      
      const accountsWithMetrics: AccountWithMetrics[] = this.accounts
        .filter(acc => acc.enabled !== false && !isSuspendedForFamily(acc, family))
        .filter(acc => !accountLacksModel(acc, model, softQuotaCacheTtlMs))
        .map(acc => {
          clearExpiredRateLimits(acc);
          return {
            index: acc.index,
            lastUsed: acc.lastUsed,
            healthScore: healthTracker.getScore(acc.index),
            isRateLimited: isRateLimitedForFamily(acc, family, model, softQuotaCacheTtlMs) || 
                          isOverSoftQuotaThreshold(acc, family, softQuotaThresholdPercent, softQuotaCacheTtlMs, model),
            isCoolingDown: this.isAccountCoolingDown(acc),
          };
        });

      // Get current account index for stickiness
      const currentIndex = this.currentAccountIndexByFamily[family] ?? null;
      
      const selectedIndex = selectHybridAccount(accountsWithMetrics, tokenTracker, currentIndex);
      if (selectedIndex !== null) {
        const selected = this.accounts[selectedIndex];
        if (selected) {
          selected.lastUsed = nowMs();
          this.markTouchedForQuota(selected, quotaKey);
          this.currentAccountIndexByFamily[family] = selected.index;
          return selected;
        }
      }
    }

    // Fallback: sticky selection (used when hybrid finds no candidates)
    // PID-based offset for multi-session distribution (opt-in)
    // Different sessions (PIDs) will prefer different starting accounts
    if (pidOffsetEnabled && !this.sessionOffsetApplied[family] && this.accounts.length > 1) {
      const pidOffset = process.pid % this.accounts.length;
      const baseIndex = this.currentAccountIndexByFamily[family] ?? 0;
      const newIndex = (baseIndex + pidOffset) % this.accounts.length;
      
      debugLogToFile(`[Account] Applying PID offset: pid=${process.pid} offset=${pidOffset} family=${family} index=${baseIndex}->${newIndex}`);
      
      this.currentAccountIndexByFamily[family] = newIndex;
      this.sessionOffsetApplied[family] = true;
    }

    const current = this.getCurrentAccountForFamily(family);
    if (current) {
      clearExpiredRateLimits(current);
      const isLimitedForRequestedStyle = isRateLimitedForHeaderStyle(current, family, headerStyle, model, softQuotaCacheTtlMs);
      const isOverThreshold = isOverSoftQuotaThreshold(current, family, softQuotaThresholdPercent, softQuotaCacheTtlMs, model);
      if (!isLimitedForRequestedStyle && !isOverThreshold && !this.isAccountCoolingDown(current)
        && !accountLacksModel(current, model, softQuotaCacheTtlMs)) {
        this.markTouchedForQuota(current, quotaKey);
        return current;
      }
    }

    const next = this.getNextForFamily(family, model, headerStyle, softQuotaThresholdPercent, softQuotaCacheTtlMs);
    if (next) {
      this.markTouchedForQuota(next, quotaKey);
      this.currentAccountIndexByFamily[family] = next.index;
    }
    return next;
  }

  getNextForFamily(family: ModelFamily, model?: string | null, headerStyle: HeaderStyle = "antigravity", softQuotaThresholdPercent: number = 100, softQuotaCacheTtlMs: number = 10 * 60 * 1000): ManagedAccount | null {
    const available = this.accounts.filter((a) => {
      clearExpiredRateLimits(a);
      return a.enabled !== false && !isSuspendedForFamily(a, family) &&
             !isRateLimitedForHeaderStyle(a, family, headerStyle, model, softQuotaCacheTtlMs) && 
             !isOverSoftQuotaThreshold(a, family, softQuotaThresholdPercent, softQuotaCacheTtlMs, model) &&
             !this.isAccountCoolingDown(a) &&
             !accountLacksModel(a, model, softQuotaCacheTtlMs);
    });

    if (available.length === 0) {
      return null;
    }

    const account = available[this.cursor % available.length];
    if (!account) {
      return null;
    }

    this.cursor++;
    // Note: lastUsed is now updated after successful request via markAccountUsed()
    return account;
  }

  markRateLimited(
    account: ManagedAccount,
    retryAfterMs: number,
    family: ModelFamily,
    headerStyle: HeaderStyle = "antigravity",
    model?: string | null
  ): void {
    const key = getQuotaKey(family, headerStyle, model);
    account.rateLimitResetTimes[key] = nowMs() + retryAfterMs;
    // Keep internal accounts array in sync if account was a cloned snapshot
    const target = this.accounts.find(a => a.index === account.index);
    if (target && target !== account) {
      target.rateLimitResetTimes[key] = account.rateLimitResetTimes[key];
    }
  }

  markRateLimitedByIndex(
    accountIndex: number,
    retryAfterMs: number,
    family: ModelFamily,
    headerStyle: HeaderStyle = "antigravity",
    model?: string | null
  ): void {
    const account = this.accounts.find(a => a.index === accountIndex);
    if (account) {
      this.markRateLimited(account, retryAfterMs, family, headerStyle, model);
    }
  }

  /**
   * Mark an account as used after a successful API request.
   * This updates the lastUsed timestamp for freshness calculations.
   * Should be called AFTER request completion, not during account selection.
   */
  markAccountUsed(accountIndex: number): void {
    const account = this.accounts.find(a => a.index === accountIndex);
    if (account) {
      account.lastUsed = nowMs();
    }
  }

  markRateLimitedWithReason(
    account: ManagedAccount,
    family: ModelFamily,
    headerStyle: HeaderStyle,
    model: string | null | undefined,
    reason: RateLimitReason,
    retryAfterMs?: number | null,
    failureTtlMs: number = 3600_000, // Default 1 hour TTL
    absoluteResetAtMs?: number | null,
  ): number {
    const now = nowMs();
    
    // TTL-based reset: if last failure was more than failureTtlMs ago, reset count
    if (account.lastFailureTime !== undefined && (now - account.lastFailureTime) > failureTtlMs) {
      account.consecutiveFailures = 0;
    }
    
    const failures = (account.consecutiveFailures ?? 0) + 1;
    account.consecutiveFailures = failures;
    account.lastFailureTime = now;

    const remainingFraction = getFreshRemainingFraction(account, family, DEFAULT_QUOTA_CACHE_TTL_MS, model);
    let effectiveWaitMs: number;
    if (absoluteResetAtMs && absoluteResetAtMs > now) {
      effectiveWaitMs = absoluteResetAtMs - now;
    } else {
      effectiveWaitMs = calculateBackoffMs(reason, failures - 1, retryAfterMs, remainingFraction);
    }
    if (shouldCapRetryAfter(reason, remainingFraction)) {
      effectiveWaitMs = Math.min(Math.max(effectiveWaitMs, MIN_BACKOFF_MS), MAX_RPM_RETRY_AFTER_MS);
    }

    const key = getQuotaKey(family, headerStyle, model);
    account.rateLimitResetTimes[key] = now + effectiveWaitMs;
    
    return effectiveWaitMs;
  }

  markRequestSuccess(account: ManagedAccount): void {
    if (account.consecutiveFailures) {
      account.consecutiveFailures = 0;
    }
  }

  clearAllRateLimitsForFamily(family: ModelFamily, model?: string | null): void {
    for (const account of this.accounts) {
      if (family === "claude") {
        delete account.rateLimitResetTimes.claude;
      } else {
        const antigravityKey = getQuotaKey(family, "antigravity", model);
        delete account.rateLimitResetTimes[antigravityKey];
      }
      account.consecutiveFailures = 0;
    }
  }

  shouldTryOptimisticReset(family: ModelFamily, model?: string | null): boolean {
    const minWaitMs = this.getMinWaitTimeForFamily(family, model);
    return minWaitMs > 0 && minWaitMs <= 2_000;
  }

  markAccountCoolingDown(account: ManagedAccount, cooldownMs: number, reason: CooldownReason): void {
    account.coolingDownUntil = nowMs() + cooldownMs;
    account.cooldownReason = reason;
  }

  isAccountCoolingDown(account: ManagedAccount): boolean {
    if (account.coolingDownUntil === undefined) {
      return false;
    }
    if (nowMs() >= account.coolingDownUntil) {
      this.clearAccountCooldown(account);
      return false;
    }
    return true;
  }

  recordSafetyRiskTrigger(account: ManagedAccount): number {
    account.consecutiveHighRiskTriggers = (account.consecutiveHighRiskTriggers ?? 0) + 1;
    return account.consecutiveHighRiskTriggers;
  }

  resetSafetyRiskTrigger(account: ManagedAccount): void {
    account.consecutiveHighRiskTriggers = 0;
  }

  advanceToNextAccount(family: ModelFamily, model?: string | null): ManagedAccount | null {
    const current = this.getCurrentAccountForFamily(family);
    const available = this.accounts.filter((a) => {
      clearExpiredRateLimits(a);
      return a.enabled !== false && !isSuspendedForFamily(a, family) &&
             !isRateLimitedForHeaderStyle(a, family, "antigravity", model) && 
             !this.isAccountCoolingDown(a);
    });

    if (available.length <= 1) {
      return available[0] ?? null;
    }

    const nextIndex = current ? (available.findIndex(a => a.index === current.index) + 1) % available.length : 0;
    const next = available[nextIndex] ?? null;
    if (next) {
      this.currentAccountIndexByFamily[family] = next.index;
    }
    return next;
  }

  clearAccountCooldown(account: ManagedAccount): void {
    delete account.coolingDownUntil;
    delete account.cooldownReason;
  }

  getAccountCooldownReason(account: ManagedAccount): CooldownReason | undefined {
    return this.isAccountCoolingDown(account) ? account.cooldownReason : undefined;
  }

  markTouchedForQuota(account: ManagedAccount, quotaKey: string): void {
    account.touchedForQuota[quotaKey] = nowMs();
  }

  isFreshForQuota(account: ManagedAccount, quotaKey: string): boolean {
    const touchedAt = account.touchedForQuota[quotaKey];
    if (!touchedAt) return true;
    
    const resetTime = account.rateLimitResetTimes[quotaKey as QuotaKey];
    if (resetTime && touchedAt < resetTime) return true;
    
    return false;
  }

  getFreshAccountsForQuota(quotaKey: string, family: ModelFamily, model?: string | null): ManagedAccount[] {
    return this.accounts.filter(acc => {
      clearExpiredRateLimits(acc);
      return acc.enabled !== false && !isSuspendedForFamily(acc, family) &&
             this.isFreshForQuota(acc, quotaKey) && 
             !isRateLimitedForFamily(acc, family, model) && 
             !this.isAccountCoolingDown(acc);
    });
  }

  isRateLimitedForHeaderStyle(
    account: ManagedAccount,
    family: ModelFamily,
    headerStyle: HeaderStyle,
    model?: string | null
  ): boolean {
    return isRateLimitedForHeaderStyle(account, family, headerStyle, model);
  }

  getAvailableHeaderStyle(account: ManagedAccount, family: ModelFamily, model?: string | null): HeaderStyle | null {
    clearExpiredRateLimits(account);
    if (isSuspendedForFamily(account, family)) {
      return null;
    }
    if (!isRateLimitedForHeaderStyle(account, family, "antigravity", model)) {
      return "antigravity";
    }
    return null;
  }

  /**
   * Check if any OTHER account has antigravity quota available for the given family/model.
   */
  hasOtherAccountWithAntigravityAvailable(
    currentAccountIndex: number,
    family: ModelFamily,
    model?: string | null
  ): boolean {
    // Claude has no alternate header fallback - return false to switch accounts normally
    if (family === "claude") {
      return false;
    }

    return this.accounts.some(acc => {
      // Skip current account
      if (acc.index === currentAccountIndex) {
        return false;
      }
      // Skip disabled accounts
      if (acc.enabled === false) {
        return false;
      }
      // Skip cooling down accounts
      if (this.isAccountCoolingDown(acc)) {
        return false;
      }
      // Clear expired rate limits before checking
      clearExpiredRateLimits(acc);
      // Check if antigravity is available for this account
      return !isRateLimitedForHeaderStyle(acc, family, "antigravity", model);
    });
  }

  setAccountEnabled(accountIndex: number, enabled: boolean): boolean {
    const account = this.accounts[accountIndex];
    if (!account) {
      return false;
    }
    account.enabled = enabled;

    // Re-enabling is the user's explicit "try this account again": drop the
    // suspension and verification marks so the account actually re-enters the
    // rotation instead of staying disabled behind them.
    if (enabled && (account.suspended || account.suspendedFamilies?.length)) {
      this.clearAccountSuspension(accountIndex, false);
    }
    if (enabled && account.verificationRequired) {
      this.clearAccountVerificationRequired(accountIndex, false);
    }

    if (!enabled) {
      for (const family of Object.keys(this.currentAccountIndexByFamily) as ModelFamily[]) {
        if (this.currentAccountIndexByFamily[family] === accountIndex) {
          const next = this.accounts.find((a, i) => i !== accountIndex && a.enabled !== false);
          this.currentAccountIndexByFamily[family] = next?.index ?? -1;
        }
      }
    }

    this.requestSaveToDisk();
    return true;
  }

  markAccountVerificationRequired(accountIndex: number, reason?: string, verifyUrl?: string): boolean {
    const account = this.accounts[accountIndex];
    if (!account) {
      return false;
    }

    account.verificationRequired = true;
    account.verificationRequiredAt = nowMs();
    account.verificationRequiredReason = reason?.trim() || undefined;

    const normalizedVerifyUrl = verifyUrl?.trim();
    if (normalizedVerifyUrl) {
      account.verificationUrl = normalizedVerifyUrl;
    }

    if (account.enabled !== false) {
      this.setAccountEnabled(accountIndex, false);
    } else {
      this.requestSaveToDisk();
    }

    return true;
  }

  clearAccountVerificationRequired(accountIndex: number, enableAccount = false): boolean {
    const account = this.accounts[accountIndex];
    if (!account) {
      return false;
    }

    const wasVerificationRequired = account.verificationRequired === true;
    const hadMetadata = (
      account.verificationRequiredAt !== undefined ||
      account.verificationRequiredReason !== undefined ||
      account.verificationUrl !== undefined
    );

    account.verificationRequired = false;
    account.verificationRequiredAt = undefined;
    account.verificationRequiredReason = undefined;
    account.verificationUrl = undefined;

    if (enableAccount && wasVerificationRequired && account.enabled === false) {
      this.setAccountEnabled(accountIndex, true);
    } else if (wasVerificationRequired || hadMetadata) {
      this.requestSaveToDisk();
    }

    return true;
  }

  /**
   * Takes an account out of rotation after a 403 "violation of Terms of Service".
   * The backend answers that for every model on the account, so retrying costs a
   * wasted attempt per request until the user appeals or re-enables it.
   */
  markAccountSuspended(accountIndex: number, reason?: string, family?: ModelFamily): boolean {
    const account = this.accounts[accountIndex];
    if (!account) {
      return false;
    }

    const normalizedReason = reason?.trim();

    // A suspension that names one family only removes that family from the
    // account's rotation; the account keeps serving the others. Without an
    // explicit family the safest reading is the whole account.
    if (family) {
      const families = new Set(account.suspendedFamilies ?? []);
      families.add(family);
      account.suspendedFamilies = [...families];
      account.suspendedAt = nowMs();
      account.suspendedReason = normalizedReason || undefined;
      this.requestSaveToDisk();
      return true;
    }

    account.suspended = true;
    account.suspendedAt = nowMs();
    account.suspendedReason = normalizedReason || undefined;

    if (account.enabled !== false) {
      this.setAccountEnabled(accountIndex, false);
    } else {
      this.requestSaveToDisk();
    }

    return true;
  }

  clearAccountSuspension(accountIndex: number, enableAccount = true): boolean {
    const account = this.accounts[accountIndex];
    if (!account) {
      return false;
    }

    const wasSuspended = account.suspended === true || Boolean(account.suspendedFamilies?.length);
    const hadMetadata = account.suspendedAt !== undefined || account.suspendedReason !== undefined;

    account.suspended = false;
    account.suspendedAt = undefined;
    account.suspendedReason = undefined;
    account.suspendedFamilies = undefined;

    if (enableAccount && wasSuspended && account.enabled === false) {
      this.setAccountEnabled(accountIndex, true);
    } else if (wasSuspended || hadMetadata) {
      this.requestSaveToDisk();
    }

    return true;
  }

  removeAccountByIndex(accountIndex: number): boolean {
    if (accountIndex < 0 || accountIndex >= this.accounts.length) {
      return false;
    }
    const account = this.accounts[accountIndex];
    if (!account) {
      return false;
    }
    return this.removeAccount(account);
  }

  removeAccount(account: ManagedAccount): boolean {
    const idx = this.accounts.indexOf(account);
    if (idx < 0) {
      return false;
    }

    this.accounts.splice(idx, 1);
    this.accounts.forEach((acc, index) => {
      acc.index = index;
    });

    if (this.accounts.length === 0) {
      this.cursor = 0;
      this.currentAccountIndexByFamily.claude = -1;
      this.currentAccountIndexByFamily.gemini = -1;
      return true;
    }

    if (this.cursor > idx) {
      this.cursor -= 1;
    }
    this.cursor = this.cursor % this.accounts.length;

    for (const family of ["claude", "gemini"] as ModelFamily[]) {
      if (this.currentAccountIndexByFamily[family] > idx) {
        this.currentAccountIndexByFamily[family] -= 1;
      }
      if (this.currentAccountIndexByFamily[family] >= this.accounts.length) {
        this.currentAccountIndexByFamily[family] = -1;
      }
    }

    return true;
  }

  updateFromAuth(account: ManagedAccount, auth: OAuthAuthDetails): void {
    const parts = parseRefreshParts(auth.refresh);
    // Preserve existing projectId/managedProjectId if not in the new parts
    account.parts = {
      ...parts,
      projectId: parts.projectId ?? account.parts.projectId,
      managedProjectId: parts.managedProjectId ?? account.parts.managedProjectId,
    };
    account.access = auth.access;
    account.expires = auth.expires;
  }

  /**
   * Persists the managed project resolved by `loadCodeAssist`/onboarding so the
   * next session does not have to resolve it again. Only call this with a real
   * managed project id, never with the hardcoded fallback.
   */
  setManagedProjectId(accountIndex: number, managedProjectId: string): boolean {
    const account = this.accounts.find((a) => a.index === accountIndex);
    const normalized = managedProjectId.trim();
    if (!account || !normalized) {
      return false;
    }
    if (account.parts.managedProjectId === normalized) {
      return false;
    }
    account.parts.managedProjectId = normalized;
    this.requestSaveToDisk();
    return true;
  }

  toAuthDetails(account: ManagedAccount): OAuthAuthDetails {
    return {
      type: "oauth",
      refresh: formatRefreshParts(account.parts),
      access: account.access,
      expires: account.expires,
    };
  }

  getMinWaitTimeForFamily(
    family: ModelFamily,
    model?: string | null,
    headerStyle?: HeaderStyle,
    strict?: boolean,
    cacheTtlMs: number = DEFAULT_QUOTA_CACHE_TTL_MS,
  ): number {
    const available = this.accounts.filter((a) => {
      clearExpiredRateLimits(a);
      const isLimited = strict && headerStyle
        ? isRateLimitedForHeaderStyle(a, family, headerStyle, model, cacheTtlMs)
        : isRateLimitedForFamily(a, family, model, cacheTtlMs);
      return a.enabled !== false && !isLimited && !this.isAccountCoolingDown(a);
    });
    if (available.length > 0) {
      return 0;
    }

    const now = nowMs();
    const waitTimes: number[] = [];
    for (const a of this.accounts) {
      if (a.enabled === false) {
        continue;
      }

      // Check account-level cooldown (auth/network/project/validation errors)
      if (a.coolingDownUntil !== undefined && a.coolingDownUntil > now) {
        waitTimes.push(a.coolingDownUntil - now);
      }

      if (family === "claude") {
        const t = a.rateLimitResetTimes.claude;
        if (t !== undefined) waitTimes.push(Math.max(0, t - now));
      } else if (strict && headerStyle) {
        const key = getQuotaKey(family, headerStyle, model);
        const t = a.rateLimitResetTimes[key];
        if (t !== undefined) waitTimes.push(Math.max(0, t - now));
      } else {
        const antigravityKey = getQuotaKey(family, "antigravity", model);
        const t1 = a.rateLimitResetTimes[antigravityKey];
        if (t1 !== undefined) waitTimes.push(Math.max(0, t1 - now));
      }

      const quotaGroup = resolveQuotaGroup(family, model);
      const groupData = a.cachedQuota?.[quotaGroup];
      // Same criterion as getAllBlockedReasons: a future resetTime only counts
      // as wait time when the group is actually drained.
      if (groupData?.resetTime && exhaustedRemainingFraction(groupData) !== undefined) {
        const resetMs = new Date(groupData.resetTime).getTime();
        if (resetMs > now) waitTimes.push(resetMs - now);
      }
    }

    return waitTimes.length > 0 ? Math.min(...waitTimes) : 0;
  }

  /**
   * Get human-readable reasons why accounts are currently blocked for a given family/model.
   * Distinguishes between rate-limits (with reset times), cooldowns, and disabled states.
   */
  getAllBlockedReasons(
    family: ModelFamily,
    model?: string | null,
    headerStyle: HeaderStyle = "antigravity",
  ): Array<{ email: string; reason: string; waitMs: number | null }> {
    const now = nowMs();
    return this.accounts.map((a, idx) => {
      const label = a.email || `Account ${idx + 1}`;
      if (a.enabled === false) {
        const reasonStr = a.suspended
          ? `suspended (${a.suspendedReason || "terms of service violation"})`
          : a.verificationRequired
            ? `verification required (${a.verificationRequiredReason || "visit accounts.google.com"})${a.verificationUrl ? ` - verify at ${a.verificationUrl}` : ""}`
            : "account disabled";
        return { email: label, reason: reasonStr, waitMs: null };
      }

      if (isSuspendedForFamily(a, family)) {
        return {
          email: label,
          reason: `suspended for ${family} (${a.suspendedReason || "terms of service violation"})`,
          waitMs: null,
        };
      }

      if (this.isAccountCoolingDown(a)) {
        const remainingMs = Math.max(0, (a.coolingDownUntil ?? now) - now);
        const remSec = Math.ceil(remainingMs / 1000);
        return {
          email: label,
          reason: `cooling down (${a.cooldownReason ?? "error"}, ${remSec}s remaining)`,
          waitMs: remainingMs,
        };
      }

      // An account that provably lacks the model is not "unavailable" and has no
      // wait time: waiting will never make it serve the request. Report it as the
      // entitlement miss it is, otherwise the summary blames quota for a model
      // this account was never entitled to.
      if (accountLacksModel(a, model, DEFAULT_QUOTA_CACHE_TTL_MS)) {
        return {
          email: label,
          reason: `no entitlement for this model (catalog does not list it)`,
          waitMs: null,
        };
      }

      // Check rate limit reset time
      const quotaKey = getQuotaKey(family, headerStyle, model);
      let resetTime = a.rateLimitResetTimes[quotaKey];
      if (family === "gemini" && resetTime === undefined) {
        const fallbackKey = getQuotaKey(family, "antigravity", model);
        resetTime = a.rateLimitResetTimes[fallbackKey];
      }
      // Older adapter builds marked the family-wide key with no model. Without
      // this lookup the account fell through to "temporarily unavailable" even
      // though a concrete reset was persisted.
      if (family === "gemini" && resetTime === undefined) {
        resetTime = a.rateLimitResetTimes[getQuotaKey(family, headerStyle)];
      }

      if (resetTime !== undefined && resetTime > now) {
        const remainingMs = resetTime - now;
        const remSec = Math.ceil(remainingMs / 1000);
        const durationStr = remSec >= 3600
          ? `${(remSec / 3600).toFixed(1)}h`
          : remSec >= 60
          ? `${Math.ceil(remSec / 60)}m`
          : `${remSec}s`;
        const resetDate = new Date(resetTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        return {
          email: label,
          reason: `quota/rate-limited (resets at ~${resetDate}, in ${durationStr})`,
          waitMs: remainingMs,
        };
      }

      // Check soft quota / exhausted cached quota. A future resetTime alone is
      // not exhaustion (weekly-only buckets always have one), so the group must
      // be drained for this reason to apply.
      const quotaGroup = resolveQuotaGroup(family, model);
      const groupData = a.cachedQuota?.[quotaGroup];
      const exhaustedFraction = exhaustedRemainingFraction(groupData);
      if (groupData?.resetTime && exhaustedFraction !== undefined) {
        const resetMs = new Date(groupData.resetTime).getTime();
        if (resetMs > now) {
          const remainingMs = resetMs - now;
          const remSec = Math.ceil(remainingMs / 1000);
          const durationStr = remSec >= 3600
            ? `${(remSec / 3600).toFixed(1)}h`
            : remSec >= 60
            ? `${Math.ceil(remSec / 60)}m`
            : `${remSec}s`;
          const resetDate = new Date(resetMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          return {
            email: label,
            reason: `quota exhausted (${(exhaustedFraction * 100).toFixed(0)}% remaining, resets at ~${resetDate}, in ${durationStr})`,
            waitMs: remainingMs,
          };
        }
      }

      // Reaching this point means none of the block conditions apply, so the
      // account is selectable. Saying "temporarily unavailable" here made the
      // blocked-pool summary claim a healthy account was down (measured
      // 2026-12-04: the only account with the Neon grant was reported as
      // unavailable while it was the one the selector had just picked).
      return { email: label, reason: "available", waitMs: 0 };
    });
  }

  getAccounts(): ManagedAccount[] {
    return [...this.accounts];
  }

  async saveToDisk(): Promise<void> {
    const claudeIndex = Math.max(0, this.currentAccountIndexByFamily.claude);
    const geminiIndex = Math.max(0, this.currentAccountIndexByFamily.gemini);
    
    const storage: AccountStorageV4 = {
      version: 4,
      accounts: this.accounts.map((a) => ({
        email: a.email,
        refreshToken: a.parts.refreshToken,
        projectId: a.parts.projectId,
        managedProjectId: a.parts.managedProjectId,
        addedAt: a.addedAt,
        lastUsed: a.lastUsed,
        enabled: a.enabled,
        lastSwitchReason: a.lastSwitchReason,
        rateLimitResetTimes: Object.keys(a.rateLimitResetTimes).length > 0 ? a.rateLimitResetTimes : undefined,
        coolingDownUntil: a.coolingDownUntil,
        cooldownReason: a.cooldownReason,
        fingerprint: a.fingerprint,
        fingerprintHistory: a.fingerprintHistory?.length ? a.fingerprintHistory : undefined,
        cachedQuota: a.cachedQuota && Object.keys(a.cachedQuota).length > 0 ? a.cachedQuota : undefined,
        cachedQuotaUpdatedAt: a.cachedQuotaUpdatedAt,
        modelCatalog: a.modelCatalog,
        verificationRequired: a.verificationRequired,
        verificationRequiredAt: a.verificationRequiredAt,
        verificationRequiredReason: a.verificationRequiredReason,
        verificationUrl: a.verificationUrl,
        suspended: a.suspended,
        suspendedAt: a.suspendedAt,
        suspendedReason: a.suspendedReason,
        suspendedFamilies: a.suspendedFamilies?.length ? a.suspendedFamilies : undefined,
      })),
      activeIndex: claudeIndex,
      activeIndexByFamily: {
        claude: claudeIndex,
        gemini: geminiIndex,
      },
    };

    await saveAccountsReplace(storage);
  }

  requestSaveToDisk(): void {
    if (this.savePending) {
      return;
    }
    this.savePending = true;
    this.saveTimeout = setTimeout(() => {
      void this.executeSave();
    }, 1000);
  }

  async flushSaveToDisk(): Promise<void> {
    if (!this.savePending) {
      return;
    }
    return new Promise<void>((resolve) => {
      this.savePromiseResolvers.push(resolve);
    });
  }

  private async executeSave(): Promise<void> {
    this.savePending = false;
    this.saveTimeout = null;
    
    try {
      await this.saveToDisk();
    } catch {
      // best-effort persistence; avoid unhandled rejection from timer-driven saves
    } finally {
      const resolvers = this.savePromiseResolvers;
      this.savePromiseResolvers = [];
      for (const resolve of resolvers) {
        resolve();
      }
    }
  }

  // ========== Fingerprint Management ==========

  /**
   * Regenerate fingerprint for an account, saving the old one to history.
   * @param accountIndex - Index of the account to regenerate fingerprint for
   * @returns The new fingerprint, or null if account not found
   */
  regenerateAccountFingerprint(accountIndex: number): Fingerprint | null {
    const account = this.accounts[accountIndex];
    if (!account) return null;
    
    // Save current fingerprint to history if it exists
    if (account.fingerprint) {
      const historyEntry: FingerprintVersion = {
        fingerprint: account.fingerprint,
        timestamp: nowMs(),
        reason: 'regenerated',
      };
      
      if (!account.fingerprintHistory) {
        account.fingerprintHistory = [];
      }
      
      // Add to beginning of history (most recent first)
      account.fingerprintHistory.unshift(historyEntry);
      
      // Trim to max history size
      if (account.fingerprintHistory.length > MAX_FINGERPRINT_HISTORY) {
        account.fingerprintHistory = account.fingerprintHistory.slice(0, MAX_FINGERPRINT_HISTORY);
      }
    }

    // Generate and assign new fingerprint
    account.fingerprint = generateFingerprint();
    this.requestSaveToDisk();
    
    return account.fingerprint;
  }

  /**
   * Restore a fingerprint from history for an account.
   * @param accountIndex - Index of the account
   * @param historyIndex - Index in the fingerprint history to restore from (0 = most recent)
   * @returns The restored fingerprint, or null if account/history not found
   */
  restoreAccountFingerprint(accountIndex: number, historyIndex: number): Fingerprint | null {
    const account = this.accounts[accountIndex];
    if (!account) return null;

    const history = account.fingerprintHistory;
    if (!history || historyIndex < 0 || historyIndex >= history.length) {
      return null;
    }
    
    // Capture the fingerprint to restore BEFORE modifying history
    const fingerprintToRestore = history[historyIndex]!.fingerprint;
    
    // Save current fingerprint to history before restoring (if it exists)
    if (account.fingerprint) {
      const historyEntry: FingerprintVersion = {
        fingerprint: account.fingerprint,
        timestamp: nowMs(),
        reason: 'restored',
      };
      
      account.fingerprintHistory!.unshift(historyEntry);
      
      // Trim to max history size
      if (account.fingerprintHistory!.length > MAX_FINGERPRINT_HISTORY) {
        account.fingerprintHistory = account.fingerprintHistory!.slice(0, MAX_FINGERPRINT_HISTORY);
      }
    }

    // Restore the fingerprint
    account.fingerprint = { ...fingerprintToRestore, createdAt: nowMs() };
    
    this.requestSaveToDisk();
    
    return account.fingerprint;
  }

  /**
   * Get fingerprint history for an account.
   * @param accountIndex - Index of the account
   * @returns Array of fingerprint versions, or empty array if not found
   */
  getAccountFingerprintHistory(accountIndex: number): FingerprintVersion[] {
    const account = this.accounts[accountIndex];
    if (!account || !account.fingerprintHistory) {
      return [];
    }
    return [...account.fingerprintHistory];
  }

  updateQuotaCache(accountIndex: number, quotaGroups: Partial<Record<QuotaGroup, QuotaGroupSummary>>): void {
    const account = this.accounts[accountIndex];
    if (account) {
      account.cachedQuota = quotaGroups;
      account.cachedQuotaUpdatedAt = nowMs();
    }
  }

  /** Stores the measured per-account model catalog used to steer rotation. */
  updateModelCatalog(accountIndex: number, catalog: AccountModelCatalog | undefined): void {
    const account = this.accounts[accountIndex];
    if (!account) {
      return;
    }
    // `undefined` is meaningful here: a 404 invalidates the measured catalog
    // so the next refresh re-measures instead of trusting a stale entry.
    if (catalog) {
      account.modelCatalog = catalog;
    } else {
      delete account.modelCatalog;
    }
  }

  /**
   * How the pool stands for a given model: how many accounts are measured to
   * have it, how many are measured to lack it, and how many are still unknown.
   */
  getModelAvailability(model?: string | null, ttlMs: number = 10 * 60 * 1000): { entitled: number; missing: number; unknown: number } {
    const enabled = this.accounts.filter((a) => a.enabled !== false);
    if (!model) {
      return { entitled: enabled.length, missing: 0, unknown: 0 };
    }
    let entitled = 0;
    let missing = 0;
    let unknown = 0;
    for (const account of enabled) {
      const verdict = catalogAllowsModel(account.modelCatalog, model, ttlMs);
      if (verdict === "unknown") unknown += 1;
      else if (verdict) entitled += 1;
      else missing += 1;
    }
    return { entitled, missing, unknown };
  }

  isAccountOverSoftQuota(account: ManagedAccount, family: ModelFamily, thresholdPercent: number, cacheTtlMs: number, model?: string | null): boolean {
    return isOverSoftQuotaThreshold(account, family, thresholdPercent, cacheTtlMs, model);
  }

  getAccountsForQuotaCheck(): AccountMetadataV3[] {
    return this.accounts.map((a) => ({
      email: a.email,
      refreshToken: a.parts.refreshToken,
      projectId: a.parts.projectId,
      managedProjectId: a.parts.managedProjectId,
      addedAt: a.addedAt,
      lastUsed: a.lastUsed,
      enabled: a.enabled,
      suspended: a.suspended,
      suspendedFamilies: a.suspendedFamilies,
    }));
  }

  getOldestQuotaCacheAge(): number | null {
    let oldest: number | null = null;
    for (const acc of this.accounts) {
      if (acc.enabled === false) continue;
      if (acc.cachedQuotaUpdatedAt == null) return null;
      const age = nowMs() - acc.cachedQuotaUpdatedAt;
      if (oldest === null || age > oldest) oldest = age;
    }
    return oldest;
  }

  areAllAccountsOverSoftQuota(family: ModelFamily, thresholdPercent: number, cacheTtlMs: number, model?: string | null): boolean {
    if (thresholdPercent >= 100) return false;
    const enabled = this.accounts.filter(a => a.enabled !== false);
    if (enabled.length === 0) return false;
    return enabled.every(a => isOverSoftQuotaThreshold(a, family, thresholdPercent, cacheTtlMs, model));
  }

  /**
   * Get minimum wait time until any account's soft quota resets.
   * Returns 0 if any account is available (not over threshold).
   * Returns the minimum resetTime across all over-threshold accounts.
   * Returns null if no resetTime data is available.
   */
  getMinWaitTimeForSoftQuota(
    family: ModelFamily,
    thresholdPercent: number,
    cacheTtlMs: number,
    model?: string | null
  ): number | null {
    if (thresholdPercent >= 100) return 0;
    
    const enabled = this.accounts.filter(a => a.enabled !== false);
    if (enabled.length === 0) return null;
    
    // If any account is available (not over threshold), no wait needed
    const available = enabled.filter(a => !isOverSoftQuotaThreshold(a, family, thresholdPercent, cacheTtlMs, model));
    if (available.length > 0) return 0;
    
    // All accounts are over threshold - find earliest reset time
    // For gemini family, we MUST have the model to distinguish pro vs flash quotas.
    // Fail-open (return null = no wait info) if model is missing to avoid blocking on wrong quota.
    if (!model && family !== "claude") return null;
    const quotaGroup = resolveQuotaGroup(family, model);
    const now = nowMs();
    const waitTimes: number[] = [];
    
    for (const acc of enabled) {
      const groupData = acc.cachedQuota?.[quotaGroup];
      if (groupData?.resetTime) {
        const resetTimestamp = Date.parse(groupData.resetTime);
        if (Number.isFinite(resetTimestamp)) {
          waitTimes.push(Math.max(0, resetTimestamp - now));
        }
      }
    }
    
    if (waitTimes.length === 0) return null;
    const minWait = Math.min(...waitTimes);
    // Treat 0 as stale cache (resetTime in the past) → fail-open to avoid spin loop
    return minWait === 0 ? null : minWait;
  }
}
