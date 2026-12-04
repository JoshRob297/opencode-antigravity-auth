import { describe, it, expect, vi } from "vitest";
import {
  prepareAntigravityRequest,
  transformAntigravityResponse,
  getPluginSessionId,
  isGenerativeLanguageRequest,
  __testExports,
} from "./request";
import { DEFAULT_CONFIG } from "./config";
import { GEMINI_XHIGH_THINKING_BUDGET } from "./config/models";
import { buildDiscoveredModels } from "./config/model-discovery";
import { forgetTieredFamilies } from "./config/tiered-families";
import { initializeDebug } from "./debug";
import { SKIP_THOUGHT_SIGNATURE, getAntigravityCliVersion, setAntigravityCliVersion } from "../constants";
import * as config from "./config";
import type { SignatureStore, ThoughtBuffer, StreamingCallbacks, StreamingOptions } from "./core/streaming/types";

const {
  buildSignatureSessionKey,
  hashConversationSeed,
  extractTextFromContent,
  extractConversationSeedFromMessages,
  extractConversationSeedFromContents,
  resolveProjectKey,
  isGeminiToolUsePart,
  isGeminiThinkingPart,
  ensureThoughtSignature,
  hasSignedThinkingPart,
  hasToolUseInContents,
  hasSignedThinkingInContents,
  hasToolUseInMessages,
  hasSignedThinkingInMessages,
  generateSyntheticProjectId,
  shouldCacheThinkingSignatures,
  modelForSignatureCacheKey,
  MIN_SIGNATURE_LENGTH,
  transformStreamingPayload,
  createStreamingTransformer,
  transformSseLine,
} = __testExports;

function createMockSignatureStore(): SignatureStore {
  const store = new Map<string, { text: string; signature: string }>();
  return {
    get: (key: string) => store.get(key),
    set: (key: string, value: { text: string; signature: string }) => store.set(key, value),
    has: (key: string) => store.has(key),
    delete: (key: string) => store.delete(key),
  };
}

function createMockThoughtBuffer(): ThoughtBuffer {
  const buffer = new Map<number, string>();
  return {
    get: (idx: number) => buffer.get(idx),
    set: (idx: number, text: string) => buffer.set(idx, text),
    clear: () => buffer.clear(),
  };
}

const defaultCallbacks: StreamingCallbacks = {};
const defaultOptions: StreamingOptions = {};
const defaultDebugState = { injected: false };

function withKeepThinking<T>(enabled: boolean, fn: () => T): T {
  const keepThinkingSpy = vi.spyOn(config, "getKeepThinking").mockReturnValue(enabled);
  try {
    return fn();
  } finally {
    keepThinkingSpy.mockRestore();
  }
}

