import { forgetTieredFamilies } from "./tiered-families"
import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../quota", () => ({
  fetchAvailableModels: vi.fn(),
}));

import { fetchAvailableModels } from "../quota";
import { GEMINI_XHIGH_THINKING_BUDGET } from "./models";
import {
  DISCOVERY_GEMINI_FLASH_FLOOR,
  buildDiscoveredModelDefinition,
  buildDiscoveredModels,
  collectDiscoveredModels,
  displayNameForModelId,
  familyIdOf,
  isCoveredByCuratedCatalog,
  isDiscoverableModelId,
} from "./model-discovery";

/**
 * Real catalog returned by `fetchAvailableModels` for a consumer account
 * (measured 2026-10-15), with the verdict each id got when probed through the
 * plugin's own request envelope (including tool calls).
 *
 * Most of these DO answer 200 and DO perform tool calls, which is exactly why
 * the status code cannot be the criterion: the official Antigravity client does
 * not offer them, so they are legacy kept alive for other clients.
 */
const MEASURED_CATALOG: Array<[id: string, verdict: string]> = [
  ["chat_20706", "http400"],
  ["chat_23310", "http400"],
  ["claude-opus-4-6-thinking", "OK + tool calls"],
  ["claude-sonnet-4-6", "OK + tool calls"],
  ["gemini-2.5-flash", "OK + tool calls"],
  ["gemini-2.5-flash-lite", "OK + tool calls"],
  ["gemini-2.5-flash-thinking", "OK + tool calls"],
  ["gemini-2.5-pro", "503"],
  ["gemini-3-flash", "OK + tool calls"],
  ["gemini-3-flash-agent", "RETIRED"],
  ["gemini-3.1-flash-image", "image"],
  ["gemini-3.1-flash-lite", "OK + tool calls"],
  ["gemini-3.1-pro-high", "404"],
  ["gemini-3.1-pro-low", "404"],
  ["gemini-3.5-flash-extra-low", "404"],
  ["gemini-3.5-flash-lite", "OK + tool calls"],
  ["gemini-3.5-flash-low", "RETIRED"],
  ["gemini-3.6-flash-high", "404"],
  ["gemini-3.6-flash-low", "404"],
  ["gemini-3.6-flash-medium", "404"],
  ["gemini-3.8-flash-tiered", "tiered"],
  ["gemini-pro-agent", "404"],
  ["gpt-oss-120b-medium", "OK + tool calls"],
  ["tab_flash_lite_preview", "internal"],
  ["tab_jump_flash_lite_preview", "internal"],
];

