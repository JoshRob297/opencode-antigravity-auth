import { describe, it, expect } from "vitest";
import {
  resolveModelWithTier,
  resolveModelWithVariant,
  resolveModelForHeaderStyle,
  resolveAntigravityGemini35FlashBackendModel,
  resolveAntigravityGemini36FlashBackendModel,
  resolveAntigravityGemini37FlashBackendModel,
  resolveAntigravityGemini38FlashBackendModel,
  resolveAntigravityTieredFamilyBackendModel,
  isAntigravityTieredFamilyModel,
  isGemini4Model,
  isThinkingLevelModel,
} from "./model-resolver"
import { forgetTieredFamilies, rememberTieredFamily } from "../config/tiered-families";

describe("resolveModelWithTier", () => {
  describe("Gemini 3 flash models (Issue #109)", () => {
    it("antigravity-gemini-3-flash gets default thinkingLevel 'low'", () => {
      const result = resolveModelWithTier("antigravity-gemini-3-flash");
      expect(result.actualModel).toBe("gemini-3-flash");
      expect(result.thinkingLevel).toBe("low");
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("gemini-3-flash gets default thinkingLevel 'low'", () => {
      const result = resolveModelWithTier("gemini-3-flash");
      expect(result.actualModel).toBe("gemini-3-flash");
      expect(result.thinkingLevel).toBe("low");
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("gemini-3-flash-preview gets default thinkingLevel 'low' with antigravity quota", () => {
      const result = resolveModelWithTier("gemini-3-flash-preview");
      expect(result.actualModel).toBe("gemini-3-flash-preview");
      expect(result.thinkingLevel).toBe("low");
      // All Gemini models now default to antigravity
      expect(result.quotaPreference).toBe("antigravity");
    });
  });

  describe("Gemini 3 preview models (Issue #115)", () => {
    it("gemini-3-pro-preview gets default thinkingLevel 'low' with antigravity quota", () => {
      const result = resolveModelWithTier("gemini-3-pro-preview");
      expect(result.actualModel).toBe("gemini-3-pro-preview");
      expect(result.thinkingLevel).toBe("low");
      // All Gemini models now default to antigravity
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("gemini-3.1-pro-preview gets default thinkingLevel 'low' with antigravity quota", () => {
      const result = resolveModelWithTier("gemini-3.1-pro-preview");
      expect(result.actualModel).toBe("gemini-3.1-pro-preview");
      expect(result.thinkingLevel).toBe("low");
      expect(result.quotaPreference).toBe("antigravity");
    });
  });

  describe("All Gemini models default to antigravity quota", () => {
    it("gemini-2.5-flash defaults to antigravity", () => {
      const result = resolveModelWithTier("gemini-2.5-flash");
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("gemini-2.5-pro defaults to antigravity", () => {
      const result = resolveModelWithTier("gemini-2.5-pro");
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("gemini-2.0-flash defaults to antigravity", () => {
      const result = resolveModelWithTier("gemini-2.0-flash");
      expect(result.quotaPreference).toBe("antigravity");
    });
  });

  describe("quota preference", () => {
    it("routes to antigravity quota", () => {
      const result = resolveModelWithTier("gemini-3-flash");
      expect(result.quotaPreference).toBe("antigravity");
      expect(result.explicitQuota).toBe(false);
    });

    it("keeps antigravity when antigravity prefix is explicit", () => {
      const result = resolveModelWithTier("antigravity-gemini-3-flash");
      expect(result.quotaPreference).toBe("antigravity");
      expect(result.explicitQuota).toBe(true);
    });

    it("keeps antigravity for Claude models", () => {
      const result = resolveModelWithTier("claude-opus-4-6-thinking");
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("keeps antigravity for image models", () => {
      const result = resolveModelWithTier("gemini-3-pro-image");
      expect(result.quotaPreference).toBe("antigravity");
      expect(result.explicitQuota).toBe(true);
    });
  });

  describe("Antigravity Gemini 3 with tier suffix", () => {
    it("antigravity-gemini-3-pro-low gets thinkingLevel from tier", () => {
      const result = resolveModelWithTier("antigravity-gemini-3-pro-low");
      expect(result.actualModel).toBe("gemini-3-pro-low");
      expect(result.thinkingLevel).toBe("low");
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("antigravity-gemini-3-pro-high gets thinkingLevel from tier", () => {
      const result = resolveModelWithTier("antigravity-gemini-3-pro-high");
      expect(result.actualModel).toBe("gemini-3-pro-high");
      expect(result.thinkingLevel).toBe("high");
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("antigravity-gemini-3-flash-medium gets thinkingLevel from tier", () => {
      const result = resolveModelWithTier("antigravity-gemini-3-flash-medium");
      expect(result.actualModel).toBe("gemini-3-flash");
      expect(result.thinkingLevel).toBe("medium");
    });

    it("antigravity-gemini-3.1-pro gets default -low model", () => {
      const result = resolveModelWithTier("antigravity-gemini-3.1-pro");
      expect(result.actualModel).toBe("gemini-3.1-pro-low");
      expect(result.thinkingLevel).toBe("low");
    });
  });

  describe("Claude thinking models default budget", () => {
    it("antigravity-claude-opus-4-6-thinking gets default max budget (32768)", () => {
      const result = resolveModelWithTier("antigravity-claude-opus-4-6-thinking");
      expect(result.actualModel).toBe("claude-opus-4-6-thinking");
      expect(result.thinkingBudget).toBe(32768);
      expect(result.isThinkingModel).toBe(true);
      expect(result.quotaPreference).toBe("antigravity");
    });
  });

  describe("Claude Sonnet 4.6 (non-thinking)", () => {
    it("claude-sonnet-4-6 resolves as non-thinking model", () => {
      const result = resolveModelWithTier("claude-sonnet-4-6");
      expect(result.actualModel).toBe("claude-sonnet-4-6");
      expect(result.isThinkingModel).toBe(false);
      expect(result.thinkingBudget).toBeUndefined();
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("antigravity-claude-sonnet-4-6 resolves as non-thinking model with explicit quota", () => {
      const result = resolveModelWithTier("antigravity-claude-sonnet-4-6");
      expect(result.actualModel).toBe("claude-sonnet-4-6");
      expect(result.isThinkingModel).toBe(false);
      expect(result.thinkingBudget).toBeUndefined();
      expect(result.quotaPreference).toBe("antigravity");
      expect(result.explicitQuota).toBe(true);
    });

    it("gemini-claude-sonnet-4-6 alias resolves to claude-sonnet-4-6", () => {
      const result = resolveModelWithTier("gemini-claude-sonnet-4-6");
      expect(result.actualModel).toBe("claude-sonnet-4-6");
      expect(result.isThinkingModel).toBe(false);
      expect(result.quotaPreference).toBe("antigravity");
    });
  });

  describe("Image models", () => {
    it("marks antigravity-gemini-3-pro-image as explicit quota", () => {
      const result = resolveModelWithTier("antigravity-gemini-3-pro-image");
      expect(result.actualModel).toBe("gemini-3-pro-image");
      expect(result.isImageModel).toBe(true);
      expect(result.explicitQuota).toBe(true);
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("marks gemini-3-pro-image as explicit quota", () => {
      const result = resolveModelWithTier("gemini-3-pro-image");
      expect(result.actualModel).toBe("gemini-3-pro-image");
      expect(result.isImageModel).toBe(true);
      expect(result.explicitQuota).toBe(true);
      expect(result.quotaPreference).toBe("antigravity");
    });
  });
});

describe("resolveModelWithVariant", () => {
  describe("without variant config", () => {
    it("falls back to tier resolution for Claude thinking models", () => {
      const result = resolveModelWithVariant("claude-opus-4-6-thinking-low");
      expect(result.actualModel).toBe("claude-opus-4-6-thinking");
      expect(result.thinkingBudget).toBe(8192);
      expect(result.configSource).toBeUndefined();
    });

    it("falls back to tier resolution for Gemini 3 models", () => {
      const result = resolveModelWithVariant("gemini-3-pro-high");
      expect(result.actualModel).toBe("gemini-3-pro");
      expect(result.thinkingLevel).toBe("high");
      expect(result.configSource).toBeUndefined();
    });
  });

  describe("with variant config", () => {
    it("overrides tier budget for Claude models", () => {
      const result = resolveModelWithVariant("antigravity-claude-opus-4-6-thinking", {
        thinkingBudget: 24000,
      });
      expect(result.actualModel).toBe("claude-opus-4-6-thinking");
      expect(result.thinkingBudget).toBe(24000);
      expect(result.configSource).toBe("variant");
    });

    it("maps budget to thinkingLevel for Gemini 3 - low", () => {
      const result = resolveModelWithVariant("antigravity-gemini-3-pro", {
        thinkingBudget: 8000,
      });
      expect(result.actualModel).toBe("gemini-3-pro-low");
      expect(result.thinkingLevel).toBe("low");
      expect(result.thinkingBudget).toBeUndefined();
      expect(result.configSource).toBe("variant");
    });

    it("maps budget to thinkingLevel for Gemini 3 Flash - medium (no tier suffix)", () => {
      const result = resolveModelWithVariant("antigravity-gemini-3-flash", {
        thinkingBudget: 12000,
      });
      expect(result.actualModel).toBe("gemini-3-flash");
      expect(result.thinkingLevel).toBe("medium");
      expect(result.configSource).toBe("variant");
    });

    it("maps budget to thinkingLevel for Gemini 3 - high", () => {
      const result = resolveModelWithVariant("antigravity-gemini-3-pro", {
        thinkingBudget: 32000,
      });
      expect(result.thinkingLevel).toBe("high");
      expect(result.configSource).toBe("variant");
    });

    it("uses budget directly for non-Gemini 3 models", () => {
      const result = resolveModelWithVariant("gemini-2.5-pro", {
        thinkingBudget: 20000,
      });
      expect(result.thinkingBudget).toBe(20000);
      expect(result.thinkingLevel).toBeUndefined();
      expect(result.configSource).toBe("variant");
    });
  });

  describe("backward compatibility", () => {
    it("tier-suffixed models work without variant config", () => {
      const lowResult = resolveModelWithVariant("claude-opus-4-6-thinking-low");
      expect(lowResult.thinkingBudget).toBe(8192);

      const medResult = resolveModelWithVariant("claude-opus-4-6-thinking-medium");
      expect(medResult.thinkingBudget).toBe(16384);

      const highResult = resolveModelWithVariant("claude-opus-4-6-thinking-high");
      expect(highResult.thinkingBudget).toBe(32768);
    });

    it("variant config overrides tier suffix", () => {
      const result = resolveModelWithVariant("claude-opus-4-6-thinking-low", {
        thinkingBudget: 50000,
      });
      expect(result.thinkingBudget).toBe(50000);
      expect(result.configSource).toBe("variant");
    });
  });
});

describe("Issue #103: resolveModelForHeaderStyle", () => {
  describe("quota fallback from gemini-cli to antigravity", () => {
    it("transforms gemini-3-flash-preview to gemini-3-flash for antigravity", () => {
      const result = resolveModelForHeaderStyle("gemini-3-flash-preview", "antigravity");
      expect(result.actualModel).toBe("gemini-3-flash");
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("transforms gemini-3-pro-preview to gemini-3-pro-low for antigravity", () => {
      const result = resolveModelForHeaderStyle("gemini-3-pro-preview", "antigravity");
      expect(result.actualModel).toBe("gemini-3-pro-low");
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("transforms gemini-3.1-pro-preview to gemini-3.1-pro-low for antigravity", () => {
      const result = resolveModelForHeaderStyle("gemini-3.1-pro-preview", "antigravity");
      expect(result.actualModel).toBe("gemini-3.1-pro-low");
      expect(result.quotaPreference).toBe("antigravity");
    });

    it("transforms gemini-3.1-pro-preview-customtools to gemini-3.1-pro-low for antigravity", () => {
      const result = resolveModelForHeaderStyle("gemini-3.1-pro-preview-customtools", "antigravity");
      expect(result.actualModel).toBe("gemini-3.1-pro-low");
      expect(result.quotaPreference).toBe("antigravity");
    });
  });

  describe("no transformation needed", () => {
    it("keeps gemini-2.5-flash unchanged for antigravity", () => {
      const antigravity = resolveModelForHeaderStyle("gemini-2.5-flash", "antigravity");
      expect(antigravity.actualModel).toBe("gemini-2.5-flash");
    });

    it("keeps claude models unchanged (antigravity only)", () => {
      const result = resolveModelForHeaderStyle("claude-opus-4-6-thinking", "antigravity");
      expect(result.actualModel).toBe("claude-opus-4-6-thinking");
    });
  });
});

describe("resolveAntigravityGemini38FlashBackendModel", () => {
  // Measured 2026-12-04 on a live account: the backend retired the per-tier ids
  // (`gemini-3.8-flash-low|medium|high` answer 404 NOT_FOUND) in favour of a
  // single `gemini-3.8-flash-tiered`, where the level travels in thinkingConfig.
  it("resolves gemini-3.8-flash to the single tiered backend id", () => {
    expect(resolveAntigravityGemini38FlashBackendModel("gemini-3.8-flash")).toBe("gemini-3.8-flash-tiered");
  });

  it("ignores a stale -medium suffix on the way in", () => {
    expect(resolveAntigravityGemini38FlashBackendModel("gemini-3.8-flash-medium")).toBe("gemini-3.8-flash-tiered");
  });

  it("resolves gemini-3.8-flash-high with antigravity- prefix", () => {
    expect(resolveAntigravityGemini38FlashBackendModel("antigravity-gemini-3.8-flash-high")).toBe("gemini-3.8-flash-tiered");
  });

  it("does not append the tier to the id when thinkingLevel is given", () => {
    expect(resolveAntigravityGemini38FlashBackendModel("gemini-3.8-flash", "high")).toBe("gemini-3.8-flash-tiered");
  });

  it("accepts an already-tiered id", () => {
    expect(resolveAntigravityGemini38FlashBackendModel("gemini-3.8-flash-tiered")).toBe("gemini-3.8-flash-tiered");
  });

  it("returns undefined for non-matching model", () => {
    expect(resolveAntigravityGemini38FlashBackendModel("gemini-3.7-flash-medium")).toBeUndefined();
  });
});

describe("resolveAntigravityGemini37FlashBackendModel", () => {
  it("resolves gemini-3.7-flash with default low tier", () => {
    expect(resolveAntigravityGemini37FlashBackendModel("gemini-3.7-flash")).toBe("gemini-3.7-flash-low");
  });

  it("resolves gemini-3.7-flash-medium", () => {
    expect(resolveAntigravityGemini37FlashBackendModel("gemini-3.7-flash-medium")).toBe("gemini-3.7-flash-medium");
  });

  it("resolves gemini-3.7-flash-high with antigravity- prefix", () => {
    expect(resolveAntigravityGemini37FlashBackendModel("antigravity-gemini-3.7-flash-high")).toBe("gemini-3.7-flash-high");
  });

  it("overrides tier with thinkingLevel parameter", () => {
    expect(resolveAntigravityGemini37FlashBackendModel("gemini-3.7-flash", "high")).toBe("gemini-3.7-flash-high");
  });

  it("returns undefined for non-matching model", () => {
    expect(resolveAntigravityGemini37FlashBackendModel("gemini-3.6-flash-medium")).toBeUndefined();
  });
});

describe("resolveAntigravityGemini36FlashBackendModel", () => {
  it("resolves gemini-3.6-flash with default low tier", () => {
    expect(resolveAntigravityGemini36FlashBackendModel("gemini-3.6-flash")).toBe("gemini-3.6-flash-low");
  });

  it("resolves gemini-3.6-flash-medium", () => {
    expect(resolveAntigravityGemini36FlashBackendModel("gemini-3.6-flash-medium")).toBe("gemini-3.6-flash-medium");
  });

  it("resolves gemini-3.6-flash-high", () => {
    expect(resolveAntigravityGemini36FlashBackendModel("gemini-3.6-flash-high")).toBe("gemini-3.6-flash-high");
  });

  it("returns undefined for non-matching model", () => {
    expect(resolveAntigravityGemini36FlashBackendModel("gemini-3.5-flash-low")).toBeUndefined();
  });
});

describe("resolveAntigravityTieredFamilyBackendModel", () => {
  it("resolves a family discovery learned, with a tier the plugin never knew", () => {
    // Discovery recorded `hyperion` and the suffixes the catalog advertised. The
    // request path must build the backend id from that, not from a name list here.
    rememberTieredFamily("hyperion", ["minimal", "low", "medium", "high"]);
    try {
      expect(resolveAntigravityTieredFamilyBackendModel("antigravity-hyperion", "minimal")).toBe(
        "hyperion-minimal",
      );
      expect(resolveAntigravityTieredFamilyBackendModel("antigravity-hyperion", "high")).toBe(
        "hyperion-high",
      );
      expect(resolveAntigravityTieredFamilyBackendModel("antigravity-hyperion")).toBe("hyperion-low");
      expect(isAntigravityTieredFamilyModel("antigravity-hyperion")).toBe(true);
    } finally {
      forgetTieredFamilies();
    }
  });

  it("appends the selected tier to the Gemini 4 Argon family", () => {
    expect(resolveAntigravityTieredFamilyBackendModel("antigravity-gemini-4-argon", "medium")).toBe("gemini-4-argon-medium");
    expect(resolveAntigravityTieredFamilyBackendModel("gemini-4-argon", "high")).toBe("gemini-4-argon-high");
    // No tier selected falls back to the cheapest one.
    expect(resolveAntigravityTieredFamilyBackendModel("gemini-4-argon")).toBe("gemini-4-argon-low");
  });

  it("appends the selected tier to the Claude 5.5 families", () => {
    expect(resolveAntigravityTieredFamilyBackendModel("antigravity-claude-sonnet-5-5", "high")).toBe("claude-sonnet-5-5-high");
    expect(resolveAntigravityTieredFamilyBackendModel("antigravity-claude-opus-5-5", "max")).toBe("claude-opus-5-5-max");
    expect(resolveAntigravityTieredFamilyBackendModel("claude-sonnet-5-5-medium")).toBe("claude-sonnet-5-5-medium");
  });

  it("appends the selected tier to the Gemini 4 Hydrogen family including xhigh", () => {
    expect(resolveAntigravityTieredFamilyBackendModel("antigravity-gemini-4-hydrogen", "high")).toBe("gemini-4-hydrogen-high");
    expect(resolveAntigravityTieredFamilyBackendModel("antigravity-gemini-4-hydrogen", "xhigh")).toBe("gemini-4-hydrogen-xhigh");
    expect(resolveAntigravityTieredFamilyBackendModel("antigravity-gemini-4-carbon", "medium")).toBe("gemini-4-carbon-medium");
    expect(resolveAntigravityTieredFamilyBackendModel("antigravity-gemini-4-neon", "xhigh")).toBe("gemini-4-neon-xhigh");
  });

  it("extracts thinkingLevel for suffixed Gemini 4 models without stripping the backend id", () => {
    const high = resolveModelWithTier("antigravity-gemini-4-hydrogen-high");
    expect(high.actualModel).toBe("gemini-4-hydrogen-high");
    expect(high.thinkingLevel).toBe("high");
    expect(high.isThinkingModel).toBe(true);

    const xhigh = resolveModelWithTier("antigravity-gemini-4-neon-xhigh");
    expect(xhigh.actualModel).toBe("gemini-4-neon-xhigh");
    expect(xhigh.thinkingLevel).toBe("xhigh");
    expect(xhigh.isThinkingModel).toBe(true);

    const unsuffixed = resolveModelWithTier("antigravity-gemini-4-carbon");
    expect(unsuffixed.actualModel).toBe("gemini-4-carbon");
    expect(unsuffixed.thinkingLevel).toBeUndefined();
    expect(unsuffixed.isThinkingModel).toBe(false);

    expect(isGemini4Model("antigravity-gemini-4-hydrogen")).toBe(true);
    expect(isGemini4Model("gemini-3.8-flash")).toBe(false);
    expect(isThinkingLevelModel("gemini-4-carbon-high")).toBe(true);
    expect(isThinkingLevelModel("gemini-3.8-flash-high")).toBe(true);
    expect(isThinkingLevelModel("claude-sonnet-5-5-high")).toBe(false);
  });

  it("ignores everything else", () => {
    expect(resolveAntigravityTieredFamilyBackendModel("antigravity-gemini-3.8-flash", "high")).toBeUndefined();
    expect(resolveAntigravityTieredFamilyBackendModel("claude-sonnet-4-6", "high")).toBeUndefined();
    expect(resolveAntigravityTieredFamilyBackendModel("gemini-2.5-pro", "high")).toBeUndefined();
  });

  it("detects the tiered families", () => {
    expect(isAntigravityTieredFamilyModel("antigravity-gemini-4-argon")).toBe(true);
    expect(isAntigravityTieredFamilyModel("claude-opus-5-5")).toBe(true);
    expect(isAntigravityTieredFamilyModel("gemini-3.8-flash")).toBe(false);
  });
});
