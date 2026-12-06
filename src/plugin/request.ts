import crypto from "node:crypto";
import {
  ANTIGRAVITY_ENDPOINT,
  EMPTY_SCHEMA_PLACEHOLDER_NAME,
  EMPTY_SCHEMA_PLACEHOLDER_DESCRIPTION,
  SKIP_THOUGHT_SIGNATURE,
  getAntigravityCliVersion,
  getAntigravityCliUserAgent,
  type HeaderStyle,
} from "../constants";
import { cacheSignature, getCachedSignature } from "./cache";
import { getKeepThinking } from "./config";
import {
  createStreamingTransformer,
  transformSseLine,
  transformStreamingPayload,
  sanitizeGuardrailMessage,
} from "./core/streaming";
import { defaultSignatureStore } from "./stores/signature-store";
import {
  DEBUG_MESSAGE_PREFIX,
  isDebugEnabled,
  isDebugTuiEnabled,
  logAntigravityDebugResponse,
  logCacheStats,
  type AntigravityDebugContext,
} from "./debug";
import { createLogger } from "./logger";
import {
  cleanJSONSchemaForAntigravity,
  DEFAULT_THINKING_BUDGET,
  deepFilterThinkingBlocks,
  extractThinkingConfig,
  extractVariantThinkingConfig,
  extractUsageFromSsePayload,
  extractUsageMetadata,
  fixToolResponseGrouping,
  validateAndFixClaudeToolPairing,
  applyToolPairingFixes,
  sanitizeEndingModelTurn,
  injectParameterSignatures,
  injectToolHardeningInstruction,
  isThinkingCapableModel,
  normalizeThinkingConfig,
  neutralizeBlockedSystemInstructionLiterals,
  neutralizeSystemInstructionInPayload,
  parseAntigravityApiBody,
  resolveThinkingConfig,
  rewriteAntigravityPreviewAccessError,
  transformThinkingParts,
  type AntigravityApiBody,
} from "./request-helpers";
import {
  CLAUDE_TOOL_SYSTEM_INSTRUCTION,
  CLAUDE_DESCRIPTION_PROMPT,
  ANTIGRAVITY_SYSTEM_INSTRUCTION,
} from "../constants";
import {
  analyzeConversationState,
  closeToolLoopForThinking,
  needsThinkingRecovery,
} from "./thinking-recovery";
import { sanitizeCrossModelPayloadInPlace } from "./transform/cross-model-sanitizer";
import { GEMINI_XHIGH_THINKING_BUDGET } from "./config/models";
import { isGemini3Model, isImageGenerationModel, buildImageGenerationConfig, applyGeminiTransforms } from "./transform";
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
  isClaudeModel,
  isClaudeThinkingModel,
  CLAUDE_THINKING_MAX_OUTPUT_TOKENS,
  type ThinkingTier,
} from "./transform";
import { detectErrorType } from "./recovery";
import type { Fingerprint } from "./fingerprint";
import type { GoogleSearchConfig } from "./transform/types";

const log = createLogger("request");

const PLUGIN_SESSION_ID = `-${crypto.randomUUID()}`;

const sessionDisplayedThinkingHashes = new Set<string>();

const MIN_SIGNATURE_LENGTH = 50;

function buildSignatureSessionKey(
  sessionId: string,
  model?: string,
  conversationKey?: string,
  projectKey?: string,
): string {
  const modelKey = typeof model === "string" && model.trim() ? model.toLowerCase() : "unknown";
  const projectPart = typeof projectKey === "string" && projectKey.trim()
    ? projectKey.trim()
    : "default";
  const conversationPart = typeof conversationKey === "string" && conversationKey.trim()
    ? conversationKey.trim()
    : "default";
  return `${sessionId}:${modelKey}:${projectPart}:${conversationPart}`;
}







function shouldCacheThinkingSignatures(model?: string): boolean {
  if (typeof model !== "string") return false;
  const lower = model.toLowerCase();
  // Claude, Gemini 3 and Gemini 4 families require thought signature caching
  // for multi-turn conversations with function calling. Gemini 4 tiers live in
  // the id suffix (`gemini-4-argon-high`), so the prefix check must cover them.
  return lower.includes("claude") || lower.includes("gemini-3") || lower.includes("gemini-4");
}

/**
 * Model component of the signature cache key.
 *
 * Tiered families encode the selected tier in the id suffix (`gemini-4-argon-high`,
 * `claude-sonnet-5-5-max`), while the conversation and its signatures stay the same.
 * Stripping the suffix keeps one cache entry per conversation across tier changes
 * instead of orphaning the cached signatures when the user switches effort.
 */
function modelForSignatureCacheKey(model: string): string {
  return model.replace(/-(minimal|low|medium|high|xhigh|max)$/i, "");
}

function hashConversationSeed(seed: string): string {
  return crypto.createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 16);
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const anyBlock = block as any;
    if (typeof anyBlock.text === "string") {
      return anyBlock.text;
    }
    if (anyBlock.text && typeof anyBlock.text === "object" && typeof anyBlock.text.text === "string") {
      return anyBlock.text.text;
    }
  }
  return "";
}

function extractConversationSeedFromMessages(messages: any[]): string {
  const system = messages.find((message) => message?.role === "system");
  const users = messages.filter((message) => message?.role === "user");
  const firstUser = users[0];
  const lastUser = users.length > 0 ? users[users.length - 1] : undefined;
  const systemText = system ? extractTextFromContent(system.content) : "";
  const userText = firstUser ? extractTextFromContent(firstUser.content) : "";
  const fallbackUserText = !userText && lastUser ? extractTextFromContent(lastUser.content) : "";
  return [systemText, userText || fallbackUserText].filter(Boolean).join("|");
}

function extractConversationSeedFromContents(contents: any[]): string {
  const users = contents.filter((content) => content?.role === "user");
  const firstUser = users[0];
  const lastUser = users.length > 0 ? users[users.length - 1] : undefined;
  const primaryUser = firstUser && Array.isArray(firstUser.parts) ? extractTextFromContent(firstUser.parts) : "";
  if (primaryUser) {
    return primaryUser;
  }
  if (lastUser && Array.isArray(lastUser.parts)) {
    return extractTextFromContent(lastUser.parts);
  }
  return "";
}

function resolveConversationKey(requestPayload: Record<string, unknown>): string | undefined {
  const anyPayload = requestPayload as any;
  const candidates = [
    anyPayload.conversationId,
    anyPayload.conversation_id,
    anyPayload.thread_id,
    anyPayload.threadId,
    anyPayload.chat_id,
    anyPayload.chatId,
    anyPayload.sessionId,
    anyPayload.session_id,
    anyPayload.metadata?.conversation_id,
    anyPayload.metadata?.conversationId,
    anyPayload.metadata?.thread_id,
    anyPayload.metadata?.threadId,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  const systemSeed = extractTextFromContent(
    (anyPayload.systemInstruction as any)?.parts
    ?? anyPayload.systemInstruction
    ?? anyPayload.system
    ?? anyPayload.system_instruction,
  );
  const messageSeed = Array.isArray(anyPayload.messages)
    ? extractConversationSeedFromMessages(anyPayload.messages)
    : Array.isArray(anyPayload.contents)
      ? extractConversationSeedFromContents(anyPayload.contents)
      : "";
  const seed = [systemSeed, messageSeed].filter(Boolean).join("|");
  if (!seed) {
    return undefined;
  }
  return `seed-${hashConversationSeed(seed)}`;
}

function resolveConversationKeyFromRequests(requestObjects: Array<Record<string, unknown>>): string | undefined {
  for (const req of requestObjects) {
    const key = resolveConversationKey(req);
    if (key) {
      return key;
    }
  }
  return undefined;
}

function resolveProjectKey(candidate?: unknown, fallback?: string): string | undefined {
  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim();
  }
  if (typeof fallback === "string" && fallback.trim()) {
    return fallback.trim();
  }
  return undefined;
}

function formatDebugLinesForThinking(lines: string[]): string {
  const cleaned = lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-50);
  const prelude = `[ThinkingResolution] source=debug_tui lines=${cleaned.length}`;
  return `${DEBUG_MESSAGE_PREFIX}\n- ${prelude}\n${cleaned.map((line) => `- ${line}`).join("\n")}`;
}

function injectDebugThinking(response: unknown, debugText: string): unknown {
  if (!response || typeof response !== "object") {
    return response;
  }

  const resp = response as any;

  if (Array.isArray(resp.candidates) && resp.candidates.length > 0) {
    const candidates = resp.candidates.slice();
    const first = candidates[0];

    if (
      first &&
      typeof first === "object" &&
      first.content &&
      typeof first.content === "object" &&
      Array.isArray(first.content.parts)
    ) {
      const parts = [{ thought: true, text: debugText }, ...first.content.parts];
      candidates[0] = { ...first, content: { ...first.content, parts } };
      return { ...resp, candidates };
    }

    return resp;
  }

  if (Array.isArray(resp.content)) {
    const content = [{ type: "thinking", thinking: debugText }, ...resp.content];
    return { ...resp, content };
  }

  if (!resp.reasoning_content) {
    return { ...resp, reasoning_content: debugText };
  }

  return resp;
}

/**
 * Synthetic thinking placeholder text used when keep_thinking=true but debug mode is off.
 * Injected via the same path as debug text (injectDebugThinking) to ensure consistent
 * signature caching and multi-turn handling.
 */
const SYNTHETIC_THINKING_PLACEHOLDER = "[Thinking preserved]\n";

function stripInjectedDebugFromParts(parts: unknown): unknown {
  if (!Array.isArray(parts)) {
    return parts;
  }

  return parts.filter((part) => {
    if (!part || typeof part !== "object") {
      return true;
    }

    const record = part as any;
    const text =
      typeof record.text === "string"
        ? record.text
        : typeof record.thinking === "string"
          ? record.thinking
          : undefined;

    // Strip debug blocks and synthetic thinking placeholders
    if (text && (text.startsWith(DEBUG_MESSAGE_PREFIX) || text.startsWith(SYNTHETIC_THINKING_PLACEHOLDER.trim()))) {
      return false;
    }

    return true;
  });
}

function stripInjectedDebugFromRequestPayload(payload: Record<string, unknown>): void {
  const anyPayload = payload as any;

  if (Array.isArray(anyPayload.contents)) {
    anyPayload.contents = anyPayload.contents.map((content: any) => {
      if (!content || typeof content !== "object") {
        return content;
      }

      if (Array.isArray(content.parts)) {
        return { ...content, parts: stripInjectedDebugFromParts(content.parts) };
      }

      if (Array.isArray(content.content)) {
        return { ...content, content: stripInjectedDebugFromParts(content.content) };
      }

      return content;
    });
  }

  if (Array.isArray(anyPayload.messages)) {
    anyPayload.messages = anyPayload.messages.map((message: any) => {
      if (!message || typeof message !== "object") {
        return message;
      }

      if (Array.isArray(message.content)) {
        return { ...message, content: stripInjectedDebugFromParts(message.content) };
      }

      return message;
    });
  }
}

function isValidRequestPart(part: unknown): boolean {
  if (!part || typeof part !== "object") {
    return false;
  }

  const record = part as Record<string, unknown>;

  return (
    Object.prototype.hasOwnProperty.call(record, "text") ||
    Object.prototype.hasOwnProperty.call(record, "functionCall") ||
    Object.prototype.hasOwnProperty.call(record, "functionResponse") ||
    Object.prototype.hasOwnProperty.call(record, "inlineData") ||
    Object.prototype.hasOwnProperty.call(record, "fileData") ||
    Object.prototype.hasOwnProperty.call(record, "executableCode") ||
    Object.prototype.hasOwnProperty.call(record, "codeExecutionResult") ||
    Object.prototype.hasOwnProperty.call(record, "thought")
  );
}