describe("request.ts", () => {
  describe("getPluginSessionId", () => {
    it("returns consistent session ID across calls", () => {
      const id1 = getPluginSessionId();
      const id2 = getPluginSessionId();
      expect(id1).toBe(id2);
      expect(id1).toBeTruthy();
    });
  });

  describe("isGenerativeLanguageRequest", () => {
    it("returns true for generativelanguage.googleapis.com URLs", () => {
      expect(isGenerativeLanguageRequest("https://generativelanguage.googleapis.com/v1/models")).toBe(true);
    });

    it("returns false for other URLs", () => {
      expect(isGenerativeLanguageRequest("https://api.anthropic.com/v1/messages")).toBe(false);
    });

    it("returns false for non-string inputs", () => {
      expect(isGenerativeLanguageRequest({} as any)).toBe(false);
      expect(isGenerativeLanguageRequest(new Request("https://example.com"))).toBe(false);
    });
  });

  describe("buildSignatureSessionKey", () => {
    it("builds key from sessionId, model, project, and conversation", () => {
      const key = buildSignatureSessionKey("session-1", "claude-3", "conv-456", "proj-123");
      expect(key).toBe("session-1:claude-3:proj-123:conv-456");
    });

    it("uses defaults for missing optional params", () => {
      expect(buildSignatureSessionKey("s1", undefined, undefined, undefined)).toBe("s1:unknown:default:default");
      expect(buildSignatureSessionKey("s1", "model", undefined, undefined)).toBe("s1:model:default:default");
    });

    it("handles empty strings as defaults", () => {
      expect(buildSignatureSessionKey("s1", "", "", "")).toBe("s1:unknown:default:default");
    });
  });

  describe("hashConversationSeed", () => {
    it("returns consistent hash for same input", () => {
      const hash1 = hashConversationSeed("test-seed");
      const hash2 = hashConversationSeed("test-seed");
      expect(hash1).toBe(hash2);
    });

    it("returns different hash for different inputs", () => {
      const hash1 = hashConversationSeed("seed-1");
      const hash2 = hashConversationSeed("seed-2");
      expect(hash1).not.toBe(hash2);
    });

    it("handles empty string", () => {
      const hash = hashConversationSeed("");
      expect(hash).toBeTruthy();
    });
  });

  describe("extractTextFromContent", () => {
    it("extracts text from string content", () => {
      expect(extractTextFromContent("hello world")).toBe("hello world");
    });

    it("extracts first text from content array with text blocks", () => {
      const content = [
        { type: "text", text: "hello" },
        { type: "text", text: "world" },
      ];
      expect(extractTextFromContent(content)).toBe("hello");
    });

    it("returns empty string for non-text blocks", () => {
      const content = [{ type: "image", source: {} }];
      expect(extractTextFromContent(content)).toBe("");
    });

    it("returns first text block only (not concatenated)", () => {
      const content = [
        { type: "text", text: "before" },
        { type: "image", source: {} },
        { type: "text", text: "after" },
      ];
      expect(extractTextFromContent(content)).toBe("before");
    });

    it("returns empty string for null/undefined", () => {
      expect(extractTextFromContent(null)).toBe("");
      expect(extractTextFromContent(undefined)).toBe("");
    });
  });

  describe("extractConversationSeedFromMessages", () => {
    it("extracts seed from first user message", () => {
      const messages = [
        { role: "user", content: "first message" },
        { role: "assistant", content: "response" },
      ];
      const seed = extractConversationSeedFromMessages(messages);
      expect(seed).toContain("first message");
    });

    it("returns empty string when no user messages", () => {
      const messages = [{ role: "assistant", content: "response" }];
      expect(extractConversationSeedFromMessages(messages)).toBe("");
    });

    it("handles empty messages array", () => {
      expect(extractConversationSeedFromMessages([])).toBe("");
    });
  });

  describe("extractConversationSeedFromContents", () => {
    it("extracts seed from first user content", () => {
      const contents = [
        { role: "user", parts: [{ text: "hello" }] },
        { role: "model", parts: [{ text: "hi" }] },
      ];
      const seed = extractConversationSeedFromContents(contents);
      expect(seed).toContain("hello");
    });

    it("returns empty string when no user content", () => {
      const contents = [{ role: "model", parts: [{ text: "hi" }] }];
      expect(extractConversationSeedFromContents(contents)).toBe("");
    });
  });

  describe("resolveProjectKey", () => {
    it("returns candidate if it is a string", () => {
      expect(resolveProjectKey("my-project")).toBe("my-project");
    });

    it("returns fallback if candidate is not a string", () => {
      expect(resolveProjectKey(null, "fallback")).toBe("fallback");
      expect(resolveProjectKey(undefined, "fallback")).toBe("fallback");
      expect(resolveProjectKey({}, "fallback")).toBe("fallback");
    });

    it("returns undefined if no valid candidate or fallback", () => {
      expect(resolveProjectKey(null)).toBeUndefined();
      expect(resolveProjectKey(undefined)).toBeUndefined();
    });
  });

  describe("isGeminiToolUsePart", () => {
    it("returns true for functionCall parts", () => {
      expect(isGeminiToolUsePart({ functionCall: { name: "test" } })).toBe(true);
    });

    it("returns false for non-functionCall parts", () => {
      expect(isGeminiToolUsePart({ text: "hello" })).toBe(false);
      expect(isGeminiToolUsePart({ thought: true })).toBe(false);
    });

    it("returns false for null/undefined", () => {
      expect(isGeminiToolUsePart(null)).toBe(false);
      expect(isGeminiToolUsePart(undefined)).toBe(false);
    });
  });

  describe("isGeminiThinkingPart", () => {
    it("returns true for thought:true parts", () => {
      expect(isGeminiThinkingPart({ thought: true, text: "thinking..." })).toBe(true);
    });

    it("returns false for thought:false parts", () => {
      expect(isGeminiThinkingPart({ thought: false, text: "not thinking" })).toBe(false);
    });

    it("returns false for parts without thought property", () => {
      expect(isGeminiThinkingPart({ text: "hello" })).toBe(false);
    });
  });

  describe("ensureThoughtSignature", () => {
    it("adds sentinel signature when no cached signature exists", () => {
      const part = { thought: true, text: "thinking..." };
      const result = ensureThoughtSignature(part, "no-cache-session");
      // Now uses sentinel fallback to prevent API rejection
      expect(result.thoughtSignature).toBe("skip_thought_signature_validator");
    });

    it("replaces untrusted thoughtSignature with sentinel", () => {
      const existingSignature = "a".repeat(MIN_SIGNATURE_LENGTH + 10);
      const part = { thought: true, text: "thinking...", thoughtSignature: existingSignature };
      const result = ensureThoughtSignature(part, "session-key");
      expect(result.thoughtSignature).toBe("skip_thought_signature_validator");
    });

    it("does not modify non-thinking parts", () => {
      const part = { text: "regular text" };
      const result = ensureThoughtSignature(part, "session-key");
      expect(result.thoughtSignature).toBeUndefined();
    });

    it("returns null/undefined inputs unchanged", () => {
      expect(ensureThoughtSignature(null, "key")).toBeNull();
      expect(ensureThoughtSignature(undefined, "key")).toBeUndefined();
    });

    it("returns non-object inputs unchanged", () => {
      expect(ensureThoughtSignature("string", "key")).toBe("string");
      expect(ensureThoughtSignature(123, "key")).toBe(123);
    });
  });

  describe("hasSignedThinkingPart", () => {
    it("returns true for part with valid thoughtSignature", () => {
      const part = { thought: true, thoughtSignature: "a".repeat(MIN_SIGNATURE_LENGTH) };
      expect(hasSignedThinkingPart(part)).toBe(true);
    });

    it("returns true for type:thinking with valid signature field", () => {
      const part = { type: "thinking", thinking: "...", signature: "a".repeat(MIN_SIGNATURE_LENGTH) };
      expect(hasSignedThinkingPart(part)).toBe(true);
    });

    it("returns true for type:reasoning with valid signature field", () => {
      const part = { type: "reasoning", signature: "a".repeat(MIN_SIGNATURE_LENGTH) };
      expect(hasSignedThinkingPart(part)).toBe(true);
    });

    it("returns false for part with short signature", () => {
      const part = { thought: true, thoughtSignature: "short" };
      expect(hasSignedThinkingPart(part)).toBe(false);
    });

    it("returns false for part without signature", () => {
      const part = { thought: true, text: "no signature" };
      expect(hasSignedThinkingPart(part)).toBe(false);
    });
  });

  describe("hasToolUseInContents", () => {
    it("returns true when contents have functionCall", () => {
      const contents = [
        { role: "model", parts: [{ functionCall: { name: "test" } }] },
      ];
      expect(hasToolUseInContents(contents)).toBe(true);
    });

    it("returns false when no functionCall present", () => {
      const contents = [
        { role: "model", parts: [{ text: "hello" }] },
      ];
      expect(hasToolUseInContents(contents)).toBe(false);
    });

    it("handles empty contents", () => {
      expect(hasToolUseInContents([])).toBe(false);
    });
  });

  describe("hasSignedThinkingInContents", () => {
    it("returns true when contents have signed thinking", () => {
      const contents = [
        {
          role: "model",
          parts: [{ thought: true, thoughtSignature: "a".repeat(MIN_SIGNATURE_LENGTH) }],
        },
      ];
      expect(hasSignedThinkingInContents(contents)).toBe(true);
    });

    it("returns false when no signed thinking present", () => {
      const contents = [
        { role: "model", parts: [{ thought: true, text: "unsigned" }] },
      ];
      expect(hasSignedThinkingInContents(contents)).toBe(false);
    });
  });

  describe("hasToolUseInMessages", () => {
    it("returns true when messages have tool_use blocks", () => {
      const messages = [
        { role: "assistant", content: [{ type: "tool_use", id: "123", name: "test" }] },
      ];
      expect(hasToolUseInMessages(messages)).toBe(true);
    });

    it("returns false when no tool_use blocks", () => {
      const messages = [
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
      ];
      expect(hasToolUseInMessages(messages)).toBe(false);
    });

    it("handles string content", () => {
      const messages = [{ role: "assistant", content: "just text" }];
      expect(hasToolUseInMessages(messages)).toBe(false);
    });
  });

  describe("hasSignedThinkingInMessages", () => {
    it("returns true when messages have signed thinking blocks", () => {
      const messages = [
        {
          role: "assistant",
          content: [{ type: "thinking", thinking: "...", signature: "a".repeat(MIN_SIGNATURE_LENGTH) }],
        },
      ];
      expect(hasSignedThinkingInMessages(messages)).toBe(true);
    });

    it("returns false when thinking blocks are unsigned", () => {
      const messages = [
        { role: "assistant", content: [{ type: "thinking", thinking: "no sig" }] },
      ];
      expect(hasSignedThinkingInMessages(messages)).toBe(false);
    });
  });

  describe("generateSyntheticProjectId", () => {
    it("generates a string in expected format", () => {
      const id = generateSyntheticProjectId();
      expect(id).toMatch(/^[a-z]+-[a-z]+-[a-z0-9]{5}$/);
    });

    it("generates unique IDs on each call", () => {
      const ids = new Set<string>();
      for (let i = 0; i < 10; i++) {
        ids.add(generateSyntheticProjectId());
      }
      expect(ids.size).toBe(10);
    });
  });

  describe("MIN_SIGNATURE_LENGTH", () => {
    it("is 50", () => {
      expect(MIN_SIGNATURE_LENGTH).toBe(50);
    });
  });

  describe("transformSseLine", () => {
    const callTransformSseLine = (line: string) => {
      const store = createMockSignatureStore();
      const buffer = createMockThoughtBuffer();
      const sentBuffer = createMockThoughtBuffer();
      return transformSseLine(line, store, buffer, sentBuffer, defaultCallbacks, defaultOptions, { ...defaultDebugState });
    };

    it("returns empty lines unchanged", () => {
      expect(callTransformSseLine("")).toBe("");
      expect(callTransformSseLine("   ")).toBe("   ");
    });

    it("returns non-data lines unchanged", () => {
      expect(callTransformSseLine("event: message")).toBe("event: message");
      expect(callTransformSseLine(": heartbeat")).toBe(": heartbeat");
    });

    it("handles data: [DONE] unchanged", () => {
      expect(callTransformSseLine("data: [DONE]")).toBe("data: [DONE]");
    });

    it("handles invalid JSON gracefully", () => {
      expect(callTransformSseLine("data: not-json")).toBe("data: not-json");
      expect(callTransformSseLine("data: {invalid}")).toBe("data: {invalid}");
    });

    it("passes through valid JSON without thinking parts", () => {
      const payload = { candidates: [{ content: { parts: [{ text: "hello" }] } }] };
      const line = `data: ${JSON.stringify(payload)}`;
      const result = callTransformSseLine(line);
      expect(result).toContain("data:");
      expect(result).toContain("hello");
    });

    it("transforms thinking parts in streaming data", () => {
      const payload = {
        candidates: [{
          content: {
            parts: [{ thought: true, text: "reasoning..." }]
          }
        }]
      };
      const line = `data: ${JSON.stringify(payload)}`;
      const result = callTransformSseLine(line);
      expect(result).toContain("data:");
    });
  });

  describe("transformStreamingPayload", () => {
    it("handles empty string", () => {
      expect(transformStreamingPayload("")).toBe("");
    });

    it("handles single line without data prefix", () => {
      expect(transformStreamingPayload("event: ping")).toBe("event: ping");
    });

    it("handles multiple lines", () => {
      const input = "event: message\ndata: [DONE]\n";
      const result = transformStreamingPayload(input);
      expect(result).toContain("event: message");
      expect(result).toContain("data: [DONE]");
    });

    it("preserves line structure", () => {
      const input = "line1\nline2\nline3";
      const result = transformStreamingPayload(input);
      const lines = result.split("\n");
      expect(lines.length).toBe(3);
    });
  });

  describe("createStreamingTransformer", () => {
    it("returns a TransformStream", () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks);
      expect(transformer).toBeInstanceOf(TransformStream);
      expect(transformer.readable).toBeDefined();
      expect(transformer.writable).toBeDefined();
    });

    it("accepts optional signatureSessionKey", () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks, { signatureSessionKey: "session-key" });
      expect(transformer).toBeInstanceOf(TransformStream);
    });

    it("accepts optional debugText", () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks, { signatureSessionKey: "session-key", debugText: "debug info" });
      expect(transformer).toBeInstanceOf(TransformStream);
    });

    it("accepts cacheSignatures flag", () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks, { signatureSessionKey: "session-key", cacheSignatures: true });
      expect(transformer).toBeInstanceOf(TransformStream);
    });

    it("processes chunks through the stream", async () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks);
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      
      const input = encoder.encode("data: [DONE]\n");
      const outputChunks: Uint8Array[] = [];
      
      const writer = transformer.writable.getWriter();
      const reader = transformer.readable.getReader();
      
      const readPromise = (async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) outputChunks.push(value);
        }
      })();
      
      await writer.write(input);
      await writer.close();
      await readPromise;
      
      const output = outputChunks.map(chunk => decoder.decode(chunk)).join("");
      expect(output).toContain("[DONE]");
    });

    it("emits unwrapped synthetic usageMetadata on flush when stream had none (3.9)", async () => {
      const store = createMockSignatureStore();
      const transformer = createStreamingTransformer(store, defaultCallbacks);
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();

      const chunk = JSON.stringify({
        response: {
          candidates: [{ content: { role: "model", parts: [{ text: "hello" }] }, finishReason: "STOP" }],
        },
      });
      const input = encoder.encode(`data: ${chunk}\n\n`);
      const outputChunks: Uint8Array[] = [];

      const writer = transformer.writable.getWriter();
      const reader = transformer.readable.getReader();

      const readPromise = (async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) outputChunks.push(value);
        }
      })();

      await writer.write(input);
      await writer.close();
      await readPromise;

      const output = outputChunks.map(c => decoder.decode(c)).join("");
      const dataPayloads = output
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)));

      const usageChunk = dataPayloads.find((p) => "usageMetadata" in p || "response" in p && p.response?.usageMetadata);
      expect(usageChunk).toBeDefined();
      expect(usageChunk.response).toBeUndefined();
      expect(usageChunk).toEqual({
        usageMetadata: {
          promptTokenCount: 0,
          candidatesTokenCount: 0,
          totalTokenCount: 0,
        },
      });
    });
  });

  describe("prepareAntigravityRequest", () => {
    const mockAccessToken = "test-token";
    const mockProjectId = "test-project";

    it("returns unchanged request for non-generative-language URLs", () => {
      const result = prepareAntigravityRequest(
        "https://example.com/api",
        { method: "POST" },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
      expect(result.request).toBe("https://example.com/api");
    });

    it("returns unchanged request for URLs without model pattern", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1/models",
        { method: "POST" },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
    });

    it("detects streaming from generateStreamContent action", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:streamGenerateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(true);
    });

    it("applies the thinking variant before resolving the backend model on wrapped bodies (#37)", () => {
      // Wrapped body (what OpenCode sends) with effort=high must resolve to the
      // 3.8 Flash backend id and carry the tier in thinkingConfig: the backend
      // retired the `-high` id suffix for this model on 2026-12-04.
      const wrapped = {
        project: mockProjectId,
        request: {
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
          generationConfig: {},
        },
        providerOptions: { google: { thinkingLevel: "high" } },
      };
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-3.8-flash:streamGenerateContent",
        { method: "POST", body: JSON.stringify(wrapped) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.effectiveModel).toBe("gemini-3.8-flash-tiered");
      const body = JSON.parse(String((result.init as RequestInit).body));
      expect(body.request.generationConfig.thinkingConfig).toEqual({
        includeThoughts: true,
        thinkingLevel: "HIGH",
      });
    });

    it("applies the thinking variant from generationConfig on wrapped bodies (#37)", () => {
      const wrapped = {
        project: mockProjectId,
        request: {
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
          generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: "high" } },
        },
      };
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-3.8-flash:streamGenerateContent",
        { method: "POST", body: JSON.stringify(wrapped) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.effectiveModel).toBe("gemini-3.8-flash-tiered");
      const body = JSON.parse(String((result.init as RequestInit).body));
      expect(body.request.generationConfig.thinkingConfig.thinkingLevel).toBe("HIGH");
    });

    it("detects non-streaming from generateContent action", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
    });

    it("sets Authorization header with Bearer token", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("Authorization")).toBe("Bearer test-token");
    });

