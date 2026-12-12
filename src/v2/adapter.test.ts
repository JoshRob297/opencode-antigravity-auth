import { describe, expect, it, vi } from "vitest";
import { isModelNotInPlan, isVerificationRequiredMessage, setupV2, type V2Context } from "./adapter";

describe("v2 error classification", () => {
  it("separates verification from plan and quota errors", () => {
    expect(isVerificationRequiredMessage("Verify your account to continue.")).toBe(true);
    expect(isVerificationRequiredMessage("VALIDATION_REQUIRED")).toBe(true);
    expect(isVerificationRequiredMessage("MODEL_NOT_IN_PLAN: Gemini 4 Neon available in Pro and above plans")).toBe(false);
    expect(isVerificationRequiredMessage("Individual quota reached")).toBe(false);
    expect(isModelNotInPlan("MODEL_NOT_IN_PLAN: Gemini 4 Neon available in Pro and above plans")).toBe(true);
    expect(isModelNotInPlan("Verify your account to continue.")).toBe(false);
  });
});

describe("OpenCode v2 Adapter", () => {
  it(
    "initializes and registers tools, commands, models, and session hooks with OpenCode v2 context",
    async () => {
      const registeredTools: any[] = [];
    const registeredCommands: any[] = [];
    const registeredMethods: any[] = [];
    const registeredHooks: Record<string, Function> = {};
    const updatedModels: any[] = [];

    const mockContext: V2Context = {
      location: { directory: process.cwd() },
      session: {
        hook: vi.fn().mockImplementation(async (name, callback) => {
          registeredHooks[name] = callback;
          return { dispose: async () => {} };
        }),
      },
      model: {
        transform: vi.fn().mockImplementation(async (callback) => {
          const editor = {
            update: (providerId: string, modelId: string, updater: Function) => {
              const draft: any = {};
              updater(draft);
              updatedModels.push({ providerId, modelId, ...draft });
            },
          };
          callback(editor);
          return { dispose: async () => {} };
        }),
      },
      tool: {
        transform: vi.fn().mockImplementation(async (callback) => {
          const editor = {
            // Real v2 ToolEditor derives the effective id from the tool name.
            add: (t: any) => registeredTools.push({ ...t, id: t.name }),
          };
          callback(editor);
          return { dispose: async () => {} };
        }),
      },
      command: {
        transform: vi.fn().mockImplementation(async (callback) => {
          const editor = {
            add: (c: any) => registeredCommands.push(c),
          };
          callback(editor);
          return { dispose: async () => {} };
        }),
      },
      integration: {
        transform: vi.fn().mockImplementation(async (callback) => {
          const editor = {
            list: () => [],
            get: () => undefined,
            remove: () => {},
            update: (_id: string, updater: Function) => updater({ id: "google", name: "Google" }),
            method: {
              list: () => [],
              update: (input: any) => registeredMethods.push(input),
              remove: () => {},
            },
          };
          callback(editor);
          return { dispose: async () => {} };
        }),
      },
    };

    const cleanup = await setupV2(mockContext);
    expect(typeof cleanup).toBe("function");

    // Tools verification
    expect(mockContext.tool?.transform).toHaveBeenCalled();
    const quotaTool = registeredTools.find((t) => t.id === "antigravity_quota");
    expect(quotaTool).toBeDefined();
    expect(quotaTool?.description).toContain("Antigravity quota");

    const searchTool = registeredTools.find((t) => t.id === "google_search");
    expect(searchTool).toBeDefined();
    expect(searchTool?.description).toContain("Google Search");
    expect(searchTool?.input?.properties?.thinking).toEqual({
      type: "boolean",
      description: expect.any(String),
    });

    // Verify tools return structured content { content: ... }
    expect(quotaTool?.input).toBeDefined();
    expect(searchTool?.input).toBeDefined();
    const quotaResult = await quotaTool?.execute();
    expect(quotaResult).toHaveProperty("content");

    // Command verification
    expect(mockContext.command?.transform).toHaveBeenCalled();
    const quotaCommand = registeredCommands.find((c) => c.name === "antigravity-quota");
    expect(quotaCommand).toBeDefined();

    // Model transform verification
    expect(mockContext.model?.transform).toHaveBeenCalled();
    const gemini38 = updatedModels.find((m) => m.modelId === "antigravity-gemini-3.8-flash");
    expect(gemini38).toBeDefined();
    expect(gemini38?.name).toContain("Gemini 3.8 Flash");

    // Integration OAuth verification (regression guard for issue #30)
    expect(mockContext.integration?.transform).toHaveBeenCalled();
    const oauthMethod = registeredMethods.find(
      (m) => m.method?.type === "oauth" && m.method?.id === "antigravity-oauth",
    );
    expect(oauthMethod).toBeDefined();
    expect(oauthMethod?.integrationID).toBe("google");
    expect(typeof oauthMethod?.authorize).toBe("function");
    expect(typeof oauthMethod?.refresh).toBe("function");

    // Session hooks verification
    expect(mockContext.session?.hook).toHaveBeenCalledWith("http.request", expect.any(Function));
    expect(mockContext.session?.hook).toHaveBeenCalledWith("http.response", expect.any(Function));
    expect(mockContext.session?.hook).toHaveBeenCalledWith("retry", expect.any(Function));

    // Test retry hook ignores non-429 errors
    const retryEvent: any = { error: { status: 500 } };
    expect(registeredHooks["retry"]).toBeDefined();
    await registeredHooks["retry"]!(retryEvent);
    expect(retryEvent.decision).toBeUndefined();

    // Variant bridge: OpenCode v2 registers variants as Model.Variant.settings
    // but never forwards them to an http-hook provider, so `context` maps the
    // selected variant to the provider options the request transform reads.
    const variantHook = registeredHooks["context"]!;
    expect(variantHook).toBeDefined();

    const tieredHigh: any = { model: { id: "antigravity-gemini-3.8-flash", variant: "high" }, options: {} };
    variantHook(tieredHigh);
    expect(tieredHigh.options.thinkingConfig).toEqual({ thinkingLevel: "high" });

    const claudeTierHigh: any = { model: { id: "antigravity-claude-opus-5-5", variant: "high" }, options: {} };
    variantHook(claudeTierHigh);
    expect(claudeTierHigh.options.thinkingConfig).toEqual({ thinkingLevel: "high" });

    const claudeThinkingMax: any = {
      model: { id: "antigravity-claude-opus-4-6-thinking", variant: "max" },
      options: {},
    };
    variantHook(claudeThinkingMax);
    expect(claudeThinkingMax.options.thinkingConfig).toEqual({ thinkingBudget: 32768 });

    const geminiXhigh: any = {
      model: { id: "antigravity-gemini-4-hydrogen", variant: "xhigh" },
      options: {},
    };
    variantHook(geminiXhigh);
    expect(geminiXhigh.options.thinkingConfig).toEqual({ thinkingBudget: 28672 });

    const foreignModel: any = { model: { id: "gemini-2.5-pro", variant: "high" }, options: {} };
    variantHook(foreignModel);
    expect(foreignModel.options.thinkingConfig).toBeUndefined();

    const unknownVariant: any = { model: { id: "antigravity-gemini-3.8-flash", variant: "turbo" }, options: {} };
    variantHook(unknownVariant);
    expect(unknownVariant.options.thinkingConfig).toBeUndefined();

    // Verify cleanup execution
    if (typeof cleanup === "function") {
      expect(() => cleanup()).not.toThrow();
    }
  }, 20000);

  it("handles empty or partial v2 context gracefully", async () => {
    const emptyContext: V2Context = {};
    const cleanup = await setupV2(emptyContext);
    expect(typeof cleanup).toBe("function");
  });

  it("queues and routes concurrent requests in the same session without metadata collision", async () => {
    const registeredHooks: Record<string, Function> = {};
    const mockContext: V2Context = {
      session: {
        hook: vi.fn().mockImplementation(async (name, callback) => {
          registeredHooks[name] = callback;
          return { dispose: async () => {} };
        }),
      },
    };

    const cleanup = await setupV2(mockContext);
    expect(typeof cleanup).toBe("function");

    const requestHook = registeredHooks["http.request"];
    const responseHook = registeredHooks["http.response"];
    const retryHook = registeredHooks["retry"];
    expect(requestHook).toBeDefined();
    expect(responseHook).toBeDefined();
    expect(retryHook).toBeDefined();
    if (!requestHook || !responseHook || !retryHook) {
      return;
    }

    // Emulate 2 requests in the same session key
    const sessionID = "ses-concurrent-1";
    const req1: any = {
      sessionID,
      request: new Request("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: "first" }] }] }),
      }),
    };
    const req2: any = {
      sessionID,
      request: new Request("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: "second" }] }] }),
      }),
    };

    await requestHook(req1);
    await requestHook(req2);

    // Response 1 arrives with 429
    const resp1: any = {
      sessionID,
      response: new Response("rate limited", { status: 429 }),
    };
    await responseHook(resp1);

    // Retry hook should see the failed metadata for session
    const retryEvent: any = {
      sessionID,
      error: { status: 429, message: "Resource exhausted" },
    };
    await retryHook(retryEvent);

    // Response 2 arrives OK
    const resp2: any = {
      sessionID,
      response: new Response("data: {\"candidates\":[]}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
    };
    await responseHook(resp2);

    if (typeof cleanup === "function") {
      cleanup();
    }
  }, 15000);
});