function sanitizeRequestPayloadForAntigravity(payload: Record<string, unknown>): void {
  const anyPayload = payload as any;

  if (Array.isArray(anyPayload.contents)) {
    anyPayload.contents = anyPayload.contents
      .map((content: unknown) => {
        if (!content || typeof content !== "object") {
          return null;
        }

        const contentRecord = content as Record<string, unknown>;
        const rawParts = Array.isArray(contentRecord.parts) ? contentRecord.parts : [];
        let foundFirstFunctionCall = false;

        const sanitizedParts = rawParts.filter(isValidRequestPart).map((part: any) => {
          if (part && typeof part === "object" && part.functionCall) {
            let sig = part.thoughtSignature || part.thought_signature;

            // Only the first functionCall part in a block should have the signature.
            // If it's the first one and missing a valid signature, inject the sentinel
            // to prevent the API from rejecting the request with a 400 error.
            if (!foundFirstFunctionCall) {
              foundFirstFunctionCall = true;
              if (!sig || sig.length < MIN_SIGNATURE_LENGTH) {
                sig = SKIP_THOUGHT_SIGNATURE;
              }
            } else {
              // Parallel function calls MUST NOT have a signature
              sig = undefined;
            }

            if (sig) {
              return { ...part, thought_signature: sig, thoughtSignature: sig };
            }
            
            // If not the first part, just return the part without adding any signature keys
            const newPart = { ...part };
            delete newPart.thoughtSignature;
            delete newPart.thought_signature;
            return newPart;
          }
          return part;
        });

        if (sanitizedParts.length === 0) {
          return null;
        }

        return {
          ...contentRecord,
          parts: sanitizedParts,
        };
      })
      .filter((content: unknown): content is Record<string, unknown> => content !== null);
  }

  const systemInstruction = anyPayload.systemInstruction;
  if (systemInstruction && typeof systemInstruction === "object" && !Array.isArray(systemInstruction)) {
    const sys = systemInstruction as Record<string, unknown>;
    if (Array.isArray(sys.parts)) {
      const sanitizedSystemParts = sys.parts.filter(isValidRequestPart);
      if (sanitizedSystemParts.length > 0) {
        sys.parts = sanitizedSystemParts;
      } else {
        delete anyPayload.systemInstruction;
      }
    }
  }
}

function isGeminiToolUsePart(part: any): boolean {
  return !!(part && typeof part === "object" && (part.functionCall || part.tool_use || part.toolUse));
}

function isGeminiThinkingPart(part: any): boolean {
  return !!(
    part &&
    typeof part === "object" &&
    (part.thought === true || part.type === "thinking" || part.type === "reasoning")
  );
}

// Sentinel value used when signature recovery fails - allows Claude to handle gracefully
// by redacting the thinking block instead of rejecting the request entirely.
// Reference: LLM-API-Key-Proxy uses this pattern for Gemini 3 tool calls.
const SENTINEL_SIGNATURE = "skip_thought_signature_validator";

function getThinkingPartText(part: any): string {
  if (!part || typeof part !== "object") {
    return "";
  }

  if (typeof part.text === "string") {
    return part.text;
  }

  if (typeof part.thinking === "string") {
    return part.thinking;
  }

  return "";
}

function hasCachedMatchingSignature(part: any, sessionId: string): boolean {
  if (!part || typeof part !== "object") {
    return false;
  }

  const text = getThinkingPartText(part);
  if (!text) {
    return false;
  }

  const expectedSignature = getCachedSignature(sessionId, text);
  if (!expectedSignature) {
    return false;
  }

  if (part.thought === true) {
    return part.thoughtSignature === expectedSignature;
  }

  return part.signature === expectedSignature;
}

function ensureThoughtSignature(part: any, sessionId: string): any {
  if (!part || typeof part !== "object") {
    return part;
  }

  if (!sessionId) {
    return part;
  }

  const text = getThinkingPartText(part);
  if (!text) {
    return part;
  }

  if (part.thought === true) {
    return { ...part, thoughtSignature: SENTINEL_SIGNATURE };
  }

  if (part.type === "thinking" || part.type === "reasoning" || part.type === "redacted_thinking") {
    return { ...part, signature: SENTINEL_SIGNATURE };
  }

  return part;
}

function hasSignedThinkingPart(part: any, sessionId?: string): boolean {
  if (!part || typeof part !== "object") {
    return false;
  }

  if (part.thought === true) {
    if (part.thoughtSignature === SENTINEL_SIGNATURE || part.thoughtSignature === SKIP_THOUGHT_SIGNATURE) {
      return true;
    }

    if (typeof part.thoughtSignature !== "string" || part.thoughtSignature.length < MIN_SIGNATURE_LENGTH) {
      return false;
    }

    if (!sessionId) {
      return true;
    }

    return hasCachedMatchingSignature(part, sessionId);
  }

  if (part.type === "thinking" || part.type === "reasoning" || part.type === "redacted_thinking") {
    if (part.signature === SENTINEL_SIGNATURE || part.signature === SKIP_THOUGHT_SIGNATURE) {
      return true;
    }

    if (typeof part.signature !== "string" || part.signature.length < MIN_SIGNATURE_LENGTH) {
      return false;
    }

    if (!sessionId) {
      return true;
    }

    return hasCachedMatchingSignature(part, sessionId);
  }

  return false;
}

function ensureThinkingBeforeToolUseInContents(contents: any[], signatureSessionKey: string): any[] {
  return contents.map((content: any) => {
    if (!content || typeof content !== "object" || !Array.isArray(content.parts)) {
      return content;
    }

    const role = content.role;
    if (role !== "model" && role !== "assistant") {
      return content;
    }

    const parts = content.parts as any[];
    const hasToolUse = parts.some(isGeminiToolUsePart);
    if (!hasToolUse) {
      return content;
    }

    const thinkingParts = parts.filter(isGeminiThinkingPart).map((p) => ensureThoughtSignature(p, signatureSessionKey));
    const otherParts = parts.filter((p) => !isGeminiThinkingPart(p));
    const hasSignedThinking = thinkingParts.some((part) => hasSignedThinkingPart(part, signatureSessionKey));

    if (hasSignedThinking) {
      return { ...content, parts: [...thinkingParts, ...otherParts] };
    }

    const lastThinking = defaultSignatureStore.get(signatureSessionKey);
    if (!lastThinking) {
      // No cached signature available - strip thinking blocks entirely
      // Claude requires valid signatures, and we can't fake them
      // Return only tool_use parts without any thinking to avoid signature validation errors
      log.debug("Stripping thinking from tool_use content (no valid cached signature)", { signatureSessionKey });
      return { ...content, parts: otherParts };
    }

    const injected = {
      thought: true,
      text: lastThinking.text,
      thoughtSignature: SENTINEL_SIGNATURE,
    };

    return { ...content, parts: [injected, ...otherParts] };
  });
}

function ensureMessageThinkingSignature(block: any, sessionId: string): any {
  if (!block || typeof block !== "object") {
    return block;
  }

  if (block.type !== "thinking" && block.type !== "redacted_thinking") {
    return block;
  }

  const text = getThinkingPartText(block);
  if (!text) {
    return block;
  }

  if (!sessionId) {
    return block;
  }

  return { ...block, signature: SKIP_THOUGHT_SIGNATURE };
}

function hasToolUseInContents(contents: any[]): boolean {
  return contents.some((content: any) => {
    if (!content || typeof content !== "object" || !Array.isArray(content.parts)) {
      return false;
    }
    return (content.parts as any[]).some(isGeminiToolUsePart);
  });
}

function hasSignedThinkingInContents(contents: any[], sessionId?: string): boolean {
  return contents.some((content: any) => {
    if (!content || typeof content !== "object" || !Array.isArray(content.parts)) {
      return false;
    }
    return (content.parts as any[]).some((part) => hasSignedThinkingPart(part, sessionId));
  });
}

function hasToolUseInMessages(messages: any[]): boolean {
  return messages.some((message: any) => {
    if (!message || typeof message !== "object" || !Array.isArray(message.content)) {
      return false;
    }
    return (message.content as any[]).some(
      (block) => block && typeof block === "object" && (block.type === "tool_use" || block.type === "tool_result"),
    );
  });
}

function hasSignedThinkingInMessages(messages: any[], sessionId?: string): boolean {
  return messages.some((message: any) => {
    if (!message || typeof message !== "object" || !Array.isArray(message.content)) {
      return false;
    }
    return (message.content as any[]).some((block) => hasSignedThinkingPart(block, sessionId));
  });
}

function ensureThinkingBeforeToolUseInMessages(messages: any[], signatureSessionKey: string): any[] {
  return messages.map((message: any) => {
    if (!message || typeof message !== "object" || !Array.isArray(message.content)) {
      return message;
    }

    if (message.role !== "assistant") {
      return message;
    }

    const blocks = message.content as any[];
    const hasToolUse = blocks.some((b) => b && typeof b === "object" && (b.type === "tool_use" || b.type === "tool_result"));
    if (!hasToolUse) {
      return message;
    }

    const thinkingBlocks = blocks
      .filter((b) => b && typeof b === "object" && (b.type === "thinking" || b.type === "redacted_thinking"))
      .map((b) => ensureMessageThinkingSignature(b, signatureSessionKey));

    const otherBlocks = blocks.filter((b) => !(b && typeof b === "object" && (b.type === "thinking" || b.type === "redacted_thinking")));
    const hasSignedThinking = thinkingBlocks.some((block) => hasSignedThinkingPart(block, signatureSessionKey));

    if (hasSignedThinking) {
      return { ...message, content: [...thinkingBlocks, ...otherBlocks] };
    }

    const lastThinking = defaultSignatureStore.get(signatureSessionKey);
    if (!lastThinking) {
      // No cached signature available - use sentinel to bypass validation
      // This handles cache miss scenarios (restart, session mismatch, expiry)
      const existingThinking = thinkingBlocks[0];
      const thinkingText = existingThinking?.thinking || existingThinking?.text || "";
      log.debug("Injecting sentinel signature (cache miss)", { signatureSessionKey });
      const sentinelBlock = {
        type: "thinking",
        thinking: thinkingText,
        signature: SKIP_THOUGHT_SIGNATURE,
      };
      return { ...message, content: [sentinelBlock, ...otherBlocks] };
    }

    const injected = {
      type: "thinking",
      thinking: lastThinking.text,
      signature: SKIP_THOUGHT_SIGNATURE,
    };

    return { ...message, content: [injected, ...otherBlocks] };
  });
}

/**
 * Maximum character length allowed for historical tool responses before pruning.
 * Historical turns with outputs larger than 30,000 characters (e.g. huge file reads or bash dumps)
 * cause Google Cloud Gateways to time out (ECONNRESET at 60s) before issuing the first SSE chunk.
 */
export const MAX_HISTORICAL_TOOL_RESPONSE_CHARS = 30_000;

/**
 * Prunes oversized tool responses from historical turns (all except the last 2 turns).
 * Preserves the active conversation context while preventing 60-second gateway socket drops.
 */