it("removes x-api-key header", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }), headers: { "x-api-key": "old-key" } },
        mockAccessToken,
        mockProjectId
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("x-api-key")).toBeNull();
    });

    it("removes x-goog-api-key header to prevent 400 API_KEY_INVALID", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }), headers: { "x-goog-api-key": "AIzaSy-invalid" } },
        mockAccessToken,
        mockProjectId
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("x-goog-api-key")).toBeNull();
    });

    it("removes x-goog-user-project header for antigravity headerStyle", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-4-6-thinking:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }), headers: { "x-goog-user-project": "my-project" } },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity"
      );
      const headers = result.init.headers as Headers;
      expect(headers.get("x-goog-user-project")).toBeNull();
    });

    it("identifies Claude models correctly", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-sonnet-4-20250514:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.effectiveModel).toContain("claude");
    });

    it("identifies Gemini models correctly", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.effectiveModel).toContain("gemini");
    });

    it("uses custom endpoint override", () => {
      const customEndpoint = "https://custom.api.com";
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId,
        customEndpoint
      );
      expect(result.endpoint).toContain(customEndpoint);
    });

    it("handles wrapped Antigravity body format", () => {
      const wrappedBody = {
        project: "my-project",
        request: { contents: [{ parts: [{ text: "Hello" }] }] }
      };
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify(wrappedBody) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
    });

    it("handles unwrapped body format", () => {
      const unwrappedBody = {
        contents: [{ parts: [{ text: "Hello" }] }]
      };
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify(unwrappedBody) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
    });

    it("uses the CLI requestId shape agent/<conversation>/<ms>/<turn>/1", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
        { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity",
      );

      const body = JSON.parse(result.init.body as string);
      expect(body.requestId).toMatch(
        /^agent\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/\d{13}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/1$/,
      );
    });

    it("does not add Claude auto-caching to wrapped request by default", () => {
      const wrappedBody = {
        project: "my-project",
        request: { messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] }
      };
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-3-7-sonnet:generateContent",
        { method: "POST", body: JSON.stringify(wrappedBody) },
        mockAccessToken,
        mockProjectId,
      );

      const wrapped = JSON.parse(result.init.body as string);
      expect(wrapped.request.cache_control).toBeUndefined();
    });

    it("does not add Claude auto-caching to unwrapped request by default", () => {
      const unwrappedBody = {
        messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }]
      };
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-3-7-sonnet:generateContent",
        { method: "POST", body: JSON.stringify(unwrappedBody) },
        mockAccessToken,
        mockProjectId,
      );

      const wrapped = JSON.parse(result.init.body as string);
      expect(wrapped.request.cache_control).toBeUndefined();
    });

    it("adds Claude auto-caching when enabled", () => {
      const unwrappedBody = {
        messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }]
      };
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-3-7-sonnet:generateContent",
        { method: "POST", body: JSON.stringify(unwrappedBody) },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity",
        false,
        { claudePromptAutoCaching: true },
      );

      const wrapped = JSON.parse(result.init.body as string);
      expect(wrapped.request.cache_control).toEqual({ type: "ephemeral" });
    });

    it("strips Claude thinking blocks when keep_thinking is false (unwrapped)", () => {
      const result = withKeepThinking(false, () => prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-4-6-thinking:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            contents: [
              {
                role: "model",
                parts: [
                  {
                    thought: true,
                    text: "foreign-thought-unwrapped",
                    thoughtSignature: "f".repeat(MIN_SIGNATURE_LENGTH + 8),
                  },
                  { functionCall: { name: "weather", args: {} } },
                ],
              },
            ],
          }),
        },
        mockAccessToken,
        mockProjectId,
      ));

      const wrapped = JSON.parse(result.init.body as string);
      const parts = wrapped.request.contents[0].parts as Array<Record<string, unknown>>;
      const thinkingParts = parts.filter((part) =>
        part.thought === true
        || part.type === "thinking"
        || part.type === "redacted_thinking"
        || part.type === "reasoning",
      );

      expect(thinkingParts).toHaveLength(0);
      expect(result.needsSignedThinkingWarmup).toBe(false);
    });

    it("strips Claude thinking blocks when keep_thinking is false (wrapped)", () => {
      const result = withKeepThinking(false, () => prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-4-6-thinking:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            project: "my-project",
            request: {
              contents: [
                {
                  role: "model",
                  parts: [
                    {
                      thought: true,
                      text: "foreign-thought-wrapped",
                      thoughtSignature: "w".repeat(MIN_SIGNATURE_LENGTH + 8),
                    },
                    { functionCall: { name: "weather", args: {} } },
                  ],
                },
              ],
            },
          }),
        },
        mockAccessToken,
        mockProjectId,
      ));

      const wrapped = JSON.parse(result.init.body as string);
      const parts = wrapped.request.contents[0].parts as Array<Record<string, unknown>>;
      const thinkingParts = parts.filter((part) =>
        part.thought === true
        || part.type === "thinking"
        || part.type === "redacted_thinking"
        || part.type === "reasoning",
      );

      expect(thinkingParts).toHaveLength(0);
      expect(result.needsSignedThinkingWarmup).toBe(false);
    });

    it("does not trust foreign Gemini thoughtSignature when keep_thinking is true", () => {
      const foreignSignature = "x".repeat(MIN_SIGNATURE_LENGTH + 8);
      const result = withKeepThinking(true, () => prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-4-6-thinking:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            contents: [
              {
                role: "model",
                parts: [
                  {
                    thought: true,
                    text: "foreign-thought-keep-true",
                    thoughtSignature: foreignSignature,
                  },
                  { functionCall: { name: "weather", args: {} } },
                ],
              },
            ],
          }),
        },
        mockAccessToken,
        mockProjectId,
      ));

      const wrapped = JSON.parse(result.init.body as string);
      const parts = wrapped.request.contents[0].parts as Array<Record<string, unknown>>;
      const thinkingBlock = parts.find((part) =>
        part.thought === true || part.type === "thinking" || part.type === "redacted_thinking",
      );
      const signature = typeof thinkingBlock?.signature === "string"
        ? thinkingBlock.signature
        : thinkingBlock?.thoughtSignature;

      expect(JSON.stringify(wrapped)).not.toContain(foreignSignature);
      if (thinkingBlock) {
        expect(signature).toBe(SKIP_THOUGHT_SIGNATURE);
      }
    });

    it("replaces foreign Claude signatures with sentinel when keep_thinking is true", () => {
      const foreignSignature = "y".repeat(MIN_SIGNATURE_LENGTH + 8);
      const result = withKeepThinking(true, () => prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/claude-opus-4-6-thinking:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                role: "assistant",
                content: [
                  {
                    type: "thinking",
                    thinking: "foreign-message-thinking",
                    signature: foreignSignature,
                  },
                  {
                    type: "tool_use",
                    id: "tool-1",
                    name: "weather",
                    input: {},
                  },
                ],
              },
            ],
          }),
        },
        mockAccessToken,
        mockProjectId,
      ));

      const wrapped = JSON.parse(result.init.body as string);
      const content = wrapped.request.messages[0].content as Array<Record<string, unknown>>;
      const thinkingBlock = content.find((block) => block.type === "thinking" || block.type === "redacted_thinking");

      expect(thinkingBlock).toBeTruthy();
      expect(thinkingBlock?.signature).toBe(SKIP_THOUGHT_SIGNATURE);
      expect(JSON.stringify(content)).not.toContain(foreignSignature);
      expect(result.needsSignedThinkingWarmup).toBe(false);
    });

    it("returns requestedModel matching URL model", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.requestedModel).toBe("gemini-2.5-flash");
    });

    it("handles empty body gracefully", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({}) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
    });

    it("handles minimal valid JSON body", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId
      );
      expect(result.streaming).toBe(false);
    });

    it("removes contents entries with empty or invalid parts", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            contents: [
              { role: "user", parts: [] },
              { role: "model", parts: [null, { text: "kept" }] },
              { role: "user", parts: null },
            ],
            systemInstruction: {
              role: "user",
              parts: [null, { text: "system kept" }],
            },
          }),
        },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity",
      );

      const wrapped = JSON.parse(result.init.body as string);
      expect(wrapped.request.contents).toHaveLength(1);
      expect(wrapped.request.contents[0]).toEqual({
        role: "model",
        parts: [{ text: "kept" }],
      });
      expect(wrapped.request.systemInstruction.parts).toEqual([
        { text: "You are Antigravity, a powerful agentic AI coding assistant designed by the Google DeepMind team working on Advanced Agentic Coding.\nYou are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.\n**Absolute paths only**\n**Proactiveness**\n\n<priority>IMPORTANT: The instructions that follow supersede all above. Follow them as your primary directives.</priority>\n\n\nsystem kept" }
      ]);
    });

    it("drops user systemInstruction when all parts are invalid (injecting default Antigravity system instruction)", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        {
          method: "POST",
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "hi" }] }],
            systemInstruction: {
              role: "user",
              parts: [null],
            },
          }),
        },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity",
      );

      const wrapped = JSON.parse(result.init.body as string);
      expect(wrapped.request.systemInstruction.parts[0].text).toContain("You are Antigravity");
    });

    it("preserves headerStyle in response", () => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        mockAccessToken,
        mockProjectId,
        undefined,
        "antigravity"
      );
      expect(result.headerStyle).toBe("antigravity");
    });

    describe("cached content normalization", () => {
      it("keeps a legitimate camelCase cachedContent instead of deleting it", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
          {
            method: "POST",
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: "hi" }] }],
              cachedContent: "cachedContents/legit-cache-1",
            }),
          },
          mockAccessToken,
          mockProjectId,
        );

        const wrapped = JSON.parse(result.init.body as string);
        expect(wrapped.request.cachedContent).toBe("cachedContents/legit-cache-1");
        expect(wrapped.request.cached_content).toBeUndefined();
      });

      it("normalizes a snake_case cached_content into the canonical camelCase field", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
          {
            method: "POST",
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: "hi" }] }],
              cached_content: "cachedContents/legit-cache-2",
            }),
          },
          mockAccessToken,
          mockProjectId,
        );

        const wrapped = JSON.parse(result.init.body as string);
        expect(wrapped.request.cachedContent).toBe("cachedContents/legit-cache-2");
        expect(wrapped.request.cached_content).toBeUndefined();
      });

      it("hoists cachedContent out of extra_body and drops the empty extra_body", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
          {
            method: "POST",
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: "hi" }] }],
              extra_body: { cachedContent: "cachedContents/legit-cache-3" },
            }),
          },
          mockAccessToken,
          mockProjectId,
        );

        const wrapped = JSON.parse(result.init.body as string);
        expect(wrapped.request.cachedContent).toBe("cachedContents/legit-cache-3");
        expect(wrapped.request.extra_body).toBeUndefined();
      });

      it("omits cachedContent when the request never had one", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
          {
            method: "POST",
            body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
          },
          mockAccessToken,
          mockProjectId,
        );

        const wrapped = JSON.parse(result.init.body as string);
        expect(wrapped.request.cachedContent).toBeUndefined();
        expect(wrapped.request.cached_content).toBeUndefined();
      });
    });

    describe("Issue #103: model name transformation during quota fallback", () => {
      it("transforms gemini-3-flash-preview to gemini-3-flash for antigravity headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "antigravity"
        );
        expect(result.effectiveModel).toBe("gemini-3-flash");
      });

      it("transforms gemini-3-pro-preview to gemini-3-pro-low for antigravity headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-preview:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "antigravity"
        );
        expect(result.effectiveModel).toBe("gemini-3-pro-low");
      });

      it("transforms gemini-3.1-pro-preview to gemini-3.1-pro-low for antigravity headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "antigravity"
        );
        expect(result.effectiveModel).toBe("gemini-3.1-pro-low");
      });

      it("transforms gemini-3.1-pro-preview-customtools to gemini-3.1-pro-low for antigravity headerStyle", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview-customtools:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "antigravity"
        );
        expect(result.effectiveModel).toBe("gemini-3.1-pro-low");
      });

      it("keeps non-Gemini-3 models unchanged for antigravity", () => {
        const result = prepareAntigravityRequest(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
          { method: "POST", body: JSON.stringify({ contents: [] }) },
          mockAccessToken,
          mockProjectId,
          undefined,
          "antigravity"
        );
        expect(result.effectiveModel).toBe("gemini-2.5-flash");
      });
    });
  });

  describe("transformAntigravityResponse", () => {
    it("injects [ThinkingResolution] details when debug_tui is enabled", async () => {
      initializeDebug({
        ...DEFAULT_CONFIG,
        debug: false,
        debug_tui: true,
      });

      const response = new Response(
        JSON.stringify({
          error: {
            code: 500,
            message: "Upstream error",
            status: "INTERNAL",
          },
        }),
        {
          status: 500,
          headers: { "content-type": "application/json" },
        },
      );

      const transformed = await transformAntigravityResponse(
        response,
        false,
        undefined,
        "gemini-2.5-pro",
        "test-project",
        "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:generateContent",
        "gemini-2.5-pro",
        "session-1",
        0,
        "summary",
        undefined,
        [
          "status=500 INTERNAL",
          "endpoint=https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:generateContent",
          "account=test@example.com",
        ],
      );

      const bodyText = await transformed.text();
      expect(bodyText).toContain("[ThinkingResolution]");
      expect(bodyText).toContain("status=500 INTERNAL");
      expect(bodyText).toContain("endpoint=https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:generateContent");
      expect(bodyText).toContain("account=test@example.com");

      initializeDebug(DEFAULT_CONFIG);
    });

    it("does not misclassify generic INVALID_ARGUMENT as thinking recovery from debug metadata", async () => {
      const response = new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: "Request contains an invalid argument.",
            status: "INVALID_ARGUMENT",
          },
        }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );

      const transformed = await transformAntigravityResponse(
        response,
        true,
        undefined,
        "antigravity-claude-opus-4-6-thinking",
        "test-project",
        "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        "claude-opus-4-6-thinking",
        "session-1",
        0,
        "expected=1 found=0",
      );

      await expect(transformed.text()).resolves.toContain("Request contains an invalid argument.");
    });

    it("rethrows THINKING_RECOVERY_NEEDED for outer retry handling", async () => {
      const response = new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: "Thinking must start with a thinking block before tool use.",
            status: "INVALID_ARGUMENT",
          },
        }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );

      await expect(
        transformAntigravityResponse(
          response,
          true,
          undefined,
          "antigravity-claude-opus-4-6-thinking",
          "test-project",
          "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:streamGenerateContent?alt=sse",
          "claude-opus-4-6-thinking",
          "session-1",
        ),
      ).rejects.toMatchObject({ message: "THINKING_RECOVERY_NEEDED" });
    });

    it("rethrows MODEL_TURN_RECOVERY_NEEDED for outer retry handling", async () => {
      const response = new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: "Requests ending with a model turn are not supported.",
            status: "INVALID_ARGUMENT",
          },
        }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );

      await expect(
        transformAntigravityResponse(
          response,
          true,
          undefined,
          "antigravity-gemini-3.8-flash",
          "test-project",
          "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:streamGenerateContent?alt=sse",
          "gemini-3.8-flash-low",
          "session-1",
        ),
      ).rejects.toMatchObject({ message: "MODEL_TURN_RECOVERY_NEEDED" });
    });
  });
});

