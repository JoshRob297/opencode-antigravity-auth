import { describe, expect, it } from "vitest";

import {
  GEMINI_XHIGH_THINKING_BUDGET,
  KNOWN_ANTIGRAVITY_MODEL_SPECS,
  OPENCODE_MODEL_DEFINITIONS,
  OPENCODE_WHITELIST_MODELS,
} from "./models";

const getModel = (name: string) => {
  const model = OPENCODE_MODEL_DEFINITIONS[name];
  if (!model) {
    throw new Error(`Missing model definition for ${name}`);
  }
  return model;
};

describe("OPENCODE_MODEL_DEFINITIONS", () => {
  it("includes the curated universal agy models (excluding deprecated 3.5 Flash)", () => {
    const modelNames = Object.keys(OPENCODE_MODEL_DEFINITIONS).sort();

    // Retired models (Claude 4.6, GPT-OSS 120B, Argon) are no longer registered.
    expect(modelNames).toEqual([
      "antigravity-gemini-3.8-flash",
      "antigravity-gemini-4-hydrogen",
    ]);
  });

  it("does not register models Google retired", () => {
    for (const retired of [
      "antigravity-claude-sonnet-4-6",
      "antigravity-claude-opus-4-6-thinking",
      "antigravity-gpt-oss-120b-medium",
      "antigravity-gemini-4-argon",
    ]) {
      expect(OPENCODE_MODEL_DEFINITIONS[retired]).toBeUndefined();
    }
  });

  it("exports OPENCODE_WHITELIST_MODELS matching definition keys", () => {
    expect(OPENCODE_WHITELIST_MODELS.sort()).toEqual(Object.keys(OPENCODE_MODEL_DEFINITIONS).sort());
  });

  it("defines Gemini 4 Hydrogen with 262k output and xhigh variant", () => {
    const hydrogen = getModel("antigravity-gemini-4-hydrogen");
    expect(hydrogen.limit).toEqual({ context: 1048576, output: 262144 });
    expect(hydrogen.variants).toEqual({
      low: { thinkingLevel: "low" },
      medium: { thinkingLevel: "medium" },
      high: { thinkingLevel: "high" },
      xhigh: { thinkingConfig: { thinkingBudget: GEMINI_XHIGH_THINKING_BUDGET } },
    });
  });

  it("defines Gemini 3.8 Flash variants", () => {
    expect(getModel("antigravity-gemini-3.8-flash").variants).toEqual({
      low: { thinkingLevel: "low" },
      medium: { thinkingLevel: "medium" },
      high: { thinkingLevel: "high" },
    });
  });

  it("records the full agy CLI reference table without internal monitor/worker models", () => {
    expect(Object.keys(KNOWN_ANTIGRAVITY_MODEL_SPECS).sort()).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "gemini-3.8-flash",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemini-4-neon",
    ]);
    expect(KNOWN_ANTIGRAVITY_MODEL_SPECS["gemini-4-neon"]?.limit).toEqual({
      context: 1048576,
      output: 262144,
    });
    expect(KNOWN_ANTIGRAVITY_MODEL_SPECS["claude-opus-5-5"]?.limit).toEqual({
      context: 1000000,
      output: 128000,
    });
  });
});