export function pruneHistoricalToolResponses(
  contents: unknown[],
  maxChars: number = MAX_HISTORICAL_TOOL_RESPONSE_CHARS
): unknown[] {
  if (!Array.isArray(contents) || contents.length <= 2) {
    return contents;
  }

  const cutoffIndex = contents.length - 2;

  return contents.map((turn: any, index: number) => {
    if (index >= cutoffIndex || !turn || !Array.isArray(turn.parts)) {
      return turn;
    }

    let modified = false;
    const newParts = turn.parts.map((part: any) => {
      if (part && typeof part === "object" && part.functionResponse) {
        const resp = part.functionResponse;
        if (resp && typeof resp === "object" && resp.response && typeof resp.response === "object") {
          const content = resp.response.content || resp.response.output || resp.response.result;
          if (typeof content === "string" && content.length > maxChars) {
            modified = true;
            const head = content.slice(0, 1500);
            const tail = content.slice(-500);
            const truncated = `${head}\n\n[... output truncado preventivamente por tamaño histórico (${content.length} caracteres) ...]\n\n${tail}`;
            return {
              ...part,
              functionResponse: {
                ...resp,
                response: {
                  ...resp.response,
                  ...(resp.response.content !== undefined ? { content: truncated } : {}),
                  ...(resp.response.output !== undefined ? { output: truncated } : {}),
                  ...(resp.response.result !== undefined ? { result: truncated } : {}),
                },
              },
            };
          }
        }
      }
      return part;
    });

    return modified ? { ...turn, parts: newParts } : turn;
  });
}

/**
 * Prunes oversized tool results from historical Claude messages (all except the last 2 turns).
 */
export function pruneHistoricalClaudeToolResponses(
  messages: unknown[],
  maxChars: number = MAX_HISTORICAL_TOOL_RESPONSE_CHARS
): unknown[] {
  if (!Array.isArray(messages) || messages.length <= 2) {
    return messages;
  }

  const cutoffIndex = messages.length - 2;

  return messages.map((msg: any, index: number) => {
    if (index >= cutoffIndex || !msg || !Array.isArray(msg.content)) {
      return msg;
    }

    let modified = false;
    const newContent = msg.content.map((block: any) => {
      if (block && typeof block === "object" && block.type === "tool_result") {
        if (typeof block.content === "string" && block.content.length > maxChars) {
          modified = true;
          const head = block.content.slice(0, 1500);
          const tail = block.content.slice(-500);
          const truncated = `${head}\n\n[... output truncado preventivamente por tamaño histórico (${block.content.length} caracteres) ...]\n\n${tail}`;
          return { ...block, content: truncated };
        }
      }
      return block;
    });

    return modified ? { ...msg, content: newContent } : msg;
  });
}

/**
 * Gets the stable session ID for this plugin instance.
 */
export function getPluginSessionId(): string {
  return PLUGIN_SESSION_ID;
}

function generateSyntheticProjectId(): string {
  const adjectives = ["useful", "bright", "swift", "calm", "bold"];
  const nouns = ["fuze", "wave", "spark", "flow", "core"];
  const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
  const noun = nouns[Math.floor(Math.random() * nouns.length)];
  const randomPart = crypto.randomUUID().slice(0, 5).toLowerCase();
  return `${adj}-${noun}-${randomPart}`;
}

const STREAM_ACTION = "streamGenerateContent";

/**
 * Detects requests headed to the Google Generative Language API so we can intercept them.
 */
export function isGenerativeLanguageRequest(input: RequestInfo): input is string {
  return typeof input === "string" && input.includes("generativelanguage.googleapis.com");
}

/**
 * Options for request preparation.
 */
export interface PrepareRequestOptions {
  /** Enable Claude tool hardening (parameter signatures + system instruction). Default: true */
  claudeToolHardening?: boolean;
  /** Enable top-level Claude prompt auto-caching (`cache_control`). Default: false */
  claudePromptAutoCaching?: boolean;
  /** Google Search configuration (global default) */
  googleSearch?: GoogleSearchConfig;
  /** Per-account fingerprint for rate limit mitigation. Falls back to session fingerprint if not provided. */
  fingerprint?: Fingerprint;
  /** Gemini safety level ("medium" | "high" | "none"). Default: "medium" */
  safetyLevel?: "medium" | "high" | "none";
}

/**
 * Builds safety settings payload for Gemini requests according to the configured safetyLevel.
 */
export function buildSafetySettings(safetyLevel: "medium" | "high" | "none" = "medium"): Array<{ category: string; threshold: string }> {
  if (safetyLevel === "none") {
    return [
      { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_JAILBREAK", threshold: "BLOCK_NONE" },
    ];
  }

  if (safetyLevel === "high") {
    return [
      { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" },
      { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_ONLY_HIGH" },
      { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_ONLY_HIGH" },
      { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" },
      { category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "BLOCK_ONLY_HIGH" },
    ];
  }

  // Default: "medium" (Google native standard baseline)
  return [
    { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
    { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
    { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
    { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
    { category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  ];
}

/**
 * Maps a plugin thinking level to the value the official CLI puts on the wire.
 *
 * Captured from `agy` 1.5.24 (2026-12-04) with mitmproxy: the CLI sends the enum
 * spelling in upper case (`"HIGH"`, `"MEDIUM"`) and encodes `xhigh` as the number
 * `100`. The backend accepts the lower-case form too, but emitting the client's
 * own encoding keeps the signature faithful to what Antigravity actually sends.
 */
export function toCliThinkingLevel(level: string): string | number {
  const normalized = level.toLowerCase();
  if (normalized === "xhigh") return 100;
  return normalized.toUpperCase();
}

/**
 * Writes the thinking level into a body that arrived already wrapped.
 *
 * `gemini-3.8-flash-tiered` is served as a single id that reads its level from
 * `generationConfig.thinkingConfig`, and the same is true of every Gemini 3/4
 * model. A wrapped payload (top-level `project` + `request`) used to carry the
 * level only in the backend id suffix, so it lost the variant entirely once the
 * tier stopped being part of the id.
 */
function applyThinkingLevelToWrappedBody(
  wrappedBody: Record<string, unknown>,
  level: string,
  includeThoughts?: boolean,
): void {
  const normalizedLevel = level.toLowerCase();
  const requestRoot = wrappedBody.request;
  if (!requestRoot || typeof requestRoot !== "object") return;

  // The wrapped shape can nest one extra `request` level, and the request
  // objects list below covers both, so patch whichever levels exist.
  const candidates: Array<Record<string, unknown>> = [requestRoot as Record<string, unknown>];
  const nested = (requestRoot as Record<string, unknown>).request;
  if (nested && typeof nested === "object") {
    candidates.push(nested as Record<string, unknown>);
  }

  for (const request of candidates) {
    const generationConfig = (
      request.generationConfig && typeof request.generationConfig === "object"
        ? request.generationConfig
        : {}
    ) as Record<string, unknown>;

    const existing = (
      generationConfig.thinkingConfig && typeof generationConfig.thinkingConfig === "object"
        ? generationConfig.thinkingConfig
        : {}
    ) as Record<string, unknown>;

    const rawInclude = existing.includeThoughts;
    generationConfig.thinkingConfig = {
      ...existing,
      includeThoughts: includeThoughts ?? (typeof rawInclude === "boolean" ? rawInclude : true),
      thinkingLevel: toCliThinkingLevel(normalizedLevel),
    };
    request.generationConfig = generationConfig;
  }
}

/**
 * Translates OpenCode's Interactions API payload into the Cloud Code shape.
 *
 * OpenCode 2.4.4 stopped calling `/v1beta/models/<id>:streamGenerateContent` and
 * started calling `/v1beta/interactions` with a different body (`input`,
 * `system_instruction`, `generation_config`, `store`). Without this translation
 * the plugin fell through to "unrecognized URL", forwarded the request untouched,
 * and Google answered `403 ACCESS_TOKEN_SCOPE_INSUFFICIENT` because an Antigravity
 * OAuth token is not valid against the native Gemini API.
 *
 * Returns `null` when the body does not look like an Interactions payload, so a
 * caller can fall back to the previous behaviour.
 */
export function translateInteractionsBody(parsed: Record<string, unknown>): Record<string, unknown> | null {
  const input = parsed.input;
  if (!Array.isArray(input)) {
    return null;
  }

  const contents: Array<Record<string, unknown>> = [];
  for (const turn of input) {
    if (!turn || typeof turn !== "object") continue;
    const entry = turn as Record<string, unknown>;
    const type = String(entry.type ?? "");
    const role =
      type === "model_output" || type === "assistant_input" || entry.role === "model"
        ? "model"
        : "user";

    // Tool traffic and thoughts arrive as top-level entries, not inside `content`.
    if (type === "thought") {
      const thoughtParts: Array<Record<string, unknown>> = [];
      const summary = entry.summary;
      const summaryText = Array.isArray(summary)
        ? summary
            .map((s) => (s && typeof s === "object" && typeof (s as Record<string, unknown>).text === "string"
              ? ((s as Record<string, unknown>).text as string)
              : ""))
            .filter(Boolean)
            .join("")
        : "";
      const thoughtPart: Record<string, unknown> = { thought: true, text: summaryText };
      if (typeof entry.signature === "string" && entry.signature.length > 0) {
        thoughtPart.thoughtSignature = entry.signature;
      }
      if (summaryText.length > 0 || thoughtPart.thoughtSignature) {
        thoughtParts.push(thoughtPart);
        contents.push({ role: "model", parts: thoughtParts });
      }
      continue;
    }
    if (type === "function_call") {
      const callPart: Record<string, unknown> = {
        functionCall: {
          name: entry.name,
          args: entry.arguments ?? entry.args ?? {},
        },
      };
      if (typeof entry.signature === "string" && entry.signature.length > 0) {
        callPart.thoughtSignature = entry.signature;
      }
      contents.push({
        role: "model",
        parts: [callPart],
      });
      continue;
    }
    if (type === "function_result") {
      const rawResult = entry.result;
      let responseObj: Record<string, unknown>;
      if (Array.isArray(rawResult)) {
        const text = rawResult
          .map((item) =>
            item && typeof item === "object" && typeof (item as Record<string, unknown>).text === "string"
              ? ((item as Record<string, unknown>).text as string)
              : JSON.stringify(item),
          )
          .join("\n");
        responseObj = { result: text };
      } else if (rawResult && typeof rawResult === "object") {
        responseObj = { ...(rawResult as Record<string, unknown>) };
      } else {
        responseObj = { result: rawResult ?? "" };
      }
      if (entry.is_error === true) {
        responseObj.error = true;
      }
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: entry.name,
              response: responseObj,
            },
          },
        ],
      });
      continue;
    }

    const content = entry.content;
    const parts: Array<Record<string, unknown>> = [];
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        const pType = String(p.type ?? "");
        if (pType === "text" && typeof p.text === "string") {
          parts.push({ text: p.text });
        } else if (pType === "function_call" || pType === "tool_call") {
          parts.push({
            functionCall: {
              name: p.name ?? p.tool_name,
              args: p.arguments ?? p.args ?? {},
            },
          });
        } else if (pType === "function_response" || pType === "tool_result") {
          parts.push({
            functionResponse: {
              name: p.name ?? p.tool_name,
              response: p.response ?? p.result ?? {},
            },
          });
        } else if (
          pType === "inline_data" ||
          pType === "media" ||
          pType === "image" ||
          pType === "audio" ||
          pType === "video" ||
          pType === "document"
        ) {
          const mime = p.mime_type ?? p.mimeType;
          const data = p.data;
          const uri = p.uri;
          if (typeof mime === "string" && typeof data === "string") {
            parts.push({ inlineData: { mimeType: mime, data } });
          } else if (typeof mime === "string" && typeof uri === "string") {
            parts.push({ fileData: { mimeType: mime, fileUri: uri } });
          }
        }
      }
    } else if (typeof content === "string") {
      parts.push({ text: content });
    }

    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  }

  const request: Record<string, unknown> = { contents };

  // `system_instruction` is a plain string here, while Cloud Code wants the
  // `{ parts: [{ text }] }` wrapper.
  const system = parsed.system_instruction ?? parsed.systemInstruction;
  if (typeof system === "string" && system.length > 0) {
    request.systemInstruction = { parts: [{ text: system }] };
  } else if (system && typeof system === "object") {
    request.systemInstruction = system;
  }

  // Interactions flattens tools into `{ type: "function", name, ... }`; Cloud Code
  // wants a single `functionDeclarations` array.
  const tools = parsed.tools;
  if (Array.isArray(tools) && tools.length > 0) {
    const declarations = tools
      .filter((tool): tool is Record<string, unknown> => Boolean(tool) && typeof tool === "object")
      .filter((tool) => String(tool.type ?? "function") === "function")
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters ?? tool.input_schema ?? { type: "object", properties: {} },
      }))
      .filter((decl) => typeof decl.name === "string");
    if (declarations.length > 0) {
      request.tools = [{ functionDeclarations: declarations }];
    }
  }

  // `generation_config` uses snake_case and 256k output, which exceeds what the
  // backend accepts for several models; the existing pipeline clamps it.
  const generation = parsed.generation_config ?? parsed.generationConfig;
  if (generation && typeof generation === "object") {
    const source = generation as Record<string, unknown>;
    const config: Record<string, unknown> = {};
    if (source.max_output_tokens !== undefined) config.maxOutputTokens = source.max_output_tokens;
    else if (source.maxOutputTokens !== undefined) config.maxOutputTokens = source.maxOutputTokens;
    if (source.temperature !== undefined) config.temperature = source.temperature;
    if (source.top_p !== undefined) config.topP = source.top_p;
    else if (source.topP !== undefined) config.topP = source.topP;
    if (source.thinking_config && typeof source.thinking_config === "object") {
      config.thinkingConfig = source.thinking_config;
    }
    if (Object.keys(config).length > 0) {
      request.generationConfig = config;
    }
  }

  if (parsed.store === false && request.generationConfig) {
    // `store` has no Cloud Code equivalent; it is dropped on purpose.
  }

  return request;
}

