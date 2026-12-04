/**
 * Automatic retest of ToS-suspended accounts.
 *
 * A "This service has been disabled in this account for violation of Terms of
 * Service" 403 is recorded as a suspension and the account leaves rotation. The
 * mark is sticky by design - a real suspension should not flap back into rotation
 * on its own - but it never expired, so an account Google had already reinstated
 * stayed dead forever. Observed 2026-12-04: an account suspended on 2026-11-25
 * answered HTTP 200 on every model while the plugin kept skipping it, and the
 * only way back was editing `antigravity-accounts.json` by hand.
 *
 * This module makes the mark self-healing without weakening it:
 *
 * - nothing runs while a healthy account can still serve the request;
 * - only a real 200 whose body proves the turn was served clears the suspension,
 *   so a 403, a 401 or a network blip keeps the account exactly as it was;
 * - retests are spaced (`RETEST_INTERVAL_MS`) and attempted at most once per
 *   request loop, so a permanently suspended account costs one wasted call every
 *   few hours instead of one per turn.
 */
import { getAntigravityCliUserAgent } from "../constants";
import { createLogger } from "./logger";
import { debugLogToFile } from "./debug";

const log = createLogger("suspension-retest");

/** Spacing between automatic retests of the same account. */
export const RETEST_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** A probe worse than this is not a healthy account, whatever the status code. */
const PROBE_TIMEOUT_MS = 20_000;

/** Cheapest model the backend still serves, used only to prove the account works. */
export const RETEST_PROBE_MODEL = "gemini-3.8-flash-tiered";

/** account index -> epoch ms of the last retest attempt. */
const lastAttemptByAccount = new Map<number, number>();

export type RetestOutcome =
  | { status: "reinstated"; detail: string }
  | { status: "still-suspended"; detail: string }
  | { status: "inconclusive"; detail: string }
  | { status: "skipped"; detail: string };

export function resetSuspensionRetestState(): void {
  lastAttemptByAccount.clear();
}

/** True when this account may be probed again right now. */
export function isRetestDue(accountIndex: number, nowMs = Date.now()): boolean {
  const last = lastAttemptByAccount.get(accountIndex);
  if (last === undefined) {
    return true;
  }
  return nowMs - last >= RETEST_INTERVAL_MS;
}

function markAttempt(accountIndex: number, nowMs = Date.now()): void {
  lastAttemptByAccount.set(accountIndex, nowMs);
}

/**
 * Reads the body just enough to tell a real answer from an error envelope.
 *
 * The signal is `modelVersion`, not text: the probe caps output at a handful of
 * tokens and a reasoning model can spend all of them on thoughts, leaving
 * `text: ""` while the account served the request perfectly. An error envelope or
 * an empty candidate list carries no `modelVersion` and stays a non-answer.
 */