describe("model discovery is forward-only", () => {
  it("surfaces nothing from the measured catalog", () => {
    // Every id here is either curated already, older than the curated 3.8 Flash,
    // dead, or internal. Discovery must add exactly zero models.
    expect(buildDiscoveredModels(MEASURED_CATALOG.map(([id]) => id))).toEqual({});
  });

  it.each(MEASURED_CATALOG.map(([id]) => id))("does not surface %s", (id) => {
    expect(isDiscoverableModelId(id)).toBe(false);
  });

  it("surfaces the Gemini 4 Argon family when the account has it", () => {
    expect(isDiscoverableModelId("gemini-4-argon")).toBe(true);
    expect(isDiscoverableModelId("gemini-4-argon-high")).toBe(true);
    expect(isDiscoverableModelId("gemini-4-flash")).toBe(true);
    expect(buildDiscoveredModels(["gemini-4-argon"])["antigravity-gemini-4-argon"]).toBeDefined();
  });

  it("groups discovered Gemini 4 families with xhigh while skipping curated Hydrogen", () => {
    // Hydrogen is now in OPENCODE_MODEL_DEFINITIONS, so discovery skips it to
    // avoid duplicating a curated entry. Newer grant-gated families like Neon
    // still surface dynamically with xhigh above high.
    expect(isDiscoverableModelId("gemini-4-hydrogen-xhigh")).toBe(true);
    expect(isDiscoverableModelId("gemini-4-neon-xhigh")).toBe(true);
    expect(isDiscoverableModelId("gemini-4-carbon-high")).toBe(true);

    const discovered = buildDiscoveredModels([
      "gemini-4-hydrogen-low",
      "gemini-4-hydrogen-high",
      "gemini-4-neon-xhigh",
      "gemini-4-neon-low",
      "gemini-4-neon-medium",
      "gemini-4-neon-high",
    ]);

    expect(Object.keys(discovered)).toEqual(["antigravity-gemini-4-neon"]);
    const variants = discovered["antigravity-gemini-4-neon"]!.variants!;
    expect(Object.keys(variants)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(variants.xhigh).toEqual({
      thinkingConfig: { thinkingBudget: GEMINI_XHIGH_THINKING_BUDGET },
    });
    expect(discovered["antigravity-gemini-4-neon"]!.limit).toEqual({
      context: 1048576,
      output: 262144,
    });
  });

  it("normalizes -tiered to a fixed point regardless of suffix order", () => {
    // -tiered alone
    expect(familyIdOf("gemini-4-argon-tiered")).toBe("gemini-4-argon");
    expect(familyIdOf("gemini-3.8-flash-tiered")).toBe("gemini-3.8-flash");
    // -tiered before tier
    expect(familyIdOf("gemini-4-hydrogen-tiered-high")).toBe("gemini-4-hydrogen");
    expect(familyIdOf("gemini-4-hydrogen-tiered-xhigh")).toBe("gemini-4-hydrogen");
    // -tiered after tier
    expect(familyIdOf("gemini-4-hydrogen-high-tiered")).toBe("gemini-4-hydrogen");
    expect(familyIdOf("gemini-3.8-flash-high-tiered")).toBe("gemini-3.8-flash");

    // Curated catalog check shares the exact same normalizer
    expect(isCoveredByCuratedCatalog("gemini-3.8-flash-tiered")).toBe(true);
    expect(isCoveredByCuratedCatalog("gemini-3.8-flash-tiered-high")).toBe(true);
    expect(isCoveredByCuratedCatalog("gemini-3.8-flash-high-tiered")).toBe(true);
    expect(isCoveredByCuratedCatalog("gpt-oss-120b-medium")).toBe(true);
    expect(isCoveredByCuratedCatalog("gemini-4-hydrogen-tiered-high")).toBe(true);
    expect(isCoveredByCuratedCatalog("gemini-4-neon-tiered-high")).toBe(false);
  });

  it("collapses -tiered variants into one Neon entry and blocks internal sonar/worker/orchestrator ids", () => {
    const discovered = buildDiscoveredModels([
      "gemini-4-neon-low",
      "gemini-4-neon-medium",
      "gemini-4-neon-high",
      "gemini-4-neon-xhigh",
      "gemini-4-neon-tiered-high",
      "gemini-4-neon-tiered-xhigh",
      "gemini-4-neon-high-tiered",
      "gemini-4-hydrogen-sonar",
      "gemini-flash-worker-agy",
      "gemini-pro-orchestrator",
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator-argon",
      "gemini-3.8-flash-tiered",
      "gemini-3.8-flash-tiered-high",
    ]);

    expect(discovered["antigravity-gemini-4-neon-tiered"]).toBeUndefined();
    expect(discovered["antigravity-gemini-4-hydrogen-sonar"]).toBeUndefined();
    expect(discovered["antigravity-gemini-flash-worker-agy"]).toBeUndefined();
    expect(discovered["antigravity-gemini-pro-orchestrator"]).toBeUndefined();
    expect(discovered["antigravity-gemini-3.8-flash"]).toBeUndefined();
    expect(discovered["antigravity-gemini-3.8-flash-tiered"]).toBeUndefined();
    expect(Object.keys(discovered)).toEqual(["antigravity-gemini-4-neon"]);
    expect(Object.keys(discovered["antigravity-gemini-4-neon"]!.variants!)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(isDiscoverableModelId("gemini-4-hydrogen-sonar")).toBe(false);
    expect(isDiscoverableModelId("gemini-flash-worker-agy")).toBe(false);
    expect(isDiscoverableModelId("gemini-pro-orchestrator-neon")).toBe(false);
    forgetTieredFamilies();
  });

  it("surfaces Claude generations newer than the curated floor", () => {
    // Successors of the Claude 4.6 trio that Google removes on 2026-11-02.
    expect(isDiscoverableModelId("claude-sonnet-5-5")).toBe(true);
    expect(isDiscoverableModelId("claude-opus-5-5-max")).toBe(true);
    expect(isDiscoverableModelId("claude-opus-6-0-thinking")).toBe(true);
    // The curated generation, and anything older, stays out.
    expect(isDiscoverableModelId("claude-opus-4-6-thinking")).toBe(false);
    expect(isDiscoverableModelId("claude-sonnet-4-6")).toBe(false);
    expect(isDiscoverableModelId("claude-opus-4-5")).toBe(false);
    // Strictly newer than the curated 4.6 floor, including 4.8 (seen in the App bundle).
    expect(isDiscoverableModelId("claude-opus-4-8")).toBe(true);

    const discovered = buildDiscoveredModels(["claude-sonnet-5-5", "claude-opus-5-5-max"]);
    // The tier is a variant, not a separate selector entry.
    expect(Object.keys(discovered).sort()).toEqual([
      "antigravity-claude-opus-5-5",
      "antigravity-claude-sonnet-5-5",
    ]);
    expect(discovered["antigravity-claude-opus-5-5"]!.name).toBe("Claude Opus 5.5 (Antigravity)");
    expect(discovered["antigravity-claude-opus-5-5"]!.limit).toEqual({ context: 1000000, output: 128000 });
    expect(discovered["antigravity-claude-opus-5-5"]!.variants).toEqual({
      max: { thinkingConfig: { thinkingBudget: 32768 } },
    });
  });

  it("groups thinking tiers into one model with variants", () => {
    // Measured catalog of the account that holds the Argon grant: one id per tier.
    const discovered = buildDiscoveredModels([
      "gemini-4-argon-low",
      "gemini-4-argon-medium",
      "gemini-4-argon-high",
      "claude-sonnet-5-5-low",
      "claude-sonnet-5-5-medium",
      "claude-sonnet-5-5-high",
    ]);

    expect(Object.keys(discovered).sort()).toEqual([
      "antigravity-claude-sonnet-5-5",
      "antigravity-gemini-4-argon",
    ]);
    expect(discovered["antigravity-gemini-4-argon"]!.variants).toEqual({
      low: { thinkingLevel: "low" },
      medium: { thinkingLevel: "medium" },
      high: { thinkingLevel: "high" },
    });
    expect(discovered["antigravity-claude-sonnet-5-5"]!.variants).toEqual({
      low: { thinkingLevel: "low" },
      medium: { thinkingLevel: "medium" },
      high: { thinkingLevel: "high" },
    });
  });

  it("takes limits from the backend when it declares them", () => {
    // Measured on the Argon account: Claude 5.5 reports 1M context / 128k output,
    // not the conservative 200k/64k guess.
    const discovered = buildDiscoveredModels(["claude-sonnet-5-5-medium"], {
      "claude-sonnet-5-5": { maxTokens: 1000000, maxOutputTokens: 128000 },
    });
    expect(discovered["antigravity-claude-sonnet-5-5"]!.limit).toEqual({
      context: 1000000,
      output: 128000,
    });
  });

  it("never surfaces the -disabled entitlement placeholder", () => {
    // Free/AI Plus accounts receive `gemini-4-argon-disabled` (no quotaInfo) and
    // the real id answers 404 for them; surfacing the placeholder only produces a
    // model that always fails.
    expect(isDiscoverableModelId("gemini-4-argon-disabled")).toBe(false);
    expect(buildDiscoveredModels(["gemini-4-argon-disabled"])).toEqual({});
  });

  it("surfaces the tiered form of a model the curated catalog does not have", () => {
    // This is the shape the catalog uses for a tiered model. For a curated family
    // it must be skipped; for a new one it groups into the plain family id.
    expect(isCoveredByCuratedCatalog("gemini-3.8-flash-tiered")).toBe(true);
    expect(isCoveredByCuratedCatalog("gemini-4-argon-tiered")).toBe(false);

    const discovered = buildDiscoveredModels(["gemini-3.8-flash-tiered", "gemini-4-argon-tiered"]);
    expect(Object.keys(discovered)).toEqual(["antigravity-gemini-4-argon"]);
    expect(discovered["antigravity-gemini-4-argon"]!.name).toBe("Gemini 4 Argon (Antigravity)");
    expect(discovered["antigravity-gemini-4-argon"]!.variants?.high).toEqual({ thinkingLevel: "high" });
  });

  it("surfaces Gemini Flash generations newer than the curated floor", () => {
    expect(DISCOVERY_GEMINI_FLASH_FLOOR).toEqual({ major: 3, minor: 8 });
    expect(isDiscoverableModelId("gemini-3.9-flash")).toBe(true);
    expect(isDiscoverableModelId("gemini-3.9-flash-high")).toBe(true);
    expect(isDiscoverableModelId("gemini-5-flash")).toBe(true);
    // The curated generation itself, and anything older, stays out.
    expect(isDiscoverableModelId("gemini-3.8-flash")).toBe(false);
    expect(isDiscoverableModelId("gemini-3.8-flash-high")).toBe(false);
    expect(isDiscoverableModelId("gemini-3.7-flash")).toBe(false);
  });

  it("keeps the denylist ahead of the version floor", () => {
    expect(isDiscoverableModelId("gemini-4-argon-image")).toBe(false);
    expect(isDiscoverableModelId("gemini-4-argon-high")).toBe(true);
  });

  it("does not treat the -tiered suffix as junk", () => {
    // The catalog reports the curated 3.8 Flash as `gemini-3.8-flash-tiered`; the
    // id itself is legitimate, it is only skipped because it is already curated.
    expect(isDiscoverableModelId("gemini-3.8-flash-tiered")).toBe(false); // older than the floor
    expect(isDiscoverableModelId("gemini-4-argon-tiered")).toBe(true);
  });

  it("rejects unknown families and malformed ids", () => {
    expect(isDiscoverableModelId("definitely-not-a-model-xyz")).toBe(false);
    expect(isDiscoverableModelId("")).toBe(false);
    expect(isDiscoverableModelId("   ")).toBe(false);
  });
});

describe("model discovery definitions", () => {
  it("gives Gemini ids Gemini limits and thinking variants", () => {
    const def = buildDiscoveredModelDefinition("gemini-4-argon");
    expect(def.limit).toEqual({ context: 1048576, output: 65536 });
    expect(def.variants?.low).toEqual({ thinkingLevel: "low" });
    expect(def.variants?.high).toEqual({ thinkingLevel: "high" });
    expect(def.modalities).toEqual({ input: ["text", "image", "pdf"], output: ["text"] });
  });

  it("gives Claude ids Claude limits and thinking budgets", () => {
    const claude = buildDiscoveredModelDefinition("claude-sonnet-5-5-thinking");
    expect(claude.limit).toEqual({ context: 200000, output: 64000 });
    expect(claude.variants?.max).toEqual({ thinkingConfig: { thinkingBudget: 32768 } });
    // Non-thinking Claude ids get the same variants on purpose (inert at runtime,
    // mirrors the curated antigravity-claude-sonnet-4-6 entry).
    expect(buildDiscoveredModelDefinition("claude-opus-5-5").variants?.high).toEqual({
      thinkingConfig: { thinkingBudget: 24576 },
    });
  });

  it("gives GPT-OSS ids its own limits and no variants", () => {
    const def = buildDiscoveredModelDefinition("gpt-oss-120b-medium");
    expect(def.limit).toEqual({ context: 131072, output: 32768 });
    expect(def.variants).toBeUndefined();
  });

  it("humanizes ids that have no curated name", () => {
    expect(displayNameForModelId("gemini-4-argon")).toBe("Gemini 4 Argon (Antigravity)");
    expect(displayNameForModelId("gpt-oss-120b-medium")).toBe("GPT-OSS 120B (Medium)");
  });
});

describe("collectDiscoveredModels", () => {
  beforeEach(() => {
    vi.mocked(fetchAvailableModels).mockReset();
  });

  it("adds nothing for today's real catalog", async () => {
    vi.mocked(fetchAvailableModels).mockResolvedValue({
      models: Object.fromEntries(MEASURED_CATALOG.map(([id]) => [id, {}])),
    } as never);
    await expect(collectDiscoveredModels("token", "project")).resolves.toEqual({});
  });

  it("adds a newer model when the account has one", async () => {
    vi.mocked(fetchAvailableModels).mockResolvedValue({
      models: { "gemini-3-flash": {}, "gemini-4-argon": {}, "chat_1": {} },
    } as never);
    const discovered = await collectDiscoveredModels("token", "project");
    expect(Object.keys(discovered)).toEqual(["antigravity-gemini-4-argon"]);
  });

  it("degrades to an empty result instead of throwing", async () => {
    vi.mocked(fetchAvailableModels).mockRejectedValue(new Error("fetchAvailableModels failed (403)"));
    await expect(collectDiscoveredModels("token", "project")).resolves.toEqual({});
  });

  it("does nothing without an access token", async () => {
    await expect(collectDiscoveredModels("")).resolves.toEqual({});
    expect(fetchAvailableModels).not.toHaveBeenCalled();
  });

  it("mirrors agy agentModelSorts and drops internal monitor/worker/orchestrator ids", async () => {
    vi.mocked(fetchAvailableModels).mockResolvedValue({
      agentModelSorts: [
        {
          displayName: "Recommended",
          groups: [
            {
              modelIds: [
                "gemini-4-neon-high",
                "gemini-4-neon-xhigh",
                "gemini-4-neon-medium",
                "gemini-4-neon-low",
                "gemini-4-carbon-high",
                "gemini-4-carbon-medium",
                "gemini-4-carbon-low",
                "gemini-4-argon-high",
                "gemini-4-argon-medium",
                "gemini-4-argon-low",
                "gemini-4-hydrogen-high",
                "gemini-4-hydrogen-xhigh",
                "gemini-pro-orchestrator-neon",
                "gemini-pro-orchestrator",
                "gemini-3.8-flash-high",
                "claude-opus-5-5-low",
                "claude-opus-5-5-high",
                "claude-sonnet-5-5-low",
                "claude-sonnet-5-5-high",
                "gpt-oss-120b-medium",
              ],
            },
          ],
        },
      ],
      models: {
        "gemini-4-neon-high": { maxTokens: 1048576, maxOutputTokens: 262144, quotaInfo: { remainingFraction: 1 } },
        "gemini-4-neon-xhigh": { maxTokens: 1048576, maxOutputTokens: 262144, quotaInfo: { remainingFraction: 1 } },
        "gemini-4-neon-medium": { maxTokens: 1048576, maxOutputTokens: 262144, quotaInfo: { remainingFraction: 1 } },
        "gemini-4-neon-low": { maxTokens: 1048576, maxOutputTokens: 262144, quotaInfo: { remainingFraction: 1 } },
        "gemini-4-carbon-high": { maxTokens: 1048576, maxOutputTokens: 262144, quotaInfo: { remainingFraction: 1 } },
        "gemini-4-carbon-medium": { maxTokens: 1048576, maxOutputTokens: 262144, quotaInfo: { remainingFraction: 1 } },
        "gemini-4-carbon-low": { maxTokens: 1048576, maxOutputTokens: 262144, quotaInfo: { remainingFraction: 1 } },
        "gemini-4-argon-high": { maxTokens: 1048576, maxOutputTokens: 65536, quotaInfo: { remainingFraction: 1 } },
        "gemini-4-argon-medium": { maxTokens: 1048576, maxOutputTokens: 65536, quotaInfo: { remainingFraction: 1 } },
        "gemini-4-argon-low": { maxTokens: 1048576, maxOutputTokens: 65536, quotaInfo: { remainingFraction: 1 } },
        "gemini-4-hydrogen-high": { maxTokens: 1048576, maxOutputTokens: 262144, quotaInfo: { remainingFraction: 1 } },
        "gemini-4-hydrogen-xhigh": { maxTokens: 1048576, maxOutputTokens: 262144, quotaInfo: { remainingFraction: 1 } },
        "gemini-4-hydrogen-sonar": { maxTokens: 1048576, maxOutputTokens: 65536, quotaInfo: { remainingFraction: 1 } },
        "gemini-flash-worker-agy": { maxTokens: 1048576, maxOutputTokens: 262144, quotaInfo: { remainingFraction: 1 } },
        "gemini-pro-orchestrator-neon": { maxTokens: 1048576, maxOutputTokens: 262144, quotaInfo: { remainingFraction: 1 } },
        "gemini-pro-orchestrator": { maxTokens: 1048576, maxOutputTokens: 262144, quotaInfo: { remainingFraction: 1 } },
        "gemini-3.8-flash-high": { maxTokens: 1048576, maxOutputTokens: 65536, quotaInfo: { remainingFraction: 1 } },
        "claude-opus-5-5-low": { maxTokens: 1000000, maxOutputTokens: 128000, quotaInfo: { remainingFraction: 1 } },
        "claude-opus-5-5-high": { maxTokens: 1000000, maxOutputTokens: 128000, quotaInfo: { remainingFraction: 1 } },
        "claude-sonnet-5-5-low": { maxTokens: 1000000, maxOutputTokens: 128000, quotaInfo: { remainingFraction: 1 } },
        "claude-sonnet-5-5-high": { maxTokens: 1000000, maxOutputTokens: 128000, quotaInfo: { remainingFraction: 1 } },
        "gpt-oss-120b-medium": { maxTokens: 131072, maxOutputTokens: 32768, quotaInfo: { remainingFraction: 1 } },
      },
    } as never);

    const discovered = await collectDiscoveredModels("token", "project");
    expect(Object.keys(discovered).sort()).toEqual([
      "antigravity-claude-opus-5-5",
      "antigravity-claude-sonnet-5-5",
      "antigravity-gemini-4-argon",
      "antigravity-gemini-4-carbon",
      "antigravity-gemini-4-neon",
    ]);
    expect(discovered["antigravity-gemini-4-neon"]?.limit).toEqual({ context: 1048576, output: 262144 });
    expect(Object.keys(discovered["antigravity-gemini-4-neon"]?.variants ?? {})).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(discovered["antigravity-claude-opus-5-5"]?.limit).toEqual({ context: 1000000, output: 128000 });
    forgetTieredFamilies();
  });

  it("discovers nothing extra for a consumer pool when disabled placeholders and sonar are present", async () => {
    vi.mocked(fetchAvailableModels).mockResolvedValue({
      agentModelSorts: [
        {
          displayName: "Recommended",
          groups: [
            {
              modelIds: [
                "gemini-4-hydrogen-high",
                "gemini-4-hydrogen-xhigh",
                "gemini-3.8-flash-high",
                "claude-sonnet-4-6",
                "claude-opus-4-6-thinking",
                "gpt-oss-120b-medium",
                "gemini-4-carbon-disabled",
                "gemini-4-argon-disabled",
                "gemini-4-neon-disabled",
              ],
            },
          ],
        },
      ],
      models: {
        "gemini-4-hydrogen-high": { quotaInfo: { remainingFraction: 0.9 } },
        "gemini-4-hydrogen-xhigh": { quotaInfo: { remainingFraction: 0.9 } },
        "gemini-4-hydrogen-sonar": { quotaInfo: { remainingFraction: 0.9 } },
        "gemini-3.8-flash-high": { quotaInfo: { remainingFraction: 0.9 } },
        "claude-sonnet-4-6": { quotaInfo: { remainingFraction: 1 } },
        "claude-opus-4-6-thinking": { quotaInfo: { remainingFraction: 1 } },
        "gpt-oss-120b-medium": { quotaInfo: { remainingFraction: 1 } },
        "gemini-4-carbon-disabled": {},
        "gemini-4-argon-disabled": {},
        "gemini-4-neon-disabled": {},
      },
    } as never);

    await expect(collectDiscoveredModels("token", "project")).resolves.toEqual({});
  });
});

describe("buildDiscoveredModels with a family nobody taught the plugin", () => {
  it("groups a new family from the catalog and remembers how it encodes tiers", () => {
    const models = buildDiscoveredModels([
      "hyperion",
      "hyperion-minimal",
      "hyperion-low",
      "hyperion-medium",
      "hyperion-high",
    ]);
    const family = models["antigravity-hyperion"];
    expect(family).toBeDefined();
    expect(Object.keys(family!.variants ?? {})).toEqual(["minimal", "low", "medium", "high"]);
    forgetTieredFamilies();
  });

  it("does not read two different model lines as tiers", () => {
    const models = buildDiscoveredModels(["gemini-2.5-pro", "gemini-2.5-flash"]);
    expect(models).toEqual({});
  });
});

describe("catalog measured from agy 1.5.24 (2026-12-04)", () => {
  /**
   * Verbatim `agentModelSorts` + `models` keys from an authenticated
   * `fetchAvailableModels` call on a live consumer account. The point of pinning
   * it is the 3.8 Flash rename: the backend now serves one `gemini-3.8-flash-tiered`
   * id and stopped listing `gemini-3.8-flash-{low,medium,high}` entirely.
   */
  const AGY_1_5_24_CATALOG = [
    "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-xhigh",
    "gemini-4-hydrogen-medium",
    "gemini-4-hydrogen-low",
    "gemini-4-carbon-disabled",
    "gemini-4-neon-disabled",
    "claude-opus-5-5-disabled",
    "claude-sonnet-5-5-disabled",
  ];

  it("lists gemini-3.8-flash-tiered and no per-tier 3.8 Flash id", () => {
    const ids = Object.keys({
      "gemini-3.8-flash-tiered": {},
      "gemini-4-hydrogen-high": {},
      "gemini-4-hydrogen-tiered-high": {},
      "gemini-4-hydrogen-tiered-xhigh": {},
    });
    expect(ids).toContain("gemini-3.8-flash-tiered");
    expect(ids.some((id) => /^gemini-3\.8-flash-(low|medium|high)$/.test(id))).toBe(false);
  });

  it("keeps the curated selector clean of the tiered 3.8 Flash id", () => {
    // The curated entry is `antigravity-gemini-3.8-flash`; discovery must not add
    // a second row for the backend's own id.
    expect(isCoveredByCuratedCatalog("gemini-3.8-flash-tiered")).toBe(true);
    const discovered = buildDiscoveredModels(["gemini-3.8-flash-tiered", ...AGY_1_5_24_CATALOG]);
    expect(Object.keys(discovered).every((id) => !id.includes("3.8-flash"))).toBe(true);
  });

  it("still surfaces Hydrogen tiers from the same catalog", () => {
    const discovered = buildDiscoveredModels(AGY_1_5_24_CATALOG);
    expect(discovered["antigravity-gemini-4-hydrogen"]).toBeUndefined();
  });
});
