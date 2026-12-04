import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  RETEST_INTERVAL_MS,
  resetSuspensionRetestState,
  retestSuspendedAccounts,
  type RetestDependencies,
} from "./suspension-retest";

/**
 * Behaviour of the automatic suspension retest: an account Google reinstated has
 * to come back on its own, a genuinely suspended one has to stay out, and a
 * permanently suspended account must cost at most one probe per interval.
 */

const TOKEN = "violation of Terms of Service";

const sseServed = () =>
  `data: ${JSON.stringify({
    response: {
      candidates: [{ content: { parts: [{ text: "ok" }] } }],
      modelVersion: "gemini-3.8-flash-tiered",
    },
  })}\n\n`;

function suspendedPool() {
  return [
    { index: 0, email: "banned@example.com", suspended: true, parts: { projectId: "p0" } },
    { index: 1, email: "banned2@example.com", suspended: true, parts: { projectId: "p1" } },
  ];
}

function buildDeps(overrides: Partial<RetestDependencies> = {}) {
  const cleared: number[] = [];
  const persisted: number[] = [];
  const notified: string[] = [];
  const debugged: string[] = [];
  const deps: RetestDependencies = {
    getAccounts: () => suspendedPool(),
    refreshAccess: async () => "fresh-access-token",
    clearSuspension: (index) => cleared.push(index),
    persistCleared: async (index) => {
      persisted.push(index);
    },
    endpoint: "https://daily-cloudcode-pa.googleapis.com",
    notify: async (message) => {
      notified.push(message);
    },
    debug: (line) => {
      debugged.push(line);
    },
    defaultProjectId: "aicode-consumers",
    ...overrides,
  };
  return { deps, cleared, persisted, notified, debugged };
}

describe("retestSuspendedAccounts", () => {
  beforeEach(() => {
    resetSuspensionRetestState();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reinstates an account and persists the cleared mark", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(sseServed(), { status: 200 })));
    const { deps, cleared, persisted, notified } = buildDeps();

    await expect(retestSuspendedAccounts(deps)).resolves.toBe(true);

    expect(cleared).toEqual([0]);
    expect(persisted).toEqual([0]);
    expect(notified[0]).toContain("reinstated");
  });

  it("keeps a genuinely suspended account out and never persists a clear", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { code: 403, message: TOKEN } }), { status: 403 })),
    );
    const { deps, cleared, persisted, notified } = buildDeps();

    await expect(retestSuspendedAccounts(deps)).resolves.toBe(false);

    expect(cleared).toEqual([]);
    expect(persisted).toEqual([]);
    expect(notified).toEqual([]);
  });

  it("does not touch the network when nothing is suspended", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { deps } = buildDeps({ getAccounts: () => [{ index: 0, email: "ok@example.com" }] });

    await expect(retestSuspendedAccounts(deps)).resolves.toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not probe again until the interval elapses", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ error: { code: 403, message: TOKEN } }), { status: 403 }));
    vi.stubGlobal("fetch", fetchSpy);
    const { deps } = buildDeps();

    await retestSuspendedAccounts(deps);
    const afterFirst = (fetchSpy as Mock).mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);

    await retestSuspendedAccounts(deps);
    expect((fetchSpy as Mock).mock.calls.length).toBe(afterFirst);

    // Once the interval passes it is allowed to try again.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + RETEST_INTERVAL_MS + 1);
    await retestSuspendedAccounts(deps);
    expect((fetchSpy as Mock).mock.calls.length).toBeGreaterThan(afterFirst);
  });

  it("treats a failed token refresh as inconclusive, not as reinstatement", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { deps, cleared } = buildDeps({ refreshAccess: async () => null });

    await expect(retestSuspendedAccounts(deps)).resolves.toBe(false);
    expect(cleared).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("survives a throwing refresh without clearing anything", async () => {
    const { deps, cleared } = buildDeps({
      refreshAccess: async () => {
        throw new Error("invalid_grant");
      },
    });

    await expect(retestSuspendedAccounts(deps)).resolves.toBe(false);
    expect(cleared).toEqual([]);
  });

  it("still reinstates when persisting the clear fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(sseServed(), { status: 200 })));
    const { deps, cleared, debugged } = buildDeps({
      persistCleared: async () => {
        throw new Error("disk full");
      },
    });

    await expect(retestSuspendedAccounts(deps)).resolves.toBe(true);
    expect(cleared).toEqual([0]);
    expect(debugged.some((line) => line.includes("persist failed"))).toBe(true);
  });

  it("only clears a family-scoped suspension for that account", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(sseServed(), { status: 200 })));
    const { deps, cleared } = buildDeps({
      getAccounts: () => [{ index: 4, email: "partial@example.com", suspendedFamilies: ["gemini"] }],
    });

    await expect(retestSuspendedAccounts(deps)).resolves.toBe(true);
    expect(cleared).toEqual([4]);
  });
});
