import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RETEST_INTERVAL_MS,
  isRetestDue,
  probeSuspendedAccount,
  resetSuspensionRetestState,
} from "./suspension-retest";

/**
 * These tests pin the two properties that make the automatic retest safe:
 * only real evidence clears a suspension, and a permanently suspended account
 * costs at most one probe per interval.
 */

const sseWithText = (text: string) =>
  `data: ${JSON.stringify({
    response: {
      candidates: [{ content: { parts: [{ text }] } }],
      modelVersion: "gemini-3.8-flash-tiered",
    },
  })}\n\n`;

/**
 * A reasoning model can burn the whole tiny output budget on thoughts, so the
 * served account shows `text: ""` plus a modelVersion. That is still proof the
 * account works, and is what a real probe returns.
 */
const sseThoughtsOnly = () =>
  `data: ${JSON.stringify({
    response: {
      candidates: [{ content: { parts: [{ thoughtSignature: "sig", text: "" }] }, finishReason: "MAX_TOKENS" }],
      modelVersion: "gemini-3.8-flash-tiered",
    },
  })}\n\n`;

function mockFetchResponse(status: number, body: string): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status, headers: { "content-type": "text/event-stream" } })),
  );
}

const probeInput = {
  accountIndex: 0,
  accessToken: "token",
  projectId: "project",
  endpoint: "https://daily-cloudcode-pa.googleapis.com",
};

describe("probeSuspendedAccount", () => {
  beforeEach(() => {
    resetSuspensionRetestState();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports reinstated only for a 200 that actually produced text", async () => {
    mockFetchResponse(200, sseWithText("ok"));
    await expect(probeSuspendedAccount(probeInput)).resolves.toMatchObject({ status: "reinstated" });
  });

  it("counts a thoughts-only answer as served, since the model did produce a turn", async () => {
    mockFetchResponse(200, sseThoughtsOnly());
    await expect(probeSuspendedAccount(probeInput)).resolves.toMatchObject({ status: "reinstated" });
  });

  it("does not treat a bare 200 with no modelVersion as reinstatement", async () => {
    // The backend has answered 200 with an empty candidate list for blocked accounts.
    mockFetchResponse(200, `data: ${JSON.stringify({ response: {} })}\n\n`);
    await expect(probeSuspendedAccount(probeInput)).resolves.toMatchObject({ status: "inconclusive" });
  });

  it("keeps the suspension on an explicit ToS 403", async () => {
    mockFetchResponse(
      403,
      JSON.stringify({
        error: {
          code: 403,
          message: "This service has been disabled in this account for violation of Terms of Service",
        },
      }),
    );
    const outcome = await probeSuspendedAccount(probeInput);
    expect(outcome.status).toBe("still-suspended");
    expect(outcome.detail).toContain("403");
  });

  it("keeps the suspension on a VALIDATION_REQUIRED 403", async () => {
    mockFetchResponse(
      403,
      JSON.stringify({
        error: { code: 403, message: "Verify your account to continue.", reason: "VALIDATION_REQUIRED" },
      }),
    );
    await expect(probeSuspendedAccount(probeInput)).resolves.toMatchObject({ status: "still-suspended" });
  });

  it("is inconclusive on a network failure, not a reinstatement", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNRESET"); }));
    const outcome = await probeSuspendedAccount(probeInput);
    expect(outcome.status).toBe("inconclusive");
    expect(outcome.detail).toContain("ECONNRESET");
  });

  it("treats a 5xx as still suspended", async () => {
    mockFetchResponse(503, "service unavailable");
    await expect(probeSuspendedAccount(probeInput)).resolves.toMatchObject({ status: "still-suspended" });
  });
});

describe("isRetestDue", () => {
  beforeEach(() => {
    resetSuspensionRetestState();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is due on first sight and spaced afterwards", async () => {
    expect(isRetestDue(3)).toBe(true);

    mockFetchResponse(403, JSON.stringify({ error: { message: "violation of Terms of Service" } }));
    await probeSuspendedAccount({ ...probeInput, accountIndex: 3 });

    // Read the clock once so the assertion cannot straddle an interval boundary.
    const attemptedAt = Date.now();
    expect(isRetestDue(3, attemptedAt)).toBe(false);
    expect(isRetestDue(3, attemptedAt + RETEST_INTERVAL_MS - 1000)).toBe(false);
    expect(isRetestDue(3, attemptedAt + RETEST_INTERVAL_MS + 1000)).toBe(true);
  });

  it("tracks accounts independently", async () => {
    mockFetchResponse(403, JSON.stringify({ error: { message: "violation of Terms of Service" } }));
    await probeSuspendedAccount({ ...probeInput, accountIndex: 1 });
    expect(isRetestDue(1)).toBe(false);
    expect(isRetestDue(2)).toBe(true);
  });
});