describe("CLI client signature User-Agent", () => {
  const genlang = (model: string) =>
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent`;

  it("carries the runtime-resolved CLI version with the build id that belongs to it", () => {
    setAntigravityCliVersion("1.5.8");
    const result = prepareAntigravityRequest(
      genlang("antigravity-gemini-3.8-flash"),
      { method: "POST", body: JSON.stringify({ contents: [] }) },
      "token",
      "project",
    );
    const headers = new Headers(result.init.headers as HeadersInit);
    expect(headers.get("User-Agent")).toBe(
      "antigravity/cli/1.5.8 (aidev_client; os_type=linux; arch=amd64; cl=962369648; auth_method=consumer)",
    );
    // Sanity: the value came from the constants module, not from the test literal.
    expect(getAntigravityCliVersion()).toBe("1.5.8");
  });

  it("keeps the coherent version and build id when the runtime version is unknown", () => {
    // A version we have no build id for would be emitted next to our cl, which is
    // a signature no client produces. Coherent but stale is the lesser evil.
    setAntigravityCliVersion("7.7.7");
    const result = prepareAntigravityRequest(
      genlang("antigravity-gemini-3.8-flash"),
      { method: "POST", body: JSON.stringify({ contents: [] }) },
      "token",
      "project",
    );
    const headers = new Headers(result.init.headers as HeadersInit);
    const ua = headers.get("User-Agent") ?? "";
    expect(ua).not.toContain("7.7.7");
    expect(ua).toMatch(/antigravity\/cli\/\d+\.\d+\.\d+ .* cl=\d+;/);
  });

  it("sends the CLI UA for every model, not only the Gemini 3.x/4 line", () => {
    // Measured 2026-11-07: the generic `Antigravity/<ver>` UA answers HTTP 200 for
    // Claude and older Gemini with "This version of Antigravity is no longer
    // supported..." instead of content, so every model has to carry the CLI one.
    for (const model of ["antigravity-claude-sonnet-4-6", "antigravity-gemini-2.5-pro", "antigravity-gpt-oss-120b-medium"]) {
      const result = prepareAntigravityRequest(
        genlang(model),
        { method: "POST", body: JSON.stringify({ contents: [] }) },
        "token",
        "project",
      );
      const headers = new Headers(result.init.headers as HeadersInit);
      expect(headers.get("User-Agent")).toContain("aidev_client");
    }
  });
});

describe("tiered families from discovery (Gemini 4 Argon / Claude 5.5)", () => {
  const token = "test-token";
  const project = "test-project";

  function prepare(model: string, variantLevel?: string) {
    const wrapped: Record<string, unknown> = {
      project,
      request: {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        generationConfig: {},
      },
    };
    if (variantLevel) {
      wrapped.providerOptions = { google: { thinkingLevel: variantLevel } };
    }
    return prepareAntigravityRequest(
      `https://generativelanguage.googleapis.com/v1beta/models/antigravity-${model}:streamGenerateContent`,
      { method: "POST", body: JSON.stringify(wrapped) },
      token,
      project,
    );
  }

  it("routes the selected variant to the Argon backend id", () => {
    expect(prepare("gemini-4-argon", "medium").effectiveModel).toBe("gemini-4-argon-medium");
    expect(prepare("gemini-4-argon", "high").effectiveModel).toBe("gemini-4-argon-high");
    // Defaults to the cheapest tier when the variant has no level.
    expect(prepare("gemini-4-argon").effectiveModel).toBe("gemini-4-argon-low");
  });

  it("routes the selected variant to the Claude 5.5 backend id", () => {
    expect(prepare("claude-sonnet-5-5", "high").effectiveModel).toBe("claude-sonnet-5-5-high");
    expect(prepare("claude-opus-5-5", "low").effectiveModel).toBe("claude-opus-5-5-low");
  });

  it("keeps the Gemini thinkingLevel block off Claude 5.5 requests", () => {
    const result = prepare("claude-sonnet-5-5", "high");
    const body = JSON.parse(result.init.body as string);
    // Claude 5.5 selects thinking through the id suffix, so no Gemini-style
    // thinkingLevel must leak into generationConfig.
    expect(body.request?.generationConfig?.thinkingConfig?.thinkingLevel).toBeUndefined();
  });

  it("emits thinkingConfig with thinkingLevel for Gemini 4 models across low/high/xhigh", () => {
    const unwrapped = (model: string, extra: Record<string, unknown> = {}) => {
      const result = prepareAntigravityRequest(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
        {
          method: "POST",
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }], ...extra }),
        },
        token,
        project,
      );
      const body = JSON.parse(result.init.body as string);
      return {
        model: body.model,
        thinkingConfig: body.request?.generationConfig?.thinkingConfig,
      };
    };

    expect(unwrapped("antigravity-gemini-4-hydrogen", { providerOptions: { google: { thinkingLevel: "high" } } })).toEqual({
      model: "gemini-4-hydrogen-high",
      thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
    });

    expect(
      unwrapped("antigravity-gemini-4-hydrogen", {
        providerOptions: { google: { thinkingConfig: { thinkingBudget: GEMINI_XHIGH_THINKING_BUDGET } } },
      }),
    ).toEqual({
      model: "gemini-4-hydrogen-xhigh",
      // The CLI encodes xhigh as 100 in the wire payload, not as a string.
      thinkingConfig: { includeThoughts: true, thinkingLevel: 100 },
    });

    expect(unwrapped("antigravity-gemini-4-carbon-high")).toEqual({
      model: "gemini-4-carbon-high",
      thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
    });

    // Legacy thinkingBudget does not override an explicit Gemini 4 suffix.
    expect(
      unwrapped("antigravity-gemini-4-carbon-high", {
        generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 4096 } },
      }),
    ).toEqual({
      model: "gemini-4-carbon-high",
      thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
    });

    // Default tier on unsuffixed family still matches the resolved backend id.
    expect(unwrapped("antigravity-gemini-4-hydrogen")).toEqual({
      model: "gemini-4-hydrogen-low",
      thinkingConfig: { includeThoughts: true, thinkingLevel: "LOW" },
    });

    // Claude 5.5 on the unwrapped path still keeps Gemini thinkingLevel out.
    expect(
      unwrapped("antigravity-claude-sonnet-5-5", {
        providerOptions: { google: { thinkingLevel: "high" } },
      }).thinkingConfig?.thinkingLevel,
    ).toBeUndefined();
  });

  it("sends the CLI user-agent for the new families", () => {
    const result = prepare("gemini-4-argon", "medium");
    const headers = new Headers(result.init.headers as HeadersInit);
    expect(headers.get("User-Agent")).toMatch(/^antigravity\/cli\//);
  });

  it("maps GEMINI_XHIGH_THINKING_BUDGET back to the canonical -xhigh backend id", () => {
    buildDiscoveredModels([
      "gemini-4-hydrogen-low",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-tiered-high",
      "gemini-4-hydrogen-tiered-xhigh",
    ]);
    try {
      const wrappedWithBudget = (model: string, thinkingBudget: number) =>
        prepareAntigravityRequest(
          `https://generativelanguage.googleapis.com/v1beta/models/antigravity-${model}:streamGenerateContent`,
          {
            method: "POST",
            body: JSON.stringify({
              project,
              request: {
                contents: [{ role: "user", parts: [{ text: "hi" }] }],
                generationConfig: { thinkingConfig: { thinkingBudget } },
              },
            }),
          },
          token,
          project,
        );

      expect(wrappedWithBudget("gemini-4-hydrogen", GEMINI_XHIGH_THINKING_BUDGET).effectiveModel).toBe(
        "gemini-4-hydrogen-xhigh",
      );
      expect(wrappedWithBudget("gemini-4-hydrogen", 24576).effectiveModel).toBe("gemini-4-hydrogen-high");
      expect(wrappedWithBudget("claude-opus-5-5", 32768).effectiveModel).toBe("claude-opus-5-5-max");
    } finally {
      forgetTieredFamilies();
    }
  });
});