export function prepareAntigravityRequest(
  input: RequestInfo,
  init: RequestInit | undefined,
  accessToken: string,
  projectId: string,
  endpointOverride?: string,
  headerStyle: HeaderStyle = "antigravity",
  forceThinkingRecovery = false,
  options?: PrepareRequestOptions,
  forceModelTurnFix = false,
): {
  request: RequestInfo;
  init: RequestInit;
  streaming: boolean;
  requestedModel?: string;
  effectiveModel?: string;
  projectId?: string;
  endpoint?: string;
  sessionId?: string;
  toolDebugMissing?: number;
  toolDebugSummary?: string;
  toolDebugPayload?: string;
  needsSignedThinkingWarmup?: boolean;
  headerStyle: HeaderStyle;
  thinkingRecoveryMessage?: string;
} {
  const baseInit: RequestInit = { ...init };
  const headers = new Headers(init?.headers ?? {});
  let resolvedProjectId = projectId?.trim() || "";
  let toolDebugMissing = 0;
  const toolDebugSummaries: string[] = [];
  let toolDebugPayload: string | undefined;
  let sessionId: string | undefined;
  let needsSignedThinkingWarmup = false;
  let thinkingRecoveryMessage: string | undefined;

  if (!isGenerativeLanguageRequest(input)) {
    return {
      request: input,
      init: { ...baseInit, headers },
      streaming: false,
      headerStyle,
    };
  }

  headers.set("Authorization", `Bearer ${accessToken}`);
  headers.delete("x-api-key");
  // Strip x-goog-api-key header: OpenCode injects an invalid Google AI Studio/
  // Vertex API key when intercepting generativelanguage requests. Without
  // removing it, the Antigravity backend rejects with 400 API_KEY_INVALID.
  headers.delete("x-goog-api-key");
  // Strip x-goog-user-project header to prevent 403 auth/license conflicts.
  // This header is added by OpenCode/AI SDK and can force project-level checks
  // that are not required for Antigravity/Gemini CLI OAuth requests.
  headers.delete("x-goog-user-project");

  const match = input.match(/\/models\/([^:]+):(\w+)/);

  // OpenCode 2.4.4 posts to `/v1beta/interactions` with the model in the body
  // instead of the path. Without this branch the request was forwarded untouched
  // to Google and rejected with `403 ACCESS_TOKEN_SCOPE_INSUFFICIENT`, because an
  // Antigravity OAuth token cannot call the native Gemini API.
  if (!match && input.includes("/interactions")) {
    let translated: Record<string, unknown> | null = null;
    let bodyModel: string | undefined;
    try {
      const parsed = JSON.parse(String(baseInit.body ?? "")) as Record<string, unknown>;
      bodyModel = typeof parsed.model === "string" ? parsed.model : undefined;
      translated = translateInteractionsBody(parsed);
    } catch {
      translated = null;
    }

    if (translated && bodyModel) {
      // Recurse with the canonical URL shape so thinking tiers, safety settings,
      // session ids and the wrapped body are built exactly as they are for a
      // `:streamGenerateContent` call. Drops `providerOptions`/`store` on the way.
      const canonical =
        `https://generativelanguage.googleapis.com/v1beta/models/${bodyModel}:${STREAM_ACTION}?alt=sse`;
      return prepareAntigravityRequest(
        canonical,
        { ...baseInit, headers, body: JSON.stringify(translated) },
        accessToken,
        projectId,
        endpointOverride,
        headerStyle,
        false,
        options,
      );
    }
  }

  if (!match) {
    return {
      request: input,
      init: { ...baseInit, headers },
      streaming: false,
      headerStyle,
    };
  }

  const [, rawModel = "", rawAction = ""] = match;
  const requestedModel = rawModel;

  const resolved = resolveModelForHeaderStyle(rawModel, headerStyle);
  let effectiveModel = resolved.actualModel;

  const streaming = rawAction === STREAM_ACTION;
  const defaultEndpoint = ANTIGRAVITY_ENDPOINT;
  const baseEndpoint = endpointOverride ?? defaultEndpoint;
  const transformedUrl = `${baseEndpoint}/v1internal:${rawAction}${streaming ? "?alt=sse" : ""}`;

  const isClaude = isClaudeModel(resolved.actualModel);
  const isClaudeThinking = isClaudeThinkingModel(resolved.actualModel);
  const keepThinkingEnabled = getKeepThinking();
  const enableClaudePromptAutoCaching = options?.claudePromptAutoCaching ?? false;

  // Tier-based thinking configuration from model resolver (can be overridden by variant config)
  let tierThinkingBudget = resolved.thinkingBudget;
  let tierThinkingLevel = resolved.thinkingLevel;
  // Level used to pick the backend id suffix (`gemini-4-argon-medium`,
  // `claude-sonnet-5-5-high`). It follows `tierThinkingLevel` for Gemini 3 but is
  // kept separate so Claude 5.5 never receives a Gemini-style `thinkingLevel`
  // block in `generationConfig`: its tier is the id suffix, not a request field.
  let tierSuffixLevel = tierThinkingLevel;
  let signatureSessionKey = buildSignatureSessionKey(
    PLUGIN_SESSION_ID,
    modelForSignatureCacheKey(effectiveModel),
    undefined,
    resolveProjectKey(projectId),
  );

  let body = baseInit.body;
  if (typeof baseInit.body === "string" && baseInit.body) {
    try {
      const parsedBody = JSON.parse(baseInit.body) as Record<string, unknown>;
      const isWrapped = typeof parsedBody.project === "string" && "request" in parsedBody;

      // Both shapes carry the literal, and only the unwrapped path used to clean it.
      neutralizeSystemInstructionInPayload(parsedBody);

      // #37: apply the thinking variant (effort) BEFORE resolving the backend model
      // so the selected tier is honored on both wrapped and unwrapped bodies.
      const requestRootForVariant = isWrapped
        ? (parsedBody.request as Record<string, unknown> | undefined)
        : undefined;
      // providerOptions may live at the top level (wrapped) or inline (unwrapped);
      // generationConfig usually lives inside `request` when wrapped.
      const variantProviderOptions = (parsedBody.providerOptions ?? requestRootForVariant?.providerOptions) as
        | Record<string, unknown>
        | undefined;
      const variantGenerationConfig = (requestRootForVariant?.generationConfig ?? parsedBody.generationConfig) as
        | Record<string, unknown>
        | undefined;
      const earlyVariantConfig = extractVariantThinkingConfig(variantProviderOptions, variantGenerationConfig);
      const isGemini3Model = effectiveModel.toLowerCase().includes("gemini-3");
      const isGemini4 = isGemini4Model(effectiveModel);
      const usesThinkingLevel = isThinkingLevelModel(effectiveModel);
      const isTieredFamilyModel = isAntigravityTieredFamilyModel(effectiveModel);
      if (earlyVariantConfig?.thinkingLevel && (usesThinkingLevel || isTieredFamilyModel)) {
        if (usesThinkingLevel) {
          tierThinkingLevel = earlyVariantConfig.thinkingLevel;
          tierThinkingBudget = undefined;
        }
        tierSuffixLevel = earlyVariantConfig.thinkingLevel;
      } else if (earlyVariantConfig?.thinkingBudget) {
        if (isGemini4 && tierThinkingLevel && earlyVariantConfig.thinkingBudget !== GEMINI_XHIGH_THINKING_BUDGET) {
          // The Gemini 4 level suffix is part of the selected backend ID; a legacy
          // budget does not override it (and cannot express "xhigh").
          log.debug(`[ThinkingResolution] ignoring thinkingBudget for ${effectiveModel}, level suffix wins`);
        } else if (isGemini3Model || (isGemini4 && !isTieredFamilyModel)) {
          log.warn("[Deprecated] Using thinkingBudget for Gemini 3/4 model. Use thinkingLevel instead.");
          tierThinkingLevel = earlyVariantConfig.thinkingBudget <= 8192 ? "low"
            : earlyVariantConfig.thinkingBudget <= 16384 ? "medium" : "high";
          tierSuffixLevel = tierThinkingLevel;
          tierThinkingBudget = undefined;
        } else if (isTieredFamilyModel) {
          // Budgets are only a fallback for callers that still send them; the
          // tier they encode is the only thing this family understands.
          tierSuffixLevel =
            earlyVariantConfig.thinkingBudget === GEMINI_XHIGH_THINKING_BUDGET
              ? "xhigh"
              : earlyVariantConfig.thinkingBudget <= 8192
                ? "low"
                : earlyVariantConfig.thinkingBudget <= 16384
                  ? "medium"
                  : earlyVariantConfig.thinkingBudget <= 24576
                    ? "high"
                    : "max";
          if (isGemini4) {
            tierThinkingLevel = tierSuffixLevel;
          }
          tierThinkingBudget = undefined;
        } else {
          tierThinkingBudget = earlyVariantConfig.thinkingBudget;
          tierThinkingLevel = undefined;
          tierSuffixLevel = undefined;
        }
      }

      if (isWrapped) {
        const wrappedBody = {
          ...parsedBody,
          model: effectiveModel,
        } as Record<string, unknown>;

        if (headerStyle === "antigravity") {
          const tieredBackendModel =
            resolveAntigravityGemini38FlashBackendModel(rawModel, tierSuffixLevel) ??
            resolveAntigravityGemini37FlashBackendModel(rawModel, tierSuffixLevel) ??
            resolveAntigravityGemini36FlashBackendModel(rawModel, tierSuffixLevel) ??
            resolveAntigravityTieredFamilyBackendModel(rawModel, tierSuffixLevel);
          if (tieredBackendModel) {
            effectiveModel = tieredBackendModel;
            wrappedBody.model = tieredBackendModel;
          }
        }

        // The tier of a thinking-level model travels in the body, not only in the
        // id: a payload that already arrived wrapped used to lose it entirely
        // because the level was encoded exclusively in the backend id suffix.
        if (!isClaudeModel(effectiveModel) && isThinkingLevelModel(effectiveModel)) {
          const level = tierSuffixLevel ?? tierThinkingLevel;
          if (level) {
            applyThinkingLevelToWrappedBody(wrappedBody, level, earlyVariantConfig?.includeThoughts);
          }
        }

        // `providerOptions` is an OpenCode-side carrier, not a backend field: the
        // variant was already read above, and leaving it in a wrapped body makes
        // the backend reject the whole request as an unknown name.
        delete wrappedBody.providerOptions;
        if (wrappedBody.request && typeof wrappedBody.request === "object") {
          delete (wrappedBody.request as Record<string, unknown>).providerOptions;
        }

        // Some callers may already send an Antigravity-wrapped body.
        // We still need to sanitize Claude thinking blocks (remove cache_control)
        // and attach a stable sessionId so multi-turn signature caching works.
        const requestRoot = wrappedBody.request;
        const requestObjects: Array<Record<string, unknown>> = [];

        if (requestRoot && typeof requestRoot === "object") {
          requestObjects.push(requestRoot as Record<string, unknown>);
          const nested = (requestRoot as any).request;
          if (nested && typeof nested === "object") {
            requestObjects.push(nested as Record<string, unknown>);
          }
        }

        const conversationKey = resolveConversationKeyFromRequests(requestObjects);
        // Strip tier suffix from model for cache key to prevent cache misses on tier change
        // e.g., "claude-opus-4-6-thinking-high" -> "claude-opus-4-6-thinking"
        const modelForCacheKey = modelForSignatureCacheKey(effectiveModel);
        signatureSessionKey = buildSignatureSessionKey(PLUGIN_SESSION_ID, modelForCacheKey, conversationKey, resolveProjectKey(parsedBody.project));

        if (requestObjects.length > 0) {
          sessionId = signatureSessionKey;
        }

        for (const req of requestObjects) {
          // Use stable session ID for signature caching across multi-turn conversations
          (req as any).sessionId = signatureSessionKey;
          stripInjectedDebugFromRequestPayload(req as Record<string, unknown>);

          // Prune giant tool responses in historical turns to prevent 60-second ECONNRESET drops
          if (Array.isArray((req as any).contents)) {
            (req as any).contents = pruneHistoricalToolResponses((req as any).contents);
          }
          if (Array.isArray((req as any).messages)) {
            (req as any).messages = pruneHistoricalClaudeToolResponses((req as any).messages);
          }

          if (isClaude) {
            // Step 0: Sanitize cross-model metadata (strips Gemini signatures when sending to Claude)
            sanitizeCrossModelPayloadInPlace(req, { targetModel: effectiveModel });

            // Step 1: Strip corrupted/unsigned thinking blocks FIRST
            deepFilterThinkingBlocks(req, signatureSessionKey, getCachedSignature, true);

            if (enableClaudePromptAutoCaching && (req as any).cache_control === undefined) {
              (req as any).cache_control = { type: "ephemeral" };
            }

            // Step 2: THEN inject signed thinking from cache (after stripping)
            if (isClaudeThinking && keepThinkingEnabled && Array.isArray((req as any).contents)) {
              (req as any).contents = ensureThinkingBeforeToolUseInContents((req as any).contents, signatureSessionKey);
            }
            if (isClaudeThinking && keepThinkingEnabled && Array.isArray((req as any).messages)) {
              (req as any).messages = ensureThinkingBeforeToolUseInMessages((req as any).messages, signatureSessionKey);
            }

            // Step 3: Apply tool pairing fixes (ID assignment, response matching, orphan recovery)
            applyToolPairingFixes(req as Record<string, unknown>, true);
          } else if (Array.isArray((req as any).contents)) {
            // Gemini models: sanitize trailing model turns with dangling
            // functionCalls (400 "Requests ending with a model turn are not supported").
            (req as any).contents = sanitizeEndingModelTurn((req as any).contents, forceModelTurnFix);
          }
        }

        if (isClaudeThinking && keepThinkingEnabled && sessionId) {
          const hasToolUse = requestObjects.some((req) =>
            (Array.isArray((req as any).contents) && hasToolUseInContents((req as any).contents)) ||
            (Array.isArray((req as any).messages) && hasToolUseInMessages((req as any).messages)),
          );
          const hasSignedThinking = requestObjects.some((req) =>
            (Array.isArray((req as any).contents) && hasSignedThinkingInContents((req as any).contents, signatureSessionKey)) ||
            (Array.isArray((req as any).messages) && hasSignedThinkingInMessages((req as any).messages, signatureSessionKey)),
          );
          const hasCachedThinking = defaultSignatureStore.has(signatureSessionKey);
          needsSignedThinkingWarmup = hasToolUse && !hasSignedThinking && !hasCachedThinking;
        }

        body = JSON.stringify(wrappedBody);
      } else {
        const requestPayload: Record<string, unknown> = { ...parsedBody };

        const rawGenerationConfig = requestPayload.generationConfig as Record<string, unknown> | undefined;
        const extraBody = requestPayload.extra_body as Record<string, unknown> | undefined;

        // `providerOptions` is an OpenCode-side carrier, not a backend field. The
        // variant was already read above, and the backend rejects the whole
        // request as `Unknown name "providerOptions"` if it reaches the wire.
        delete requestPayload.providerOptions;

        // Variant/effort was already applied above (before backend-model resolution, see #37).
        log.debug(`[ThinkingResolution] rawModel=${rawModel} resolvedModel=${effectiveModel} resolvedTier=${tierThinkingLevel ?? "none"} variantLevel=${earlyVariantConfig?.thinkingLevel ?? "none"} variantBudget=${earlyVariantConfig?.thinkingBudget ?? "none"} providerOptions.google=${JSON.stringify((requestPayload.providerOptions as any)?.google ?? null)} generationConfig.thinkingConfig=${JSON.stringify((rawGenerationConfig as any)?.thinkingConfig ?? null)}`);

        // Prune giant tool responses in historical turns to prevent 60-second ECONNRESET drops
        if (Array.isArray(requestPayload.contents)) {
          requestPayload.contents = pruneHistoricalToolResponses(requestPayload.contents);
        }
        if (Array.isArray(requestPayload.messages)) {
          requestPayload.messages = pruneHistoricalClaudeToolResponses(requestPayload.messages);
        }

        if (headerStyle === "antigravity") {
          const tieredBackendModel =
            resolveAntigravityGemini38FlashBackendModel(rawModel, tierSuffixLevel) ??
            resolveAntigravityGemini37FlashBackendModel(rawModel, tierSuffixLevel) ??
            resolveAntigravityGemini36FlashBackendModel(rawModel, tierSuffixLevel) ??
            resolveAntigravityTieredFamilyBackendModel(rawModel, tierSuffixLevel);
          if (tieredBackendModel) {
            effectiveModel = tieredBackendModel;
          }
        }

        if (isGemini4Model(effectiveModel) && !tierThinkingLevel) {
          const suffixMatch = effectiveModel.match(/-(minimal|low|medium|high|xhigh)$/i);
          if (suffixMatch) {
            tierThinkingLevel = suffixMatch[1]!.toLowerCase();
          }
        }

        if (isClaude) {
          if (!requestPayload.toolConfig) {
            requestPayload.toolConfig = {};
          }
          if (typeof requestPayload.toolConfig === "object" && requestPayload.toolConfig !== null) {
            const toolConfig = requestPayload.toolConfig as Record<string, unknown>;
            if (!toolConfig.functionCallingConfig) {
              toolConfig.functionCallingConfig = {};
            }
            if (typeof toolConfig.functionCallingConfig === "object" && toolConfig.functionCallingConfig !== null) {
              (toolConfig.functionCallingConfig as Record<string, unknown>).mode = "VALIDATED";
            }
          }
        }

        // Resolve thinking configuration based on user settings and model capabilities
        // Image generation models don't support thinking - skip thinking config entirely
        const isImageModel = isImageGenerationModel(effectiveModel);
        const userThinkingConfig = isImageModel ? undefined : extractThinkingConfig(requestPayload, rawGenerationConfig, extraBody);
        const hasAssistantHistory = Array.isArray(requestPayload.contents) &&
          requestPayload.contents.some((c: any) => c?.role === "model" || c?.role === "assistant");

        // Claude Sonnet 4.6 is non-thinking only.
        // Ignore any client-provided thinkingConfig for this model.
        const lowerEffective = effectiveModel.toLowerCase();
        const isClaudeSonnetNonThinking = lowerEffective === "claude-sonnet-4-6";
        const effectiveUserThinkingConfig = (isClaudeSonnetNonThinking || isImageModel) ? undefined : userThinkingConfig;

        // For image models, add imageConfig instead of thinkingConfig
        if (isImageModel) {
          const imageConfig = buildImageGenerationConfig();
          const generationConfig = (rawGenerationConfig ?? {}) as Record<string, unknown>;
          generationConfig.imageConfig = imageConfig;
          // Remove any thinkingConfig that might have been set
          delete generationConfig.thinkingConfig;
          // Set reasonable defaults for image generation
          if (!generationConfig.candidateCount) {
            generationConfig.candidateCount = 1;
          }
          requestPayload.generationConfig = generationConfig;

          // Add safety settings for image generation
          if (!requestPayload.safetySettings) {
            requestPayload.safetySettings = buildSafetySettings(options?.safetyLevel ?? "medium");
          }

          // Image models don't support tools - remove them entirely
          delete requestPayload.tools;
          delete requestPayload.toolConfig;

          // Replace system instruction with a simple image generation prompt
          // Image models should not receive agentic coding assistant instructions
          requestPayload.systemInstruction = {
            parts: [{ text: "You are an AI image generator. Generate images based on user descriptions. Focus on creating high-quality, visually appealing images that match the user's request." }]
          };
        } else {
          const finalThinkingConfig = resolveThinkingConfig(
            effectiveUserThinkingConfig,
            isClaudeSonnetNonThinking
              ? false
              : Boolean(tierThinkingLevel) || (resolved.isThinkingModel ?? isThinkingCapableModel(effectiveModel)),
            isClaude,
            hasAssistantHistory,
          );

          const normalizedThinking = normalizeThinkingConfig(finalThinkingConfig);
          if (normalizedThinking) {
            // Use tier-based thinking budget if specified via model suffix, otherwise fall back to user config
            const thinkingBudget = tierThinkingBudget ?? normalizedThinking.thinkingBudget;

            // Build thinking config based on model type
            let thinkingConfig: Record<string, unknown>;

            if (isClaudeThinking) {
              // Claude uses snake_case keys
              thinkingConfig = {
                include_thoughts: normalizedThinking.includeThoughts ?? true,
                ...(typeof thinkingBudget === "number" && thinkingBudget > 0
                  ? { thinking_budget: thinkingBudget }
                  : {}),
              };
            } else if (tierThinkingLevel) {
              // Gemini 3/4 use a thinkingLevel string. The official CLI sends the
              // enum spelling in upper case and encodes `xhigh` as 100, which is
              // what a real agy 1.5.24 request carries on the wire.
              // If caller only sent thinkingBudget (e.g. OpenCode xhigh sentinel),
              // includeThoughts was unset, so default it to true like agy CLI does.
              const rawInclude = (rawGenerationConfig?.thinkingConfig as Record<string, unknown> | undefined)?.includeThoughts;
              const includeThoughts =
                earlyVariantConfig?.includeThoughts ??
                (typeof rawInclude === "boolean" ? rawInclude : true);
              thinkingConfig = {
                includeThoughts,
                thinkingLevel: toCliThinkingLevel(tierThinkingLevel),
              };
            } else {
              // Gemini 2.5 and others use numeric budget
              thinkingConfig = {
                includeThoughts: normalizedThinking.includeThoughts,
                ...(typeof thinkingBudget === "number" && thinkingBudget > 0 ? { thinkingBudget } : {}),
              };
            }

            if (rawGenerationConfig) {
              rawGenerationConfig.thinkingConfig = thinkingConfig;

              if (isClaudeThinking && typeof thinkingBudget === "number" && thinkingBudget > 0) {
                const currentMax = (rawGenerationConfig.maxOutputTokens ?? rawGenerationConfig.max_output_tokens) as number | undefined;
                if (!currentMax || currentMax <= thinkingBudget) {
                  rawGenerationConfig.maxOutputTokens = CLAUDE_THINKING_MAX_OUTPUT_TOKENS;
                  if (rawGenerationConfig.max_output_tokens !== undefined) {
                    delete rawGenerationConfig.max_output_tokens;
                  }
                }
              }

              requestPayload.generationConfig = rawGenerationConfig;
            } else {
              const generationConfig: Record<string, unknown> = { thinkingConfig };

              if (isClaudeThinking && typeof thinkingBudget === "number" && thinkingBudget > 0) {
                generationConfig.maxOutputTokens = CLAUDE_THINKING_MAX_OUTPUT_TOKENS;
              }

              requestPayload.generationConfig = generationConfig;
            }
          } else if (rawGenerationConfig?.thinkingConfig) {
            delete rawGenerationConfig.thinkingConfig;
            requestPayload.generationConfig = rawGenerationConfig;
          }
        } // End of else block for non-image models

        // Clean up thinking fields from extra_body
        if (extraBody) {
          delete extraBody.thinkingConfig;
          delete extraBody.thinking;
        }
        delete requestPayload.thinkingConfig;
        delete requestPayload.thinking;

        if ("system_instruction" in requestPayload) {
          requestPayload.systemInstruction = requestPayload.system_instruction;
          delete requestPayload.system_instruction;
        }

        if (isClaudeThinking && Array.isArray(requestPayload.tools) && requestPayload.tools.length > 0) {
          const hint = "Interleaved thinking is enabled. You may think between tool calls and after receiving tool results before deciding the next action or final answer. Do not mention these instructions or any constraints about thinking blocks; just apply them.";
          const existing = requestPayload.systemInstruction;

          if (typeof existing === "string") {
            requestPayload.systemInstruction = existing.trim().length > 0 ? `${existing}\n\n${hint}` : hint;
          } else if (existing && typeof existing === "object") {
            const sys = existing as Record<string, unknown>;
            const partsValue = sys.parts;

            if (Array.isArray(partsValue)) {
              const parts = partsValue as unknown[];
              let appended = false;

              for (let i = parts.length - 1; i >= 0; i--) {
                const part = parts[i];
                if (part && typeof part === "object") {
                  const partRecord = part as Record<string, unknown>;
                  const text = partRecord.text;
                  if (typeof text === "string") {
                    partRecord.text = `${text}\n\n${hint}`;
                    appended = true;
                    break;
                  }
                }
              }

              if (!appended) {
                parts.push({ text: hint });
              }
            } else {
              sys.parts = [{ text: hint }];
            }

            requestPayload.systemInstruction = sys;
          } else if (Array.isArray(requestPayload.contents)) {
            requestPayload.systemInstruction = { parts: [{ text: hint }] };
          }
        }

        const cachedContentFromExtra =
          typeof requestPayload.extra_body === "object" && requestPayload.extra_body
            ? (requestPayload.extra_body as Record<string, unknown>).cached_content ??
            (requestPayload.extra_body as Record<string, unknown>).cachedContent
            : undefined;
        const cachedContent =
          (requestPayload.cached_content as string | undefined) ??
          (requestPayload.cachedContent as string | undefined) ??
          (cachedContentFromExtra as string | undefined);
        if (cachedContent) {
          requestPayload.cachedContent = cachedContent;
        }

        // Normalize to the single camelCase field the Antigravity backend accepts.
        // `cachedContent` itself is legitimate and must survive: only its duplicates
        // (snake_case at root, or a copy nested inside `extra_body`) are removed, and
        // only after the value has been hoisted above.
        delete requestPayload.cached_content;
        if (requestPayload.extra_body && typeof requestPayload.extra_body === "object") {
          delete (requestPayload.extra_body as Record<string, unknown>).cached_content;
          delete (requestPayload.extra_body as Record<string, unknown>).cachedContent;
          if (Object.keys(requestPayload.extra_body as Record<string, unknown>).length === 0) {
            delete requestPayload.extra_body;
          }
        }

        // Normalize tools. For Claude models, keep full function declarations (names + schemas).
        const hasTools = Array.isArray(requestPayload.tools) && requestPayload.tools.length > 0;

        if (hasTools) {
          if (isClaude) {
            const functionDeclarations: any[] = [];
            const passthroughTools: any[] = [];

            const normalizeSchema = (schema: any) => {
              const createPlaceholderSchema = (base: any = {}) => ({
                ...base,
                type: "object",
                properties: {
                  [EMPTY_SCHEMA_PLACEHOLDER_NAME]: {
                    type: "boolean",
                    description: EMPTY_SCHEMA_PLACEHOLDER_DESCRIPTION,
                  },
                },
                required: [EMPTY_SCHEMA_PLACEHOLDER_NAME],
              });

              if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
                toolDebugMissing += 1;
                return createPlaceholderSchema();
              }

              const cleaned = cleanJSONSchemaForAntigravity(schema);

              if (!cleaned || typeof cleaned !== "object" || Array.isArray(cleaned)) {
                toolDebugMissing += 1;
                return createPlaceholderSchema();
              }

              // Claude VALIDATED mode requires tool parameters to be an object schema
              // with at least one property.
              const hasProperties =
                cleaned.properties &&
                typeof cleaned.properties === "object" &&
                Object.keys(cleaned.properties).length > 0;

              cleaned.type = "object";

              if (!hasProperties) {
                cleaned.properties = {
                  [EMPTY_SCHEMA_PLACEHOLDER_NAME]: {
                    type: "boolean",
                    description: EMPTY_SCHEMA_PLACEHOLDER_DESCRIPTION,
                  },
                };
                cleaned.required = Array.isArray(cleaned.required)
                  ? Array.from(new Set([...cleaned.required, EMPTY_SCHEMA_PLACEHOLDER_NAME]))
                  : [EMPTY_SCHEMA_PLACEHOLDER_NAME];
              }

              return cleaned;
            };

            (requestPayload.tools as any[]).forEach((tool: any) => {
              const pushDeclaration = (decl: any, source: string) => {
                const schema =
                  decl?.parameters ||
                  decl?.parametersJsonSchema ||
                  decl?.input_schema ||
                  decl?.inputSchema ||
                  tool.parameters ||
                  tool.parametersJsonSchema ||
                  tool.input_schema ||
                  tool.inputSchema ||
                  tool.function?.parameters ||
                  tool.function?.parametersJsonSchema ||
                  tool.function?.input_schema ||
                  tool.function?.inputSchema ||
                  tool.custom?.parameters ||
                  tool.custom?.parametersJsonSchema ||
                  tool.custom?.input_schema;

                let name =
                  decl?.name ||
                  tool.name ||
                  tool.function?.name ||
                  tool.custom?.name ||
                  `tool-${functionDeclarations.length}`;

                // Sanitize tool name: must be alphanumeric with underscores, no special chars
                name = String(name).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

                const description =
                  decl?.description ||
                  tool.description ||
                  tool.function?.description ||
                  tool.custom?.description ||
                  "";

                functionDeclarations.push({
                  name,
                  description: String(description || ""),
                  parameters: normalizeSchema(schema),
                });

                toolDebugSummaries.push(
                  `decl=${name},src=${source},hasSchema=${schema ? "y" : "n"}`,
                );
              };

              if (Array.isArray(tool.functionDeclarations) && tool.functionDeclarations.length > 0) {
                tool.functionDeclarations.forEach((decl: any) => pushDeclaration(decl, "functionDeclarations"));
                return;
              }

              // Fall back to function/custom style definitions.
              if (
                tool.function ||
                tool.custom ||
                tool.parameters ||
                tool.input_schema ||
                tool.inputSchema
              ) {
                pushDeclaration(tool.function ?? tool.custom ?? tool, "function/custom");
                return;
              }

              // Preserve any non-function tool entries (e.g., codeExecution) untouched.
              passthroughTools.push(tool);
            });

            const finalTools: any[] = [];
            if (functionDeclarations.length > 0) {
              finalTools.push({ functionDeclarations });
            }
            requestPayload.tools = finalTools.concat(passthroughTools);
          } else {
            // Gemini-specific tool normalization and feature injection
            const geminiResult = applyGeminiTransforms(requestPayload, {
              model: effectiveModel,
              normalizedThinking: undefined, // Thinking config already applied above (lines 816-880)
              tierThinkingBudget,
              tierThinkingLevel: tierThinkingLevel as ThinkingTier | undefined,
            });

            toolDebugMissing = geminiResult.toolDebugMissing;
            toolDebugSummaries.push(...geminiResult.toolDebugSummaries);
          }

          try {
            toolDebugPayload = JSON.stringify(requestPayload.tools);
          } catch {
            toolDebugPayload = undefined;
          }

          // Apply Claude tool hardening (ported from LLM-API-Key-Proxy)
          // Injects parameter signatures into descriptions and adds system instruction
          // Can be disabled via config.claude_tool_hardening = false to reduce context size
          const enableToolHardening = options?.claudeToolHardening ?? true;
          if (enableToolHardening && isClaude && Array.isArray(requestPayload.tools) && requestPayload.tools.length > 0) {
            // Inject parameter signatures into tool descriptions
            requestPayload.tools = injectParameterSignatures(
              requestPayload.tools,
              CLAUDE_DESCRIPTION_PROMPT,
            );

            // Inject tool hardening system instruction
            injectToolHardeningInstruction(
              requestPayload as Record<string, unknown>,
              CLAUDE_TOOL_SYSTEM_INSTRUCTION,
            );
          }
        }

        const conversationKey = resolveConversationKey(requestPayload);
        // Same tier-stripped key as the wrapped-body path above, so both paths share one
        // cache entry per conversation instead of breaking it when the tier changes.
        signatureSessionKey = buildSignatureSessionKey(PLUGIN_SESSION_ID, modelForSignatureCacheKey(effectiveModel), conversationKey, resolveProjectKey(projectId));

        // For Claude models, filter out unsigned thinking blocks (required by Claude API)
        // Attempts to restore signatures from cache for multi-turn conversations
        // Handle both Gemini-style contents[] and Anthropic-style messages[] payloads.
        if (isClaude) {
          // Step 0: Sanitize cross-model metadata (strips Gemini signatures when sending to Claude)
          sanitizeCrossModelPayloadInPlace(requestPayload, { targetModel: effectiveModel });

          // Step 1: Strip corrupted/unsigned thinking blocks FIRST
          deepFilterThinkingBlocks(requestPayload, signatureSessionKey, getCachedSignature, true);

          if (enableClaudePromptAutoCaching && requestPayload.cache_control === undefined) {
            requestPayload.cache_control = { type: "ephemeral" };
          }

          // Step 2: THEN inject signed thinking from cache (after stripping)
          if (isClaudeThinking && keepThinkingEnabled && Array.isArray(requestPayload.contents)) {
            requestPayload.contents = ensureThinkingBeforeToolUseInContents(requestPayload.contents, signatureSessionKey);
          }
          if (isClaudeThinking && keepThinkingEnabled && Array.isArray(requestPayload.messages)) {
            requestPayload.messages = ensureThinkingBeforeToolUseInMessages(requestPayload.messages, signatureSessionKey);
          }

          // Step 3: Check if warmup needed (AFTER injection attempt)
          if (isClaudeThinking && keepThinkingEnabled) {
            const hasToolUse =
              (Array.isArray(requestPayload.contents) && hasToolUseInContents(requestPayload.contents)) ||
              (Array.isArray(requestPayload.messages) && hasToolUseInMessages(requestPayload.messages));
            const hasSignedThinking =
              (Array.isArray(requestPayload.contents) && hasSignedThinkingInContents(requestPayload.contents, signatureSessionKey)) ||
              (Array.isArray(requestPayload.messages) && hasSignedThinkingInMessages(requestPayload.messages, signatureSessionKey));
            const hasCachedThinking = defaultSignatureStore.has(signatureSessionKey);
            needsSignedThinkingWarmup = hasToolUse && !hasSignedThinking && !hasCachedThinking;
          }
        }

        // For Claude models, ensure functionCall/tool use parts carry IDs (required by Anthropic).
        // For Gemini models, the same pass repairs orphaned tool calls and injects
        // placeholder responses so the history never ends on a dangling model turn.
        // We use a two-pass approach: first collect all functionCalls and assign IDs,
        // then match functionResponses to their corresponding calls using a FIFO queue per function name.
        if (Array.isArray(requestPayload.contents)) {
          let toolCallCounter = 0;
          // Track pending call IDs per function name as a FIFO queue
          const pendingCallIdsByName = new Map<string, string[]>();

          // First pass: assign IDs to all functionCalls and collect them
          requestPayload.contents = requestPayload.contents.map((content: any) => {
            if (!content || !Array.isArray(content.parts)) {
              return content;
            }

            const newParts = content.parts.map((part: any) => {
              if (part && typeof part === "object" && part.functionCall) {
                const call = { ...part.functionCall };
                if (!call.id) {
                  call.id = `tool-call-${++toolCallCounter}`;
                }
                const nameKey = typeof call.name === "string" ? call.name : `tool-${toolCallCounter}`;
                // Push to the queue for this function name
                const queue = pendingCallIdsByName.get(nameKey) || [];
                queue.push(call.id);
                pendingCallIdsByName.set(nameKey, queue);
                return { ...part, functionCall: call };
              }
              return part;
            });

            return { ...content, parts: newParts };
          });

          // Second pass: match functionResponses to their corresponding calls (FIFO order)
          requestPayload.contents = (requestPayload.contents as any[]).map((content: any) => {
            if (!content || !Array.isArray(content.parts)) {
              return content;
            }

            const newParts = content.parts.map((part: any) => {
              if (part && typeof part === "object" && part.functionResponse) {
                const resp = { ...part.functionResponse };
                if (!resp.id && typeof resp.name === "string") {
                  const queue = pendingCallIdsByName.get(resp.name);
                  if (queue && queue.length > 0) {
                    // Consume the first pending ID (FIFO order)
                    resp.id = queue.shift();
                    pendingCallIdsByName.set(resp.name, queue);
                  }
                }
                return { ...part, functionResponse: resp };
              }
              return part;
            });

            return { ...content, parts: newParts };
          });

          // Third pass: Apply orphan recovery for mismatched tool IDs
          // This handles cases where context compaction or other processes
          // create ID mismatches between calls and responses.
          // Ported from LLM-API-Key-Proxy's _fix_tool_response_grouping()
          requestPayload.contents = fixToolResponseGrouping(requestPayload.contents as any[]);

          // Fourth pass (Gemini): guarantee the history does not end with a model
          // turn holding a dangling functionCall (400 "Requests ending with a model
          // turn are not supported"). Claude keeps its own messages[]-based fix.
          if (!isClaude) {
            requestPayload.contents = sanitizeEndingModelTurn(requestPayload.contents as any[], forceModelTurnFix);
          }
        }

        // Fourth pass: Fix Claude format tool pairing (defense in depth)
        // Handles orphaned tool_use blocks in Claude's messages[] format
        if (Array.isArray(requestPayload.messages)) {
          requestPayload.messages = validateAndFixClaudeToolPairing(requestPayload.messages);
        }

        // =====================================================================
        // LAST RESORT RECOVERY: "Let it crash and start again"
        // =====================================================================
        // If after all our processing we're STILL in a bad state (tool loop without
        // thinking at turn start), don't try to fix it - just close the turn and
        // start fresh. This prevents permanent session breakage.
        //
        // This handles cases where:
        // - Context compaction stripped thinking blocks
        // - Signature cache miss
        // - Any other corruption we couldn't repair
        // - API error indicated thinking_block_order issue (forceThinkingRecovery=true)
        //
        // The synthetic messages allow Claude to generate fresh thinking on the
        // new turn instead of failing with "Expected thinking but found text".
        if (isClaudeThinking && Array.isArray(requestPayload.contents)) {
          const conversationState = analyzeConversationState(requestPayload.contents);

          // Force recovery if API returned thinking_block_order error (retry case)
          // or if proactive check detects we need recovery
          if (forceThinkingRecovery || needsThinkingRecovery(conversationState)) {
            // Set message for toast notification (shown in plugin.ts, respects quiet mode)
            thinkingRecoveryMessage = forceThinkingRecovery
              ? "Thinking recovery: retrying with fresh turn (API error)"
              : "Thinking recovery: restarting turn (corrupted context)";

            requestPayload.contents = closeToolLoopForThinking(requestPayload.contents);

            defaultSignatureStore.delete(signatureSessionKey);
          }
        }

        if ("model" in requestPayload) {
          delete requestPayload.model;
        }

        // Inject safetySettings according to configured safetyLevel (default: medium / Google baseline)
        if (!isClaude && !requestPayload.safetySettings) {
          requestPayload.safetySettings = buildSafetySettings(options?.safetyLevel ?? "medium");
        }

        stripInjectedDebugFromRequestPayload(requestPayload);
        sanitizeRequestPayloadForAntigravity(requestPayload);

        const effectiveProjectId = projectId?.trim() || (headerStyle === "antigravity" ? generateSyntheticProjectId() : "");
        resolvedProjectId = effectiveProjectId;

        // Inject Antigravity system instruction with role "user" (CLIProxyAPI v6.6.89 compatibility)
        // This sets request.systemInstruction.role = "user" and request.systemInstruction.parts[0].text
        if (headerStyle === "antigravity") {
          const existingSystemInstruction = requestPayload.systemInstruction;
          if (existingSystemInstruction && typeof existingSystemInstruction === "object") {
            const sys = existingSystemInstruction as Record<string, unknown>;
            sys.role = "user";
            if (Array.isArray(sys.parts) && sys.parts.length > 0) {
              const firstPart = sys.parts[0] as Record<string, unknown>;
              if (firstPart && typeof firstPart.text === "string") {
                firstPart.text = ANTIGRAVITY_SYSTEM_INSTRUCTION + "\n\n" + firstPart.text;
              } else {
                sys.parts = [{ text: ANTIGRAVITY_SYSTEM_INSTRUCTION }, ...sys.parts];
              }
            } else {
              sys.parts = [{ text: ANTIGRAVITY_SYSTEM_INSTRUCTION }];
            }
          } else if (typeof existingSystemInstruction === "string") {
            requestPayload.systemInstruction = {
              role: "user",
              parts: [{ text: ANTIGRAVITY_SYSTEM_INSTRUCTION + "\n\n" + existingSystemInstruction }],
            };
          } else {
            requestPayload.systemInstruction = {
              role: "user",
              parts: [{ text: ANTIGRAVITY_SYSTEM_INSTRUCTION }],
            };
          }
        }

        // The backend answers 429 for a few literals inside systemInstruction
        // (see neutralizeBlockedSystemInstructionLiterals). Run it last so the
        // text we inject and the text OpenCode injects are both covered.
        const finalSystemInstruction = requestPayload.systemInstruction;
        if (typeof finalSystemInstruction === "string") {
          requestPayload.systemInstruction = neutralizeBlockedSystemInstructionLiterals(finalSystemInstruction);
        } else if (finalSystemInstruction && typeof finalSystemInstruction === "object" && !Array.isArray(finalSystemInstruction)) {
          const sysParts = (finalSystemInstruction as Record<string, unknown>).parts;
          if (Array.isArray(sysParts)) {
            for (const part of sysParts) {
              if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
                const sysPart = part as Record<string, unknown>;
                sysPart.text = neutralizeBlockedSystemInstructionLiterals(sysPart.text as string);
              }
            }
          }
        }

        const wrappedBody: Record<string, unknown> = {
          project: effectiveProjectId,
          model: effectiveModel,
          request: requestPayload,
        };

        if (headerStyle === "antigravity") {
          wrappedBody.requestType = "agent";
          wrappedBody.userAgent = "antigravity";
          // Shape the CLI sends: `agent/<conversation>/<turn-ms>/<turn>/1`.
          // The backend accepts the older `agent-<uuid>`, but this is the value
          // the official client reports on every turn.
          wrappedBody.requestId = `agent/${crypto.randomUUID()}/${Date.now()}/${crypto.randomUUID()}/1`;
        }
        if (wrappedBody.request && typeof wrappedBody.request === 'object') {
          // Use stable session ID for signature caching across multi-turn conversations
          sessionId = signatureSessionKey;
          (wrappedBody.request as any).sessionId = signatureSessionKey;
        }

        body = JSON.stringify(wrappedBody);
      }
    } catch (error) {
      throw error;
    }
  }

  if (streaming) {
    headers.set("Accept", "text/event-stream");
  }

  // Add interleaved thinking header for Claude thinking models
  // This enables real-time streaming of thinking tokens
  if (isClaudeThinking) {
    const existing = headers.get("anthropic-beta");
    // Value the CLI sends for the same capability. The previous literal
    // (interleaved-thinking-2025-05-14) was a different beta gate than the one
    // the client this plugin imitates actually requests.
    const interleavedHeader = "thinking-binding-controls-2026-08-01";

    if (existing) {
      if (!existing.includes(interleavedHeader)) {
        headers.set("anthropic-beta", `${existing},${interleavedHeader}`);
      }
    } else {
      headers.set("anthropic-beta", interleavedHeader);
    }
  }

  // Antigravity mode: Match the official CLI signature on every model.
  // Every model now requires the official Antigravity CLI signature. Measured
  // 2026-11-07: the generic `Antigravity/<ver> <platform>/<arch>` UA still returns
  // HTTP 200 for every model, but the body is "This version of Antigravity is no
  // longer supported..." instead of an answer, which reads as a successful turn.
  // Gemini 3.7/3.8 Flash and Gemini 4 hit the same wall earlier as a 404. The CLI
  // version is resolved at startup from the CLI auto-updater (see version.ts).
  const userAgent = getAntigravityCliUserAgent();
  headers.set("User-Agent", userAgent);

  return {
    request: transformedUrl,
    init: {
      ...baseInit,
      headers,
      body,
    },
    streaming,
    requestedModel,
    effectiveModel: effectiveModel,
    projectId: resolvedProjectId,
    endpoint: transformedUrl,
    sessionId,
    toolDebugMissing,
    toolDebugSummary: toolDebugSummaries.slice(0, 20).join(" | "),
    toolDebugPayload,
    needsSignedThinkingWarmup,
    headerStyle,
    thinkingRecoveryMessage,
  };
}

