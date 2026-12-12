/**
 * OpenCode v2 Plugin Adapter
 * 
 * Provides native compatibility with the @opencode/plugin v2 specification
 * (OpenCode v2.0+) while sharing backend logic, accounts, and tools with v1.
 */

import { checkAccountsQuota, formatQuotaReportMarkdown, fetchAvailableModels, type QuotaGroup, type QuotaGroupSummary } from "../plugin/quota";
import { EngineStatsManager } from "../plugin/stats";
import { loadConfig, initRuntimeConfig } from "../plugin/config";
import { loadAccounts, updateAccountsStorage, type ModelFamily } from "../plugin/storage";
import { AccountManager, computeSoftQuotaCacheTtlMs, resolveQuotaGroup } from "../plugin/accounts";
import { refreshAccessToken } from "../plugin/token";
import { formatRefreshParts, parseRefreshParts, accessTokenExpired } from "../plugin/auth";
import { persistAccountPool, extractToSSuspensionReason, extractSuspendedFamily, extractVerificationErrorDetails } from "../plugin";
import { authorizeAntigravity, exchangeAntigravity, type AntigravityTokenExchangeResult } from "../antigravity/oauth";
import { ensureProjectContext } from "../plugin/project";
import { resolveCachedAuth } from "../plugin/cache";
import { executeSearchWithRotation } from "../plugin/search";
import { createLogger } from "../plugin/logger";
import { writeRequestAudit } from "../plugin/debug";
import { aggregateUsage, buildUsageEntry, estimateCapacity, formatUsageReport, readQuotaSnapshots, readUsage, recordUsage } from "../plugin/usage-ledger";
import { ANTIGRAVITY_DEFAULT_PROJECT_ID, ANTIGRAVITY_ENDPOINT_FALLBACKS, ANTIGRAVITY_PROVIDER_ID } from "../constants";
import type { OAuthAuthDetails } from "../plugin/types";
import {
  prepareAntigravityRequest,
  transformAntigravityResponse,
  isGenerativeLanguageRequest,
} from "../plugin/request";
import { cloudCodeStreamToInteractionsStream, isInteractionsRequest } from "./interactions-stream";
import { GEMINI_XHIGH_THINKING_BUDGET, OPENCODE_MODEL_DEFINITIONS, type OpencodeModelDefinitions } from "../plugin/config/models";
import { collectDiscoveredModelsFromPool } from "../plugin/config/model-discovery";
import { buildAccountModelCatalog } from "../plugin/model-entitlements";
import { updateOpencodeConfig } from "../plugin/config/updater";

const log = createLogger("v2-adapter");

const MOCK_CLIENT: any = { tui: { showToast: async () => {} } };

/**
 * Resolves a valid access token for an account, reusing the shared auth cache
 * (keyed by the packed refresh string) so we do not hit Google's OAuth endpoint
 * on every single model request. Only refreshes when the cached token is
 * missing or within the expiry buffer.
 */