describe("hideForeignModels", () => {
  it("disables google models outside the curated catalog, keeping the curated ones", async () => {
    const { hideForeignModels } = await import("./adapter");
    const updates: Array<{ id: string; enabled: any }> = [];
    const editor = {
      list: (providerID: string) =>
        providerID === "google"
          ? [
              { id: "antigravity-gemini-3.8-flash" },
              { id: "antigravity-claude-sonnet-4-6" },
              { id: "gemini-2.5-pro" },
              { id: "gemini-2.5-flash" },
              { id: "deep-research-preview-04-2026" },
            ]
          : [],
      update: (providerID: string, modelId: string, updater: Function) => {
        const draft: any = {};
        updater(draft);
        updates.push({ id: modelId, enabled: draft.enabled });
      },
    };

    const hidden = hideForeignModels(editor, "google", new Set(["antigravity-gemini-3.8-flash", "antigravity-claude-sonnet-4-6"]));

    expect(hidden).toBe(3);
    expect(updates.map((u) => u.id)).toEqual(["gemini-2.5-pro", "gemini-2.5-flash", "deep-research-preview-04-2026"]);
    expect(updates.every((u) => u.enabled === false)).toBe(true);
  });

  it("returns 0 when the editor cannot list models (fail-open)", async () => {
    const { hideForeignModels } = await import("./adapter");
    expect(hideForeignModels({ update: () => {} }, "google", new Set())).toBe(0);
  });

  it("returns 0 when the editor throws", async () => {
    const { hideForeignModels } = await import("./adapter");
    const editor = {
      list: () => {
        throw new Error("boom");
      },
      update: () => {},
    };
    expect(hideForeignModels(editor, "google", new Set())).toBe(0);
  });
});