export function buildThinkingWarmupBody(
  bodyText: string | undefined,
  isClaudeThinking: boolean,
): string | null {
  if (!bodyText || !isClaudeThinking) {
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    return null;
  }

  const warmupPrompt = "Warmup request for thinking signature.";

  const updateRequest = (req: Record<string, unknown>) => {
    req.contents = [{ role: "user", parts: [{ text: warmupPrompt }] }];
    delete req.tools;
    delete (req as any).toolConfig;

    const generationConfig = (req.generationConfig ?? {}) as Record<string, unknown>;
    generationConfig.thinkingConfig = {
      include_thoughts: true,
      thinking_budget: DEFAULT_THINKING_BUDGET,
    };
    generationConfig.maxOutputTokens = CLAUDE_THINKING_MAX_OUTPUT_TOKENS;
    req.generationConfig = generationConfig;
  };

  if (parsed.request && typeof parsed.request === "object") {
    updateRequest(parsed.request as Record<string, unknown>);
    const nested = (parsed.request as any).request;
    if (nested && typeof nested === "object") {
      updateRequest(nested as Record<string, unknown>);
    }
  } else {
    updateRequest(parsed);
  }

  return JSON.stringify(parsed);
}

/**
 * Normalizes Antigravity responses: applies retry headers, extracts cache usage into headers,
 * rewrites preview errors, flattens streaming payloads, and logs debug metadata.
 *
 * For streaming SSE responses, uses TransformStream for true real-time incremental streaming.
 * Thinking/reasoning tokens are transformed and forwarded immediately as they arrive.
 */