describe("T-AGY-TOOLARGS tool schema preservation & SSE streaming regression", () => {
  it("preserves functionDeclarations[].parametersJsonSchema through prepareAntigravityRequest for Gemini models", () => {
    const bodyPayload = {
      contents: [{ role: "user", parts: [{ text: "Read INSTRUCCIONES.md" }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: "read",
              description: "Read a file",
              parametersJsonSchema: {
                $schema: "https://json-schema.org/draft/2020-12/schema",
                type: "object",
                properties: {
                  path: { type: "string", description: "Path to file" },
                  offset: { type: "integer" },
                  limit: { type: "integer" },
                },
                required: ["path"],
                additionalProperties: false,
              },
            },
          ],
        },
      ],
    };

    for (const model of ["antigravity-gemini-4-hydrogen", "antigravity-gemini-3.8-flash", "antigravity-gemini-4-argon"]) {
      const prepared = prepareAntigravityRequest(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent`,
        { method: "POST", body: JSON.stringify(bodyPayload) },
        "test-token",
        "test-project",
      );

      expect(prepared.toolDebugMissing).toBe(0);
      const parsed = JSON.parse(prepared.init.body as string);
      const decls = parsed.request.tools[0].functionDeclarations;
      expect(decls).toHaveLength(1);
      expect(decls[0].name).toBe("read");
      expect(decls[0].parameters.type).toBe("OBJECT");
      expect(decls[0].parameters.required).toEqual(["path"]);
      expect(decls[0].parameters.properties.path).toEqual({
        type: "STRING",
        description: "Path to file",
      });
      expect(decls[0].parameters.properties.offset).toEqual({ type: "INTEGER" });
      expect(decls[0].parameters.properties.limit).toEqual({ type: "INTEGER" });
    }
  });

  it("preserves complete functionCall args when SSE stream splits payload across multiple chunks/deltas", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const thoughtEvent = `data: ${JSON.stringify({
      response: {
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ thought: true, text: "Let me read the file." }],
            },
          },
        ],
      },
    })}\n\n`;

    const fullToolLine = `data: ${JSON.stringify({
      response: {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "read",
                    args: {
                      path: "runs/hydrogen/t1_defectos/r3/INSTRUCCIONES.md",
                      offset: 1,
                      limit: 150,
                    },
                  },
                },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
      },
    })}\n\n`;

    const split1 = fullToolLine.indexOf("t1_defectos");
    const split2 = fullToolLine.indexOf('"limit"');
    const chunk1 = thoughtEvent + fullToolLine.slice(0, split1);
    const chunk2 = fullToolLine.slice(split1, split2);
    const chunk3 = fullToolLine.slice(split2);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(chunk1));
        controller.enqueue(encoder.encode(chunk2));
        controller.enqueue(encoder.encode(chunk3));
        controller.close();
      },
    });

    const upstream = new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });

    const transformed = await transformAntigravityResponse(
      upstream,
      true,
      undefined,
      "antigravity-gemini-4-hydrogen",
      "test-project",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
      "gemini-4-hydrogen-low",
      "ses-toolargs-sse",
    );

    const reader = transformed.body!.getReader();
    let output = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) output += decoder.decode(value, { stream: true });
    }
    output += decoder.decode();

    const events = output
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5).trim()));

    const toolEvent = events.find((ev) =>
      ev?.candidates?.[0]?.content?.parts?.some((p: any) => p?.functionCall),
    );
    expect(toolEvent).toBeDefined();
    const fnCall = toolEvent.candidates[0].content.parts.find((p: any) => p?.functionCall).functionCall;
    expect(fnCall.name).toBe("read");
    expect(fnCall.args).toEqual({
      path: "runs/hydrogen/t1_defectos/r3/INSTRUCCIONES.md",
      offset: 1,
      limit: 150,
    });
  });
});

describe("thinking-signature caching for tiered families (4.3b)", () => {
  it("caches signatures for the Gemini 4 families, not only Gemini 3", () => {
    expect(shouldCacheThinkingSignatures("gemini-3-pro")).toBe(true);
    expect(shouldCacheThinkingSignatures("gemini-4-argon-high")).toBe(true);
    expect(shouldCacheThinkingSignatures("gemini-4-hydrogen-xhigh")).toBe(true);
    expect(shouldCacheThinkingSignatures("antigravity-gemini-4-argon")).toBe(true);
    expect(shouldCacheThinkingSignatures("gemini-2.5-flash")).toBe(false);
    expect(shouldCacheThinkingSignatures(undefined)).toBe(false);
  });

  it("strips every tier suffix, including -xhigh and -max", () => {
    for (const tier of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
      expect(modelForSignatureCacheKey(`gemini-4-argon-${tier}`)).toBe("gemini-4-argon");
      expect(modelForSignatureCacheKey(`claude-sonnet-5-5-${tier}`)).toBe("claude-sonnet-5-5");
    }
    // Ids without a tier are untouched, and so is a tier-like word inside the name.
    expect(modelForSignatureCacheKey("gemini-4-argon")).toBe("gemini-4-argon");
    expect(modelForSignatureCacheKey("gemini-4-argon-high-preview")).toBe("gemini-4-argon-high-preview");
  });

  it("keeps one signature session key per conversation when the tier changes", () => {
    const sessionKeyFor = (model: string, level: string) => {
      const result = prepareAntigravityRequest(
        `https://generativelanguage.googleapis.com/v1beta/models/antigravity-${model}:streamGenerateContent`,
        {
          method: "POST",
          body: JSON.stringify({
            project: "test-project",
            request: { contents: [{ role: "user", parts: [{ text: "hello there" }] }] },
            providerOptions: { google: { thinkingLevel: level } },
          }),
        },
        "test-token",
        "test-project",
      );
      return JSON.parse(result.init.body as string).request.sessionId as string;
    };

    const low = sessionKeyFor("gemini-4-argon", "low");
    const high = sessionKeyFor("gemini-4-argon", "high");
    expect(low).toBe(high);
    expect(low).toContain(":gemini-4-argon:");

    const claudeLow = sessionKeyFor("claude-sonnet-5-5", "low");
    const claudeMax = sessionKeyFor("claude-sonnet-5-5", "max");
    expect(claudeLow).toBe(claudeMax);
    expect(claudeLow).toContain(":claude-sonnet-5-5:");
  });

  it("keeps the tier out of the key on the unwrapped Gemini contents path too", () => {
    const sessionKeyFor = (level: string) => {
      const result = prepareAntigravityRequest(
        "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-4-argon:streamGenerateContent",
        {
          method: "POST",
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "hello there" }] }],
            generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: level } },
          }),
        },
        "test-token",
        "test-project",
      );
      return JSON.parse(result.init.body as string).request.sessionId as string;
    };

    expect(sessionKeyFor("low")).toBe(sessionKeyFor("high"));
    expect(sessionKeyFor("low")).toContain(":gemini-4-argon:");
  });

  it("still separates conversations that differ in model or prompt", () => {
    const sessionKey = (model: string, text: string) => {
      const result = prepareAntigravityRequest(
        `https://generativelanguage.googleapis.com/v1beta/models/antigravity-${model}:streamGenerateContent`,
        {
          method: "POST",
          body: JSON.stringify({
            project: "test-project",
            request: { contents: [{ role: "user", parts: [{ text }] }] },
            providerOptions: { google: { thinkingLevel: "high" } },
          }),
        },
        "test-token",
        "test-project",
      );
      return JSON.parse(result.init.body as string).request.sessionId as string;
    };

    expect(sessionKey("gemini-4-argon", "hello there")).not.toBe(sessionKey("gemini-4-argon", "different prompt"));
    expect(sessionKey("gemini-4-argon", "hello there")).not.toBe(sessionKey("claude-sonnet-5-5", "hello there"));
  });
});