async function getAccessToken(
  account: { refreshToken: string; projectId?: string; managedProjectId?: string },
): Promise<string> {
  const packedRefresh = formatRefreshParts({
    refreshToken: account.refreshToken,
    projectId: account.projectId,
    managedProjectId: account.managedProjectId,
  });
  const mockAuth: OAuthAuthDetails = {
    type: "oauth",
    refresh: packedRefresh,
    access: "",
    expires: 0,
  };

  const resolved = resolveCachedAuth(mockAuth);
  if (resolved.access && !accessTokenExpired(resolved)) {
    return resolved.access;
  }

  try {
    const refreshed = await refreshAccessToken(mockAuth, MOCK_CLIENT, ANTIGRAVITY_PROVIDER_ID);
    if (refreshed?.access && !accessTokenExpired(refreshed)) {
      return refreshed.access;
    }
  } catch (err) {
    log.warn(`Token refresh error in v2 adapter: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Fall back to any (possibly expired) token we already had.
  return resolved.access || "";
}

function resolveFamilyFromRequest(url: string, bodyText: string): { family: ModelFamily; modelName?: string } {
  let modelName = "";
  try {
    const json = JSON.parse(bodyText);
    if (typeof json.model === "string") {
      modelName = json.model;
    }
  } catch {
    // not JSON
  }

  if (!modelName) {
    const urlMatch = url.match(/models\/([^:]+)/);
    if (urlMatch && urlMatch[1]) {
      modelName = urlMatch[1];
    }
  }

  const lower = modelName.toLowerCase();
  if (lower.includes("claude") || lower.includes("opus") || lower.includes("sonnet")) {
    return { family: "claude", modelName };
  }
  return { family: "gemini", modelName };
}


/**
 * True when a 403 body says the model is outside the account's plan.
 *
 * Google answers `MODEL_NOT_IN_PLAN` for models a plan does not include, and the
 * text ends with "pick another model or upgrade the plan". Waiting cannot fix it,
 * so the routing treats it as a permanent miss for that model instead of a
 * cooldown - which every retry used to renew.
 */
export function isModelNotInPlan(message: string | undefined): boolean {
  if (!message) return false;
  return /MODEL_NOT_IN_PLAN|not in your plan/i.test(message);
}

/**
 * True when a 403 message asks the user to verify the Google account.
 *
 * This is neither quota nor plan: the account stays blocked for every model
 * until the interactive verification completes, so it must not be marked as a
 * rate limit (which used to renew a 60s cooldown on each attempt).
 */
export function isVerificationRequiredMessage(message: string | undefined): boolean {
  if (!message) return false;
  return /verify your account|validation_required|account verification/i.test(message);
}

// Shared AccountManager so in-memory quota cache survives between requests.
let sharedAccountManagerPromise: Promise<AccountManager> | null = null;
let quotaRefreshInFlight: Promise<void> | null = null;

function getSharedAccountManager(): Promise<AccountManager> {
  if (!sharedAccountManagerPromise) {
    sharedAccountManagerPromise = AccountManager.loadFromDisk().catch((err) => {
      sharedAccountManagerPromise = null;
      throw err;
    });
  }
  return sharedAccountManagerPromise;
}

/**
 * Refreshes the in-memory + on-disk quota cache from live fetchAvailableModels
 * when it is stale, so getCurrentOrNextForFamily() can route by real remaining
 * quota instead of blindly reusing a depleted account.
 */
async function refreshQuotaCacheForFamily(manager: AccountManager, family: ModelFamily): Promise<void> {
  if (quotaRefreshInFlight) {
    await quotaRefreshInFlight;
    return;
  }

  const ttlMs = computeSoftQuotaCacheTtlMs("auto", 15);
  const snapshot = manager.getAccountsSnapshot();
  const now = Date.now();
  const stale = snapshot.some(
    (a) => a.enabled !== false && (
      a.cachedQuotaUpdatedAt == null ||
      now - a.cachedQuotaUpdatedAt > ttlMs ||
      // Older builds persisted quota without a model catalog; measure it once.
      !a.modelCatalog
    ),
  );
  const quotaGroup = resolveQuotaGroup(family);
  const allDepleted = snapshot.every(
    (a) => a.enabled === false || (a.cachedQuota && (a.cachedQuota[quotaGroup]?.remainingFraction ?? 1) <= 0.1),
  );
  if (!stale && !allDepleted) return;

  const refresh = (async () => {
    const active = snapshot.filter((a) => a.enabled !== false);

    const results = await Promise.all(
      active.map(async (acc) => {
        try {
          const accessToken = await getAccessToken(acc.parts);
          if (!accessToken) return null;
          const projectId = acc.parts.managedProjectId || acc.parts.projectId || "default-cli-project";
          const resp = await fetchAvailableModels(accessToken, projectId);
          return {
            index: acc.index,
            models: (resp.models || {}) as Record<string, any>,
            catalog: buildAccountModelCatalog(resp),
          };
        } catch (e) {
          log.warn(`[quota refresh] failed for ${acc.email}: ${e instanceof Error ? e.message : String(e)}`);
          return null;
        }
      }),
    );

    for (const r of results) {
      if (!r) continue;

      let minClaude = Infinity;
      let resetClaude: string | undefined;
      let minFlash = Infinity;
      let resetFlash: string | undefined;
      let minPro = Infinity;
      let resetPro: string | undefined;
      let minArgon = Infinity;
      let resetArgon: string | undefined;

      for (const [key, m] of Object.entries(r.models)) {
        const qi = m?.quotaInfo;
        if (!qi) continue;
        const frac = typeof qi.remainingFraction === "number" ? Math.max(0, Math.min(1, qi.remainingFraction)) : NaN;
        const label = (m.displayName || key || "").toLowerCase();
        if (label.includes("claude")) {
          // Claude models in Antigravity RPC frequently omit remainingFraction when exhausted or subject to weekly bucket.
          // If remainingFraction is numeric, use it. Otherwise, if resetTime is present, remainingFraction is exhausted (0).
          const claudeFrac = Number.isFinite(frac) ? frac : (qi.resetTime ? 0 : 1);
          if (claudeFrac < minClaude) { minClaude = claudeFrac; resetClaude = qi.resetTime; }
        } else if (label.includes("argon")) {
          if (Number.isFinite(frac) && frac < minArgon) { minArgon = frac; resetArgon = qi.resetTime; }
        } else if (label.includes("flash")) {
          if (Number.isFinite(frac) && frac < minFlash) { minFlash = frac; resetFlash = qi.resetTime; }
        } else if (label.includes("pro")) {
          if (Number.isFinite(frac) && frac < minPro) { minPro = frac; resetPro = qi.resetTime; }
        }
      }

      const quota: Partial<Record<QuotaGroup, QuotaGroupSummary>> = {};
      if (Number.isFinite(minClaude)) quota.claude = { remainingFraction: minClaude, resetTime: resetClaude };
      if (Number.isFinite(minArgon)) quota.argon = { remainingFraction: minArgon, resetTime: resetArgon };
      if (Number.isFinite(minFlash)) quota["gemini-flash"] = { remainingFraction: minFlash, resetTime: resetFlash };
      if (Number.isFinite(minPro)) quota["gemini-pro"] = { remainingFraction: minPro, resetTime: resetPro };
      if (Object.keys(quota).length > 0) {
        manager.updateQuotaCache(r.index, quota);
      }
      // Same response, second purpose: remember which models this account can
      // actually reach so rotation never hands it a model it is not entitled to.
      if (r.catalog && Object.keys(r.catalog.models).length > 0) {
        manager.updateModelCatalog(r.index, r.catalog);
      }
    }

    // Persist the refreshed cache to disk surgically so future restarts benefit.
    // The read and write share one lock: a concurrent request rotating
    // activeIndex or rate limits must not be overwritten by this snapshot.
    try {
      const updatedSnapshot = manager.getAccountsSnapshot();
      if (!process.env.VITEST) {
        await updateAccountsStorage((storage) => {
          for (const r of results) {
            if (!r) continue;
            const stored = storage.accounts[r.index];
            const snap = updatedSnapshot[r.index];
            if (stored && snap) {
              stored.cachedQuota = snap.cachedQuota;
              stored.cachedQuotaUpdatedAt = snap.cachedQuotaUpdatedAt;
              stored.modelCatalog = snap.modelCatalog;
            }
          }
        });
      }
      log.info("[v2 routing] Quota cache refreshed from live fetchAvailableModels");
    } catch (e) {
      log.warn(`[v2 routing] Failed to persist quota cache: ${e instanceof Error ? e.message : String(e)}`);
    }
  })();

  quotaRefreshInFlight = refresh;
  try {
    await refresh;
  } finally {
    quotaRefreshInFlight = null;
  }
}

/**
 * OpenCode v2 domain contracts (2.0.x / @opencode/plugin 2.0.24).
 *
 * These are intentionally declared locally (no runtime dependency on
 * `@opencode/plugin`) so the plugin keeps loading from a plain directory or git
 * install without pulling Effect/@opencode/client into the tree. Shapes mirror
 * `@opencode/plugin/dist/promise/*.d.ts`.
 */

export interface V2Registration {
  dispose: () => Promise<void>;
}

export interface V2LocationInfo {
  readonly directory?: string;
  readonly workspaceID?: string;
  readonly project?: { readonly id?: string; readonly directory?: string; readonly canonical?: string };
}

/** Credential stored by OpenCode core after an OAuth authorization. */
export interface V2OAuthCredential {
  type: "oauth";
  methodID: string;
  refresh: string;
  access: string;
  expires: number;
  metadata?: Record<string, unknown>;
}

export type V2OAuthAuthorization = {
  readonly url: string;
  readonly instructions: string;
  readonly expiresAt?: number;
} & (
  | { readonly mode: "auto"; readonly callback: Promise<V2OAuthCredential> }
  | { readonly mode: "code"; readonly callback: (code: string) => Promise<V2OAuthCredential> }
);

export interface V2IntegrationRef {
  id: string;
  name: string;
}

export type V2IntegrationMethod =
  | { readonly id: string; readonly type: "oauth"; readonly label: string; readonly form?: unknown }
  | { readonly id: string; readonly type: "command"; readonly label: string; readonly command: ReadonlyArray<string> }
  | { readonly type: "key"; readonly label?: string; readonly form?: unknown }
  | { readonly type: "env"; readonly names: ReadonlyArray<string> };

export type V2IntegrationMethodRegistration =
  | {
      readonly integrationID: string;
      readonly method: { readonly id: string; readonly type: "oauth"; readonly label: string; readonly form?: unknown };
      readonly authorize: (answer: Record<string, unknown>) => Promise<V2OAuthAuthorization>;
      readonly refresh?: (credential: V2OAuthCredential) => Promise<V2OAuthCredential>;
      readonly label?: (credential: V2OAuthCredential) => string | undefined;
    }
  | { readonly integrationID: string; readonly method: { readonly id: string; readonly type: "command"; readonly label: string; readonly command: ReadonlyArray<string> } }
  | { readonly integrationID: string; readonly method: { readonly type: "key"; readonly label?: string; readonly form?: unknown } }
  | { readonly integrationID: string; readonly method: { readonly type: "env"; readonly names: ReadonlyArray<string> } };

export interface V2IntegrationEditor {
  list(): readonly V2IntegrationRef[];
  get(id: string): V2IntegrationRef | undefined;
  update(id: string, update: (integration: { id: string; name: string }) => void): void;
  remove(id: string): void;
  readonly method: {
    list(integrationID: string): readonly V2IntegrationMethod[];
    update(input: V2IntegrationMethodRegistration): void;
    remove(integrationID: string, method: V2IntegrationMethod): void;
  };
}

export interface V2ModelVariant {
  id: string;
  settings?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
}

export interface V2ModelDraft {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  status: "alpha" | "beta" | "deprecated" | "active";
  enabled: boolean;
  limit: { context: number; input?: number; output: number };
  capabilities: { tools: boolean; input: string[]; output: string[] };
  variants: V2ModelVariant[];
  [key: string]: unknown;
}

export interface V2ModelEditor {
  list(providerID?: string): readonly V2ModelDraft[];
  get(providerID: string, modelID: string): V2ModelDraft | undefined;
  /** Edits raw model overrides; adds a model only under an available provider. */
  update(providerID: string, modelID: string, update: (model: V2ModelDraft) => void): void;
  remove(providerID: string, modelID: string): void;
  readonly default: {
    get(): { providerID: string; modelID: string } | undefined;
    set(providerID: string, modelID: string): void;
  };
  readonly provider: {
    list(): readonly { readonly provider: { readonly id: string } }[];
    get(providerID: string): { readonly provider: { readonly id: string } } | undefined;
  };
}

export interface V2ToolResult {
  content?: string | ReadonlyArray<{ type: string; text?: string; uri?: string; mime?: string; name?: string }>;
  output?: unknown;
  metadata?: Record<string, unknown>;
}

export interface V2ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly input: unknown;
  readonly execute: (input: any, context: any) => Promise<V2ToolResult>;
  readonly output?: unknown;
  readonly options?: unknown;
}

export interface V2ToolEditor {
  list(): readonly (V2ToolDefinition & { readonly id: string })[];
  get(id: string): (V2ToolDefinition & { readonly id: string }) | undefined;
  namespace(namespace: { name: string; description: string }): void;
  add(tool: V2ToolDefinition): void;
  update(id: string, update: (tool: V2ToolDefinition) => void): void;
  remove(id: string): void;
}

export interface V2CommandInvocation {
  readonly sessionID: string;
  readonly prompt: unknown;
  readonly delivery: "steer" | "queue";
}

export interface V2CommandDefinition {
  readonly name: string;
  readonly description?: string;
  readonly execute: (input: V2CommandInvocation) => Promise<void>;
}

export interface V2CommandEditor {
  add(definition: V2CommandDefinition): void;
}

export interface V2SessionDomain {
  hook: (
    name: string,
    callback: (event: any) => Promise<void> | void,
    options?: { providerID?: string },
  ) => Promise<V2Registration>;
  /** Admits a non-model message into the session transcript (used to display command output). */
  synthetic?: (input: { sessionID: string; text: string }) => Promise<unknown>;
  prompt?: (input: { sessionID: string; text: string; delivery?: "steer" | "queue" }) => Promise<unknown>;
}

export interface V2Context {
  readonly app?: { readonly version?: string };
  readonly location?: V2LocationInfo;
  readonly session?: V2SessionDomain;
  readonly model?: {
    transform: (callback: (editor: V2ModelEditor) => void) => Promise<V2Registration>;
    reload?: () => Promise<void>;
  };
  readonly provider?: {
    transform: (callback: (editor: any) => void) => Promise<V2Registration>;
    reload?: () => Promise<void>;
  };
  readonly tool?: {
    transform: (callback: (editor: V2ToolEditor) => void) => Promise<V2Registration>;
    reload?: () => Promise<void>;
  };
  readonly command?: {
    transform: (callback: (editor: V2CommandEditor) => void) => Promise<V2Registration>;
    reload?: () => Promise<void>;
  };
  readonly integration?: {
    transform: (callback: (editor: V2IntegrationEditor) => void) => Promise<V2Registration>;
    reload?: () => Promise<void>;
  };
}

export type CleanupFunction = () => Promise<void> | void;

async function getQuotaReport(): Promise<string> {
  const storage = await loadAccounts();
  if (!storage || storage.accounts.length === 0) {
    return "No Antigravity accounts configured.";
  }
  const mockClient: any = { tui: { showToast: async () => {} } };
  const quotaResults = await checkAccountsQuota(storage.accounts, mockClient, ANTIGRAVITY_PROVIDER_ID);
  return formatQuotaReportMarkdown(quotaResults);
}


const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Usage report: tokens consumed per account and model from the request ledger,
 * plus the bucket capacity derived from quota snapshots. Default window is seven
 * days for consumption and thirty for the estimate, since capacity needs at least
 * two snapshots with traffic in between.
 */
async function getUsageReport(days = 7): Promise<string> {
  const now = Date.now();
  const usage = readUsage(now - days * DAY_MS);
  const capacityUsage = readUsage(now - 30 * DAY_MS);
  const snapshots = readQuotaSnapshots(now - 30 * DAY_MS);
  const summary = aggregateUsage(usage);
  return formatUsageReport(summary, {
    windowLabel: `last ${days} days`,
    capacity: estimateCapacity(capacityUsage, snapshots),
  });
}

async function performSearch(
  query: string,
  urls?: string[],
  thinking = true,
  signal?: AbortSignal,
): Promise<string> {
  const storage = await loadAccounts();
  if (!storage || storage.accounts.length === 0) {
    return "Error: No Antigravity accounts configured. Please log in first.";
  }

  const total = storage.accounts.length;
  const activeIndex = ((storage.activeIndex ?? 0) % total + total) % total;
  const rotated = [
    ...storage.accounts.slice(activeIndex),
    ...storage.accounts.slice(0, activeIndex),
  ].filter((acc) => acc.enabled !== false && acc.suspended !== true && !acc.suspendedFamilies?.includes("gemini") && !acc.verificationRequired && !!acc.refreshToken);

  if (rotated.length === 0) {
    return "Error: Selected account has no valid credentials.";
  }

  try {
    return await executeSearchWithRotation(
      { query, urls, thinking },
      rotated,
      async (account) => {
        const accessToken = await getAccessToken(account);
        if (!accessToken) return null;
        return {
          accessToken,
          projectId: account.managedProjectId || account.projectId || "default-cli-project",
        };
      },
      { abortSignal: signal },
    );
  } catch (error) {
    return `Search error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * OpenCode v2 setup hook.
 * Called automatically by the v2 plugin supervisor during startup.
 */

/**
 * Disables every model of a provider that is not part of the curated catalog.
 *
 * models.dev publishes a `google` provider with the full Gemini lineup. The
 * Antigravity OAuth credential makes that provider available, so all of those
 * models show up in the picker even though only the curated Antigravity ones
 * can be served. Returns how many entries were disabled.
 *
 * Fail-open: an editor without `list`, or any throw, leaves the list untouched.
 */
/**
 * Persists a ToS suspension detected on the v2 response path, mirroring what the
 * v1 handler writes so both entrypoints share one on-disk state.
 */
/**
 * Persists a Google "Verify your account" block in the v2 path. The account is
 * disabled and out of rotation until the user completes verification; retrying
 * it only produces another 403.
 */
async function persistVerificationRequired(
  accountIndex: number,
  reason: string,
  verifyUrl?: string,
): Promise<void> {
  await updateAccountsStorage((current) => {
    const target = current.accounts[accountIndex];
    if (!target) return;
    target.verificationRequired = true;
    target.verificationRequiredAt ??= Date.now();
    target.verificationRequiredReason = reason;
    if (verifyUrl) target.verificationUrl = verifyUrl;
    target.enabled = false;
  }).catch((error) => {
    log.warn(`[v2 routing] Could not persist verification requirement: ${String(error)}`);
  });
}

async function persistSuspension(
  accountIndex: number,
  reason: string,
  family?: "claude" | "gemini",
): Promise<void> {
  await updateAccountsStorage((current) => {
    const target = current.accounts[accountIndex];
    if (!target) return;
    const normalized = reason.trim();
    if (target.suspendedAt === undefined) {
      target.suspendedAt = Date.now();
    }
    if (normalized) {
      target.suspendedReason = normalized;
    }
    if (family) {
      target.suspendedFamilies = Array.from(
        new Set([...(target.suspendedFamilies ?? []), family]),
      );
    } else {
      target.suspended = true;
      target.enabled = false;
      target.suspendedFamilies = undefined;
    }
  }).catch((error) => {
    log.warn(`[v2 routing] Could not persist suspension: ${String(error)}`);
  });
}

export function hideForeignModels(
  editor: any,
  providerID: string,
  curatedIds: Set<string>,
): number {
  try {
    const listFn = (editor as any)?.list;
    if (typeof listFn !== "function") return 0;
    let hidden = 0;
    for (const existing of listFn.call(editor, providerID) ?? []) {
      if (!existing?.id || curatedIds.has(existing.id)) continue;
      editor.update(providerID, existing.id, (draft: any) => {
        draft.enabled = false;
      });
      hidden++;
    }
    return hidden;
  } catch {
    return 0;
  }
}

export async function setupV2(context: V2Context): Promise<CleanupFunction | void> {
  const directory = context.location?.directory || process.cwd();
  const config = loadConfig(directory);
  initRuntimeConfig(config);

  log.info("Initializing opencode-antigravity-auth in OpenCode v2 mode");

  // Pending work is queued per session so concurrent requests in the same
  // session (parallel tool calls, subagents sharing a session) do not
  // overwrite each other's prepared payload / routing metadata.
  interface PendingEntry {
    prepared: any;
    family?: ModelFamily;
    accountIndex?: number;
    /** Model requested by this call, used to keep rotation entitlement-aware. */
    modelName?: string;
    /** URL the request entered `http.request` with (generativelanguage). */
    url?: string;
    /** URL we rewrote it to (`<endpoint>/v1internal:<action>`). */
    rewrittenUrl?: string;
    /** True when OpenCode sent the Interactions shape and the reply must be translated back. */
    interactions?: boolean;
    /** Account that served this exact request; never a session-wide "latest". */
    email?: string;
    createdAt: number;
  }
  const pendingBySession = new Map<string, PendingEntry[]>();
  const lastFailedMetaBySession = new Map<
    string,
    { family: ModelFamily; accountIndex: number; modelName?: string; email?: string }
  >();
  const transportFailureCountBySession = new Map<string, number>();
  const entitlementFailureCountBySession = new Map<string, number>();
  const MAX_CONSECUTIVE_TRANSPORT_FAILURES = 3;
  const MAX_PENDING_PER_SESSION = 32;
  const PENDING_MAX_AGE_MS = 10 * 60 * 1000;

  const enqueuePending = (sessionID: string, entry: PendingEntry) => {
    const queue = pendingBySession.get(sessionID) ?? [];
    const cutoff = Date.now() - PENDING_MAX_AGE_MS;
    while (queue.length > 0 && queue[0]!.createdAt < cutoff) {
      queue.shift();
    }
    queue.push(entry);
    if (queue.length > MAX_PENDING_PER_SESSION) {
      queue.shift();
    }
    pendingBySession.set(sessionID, queue);
  };

  const peekPending = (sessionID: string): PendingEntry | undefined =>
    pendingBySession.get(sessionID)?.[0];

  /** URL a prepared payload will actually be sent to, when it is known. */
  const pendingRequestUrl = (prepared: any): string | undefined => {
    const request = prepared?.request;
    if (typeof request === "string") return request;
    if (request && typeof request.url === "string") return request.url;
    return undefined;
  };

  /**
   * `new Request(...)` normalizes its URL, so compare normalized forms on both
   * sides instead of raw strings.
   */
  const normalizePendingUrl = (value: string): string => {
    try {
      return new URL(value).href;
    } catch {
      return value;
    }
  };

  const describePendingUrls = (entry: PendingEntry): string[] =>
    [entry.url, entry.rewrittenUrl]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .map(normalizePendingUrl);

  /**
   * Dequeues the pending entry that belongs to `url`.
   *
   * A session can have several requests in flight at once (parallel tool calls,
   * subagents sharing the session), so blind FIFO dequeuing handed one
   * response another request's prepared payload: the model, the account and the
   * recorded usage all came from the wrong call. When the response tells us
   * which URL it answers, only that entry is consumed; a URL matching nothing
   * leaves the queue untouched instead of stealing somebody else's metadata.
   * Without a URL (the retry hook has none) the oldest entry is still used.
   */
  const dequeuePending = (sessionID: string, url?: string): PendingEntry | undefined => {
    const queue = pendingBySession.get(sessionID);
    if (!queue || queue.length === 0) return undefined;
    let index = 0;
    if (url) {
      const wanted = normalizePendingUrl(url);
      const found = queue.findIndex((entry) => describePendingUrls(entry).includes(wanted));
      if (found === -1) return undefined;
      index = found;
    }
    const [entry] = queue.splice(index, 1);
    if (queue.length === 0) {
      pendingBySession.delete(sessionID);
    }
    return entry;
  };

  // 1. Session hooks: Native HTTP request/response pipeline and multi-account retry
  if (context.session && typeof context.session.hook === "function") {
    // Bridge the selected model variant into the request options.
    //
    // The model transform registers variants as `Model.Variant.settings`, but
    // OpenCode v2 does not forward those settings to an OAuth/http-hook provider:
    // measured 2026-11-07, `google/antigravity-gemini-3.8-flash#high`,
    // `...#medium` and `google/antigravity-claude-opus-5-5#high` all reached the
    // backend as their `-low` tier, and the final body carried no
    // `generationConfig.thinkingConfig` at all. The session `context` hook still
    // exposes `model.variant`, and `options` set there are lowered into provider
    // options, so the tier is injected here.
    const TIER_VARIANTS = new Set(["low", "medium", "high", "xhigh", "max"]);
    const CLAUDE_BUDGETS: Record<string, number> = {
      low: 8192,
      medium: 16384,
      high: 24576,
      max: 32768,
    };
    await context.session.hook(
      "context",
      (event: any) => {
        const modelId = typeof event?.model?.id === "string" ? event.model.id.toLowerCase() : "";
        const variant = typeof event?.model?.variant === "string" ? event.model.variant.toLowerCase() : "";
        if (!modelId.startsWith("antigravity-") || !TIER_VARIANTS.has(variant)) {
          return;
        }
        event.options = event.options ?? {};
        const isTieredFamily = /(gemini-4-argon|claude-(?:sonnet|opus)-5-5)/.test(modelId);
        if (modelId.includes("claude") && !isTieredFamily) {
          // Claude with a thinking budget in its id (`-thinking`): the variant is
          // a budget, not a tier suffix.
          event.options.thinkingConfig = { thinkingBudget: CLAUDE_BUDGETS[variant] };
          return;
        }
        if (variant === "xhigh") {
          // OpenCode's ModelThinkingLevel cannot express `xhigh`, so carry it
          // via a dedicated budget that the request transform maps back to `-xhigh`.
          event.options.thinkingConfig = { thinkingBudget: GEMINI_XHIGH_THINKING_BUDGET };
          return;
        }
        // Gemini 3.8 Flash and every tiered family pick the tier from the model
        // id suffix; the request transform reads it back from thinkingConfig.
        event.options.thinkingConfig = { thinkingLevel: variant };
      },
      { providerID: "google" },
    );

    // Intercept outbound HTTP requests to Google Cloud Code
    await context.session.hook("http.request", async (event: any) => {
      const url = event.request?.url || "";
      if (!isGenerativeLanguageRequest(url)) {
        return;
      }

      const storage = await loadAccounts();
      if (!storage || storage.accounts.length === 0) {
        log.warn("Antigravity request detected but no accounts configured");
        return;
      }

      let bodyText = "";
      try {
        bodyText = await event.request.clone().text();
      } catch {
        bodyText = "";
      }

      const { family, modelName } = resolveFamilyFromRequest(url, bodyText);

      // Multi-account rotation via AccountManager (shared singleton keeps quota cache warm)
      let accountManager: AccountManager | null = null;
      try {
        accountManager = await getSharedAccountManager();
        await refreshQuotaCacheForFamily(accountManager, family);
      } catch (err) {
        log.warn(`Failed to initialize AccountManager in v2 adapter: ${err}`);
      }

      let selectedAccount: any = null;
      if (accountManager && accountManager.getAccountCount() > 0) {
        const strategy = config.account_selection_strategy || "hybrid";
        selectedAccount = accountManager.getCurrentOrNextForFamily(
          family,
          modelName,
          strategy,
          "antigravity",
          config.pid_offset_enabled,
          config.soft_quota_threshold_percent,
        );

        if (!selectedAccount) {
          const availability = accountManager.getModelAvailability(modelName);
          // The whole pool was measured and nobody has this model: that is an
          // entitlement problem, not a quota problem, and telling the user to
          // "wait for the reset" would be a lie.
          if (modelName && availability.entitled === 0 && availability.unknown === 0 && availability.missing > 0) {
            const userMessage =
              `[Antigravity] Ninguna de tus cuentas (${availability.missing}) tiene acceso a ${modelName}.\n\n` +
              `El backend no sirve ese modelo a ninguna cuenta del pool, asi que rotar no ayuda.\n\n` +
              `Sugerencias:\n` +
              `1. Usa un modelo que todas las cuentas tienen (google/antigravity-gemini-3.8-flash).\n` +
              `2. Agrega o activa una cuenta con acceso real a ${modelName} y vuelve a intentarlo.`;

            log.warn(`[v2 routing] No account in the pool is entitled to ${modelName}. Early terminating.`);
            enqueuePending(event.sessionID ?? "default", {
              prepared: { blockedEarly: true, userMessage },
              url,
              createdAt: Date.now(),
            });
            return;
          }

          const blockedReasons = accountManager.getAllBlockedReasons(family, modelName, "antigravity");
          // Only the accounts that actually cannot serve belong in a "blocked"
          // summary; listing an available one contradicts the message itself.
          const blockingReasons = blockedReasons.filter((r) => r.waitMs !== 0 || r.reason !== "available");
          const reasonsFormatted = (blockingReasons.length > 0 ? blockingReasons : blockedReasons)
            .map((r) => `• ${r.email}: ${r.reason}`)
            .join("\n");
          const minWaitMs = accountManager.getMinWaitTimeForFamily(family, modelName, "antigravity");
          const waitTimeFormatted = minWaitMs > 0 ? `${Math.ceil(minWaitMs / 60000)}m` : "desconocido";

          // Only some accounts carry the grant, and the ones that do are blocked.
          // Blaming "all accounts are out of quota" makes the user wait for a
          // reset that changes nothing on the accounts that could never serve it.
          const talkedOnly = availability.entitled > 0 && availability.entitled < accountManager.getAccountCount();
          const headline = talkedOnly
            ? `[Antigravity] Ninguna cuenta con acceso a ${modelName} puede atender ahora (${availability.entitled} de ${accountManager.getAccountCount()} lo tienen).`
            : `[Antigravity] Todas tus cuentas (${accountManager.getAccountCount()}) estan bloqueadas para ${family}.`;

          const userMessage =
            headline + "\n\n" +
            (modelName && (availability.entitled > 0 || availability.unknown > 0)
              ? `Cuentas con acceso a ${modelName}: ${availability.entitled}${availability.unknown > 0 ? ` (+${availability.unknown} sin medir)` : ""}.\n\n`
              : "") +
            `Detalle por cuenta:\n${reasonsFormatted}\n\n` +
            `Sugerencias:\n` +
            (talkedOnly
              ? `1. Espera ~${waitTimeFormatted} a que la cuenta con acceso libere cuota, o\n`
              : `1. Cambia temporalmente a otro modelo disponible (ej: google/antigravity-gemini-3.8-flash).\n`) +
            `2. Ejecuta /antigravity-quota o consulta antigravity_quota para revisar los reseteos.\n` +
            `3. Agrega otra cuenta con acceso a ${modelName || family} ejecutando 'opencode auth login'.`;

          log.warn(`[v2 routing] All accounts blocked for ${family}. Early terminating with structured error response.`);

          // Intercept request to stop SessionRunner from hanging by returning synthetic response in http.response
          enqueuePending(event.sessionID ?? "default", {
            prepared: {
              blockedEarly: true,
              userMessage,
            },
            url,
            createdAt: Date.now(),
          });
          return;
        }
      }

      const activeIndex = selectedAccount ? selectedAccount.index : (storage.activeIndex ?? 0);
      const account = (selectedAccount && selectedAccount.parts) 
        ? {
            email: selectedAccount.email,
            refreshToken: selectedAccount.parts.refreshToken,
            projectId: selectedAccount.parts.projectId,
            managedProjectId: selectedAccount.parts.managedProjectId,
          }
        : (storage.accounts[activeIndex] || storage.accounts[0]);

      if (!account || !account.refreshToken) {
        return;
      }

      // Keep storage activeIndex in sync for stats & CLI views
      if (storage.activeIndex !== activeIndex) {
        await updateAccountsStorage((current) => {
          current.activeIndex = activeIndex;
        }).catch(() => {});
      }

      log.info(`[v2 routing] Selected account idx=${activeIndex} (${account.email || "unknown"}) for family=${family} model=${modelName || "default"}`);

      let accessToken = "";
      try {
        accessToken = await getAccessToken(account);
      } catch (err) {
        log.warn(`Token resolution error in v2 adapter: ${err instanceof Error ? err.message : String(err)}`);
      }

      const headers = new Headers(event.request.headers);
      if (accessToken) {
        headers.set("Authorization", `Bearer ${accessToken}`);
      }

      // Resolve the managed project the same way the v1 path does, and persist
      // it so later sessions skip loadCodeAssist. The shared fallback id is
      // never written as if it belonged to the account.
      let resolvedProjectId = account.managedProjectId || account.projectId || "";
      if (accessToken) {
        try {
          const context = await ensureProjectContext({
            type: "oauth",
            refresh: formatRefreshParts({
              refreshToken: account.refreshToken,
              projectId: account.projectId,
              managedProjectId: account.managedProjectId,
            }),
            access: accessToken,
            expires: Date.now() + 60_000,
          });
          if (context.effectiveProjectId) {
            resolvedProjectId = context.effectiveProjectId;
          }
          if (
            accountManager &&
            context.effectiveProjectId &&
            context.effectiveProjectId !== ANTIGRAVITY_DEFAULT_PROJECT_ID &&
            context.effectiveProjectId !== account.managedProjectId &&
            accountManager.setManagedProjectId(activeIndex, context.effectiveProjectId)
          ) {
            await accountManager.saveToDisk().catch(() => {});
          }
        } catch (error) {
          log.warn(`[v2 routing] Project resolution failed: ${String(error)}`);
        }
      }

      const prepared = prepareAntigravityRequest(
        url,
        {
          method: event.request.method,
          headers,
          body: bodyText,
        },
        accessToken,
        resolvedProjectId || "default-cli-project",
        // This hook rewrites the request itself, so it must apply the same
        // preferred host as the v1 fallback loop. Left unspecified,
        // prepareAntigravityRequest defaults to the legacy sandbox host, which
        // measured 2026-11-18 answers 429 RESOURCE_EXHAUSTED for a pool with
        // live quota.
        ANTIGRAVITY_ENDPOINT_FALLBACKS[0],
        "antigravity",
      );

      enqueuePending(event.sessionID ?? "default", {
        prepared,
        family,
        accountIndex: activeIndex,
        modelName: modelName || prepared.effectiveModel || prepared.requestedModel,
        url,
        interactions: isInteractionsRequest(url),
        rewrittenUrl: pendingRequestUrl(prepared),
        email: account?.email,
        createdAt: Date.now(),
      });

      // Audit dump of the exact body the backend receives, for
      // `antigravity-preflight --capture`. Header names only, never values.
      writeRequestAudit(prepared.init?.body, {
        url: String(prepared.request),
        model: prepared.effectiveModel ?? prepared.requestedModel,
        headerKeys: prepared.init?.headers ? Object.keys(prepared.init.headers as Record<string, string>) : [],
      });

      event.request = new Request(prepared.request, prepared.init);
    });

    // Transform inbound SSE responses and extract thinking tokens
    await context.session.hook("http.response", async (event: any) => {
      const sessionKey = event.sessionID ?? "default";
      // The response may or may not carry the request it answers. When it does,
      // consume exactly that request's entry: several requests can share one
      // session and a blind FIFO dequeue gave each of them somebody else's
      // model, account and usage metadata.
      const responseUrl = typeof event.request?.url === "string" ? event.request.url : undefined;
      const entry = dequeuePending(sessionKey, responseUrl);

      // A 403 Terms of Service is not a rate limit: retrying it only burns an
      // attempt per request. Read the body once, here, where the response is
      // still a clone away from the stream.
      let suspension: { reason: string; family?: "claude" | "gemini" } | null = null;
      // Google's "Verify your account to continue" is a 403 that no retry or
      // cooldown clears: the account needs the user to complete verification.
      let verification: { reason: string; verifyUrl?: string } | null = null;
      // A 403 that says "not in your plan" is also permanent, but for this model
      // only: the account is healthy and keeps serving the models it does have.
      let planExcluded = false;
      if (event.response?.status === 403) {
        let errorText = "";
        try {
          errorText = await event.response.clone().text();
        } catch {
          errorText = "";
        }
        const reason = extractToSSuspensionReason(errorText);
        if (reason) {
          suspension = { reason, family: extractSuspendedFamily(errorText) };
        } else {
          const verificationDetails = extractVerificationErrorDetails(errorText);
          if (verificationDetails.validationRequired) {
            verification = {
              reason: verificationDetails.message ?? "Google requires account verification.",
              verifyUrl: verificationDetails.verifyUrl,
            };
          } else {
            planExcluded = isModelNotInPlan(errorText);
          }
        }
      }

      // Recorded before the `!entry` early return: after a 429 rotation the queue
      // is empty for the attempt that finally succeeds, and that success is
      // exactly the one worth counting.
      if (!(entry?.prepared as { blockedEarly?: boolean } | undefined)?.blockedEarly) {
        if (entry?.email) {
          const stats = EngineStatsManager.getInstance();
          const status = event.response?.status;
          if (event.response?.ok) {
            stats.recordSuccess(entry.email);
          } else if (suspension || verification) {
            stats.recordError(entry.email);
          } else if (status === 429 || status === 403) {
            stats.recordRateLimit(entry.email);
          } else if (status !== 404) {
            // A 404 entitlement miss is a capability mismatch, not account
            // health: charging it as an error would penalise a healthy account.
            stats.recordError(entry.email);
          }
        }
      }

      if (!entry || !entry.prepared) {
        return;
      }
      const prepared = entry.prepared;

      if (prepared.blockedEarly) {
        event.response = new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: prepared.userMessage,
              status: "RESOURCE_EXHAUSTED",
            },
          }),
          {
            status: 429,
            statusText: "Too Many Requests",
            headers: {
              "content-type": "application/json",
              "x-should-retry": "false",
            },
          },
        );
        return;
      }

      // Mark account as used or rate-limited on response arrival
      const meta =
        entry.family !== undefined && entry.accountIndex !== undefined
          ? { family: entry.family, accountIndex: entry.accountIndex, modelName: entry.modelName }
          : undefined;
      // A "not in your plan" 403 is not a transient rate limit: waiting does not
      // grant the model, and treating it as a 60s cooldown made every retry renew
      // the wait (measured 2026-12-04: the same account was reported as
      // rate-limited with a fresh 54s on each attempt).
      const isRateLimitedOrQuota =
        event.response &&
        (event.response.status === 429 || event.response.status === 403) &&
        !suspension &&
        !verification &&
        !planExcluded;
      // A 404 on a model the pool *does* serve elsewhere is an entitlement miss,
      // not a quota event: rotate the account without putting it on cooldown.
      const isEntitlementMiss =
        event.response?.status === 404 && Boolean(meta?.modelName);
      if (meta !== undefined) {
        try {
          const mgr = await getSharedAccountManager();
          if (event.response?.ok) {
            mgr.markAccountUsed(meta.accountIndex);
            transportFailureCountBySession.delete(sessionKey);
            entitlementFailureCountBySession.delete(sessionKey);
          } else if (isEntitlementMiss) {
            const availability = mgr.getModelAvailability(meta.modelName);
            if (availability.entitled > 0) {
              // Someone else in the pool can serve it; invalidate this account's
              // catalog so the next refresh re-measures it.
              const snap = mgr.getAccounts()[meta.accountIndex];
              if (snap) {
                snap.modelCatalog = undefined;
              }
            }
          } else if (verification) {
            mgr.markAccountVerificationRequired(
              meta.accountIndex,
              verification.reason,
              verification.verifyUrl,
            );
            await persistVerificationRequired(
              meta.accountIndex,
              verification.reason,
              verification.verifyUrl,
            );
            log.warn(
              `[v2 routing] Verification required on idx=${meta.accountIndex}: ${verification.reason}` +
                (verification.verifyUrl ? ` (${verification.verifyUrl})` : ""),
            );
            if (!process.env.VITEST) {
              await updateAccountsStorage((current) => {
                if (current.accounts.length <= 1) return;
                const nextIdx = (meta.accountIndex + 1) % current.accounts.length;
                current.activeIndex = nextIdx;
              }).catch(() => {});
            }
          } else if (suspension) {
            mgr.markAccountSuspended(
              meta.accountIndex,
              suspension.reason,
              suspension.family,
            );
            await persistSuspension(
              meta.accountIndex,
              suspension.reason,
              suspension.family,
            );
            log.warn(
              `[v2 routing] Suspension detected on idx=${meta.accountIndex}` +
                (suspension.family ? ` for ${suspension.family}` : " (account-wide)"),
            );
            if (!process.env.VITEST) {
              await updateAccountsStorage((current) => {
                if (current.accounts.length <= 1) return;
                const nextIdx = (meta.accountIndex + 1) % current.accounts.length;
                current.activeIndex = nextIdx;
              }).catch(() => {});
            }
          } else if (isRateLimitedOrQuota) {
            // Immediately mark failed account as limited in shared AccountManager & disk cache
            // Scope the cooldown to the model that failed: a 429 on one model
            // must not write the family-wide key and block every other model.
            mgr.markRateLimitedByIndex(meta.accountIndex, 60_000, meta.family, "antigravity", meta.modelName);
            // Invalidate cached quota updatedAt so next request refreshes from live backend
            const failedAccountSnap = mgr.getAccounts()[meta.accountIndex];
            if (failedAccountSnap) {
              failedAccountSnap.cachedQuotaUpdatedAt = 0;
            }
            // Advance activeIndex immediately in storage
            if (!process.env.VITEST) {
              let switchedTo: number | null = null;
              await updateAccountsStorage((current) => {
                if (current.accounts.length <= 1) return;
                const nextIdx = (meta.accountIndex + 1) % current.accounts.length;
                current.activeIndex = nextIdx;
                const failedAccount = current.accounts[meta.accountIndex];
                if (failedAccount) {
                  failedAccount.cachedQuotaUpdatedAt = 0;
                }
                switchedTo = nextIdx;
              }).catch(() => {});
              if (switchedTo !== null) {
                log.warn(`[v2 routing] Account idx=${meta.accountIndex} encountered status=${event.response.status}. Switched activeIndex -> ${switchedTo}`);
              }
            }
          }
        } catch (e) {
          log.warn(`[v2 routing] Error handling response arrival accounting: ${e}`);
        }
      }

      try {
        let transformed = await transformAntigravityResponse(
          event.response,
          prepared.streaming,
          null,
          prepared.requestedModel,
          prepared.projectId,
          prepared.endpoint,
          prepared.effectiveModel,
          prepared.sessionId,
          prepared.toolDebugMissing,
          prepared.toolDebugSummary,
          prepared.toolDebugPayload,
          undefined,
          async (ratings) => {
            if (!config.safety_shield?.enabled) return;
            const highRisk = ratings.filter(
              (r) => r.probability === "HIGH" || r.probability === "MEDIUM"
            );
            if (highRisk.length === 0) return;

            if (config.safety_shield.log_ratings) {
              const details = highRisk.map((r) => `${r.category}:${r.probability}`).join(", ");
              log.warn(`[Safety Shield] Filter risk detected: ${details}`);
            }

            const threshold = config.safety_shield.auto_rotate_threshold ?? 2;
            if (threshold > 0) {
              const storage = await loadAccounts();
              if (storage && storage.accounts.length > 1) {
                const nextIndex = ((storage.activeIndex ?? 0) + 1) % storage.accounts.length;
                if (!process.env.VITEST) {
                  await updateAccountsStorage((current) => {
                    current.activeIndex = nextIndex % Math.max(current.accounts.length, 1);
                  });
                }
                log.warn(`[Safety Shield] High risk threshold reached. Preventive rotation to account index ${nextIndex}`);
              }
            }
          },
          (usage) => {
            // One ledger row per response: the backend publishes no token
            // allowance, so this is the only way to measure what a bucket holds.
            recordUsage(
              buildUsageEntry(usage, {
                // Attribute to the account carried by this request's queue
                // entry, so concurrent requests are not credited to whichever
                // account happened to be selected last.
                account: entry.email,
                model: prepared.effectiveModel,
                session: sessionKey,
              }),
            );
          },
        );
        // OpenCode 2.4.4 speaks its own `google-interactions` protocol, so a
        // Cloud Code SSE body has to be rewritten into `event_type` frames or the
        // client rejects every chunk with "Invalid ... stream event".
        if (entry?.interactions && transformed?.ok && transformed.body) {
          try {
            const translatedStream = cloudCodeStreamToInteractionsStream(transformed.body, {
              interactionId: `antigravity_${Date.now()}`,
            });
            transformed = new Response(translatedStream, {
              status: transformed.status,
              statusText: transformed.statusText,
              headers: (() => {
                const headers = new Headers(transformed.headers);
                headers.set("content-type", "text/event-stream");
                headers.delete("content-length");
                return headers;
              })(),
            });
          } catch (translateError) {
            log.warn(`[v2 interactions] Could not translate the stream: ${String(translateError)}`);
          }
        }
        event.response = transformed;
        // If Google returned 429/403 or quota exceeded, inject x-should-retry: true into transformed response
        // so OpenCode SessionRunner invokes hook("retry") to rotate accounts instead of aborting the session
        if (event.response && (event.response.status === 429 || event.response.status === 403)) {
          const headers = new Headers(event.response.headers);
          headers.set("x-should-retry", "true");
          event.response = new Response(event.response.body, {
            status: event.response.status,
            statusText: event.response.statusText,
            headers,
          });
        }
      } catch (error) {
        log.warn(`Response transform error in v2 adapter: ${error}`);
      } finally {
        if (!event.response?.ok && meta) {
          lastFailedMetaBySession.set(sessionKey, { ...meta, email: entry.email });
        }
      }
    });

    // Native retry hook: fast failover to next account on HTTP 429, 403,
    // or transport failures (Decode error / truncated SSE streams).
    await context.session.hook("retry", async (event: any) => {
      const status = event.error?.status;
      const message = (event.error?.message || "").toLowerCase();

      const isNotFound =
        status === 404 ||
        message.includes("requested entity was not found") ||
        message.includes("not_found");
      const isRotatable =
        status === 429 ||
        status === 403 ||
        isNotFound ||
        message.includes("decode") ||
        message.includes("stream") ||
        message.includes("eof") ||
        message.includes("econnreset") ||
        message.includes("socket connection was closed") ||
        message.includes("quota exceeded");

      const sessionKey = event.sessionID ?? "default";
      let meta = lastFailedMetaBySession.get(sessionKey);
      lastFailedMetaBySession.delete(sessionKey);
      if (!meta) {
        const pending = dequeuePending(sessionKey);
        if (pending?.family !== undefined && pending?.accountIndex !== undefined) {
          meta = {
            family: pending.family,
            accountIndex: pending.accountIndex,
            modelName: pending.modelName,
            email: pending.email,
          };
        }
      }

      if (!isRotatable) return;

      const isTransportFailure =
        message.includes("econnreset") ||
        message.includes("socket connection was closed") ||
        message.includes("decode") ||
        message.includes("stream") ||
        message.includes("eof");

      if (isTransportFailure) {
        const currentFailures = (transportFailureCountBySession.get(sessionKey) ?? 0) + 1;
        transportFailureCountBySession.set(sessionKey, currentFailures);

        if (currentFailures >= MAX_CONSECUTIVE_TRANSPORT_FAILURES) {
          log.warn(
            `[v2 routing] Circuit breaker triggered: ${currentFailures} consecutive transport dropouts on session ${sessionKey}. Halting retry loop to prevent runaway cycles. Prompt compaction required.`
          );
          transportFailureCountBySession.delete(sessionKey);
          event.decision = { retry: false };
          return;
        }
      }

      const storage = await loadAccounts();
      // A transport drop that never produced a response is the only case the
      // response hook cannot see; HTTP 429/403 are already counted there.
      const failedEmail = status === undefined ? meta?.email : undefined;
      if (isTransportFailure && failedEmail) {
        EngineStatsManager.getInstance().recordError(failedEmail);
      }
      if (!storage || storage.accounts.length <= 1) {
        if (isTransportFailure) {
          event.decision = { retry: true, delay: 500 };
        }
        return;
      }

      if (isNotFound) {
        // Bound the hunt: one attempt per account, then stop instead of cycling
        // forever over a model nobody in the pool can serve.
        const attempts = (entitlementFailureCountBySession.get(sessionKey) ?? 0) + 1;
        entitlementFailureCountBySession.set(sessionKey, attempts);
        if (attempts > storage.accounts.length) {
          log.warn(
            `[v2 routing] Giving up on ${meta?.modelName ?? "the requested model"} after ${attempts - 1} account(s) answered 404.`,
          );
          entitlementFailureCountBySession.delete(sessionKey);
          event.decision = { retry: false };
          return;
        }
      }

      const family: ModelFamily = meta?.family ?? "claude";
      const prevIndex = meta?.accountIndex ?? storage.activeIndex ?? 0;
      const nextIndex = (prevIndex + 1) % storage.accounts.length;

      let mgr: AccountManager | undefined;
      try {
        // Advance the shared manager's cursor for this family so the next
        // request for the same model family lands on the healthy account.
        mgr = await getSharedAccountManager();
        const planExcluded = isModelNotInPlan(message);
        const verificationRequired = isVerificationRequiredMessage(message);
        if (verificationRequired) {
          // The account is disabled by the response hook; waiting cannot clear a
          // verification prompt and a 60s cooldown only renews the false "rate
          // limit" report on every attempt.
          log.info(`[v2 routing] ${meta?.modelName ?? "model"} needs account verification; rotating without cooldown`);
        } else if (planExcluded) {
          // The account is healthy; only this model is outside its plan. There is
          // nothing to wait for, so advance the cursor without a cooldown that
          // every retry would renew.
          log.info(`[v2 routing] ${meta?.modelName ?? "model"} is not in this account's plan; rotating without cooldown`);
        } else if (status === 429 || status === 403) {
          // Put the failed account on a temporary cooldown for this model only
          mgr.markRateLimitedByIndex(prevIndex, 60_000, family, "antigravity", meta?.modelName);
        }
        if (isNotFound) {
          // A 404 is proof that the measured catalog was stale for this model;
          // forget it so the account is re-measured instead of trusted blindly.
          mgr.updateModelCatalog(prevIndex, undefined);
        }
        mgr.getCurrentOrNextForFamily(
          family,
          meta?.modelName ?? null,
          "round-robin",
          "antigravity",
          false,
          100,
        );
      } catch {
        // Manager resync failure is non-fatal; storage still moves below.
      }

      // Persist the rotation and the fields this path used to drop (rate-limit
      // windows, model catalog) in one locked read-modify-write, so a concurrent
      // request cannot clobber them and they survive a restart.
      if (!process.env.VITEST) {
        await updateAccountsStorage((current) => {
          current.activeIndex = nextIndex % Math.max(current.accounts.length, 1);
          const stored =
            (meta?.email ? current.accounts.find((account) => account.email === meta.email) : undefined) ??
            current.accounts[prevIndex];
          const snap = stored ? mgr?.getAccounts().find((account) => account.email === stored.email) : undefined;
          if (stored && snap) {
            stored.rateLimitResetTimes =
              Object.keys(snap.rateLimitResetTimes).length > 0 ? snap.rateLimitResetTimes : undefined;
            stored.cachedQuota = snap.cachedQuota;
            stored.cachedQuotaUpdatedAt = snap.cachedQuotaUpdatedAt;
            stored.modelCatalog = snap.modelCatalog;
          }
        }).catch((error) => {
          log.warn(`[v2 routing] Failed to persist failover state: ${error instanceof Error ? error.message : String(error)}`);
        });
      }

      log.info(`[v2 routing] Failover rotate idx ${prevIndex} -> ${nextIndex} for family=${family} model=${meta?.modelName ?? "default"} (status=${status ?? "transport"}, 404=${isNotFound})`);
      event.decision = { retry: true, delay: 500 };
    });
  }

  let discoveredModels: OpencodeModelDefinitions = {};
  const refreshDiscoveredModels = async (): Promise<void> => {
    if (!config.model_discovery) return;
    try {
      const storage = await loadAccounts();
      const pool = (storage?.accounts ?? []).filter(
        (account) =>
          account?.refreshToken &&
          account.enabled !== false &&
          account.suspended !== true &&
          !account.verificationRequired,
      );
      const resolved = await Promise.all(
        pool.map(async (account) => {
          try {
            const accessToken = await getAccessToken(account);
            if (!accessToken) return null;
            return {
              accessToken,
              projectId: account.managedProjectId || account.projectId,
            };
          } catch {
            return null;
          }
        }),
      );
      discoveredModels = await collectDiscoveredModelsFromPool(
        resolved.filter((entry): entry is { accessToken: string; projectId: string | undefined } => entry !== null),
      );
    } catch (error) {
      log.warn(
        `[v2] Model discovery failed, keeping the curated catalog: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  // 1.5 Integration registration: exposes the Antigravity Google OAuth method in
  // OpenCode v2 (`opencode auth login` / TUI connect) and persists every newly
  // authorized account into the plugin's multi-account pool so rotation picks it up.
  if (context.integration && typeof context.integration.transform === "function") {
    await context.integration.transform((editor) => {
      // Ensure the integration is present and human-readable before adding methods.
      editor.update("google", (integration) => {
        if (!integration.name) integration.name = "Google";
      });

      editor.method.update({
        integrationID: "google",
        method: {
          id: "antigravity-oauth",
          type: "oauth",
          label: "OAuth with Google (Antigravity)",
        },
        authorize: async () => {
          const authorization = await authorizeAntigravity("");
          // Capture state (PKCE verifier + project id) so the code callback is stateless.
          let capturedState = "";
          try {
            capturedState = new URL(authorization.url).searchParams.get("state") ?? "";
          } catch {
            capturedState = "";
          }

          return {
            mode: "code" as const,
            url: authorization.url,
            instructions:
              "Sign in with Google, approve Antigravity access, then paste the full redirected localhost URL (or just the authorization code).",
            callback: async (input: string) => {
              let code = (input ?? "").trim();
              let state = capturedState;
              try {
                const parsed = new URL(code);
                code = parsed.searchParams.get("code") ?? code;
                state = parsed.searchParams.get("state") ?? state;
              } catch {
                // Raw code pasted without the redirect URL is fine.
              }
              if (!code) {
                throw new Error("Missing authorization code");
              }
              if (!state) {
                throw new Error("Missing OAuth state; paste the full redirect URL instead of only the code.");
              }

              const result: AntigravityTokenExchangeResult = await exchangeAntigravity(code, state);
              if (result.type !== "success") {
                let detail = result.error || "Antigravity token exchange failed";
                try {
                  const parsed = JSON.parse(detail);
                  detail = parsed.error_description || parsed.error || detail;
                } catch {
                  // keep raw text
                }
                throw new Error(detail);
              }

              // Merge into the multi-account pool used by the v2 rotation engine.
              await persistAccountPool([result], false).catch((e) => {
                log.warn(`Failed to persist Antigravity account: ${e instanceof Error ? e.message : String(e)}`);
              });

              if (config.model_discovery) {
                await refreshDiscoveredModels();
                await context.model?.reload?.().catch(() => {});
              }

              const parts = parseRefreshParts(result.refresh);
              return {
                type: "oauth" as const,
                methodID: "antigravity-oauth",
                refresh: formatRefreshParts(parts),
                access: result.access,
                expires: result.expires,
                metadata: {
                  ...(result.email ? { email: result.email } : {}),
                  ...(result.projectId ? { projectId: result.projectId } : {}),
                },
              };
            },
          };
        },
        refresh: async (credential: V2OAuthCredential) => {
          const parts = parseRefreshParts(credential?.refresh ?? "");
          if (!parts.refreshToken) {
            throw new Error("Missing refresh token for Antigravity credential");
          }
          const mockAuth: OAuthAuthDetails = {
            type: "oauth",
            refresh: formatRefreshParts(parts),
            access: credential?.access ?? "",
            expires: typeof credential?.expires === "number" ? credential.expires : 0,
          };
          const refreshed = await refreshAccessToken(mockAuth, MOCK_CLIENT, ANTIGRAVITY_PROVIDER_ID);
          if (!refreshed?.access) {
            throw new Error("Failed to refresh Antigravity access token");
          }
          return {
            ...credential,
            access: refreshed.access,
            expires: refreshed.expires ?? credential.expires,
            refresh: refreshed.refresh ?? credential.refresh,
          };
        },
        label: (credential: V2OAuthCredential) =>
          typeof credential?.metadata?.email === "string" ? credential.metadata.email : undefined,
      });
    });
  }

  // 1.6 Optional dynamic model discovery (config: `model_discovery`).
  // Asks the backend which models each account actually has, so models this
  // plugin has not curated (for example the Gemini 4 "Argon" line) are registered
  // for the accounts that own them. The union of the whole pool is used: a pool
  // that mixes Free/AI Plus with an entitled account must still offer Argon, and
  // rotation (per-account model catalog) keeps the request on the account that
  // can serve it. Best-effort: any failure keeps the curated catalog, and a
  // failed startup must never break the provider.
  await refreshDiscoveredModels();

  // 2. Model catalog transforms in OpenCode v2.
  // The v2 ModelEditor exposes only list/get/update/remove/default/provider.
  // `update(providerID, modelID, draft => ...)` seeds `Model.Info.default`
  // when the model is absent and adds it under an available provider, which is
  // exactly what we need: the `google` provider becomes available once the
  // Antigravity OAuth integration has at least one connection (section 1.5).
  if (context.model && typeof context.model.transform === "function") {
    await context.model.transform((editor) => {
      // Curated entries win over discovered ones for the same model id.
      const catalog = { ...discoveredModels, ...OPENCODE_MODEL_DEFINITIONS };
      for (const [modelId, def] of Object.entries(catalog)) {
        try {
          editor.update("google", modelId, (draft) => {
            draft.name = def.name;
            draft.enabled = true;
            draft.status = "active";
            draft.limit = { context: def.limit.context, output: def.limit.output };
            draft.capabilities = {
              tools: true,
              input: [...def.modalities.input],
              output: [...def.modalities.output],
            };
            if (def.variants) {
              // v2 Model.Variant = { id, settings?, headers?, body? }. Thinking
              // config rides in `settings`, which OpenCode forwards as provider
              // options (the request transform reads providerOptions.google.*).
              draft.variants = Object.entries(def.variants).map(([vId, vOpt]) => ({
                id: vId,
                settings: { ...vOpt } as Record<string, unknown>,
              }));
            }
          });
        } catch (error) {
          log.warn(
            `[v2] Failed to register model ${modelId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      // Opt-in: keep the picker limited to the curated Antigravity catalog.
      if (config.hide_foreign_models) {
        const hidden = hideForeignModels(editor, "google", new Set(Object.keys(catalog)));
        if (hidden > 0) log.info(`[v2] disabled ${hidden} non-Antigravity google models`);
      }
    });
  }

  // 3. Register tools in OpenCode v2 tool registry.
  // v2 ToolEditor.add takes a definition whose effective name is derived from
  // `name` (there is no `id` field); execute returns structured Tool.Result.
  if (context.tool && typeof context.tool.transform === "function") {
    await context.tool.transform((editor) => {
      // antigravity_quota tool
      editor.add({
        name: "antigravity_quota",
        description: "Check Antigravity quota per account: 5h and weekly windows for Gemini Flash/Pro, Claude/GPT and the Gemini 4 Argon bucket, with absolute reset timestamps, plus which models each account can reach",
        input: {
          type: "object",
          properties: {},
        },
        execute: async () => {
          try {
            const report = await getQuotaReport();
            return { content: report };
          } catch (error) {
            const errMsg = `Error retrieving Antigravity quota: ${error instanceof Error ? error.message : String(error)}`;
            return { content: errMsg };
          }
        },
      });

      // google_search tool
      editor.add({
        name: "google_search",
        description: "Search the web using Google Search and analyze URLs",
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "The search query" },
            urls: {
              type: "array",
              items: { type: "string" },
              description: "List of specific URLs to fetch and analyze",
            },
            thinking: {
              type: "boolean",
              description: "Enable deep thinking for more thorough analysis (default: true)",
            },
          },
          required: ["query"],
        },
        execute: async (args: { query?: string; urls?: string[]; thinking?: boolean }, ctx?: { signal?: AbortSignal }) => {
          if (!args?.query) {
            return { content: "Error: Search query is required." };
          }
          const result = await performSearch(args.query, args.urls, args.thinking, ctx?.signal);
          return { content: result };
        },
      });

      // antigravity_usage tool
      editor.add({
        name: "antigravity_usage",
        description: "Token consumption per account and model from the request ledger, plus the measured capacity of each quota bucket (tokens per 1% and estimated full bucket)",
        input: {
          type: "object",
          properties: {
            days: { type: "number", description: "Window in days (default 7, max 90)" },
          },
        },
        execute: async (args?: { days?: number }) => {
          try {
            const days = Math.min(Math.max(Math.round(args?.days ?? 7), 1), 90);
            return { content: await getUsageReport(days) };
          } catch (error) {
            return { content: `Error retrieving Antigravity usage: ${error instanceof Error ? error.message : String(error)}` };
          }
        },
      });

      // antigravity_stats tool
      editor.add({
        name: "antigravity_stats",
        description: "View real-time engine statistics: request counts, account health scores, rate limit tracking, and signature cache performance",
        input: {
          type: "object",
          properties: {},
        },
        execute: async () => {
          try {
            const storage = await loadAccounts();
            const activeAcc = storage?.accounts?.[storage.activeIndex]?.email;
            const report = EngineStatsManager.getInstance().formatStatsReport(activeAcc, storage?.accounts);
            return { content: report };
          } catch (error) {
            return { content: `Error retrieving Antigravity stats: ${error instanceof Error ? error.message : String(error)}` };
          }
        },
      });
    });
  }

  // 4. Register slash commands in OpenCode v2.
  // v2 CommandDefinition.execute receives the owning session and must deliver
  // its own output (a returned string is ignored). We admit a synthetic message
  // so the report renders in the transcript without triggering a model turn.
  if (context.command && typeof context.command.transform === "function") {
    const deliver = async (
      sessionID: string | undefined,
      text: string,
      delivery: "steer" | "queue",
    ): Promise<void> => {
      if (!sessionID || !context.session || typeof context.session.synthetic !== "function") {
        log.info(`[v2 command] ${text}`);
        return;
      }
      try {
        await context.session.synthetic({ sessionID, text });
      } catch (error) {
        log.warn(`[v2 command] Failed to deliver output: ${error instanceof Error ? error.message : String(error)}`);
      }
    };

    await context.command.transform((editor) => {
      editor.add({
        name: "antigravity-quota",
        description: "View current Antigravity API quotas across accounts",
        execute: async ({ sessionID, delivery }) => {
          try {
            await deliver(sessionID, await getQuotaReport(), delivery);
          } catch (error) {
            await deliver(sessionID, `Error: ${error instanceof Error ? error.message : String(error)}`, delivery);
          }
        },
      });

      editor.add({
        name: "antigravity-usage",
        description: "Token consumption per account and measured bucket capacity",
        execute: async ({ sessionID, delivery }) => {
          try {
            await deliver(sessionID, await getUsageReport(), delivery);
          } catch (error) {
            await deliver(sessionID, `Error: ${error instanceof Error ? error.message : String(error)}`, delivery);
          }
        },
      });

      editor.add({
        name: "antigravity-stats",
        description: "View real-time engine statistics (request counts, health scores, and signature cache)",
        execute: async ({ sessionID, delivery }) => {
          try {
            const storage = await loadAccounts();
            const activeAcc = storage?.accounts?.[storage.activeIndex]?.email;
            await deliver(sessionID, EngineStatsManager.getInstance().formatStatsReport(activeAcc), delivery);
          } catch (error) {
            await deliver(sessionID, `Error: ${error instanceof Error ? error.message : String(error)}`, delivery);
          }
        },
      });

      editor.add({
        name: "antigravity-verify",
        description: "List accounts blocked by Google verification and their URL; use '/antigravity-verify clear' after verifying to re-enable them",
        execute: async ({ sessionID, prompt, delivery }) => {
          try {
            const args = typeof prompt === "string" ? prompt.trim().toLowerCase() : "";
            const clear = args.includes("clear");
            const storage = await loadAccounts();
            const pending = (storage?.accounts ?? []).filter((a) => a.verificationRequired);
            if (pending.length === 0) {
              await deliver(sessionID, "No hay cuentas pendientes de verificación.", delivery);
              return;
            }

            if (clear) {
              await updateAccountsStorage((current) => {
                for (const account of current.accounts) {
                  if (!account.verificationRequired) continue;
                  account.verificationRequired = undefined;
                  account.verificationRequiredAt = undefined;
                  account.verificationRequiredReason = undefined;
                  account.verificationUrl = undefined;
                  account.enabled = true;
                }
              });
              // Drop the in-memory manager so the next request reloads the
              // cleared accounts from disk instead of writing its stale state back.
              sharedAccountManagerPromise = null;
              await deliver(
                sessionID,
                `Re-habilitadas ${pending.length} cuenta(s). Si la verificación ya se completó, el siguiente request funcionará; si no, Google volverá a bloquearlas.`,
                delivery,
              );
              return;
            }

            const lines = pending.map(
              (a) =>
                `• ${a.email ?? "cuenta"}: ${a.verificationRequiredReason ?? "verificación requerida"}` +
                (a.verificationUrl ? `\n  ${a.verificationUrl}` : ""),
            );
            await deliver(
              sessionID,
              `Cuentas que necesitan verificación (${pending.length}):\n${lines.join("\n")}\n\nCompleta la verificación en el navegador y ejecuta /antigravity-verify clear.`,
              delivery,
            );
          } catch (error) {
            await deliver(sessionID, `Error: ${error instanceof Error ? error.message : String(error)}`, delivery);
          }
        },
      });

      editor.add({
        name: "antigravity-setup",
        description: "Zero-config setup: auto-configures opencode.json with Antigravity models, whitelists, and commands",
        execute: async ({ sessionID, delivery }) => {
          try {
            const res = await updateOpencodeConfig({ writeLegacyProviderModels: false });
            if (res.success) {
              const storage = await loadAccounts();
              const count = storage?.accounts?.length ?? 0;
              const accountList = count > 0
                ? storage!.accounts.map((a, i) => `  ${i + 1}. ${a.email || "Account " + (i + 1)}`).join("\n")
                : "  (Sin cuentas configuradas todavía - ejecuta `opencode auth login` para agregar una)";
              const report = `Antigravity configurado con éxito en: ${res.configPath}\n\nCuentas activas (${count}):\n${accountList}\n\nModelos disponibles:\n• google/antigravity-gemini-4-hydrogen (default)\n• google/antigravity-gemini-3.8-flash\n• google/antigravity-gemini-4-neon, carbon\n• google/antigravity-claude-sonnet-5-5, opus-5-5`;
              await deliver(sessionID, report, delivery);
            } else {
              await deliver(sessionID, `Error al configurar: ${res.error}`, delivery);
            }
          } catch (error) {
            await deliver(sessionID, `Error: ${error instanceof Error ? error.message : String(error)}`, delivery);
          }
        },
      });
    });
  }

  // Return clean disposal function
  return () => {
    pendingBySession.clear();
    lastFailedMetaBySession.clear();
    log.info("Cleaning up opencode-antigravity-auth v2 adapter");
  };
}