export async function transformAntigravityResponse(
  response: Response,
  streaming: boolean,
  debugContext?: AntigravityDebugContext | null,
  requestedModel?: string,
  projectId?: string,
  endpoint?: string,
  effectiveModel?: string,
  sessionId?: string,
  toolDebugMissing?: number,
  toolDebugSummary?: string,
  toolDebugPayload?: string,
  debugLines?: string[],
  onSafetyRatings?: (ratings: import("./core/streaming/types").SafetyRating[]) => void,
  onUsageMetadata?: (usage: import("./core/streaming/types").TokenUsage) => void,
): Promise<Response> {
  const contentType = response.headers.get("content-type") ?? "";
  const isJsonResponse = contentType.includes("application/json");
  const isEventStreamResponse = contentType.includes("text/event-stream");

  // Generate text for thinking injection:
  // - If debug=true: inject full debug logs
  // - If keep_thinking=true (but no debug): inject placeholder to trigger signature caching
  // Both use the same injection path (injectDebugThinking) for consistent behavior
  const debugText =
    isDebugTuiEnabled() && Array.isArray(debugLines) && debugLines.length > 0
      ? formatDebugLinesForThinking(debugLines)
      : getKeepThinking()
        ? SYNTHETIC_THINKING_PLACEHOLDER
        : undefined;
  const cacheSignatures = shouldCacheThinkingSignatures(effectiveModel);

  if (!isJsonResponse && !isEventStreamResponse) {
    logAntigravityDebugResponse(debugContext, response, {
      note: "Non-JSON response (body omitted)",
    });
    return response;
  }

  // For successful streaming responses, use TransformStream to transform SSE events
  // while maintaining real-time streaming (no buffering of entire response).
  // This enables thinking tokens to be displayed as they arrive, like the Codex plugin.
  if (streaming && response.ok && isEventStreamResponse && response.body) {
    const headers = new Headers(response.headers);

    logAntigravityDebugResponse(debugContext, response, {
      note: "Streaming SSE response (real-time transform)",
    });

    const streamingTransformer = createStreamingTransformer(
      defaultSignatureStore,
      {
        onCacheSignature: cacheSignature,
        onInjectDebug: injectDebugThinking,
        onSafetyRatings,
        onUsage: onUsageMetadata,
        // onInjectSyntheticThinking removed - keep_thinking now uses debugText path
        transformThinkingParts,
      },
      {
        signatureSessionKey: sessionId,
        modelName: effectiveModel,
        debugText,
        cacheSignatures,
        displayedThinkingHashes: effectiveModel && isGemini3Model(effectiveModel) ? sessionDisplayedThinkingHashes : undefined,
        // injectSyntheticThinking removed - keep_thinking now unified with debug via debugText
      },
    );
    return new Response(response.body.pipeThrough(streamingTransformer), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const responseFallback = response.clone();

  try {
    const headers = new Headers(response.headers);
    const text = await response.text();

    if (!response.ok) {
      let errorBody;
      try {
        errorBody = JSON.parse(text);
      } catch {
        errorBody = { error: { message: text } };
      }

      // Inject Debug Info
      if (errorBody?.error) {
        const rawErrorMessage =
          typeof errorBody.error.message === "string" && errorBody.error.message.length > 0
            ? errorBody.error.message
            : "Unknown error";
        const errorType = detectErrorType(rawErrorMessage);
        const cleanDebugInfo = `\n\n[Debug Info]\nRequested Model: ${requestedModel || "Unknown"}\nEffective Model: ${effectiveModel || "Unknown"}\nProject: ${projectId || "Unknown"}\nEndpoint: ${endpoint || "Unknown"}\nStatus: ${response.status}\nRequest ID: ${headers.get("x-request-id") || "N/A"}`;
        const injectedDebug = debugText ? `\n\n${debugText}` : "";
        errorBody.error.message = rawErrorMessage + cleanDebugInfo + injectedDebug;

        // Check if this is a recoverable thinking error - throw to trigger retry
        if (errorType === "thinking_block_order") {
          const recoveryError = new Error("THINKING_RECOVERY_NEEDED");
          (recoveryError as any).recoveryType = errorType;
          (recoveryError as any).originalError = errorBody;
          (recoveryError as any).debugInfo = cleanDebugInfo;
          throw recoveryError;
        }

        // Detect "history ends with a dangling model turn" (400) - throw to trigger
        // a retry whose payload is sanitized via sanitizeEndingModelTurn.
        if (errorType === "model_turn_end") {
          const recoveryError = new Error("MODEL_TURN_RECOVERY_NEEDED");
          (recoveryError as any).recoveryType = errorType;
          (recoveryError as any).originalError = errorBody;
          (recoveryError as any).debugInfo = cleanDebugInfo;
          throw recoveryError;
        }

        // Detect context length / prompt too long errors - signal to caller for toast
        const errorMessage = errorBody.error.message?.toLowerCase() || "";
        if (
          errorMessage.includes("prompt is too long") ||
          errorMessage.includes("context length exceeded") ||
          errorMessage.includes("context_length_exceeded") ||
          errorMessage.includes("maximum context length")
        ) {
          headers.set("x-antigravity-context-error", "prompt_too_long");
        }

        // Detect tool pairing errors - signal to caller for toast
        if (
          errorMessage.includes("tool_use") &&
          errorMessage.includes("tool_result") &&
          (errorMessage.includes("without") || errorMessage.includes("immediately after"))
        ) {
          headers.set("x-antigravity-context-error", "tool_pairing");
        }

        return new Response(JSON.stringify(errorBody), {
          status: response.status,
          statusText: response.statusText,
          headers
        });
      }

      if (errorBody?.error?.details && Array.isArray(errorBody.error.details)) {
        const retryInfo = errorBody.error.details.find(
          (detail: any) => detail['@type'] === 'type.googleapis.com/google.rpc.RetryInfo'
        );

        if (retryInfo?.retryDelay) {
          const match = retryInfo.retryDelay.match(/^([\d.]+)s$/);
          if (match && match[1]) {
            const retrySeconds = parseFloat(match[1]);
            if (!isNaN(retrySeconds) && retrySeconds > 0) {
              const retryAfterSec = Math.ceil(retrySeconds).toString();
              const retryAfterMs = Math.ceil(retrySeconds * 1000).toString();
              headers.set('Retry-After', retryAfterSec);
              headers.set('retry-after-ms', retryAfterMs);
            }
          }
        }
      }
    }

    const init = {
      status: response.status,
      statusText: response.statusText,
      headers,
    };

    const usageFromSse = streaming && isEventStreamResponse ? extractUsageFromSsePayload(text) : null;
    const parsed: AntigravityApiBody | null = !streaming || !isEventStreamResponse ? parseAntigravityApiBody(text) : null;
    const patched = parsed ? rewriteAntigravityPreviewAccessError(parsed, response.status, requestedModel) : null;
    const effectiveBody = patched ?? parsed ?? undefined;

    const usage = usageFromSse ?? (effectiveBody ? extractUsageMetadata(effectiveBody) : null);
    
    // Log cache stats when available
    if (usage && effectiveModel) {
      logCacheStats(
        effectiveModel,
        usage.cachedContentTokenCount ?? 0,
        0, // API doesn't provide cache write tokens separately
        usage.promptTokenCount ?? usage.totalTokenCount ?? 0,
      );
    }
    
    if (usage?.cachedContentTokenCount !== undefined) {
      headers.set("x-antigravity-cached-content-token-count", String(usage.cachedContentTokenCount));
      if (usage.totalTokenCount !== undefined) {
        headers.set("x-antigravity-total-token-count", String(usage.totalTokenCount));
      }
      if (usage.promptTokenCount !== undefined) {
        headers.set("x-antigravity-prompt-token-count", String(usage.promptTokenCount));
      }
      if (usage.candidatesTokenCount !== undefined) {
        headers.set("x-antigravity-candidates-token-count", String(usage.candidatesTokenCount));
      }
    }

    logAntigravityDebugResponse(debugContext, response, {
      body: text,
      note: streaming ? "Streaming SSE payload (buffered fallback)" : undefined,
      headersOverride: headers,
    });

    // Note: successful streaming responses are handled above via TransformStream.
    // This path only handles non-streaming responses or failed streaming responses.

    if (!parsed) {
      return new Response(text, init);
    }

    if (effectiveBody?.response !== undefined) {
      let responseBody: unknown = effectiveBody.response;
      // Inject thinking text (debug logs or "[Thinking preserved]" placeholder)
      // Both debug=true and keep_thinking=true use the same path now
      if (debugText) {
        responseBody = injectDebugThinking(responseBody, debugText);
      }
      responseBody = sanitizeGuardrailMessage(responseBody);
      const transformed = transformThinkingParts(responseBody);
      return new Response(JSON.stringify(transformed), init);
    }

    if (patched) {
      return new Response(JSON.stringify(patched), init);
    }

    return new Response(text, init);
  } catch (error) {
    if (error instanceof Error && error.message === "THINKING_RECOVERY_NEEDED") {
      throw error;
    }

    // Propagate model-turn recovery so plugin.ts can retry with sanitized payload
    if (error instanceof Error && error.message === "MODEL_TURN_RECOVERY_NEEDED") {
      throw error;
    }

    logAntigravityDebugResponse(debugContext, response, {
      error,
      note: "Failed to transform Antigravity response",
    });
    return responseFallback;
  }
}

export const __testExports = {
  buildSignatureSessionKey,
  hashConversationSeed,
  extractTextFromContent,
  extractConversationSeedFromMessages,
  extractConversationSeedFromContents,
  resolveConversationKey,
  resolveProjectKey,
  isGeminiToolUsePart,
  isGeminiThinkingPart,
  ensureThoughtSignature,
  hasSignedThinkingPart,
  hasSignedThinkingInContents,
  hasSignedThinkingInMessages,
  hasToolUseInContents,
  hasToolUseInMessages,
  ensureThinkingBeforeToolUseInContents,
  ensureThinkingBeforeToolUseInMessages,
  generateSyntheticProjectId,
  shouldCacheThinkingSignatures,
  modelForSignatureCacheKey,
  MIN_SIGNATURE_LENGTH,
  transformSseLine,
  transformStreamingPayload,
  createStreamingTransformer,
};