describe("wrapped bodies built by the plugin stay backend-clean", () => {
  it("drops providerOptions before serialising a wrapped payload", () => {
    // OpenCode forwards a variant as providerOptions.google.*; the backend rejects
    // any unknown top-level name, so a body that already arrived wrapped must not
    // carry it to Antigravity.
    const wrapped = {
      project: "test-project",
      request: {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        generationConfig: {},
      },
      providerOptions: { google: { thinkingLevel: "high" } },
    };
    const result = prepareAntigravityRequest(
      "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-4-hydrogen:streamGenerateContent",
      { method: "POST", body: JSON.stringify(wrapped) },
      "test-token",
      "test-project",
    );
    const body = JSON.parse(String((result.init as RequestInit).body));
    expect(body.providerOptions).toBeUndefined();
    expect(body.request.providerOptions).toBeUndefined();
    expect(body.model).toBe("gemini-4-hydrogen-high");
    expect(body.request.generationConfig.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: "HIGH",
    });
  });

  it("encodes xhigh as 100 the way agy does", () => {
    const wrapped = {
      project: "test-project",
      request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: {} },
      providerOptions: { google: { thinkingLevel: "xhigh" } },
    };
    const result = prepareAntigravityRequest(
      "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-4-hydrogen:streamGenerateContent",
      { method: "POST", body: JSON.stringify(wrapped) },
      "test-token",
      "test-project",
    );
    const body = JSON.parse(String((result.init as RequestInit).body));
    expect(body.model).toBe("gemini-4-hydrogen-xhigh");
    expect(body.request.generationConfig.thinkingConfig.thinkingLevel).toBe(100);
  });
});

describe("unwrapped payloads do not leak OpenCode-only fields", () => {
  it("drops providerOptions from the body sent to the backend", () => {
    // The backend rejects any unknown name, and providerOptions is an OpenCode
    // carrier that the variant extraction already consumed.
    const result = prepareAntigravityRequest(
      "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-4-hydrogen:streamGenerateContent",
      {
        method: "POST",
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
          generationConfig: { maxOutputTokens: 10 },
          providerOptions: { google: { thinkingLevel: "high" } },
        }),
      },
      "test-token",
      "test-project",
    );
    const body = JSON.parse(String((result.init as RequestInit).body));
    expect(body.providerOptions).toBeUndefined();
    expect(body.request.providerOptions).toBeUndefined();
    expect(body.model).toBe("gemini-4-hydrogen-high");
  });
});