describe("transport failure circuit breaker", () => {
  it("stops retrying after consecutive transport failures on the same session", async () => {
    const registeredHooks: Record<string, Function> = {};
    const mockContext: V2Context = {
      session: {
        hook: vi.fn().mockImplementation(async (name, callback) => {
          registeredHooks[name] = callback;
          return { dispose: async () => {} };
        }),
      },
    };

    const cleanup = await setupV2(mockContext);
    const retryHook = registeredHooks["retry"];
    expect(retryHook).toBeDefined();

    const sessionID = "ses-circuit-breaker-test";
    const econnresetError = { status: undefined, message: "ECONNRESET: The socket connection was closed unexpectedly." };

    // Failure 1 -> retry
    const event1: any = { sessionID, error: econnresetError };
    await retryHook!(event1);
    expect(event1.decision?.retry).toBe(true);

    // Failure 2 -> retry
    const event2: any = { sessionID, error: econnresetError };
    await retryHook!(event2);
    expect(event2.decision?.retry).toBe(true);

    // Failure 3 -> circuit breaker triggers, halts retry
    const event3: any = { sessionID, error: econnresetError };
    await retryHook!(event3);
    expect(event3.decision?.retry).toBe(false);

    if (typeof cleanup === "function") {
      cleanup();
    }
  });
});

describe("isModelNotInPlan", () => {
  it("recognises the backend's plan-exclusion 403", () => {
    // Measured 2026-12-04: asking for Gemini 4 Neon on a plan without it.
    expect(
      isModelNotInPlan(
        "MODEL_NOT_IN_PLAN: Gemini 4 Neon available in Pro and above plans or extra on demand usage (this model is not in your plan; pick another model or upgrade the plan)",
      ),
    ).toBe(true);
    expect(isModelNotInPlan("this model is not in your plan")).toBe(true);
  });

  it("does not confuse a quota error with a plan exclusion", () => {
    // These must stay on the transient path so the account gets a real cooldown.
    expect(isModelNotInPlan("Resource exhausted")).toBe(false);
    expect(isModelNotInPlan("quota exceeded for quota metric")).toBe(false);
    expect(isModelNotInPlan("rate limit exceeded")).toBe(false);
    expect(isModelNotInPlan(undefined)).toBe(false);
    expect(isModelNotInPlan("")).toBe(false);
  });
});