function hasUsableAnswer(bodyText: string): boolean {
  if (!bodyText) {
    return false;
  }
  if (/"modelVersion"\s*:\s*"[^"]+"/.test(bodyText)) {
    return true;
  }
  // SSE: `data: {"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}}`
  for (const line of bodyText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) {
      continue;
    }
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") {
      continue;
    }
    try {
      const parsed = JSON.parse(payload) as {
        response?: { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      };
      const parts = parsed.response?.candidates?.[0]?.content?.parts ?? [];
      if (parts.some((part) => typeof part?.text === "string" && part.text.trim().length > 0)) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

export interface RetestProbeInput {
  accountIndex: number;
  accessToken: string;
  projectId?: string;
  endpoint: string;
}

/**
 * Probes a suspended account with the smallest possible request.
 *
 * Returns `reinstated` **only** on a 200 whose body proves the backend served the
 * turn (see `hasUsableAnswer`). Everything else (403, 401, 5xx, timeout, empty
 * body) is reported as still-suspended or inconclusive, and the caller must leave
 * the suspension mark untouched.
 */
export async function probeSuspendedAccount(input: RetestProbeInput): Promise<RetestOutcome> {
  markAttempt(input.accountIndex);

  const body = {
    ...(input.projectId ? { project: input.projectId } : {}),
    model: RETEST_PROBE_MODEL,
    userAgent: "antigravity",
    request: {
      contents: [{ role: "user", parts: [{ text: "ping" }] }],
      generationConfig: { maxOutputTokens: 8, temperature: 0 },
    },
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${input.endpoint}/v1internal:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": getAntigravityCliUserAgent(),
        Authorization: `Bearer ${input.accessToken}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    log.info("retest-inconclusive", { accountIndex: input.accountIndex, detail });
    return { status: "inconclusive", detail };
  } finally {
    clearTimeout(timeout);
  }

  const text = await response.text().catch(() => "");

  if (response.status === 200 && hasUsableAnswer(text)) {
    debugLogToFile(`[suspension-retest] account ${input.accountIndex} reinstated (200 with answer)`);
    return { status: "reinstated", detail: "200 with a usable answer" };
  }

  if (response.status === 200) {
    // A 200 without an answer is not proof of reinstatement.
    log.info("retest-empty-answer", { accountIndex: input.accountIndex, detail: text.slice(0, 200) });
    return { status: "inconclusive", detail: "200 without a usable answer" };
  }

  const reason = text.match(/"message"\s*:\s*"([^"]{0,160})"/)?.[1] ?? `HTTP ${response.status}`;
  log.info("retest-still-suspended", { accountIndex: input.accountIndex, status: response.status, reason });
  return { status: "still-suspended", detail: `${response.status}: ${reason}` };
}

/** Minimal view of an account the retest needs. */
export interface RetestableAccount {
  index: number;
  email?: string;
  suspended?: boolean;
  suspendedFamilies?: string[];
  parts?: { projectId?: string; managedProjectId?: string };
}

export interface RetestDependencies {
  /** Enabled accounts snapshot, in pool order. */
  getAccounts: () => RetestableAccount[];
  /** Refreshes the OAuth token for one account. */
  refreshAccess: (account: RetestableAccount) => Promise<string | null>;
  /** Drops the suspension mark in memory and re-enables the account. */
  clearSuspension: (accountIndex: number) => void;
  /** Persists the cleared mark, so the next start does not re-read it. */
  persistCleared: (accountIndex: number) => Promise<void>;
  endpoint: string;
  notify: (message: string, variant: "info" | "warning" | "success" | "error") => Promise<void>;
  debug: (line: string) => void;
  defaultProjectId?: string;
}

/**
 * Re-tests suspended accounts when nothing else can serve the request.
 *
 * The suspension mark is sticky because a real ban should not flap back into
 * rotation. Google does reinstate accounts, though, and nothing here ever
 * expired, so a reinstated account stayed dead until the JSON was edited by hand
 * (observed 2026-12-04). This probes at most one account per loop, only after the
 * pool came up empty, and clears the mark solely on positive evidence.
 *
 * Returns true when an account came back, so the caller retries the selection
 * instead of walking into the "all blocked" path.
 */
export async function retestSuspendedAccounts(deps: RetestDependencies): Promise<boolean> {
  const suspended = deps.getAccounts().filter(
    (account) => account.suspended === true || (account.suspendedFamilies?.length ?? 0) > 0,
  );

  if (suspended.length === 0) {
    return false;
  }

  for (const account of suspended) {
    if (!isRetestDue(account.index)) {
      continue;
    }

    let outcome: RetestOutcome;
    try {
      const accessToken = await deps.refreshAccess(account);
      if (!accessToken) {
        deps.debug(`retest: ${account.email ?? account.index} token refresh failed`);
        continue;
      }

      const projectId =
        account.parts?.managedProjectId ?? account.parts?.projectId ?? deps.defaultProjectId;

      outcome = await probeSuspendedAccount({
        accountIndex: account.index,
        accessToken,
        projectId,
        endpoint: deps.endpoint,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log.info("retest-error", { accountIndex: account.index, detail });
      deps.debug(`retest: ${account.email ?? account.index} errored (${detail})`);
      continue;
    }

    const label = account.email || `Account ${account.index + 1}`;

    if (outcome.status !== "reinstated") {
      deps.debug(`retest: ${label} stayed suspended (${outcome.detail})`);
      continue;
    }

    deps.clearSuspension(account.index);
    try {
      await deps.persistCleared(account.index);
    } catch (persistError) {
      deps.debug(`suspension clear persist failed: ${String(persistError)}`);
    }

    log.info("retest-reinstated", { accountIndex: account.index, email: account.email ?? null });
    await deps.notify(`[OK] ${label} was reinstated by Google and is back in rotation.`, "info");

    return true;
  }

  return false;
}
