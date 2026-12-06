/**
 * Converts a Cloud Code SSE stream into the shape OpenCode's `google-interactions`
 * protocol expects.
 *
 * OpenCode 2.4.4 replaced the classic `:streamGenerateContent` client with a new
 * protocol: it posts to `/v1beta/interactions` and parses a stream of
 * `{ event_type, ... }` frames (`interaction.created`, `step.start`,
 * `step.delta`, `step.stop`, `interaction.completed`). The plugin still has to
 * talk Cloud Code on the wire, so the response needs translating back; without
 * it OpenCode fails every frame with `Invalid google/google-interactions stream
 * event`, even though the backend answered 200 with real text.
 *
 * The mapping is deliberately minimal - text, reasoning and function calls - and
 * unknown Cloud Code chunks are skipped rather than surfaced as errors.
 */

interface CloudCodePart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name?: string; args?: unknown };
}

interface CloudCodeChunk {
  response?: {
    candidates?: Array<{
      content?: { parts?: CloudCodePart[] };
      finishReason?: string;
    }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      thoughtsTokenCount?: number;
      cachedContentTokenCount?: number;
      totalTokenCount?: number;
    };
    modelVersion?: string;
    responseId?: string;
  };
  error?: { code?: number; message?: string; status?: string };
}

export interface InteractionsFrameOptions {
  interactionId: string;
}

function sseLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function pseudoCallId(name: string, index: number): string {
  return `call_${name}_${index}`;
}

/**
 * OpenCode's Interactions parser keeps `steps` keyed by index and rejects a
 * `step.stop` whose index was never opened ("Interactions step.stop without
 * step.start") or a `step.start` that reuses an index still open. Cloud Code
 * interleaves thoughts with text and function calls in a single chunk, so the
 * translator must close the current step before it opens the next one.
 */

export interface InteractionsStreamTranslator {
  pushLine(rawLine: string): string[];
  finish(): string[];
}

/**
 * Stateful line-by-line translator from Cloud Code SSE to Interactions SSE.
 * Used both by the synchronous helper (for tests) and by the incremental
 * `TransformStream` in the v2 adapter so the TUI streams tokens live instead
 * of buffering the full response.
 */
export function createInteractionsStreamTranslator(
  options: InteractionsFrameOptions,
): InteractionsStreamTranslator {
  let stepIndex = 0;
  let textStepOpened = false;
  let thoughtStepOpened = false;
  let usage: Record<string, number> | undefined;
  let callIndex = 0;
  let hadFunctionCall = false;
  let finishReason: string | undefined;
  let opened = false;
  let finished = false;

  const ensureOpened = (out: string[]): void => {
    if (opened) return;
    opened = true;
    out.push(
      sseLine({ event_type: "interaction.created", interaction: { id: options.interactionId } }),
    );
    out.push(
      sseLine({
        event_type: "interaction.status_update",
        interaction_id: options.interactionId,
        status: "in_progress",
      }),
    );
  };

  const startStep = (out: string[], index: number, step: Record<string, unknown>): void => {
    out.push(sseLine({ event_type: "step.start", index, step }));
  };
  const stopStep = (out: string[], index: number): void => {
    out.push(sseLine({ event_type: "step.stop", index }));
  };
  const closeThought = (out: string[]): void => {
    if (!thoughtStepOpened) return;
    stopStep(out, stepIndex);
    stepIndex += 1;
    thoughtStepOpened = false;
  };
  const closeText = (out: string[]): void => {
    if (!textStepOpened) return;
    stopStep(out, stepIndex);
    stepIndex += 1;
    textStepOpened = false;
  };

  return {
    pushLine(rawLine: string): string[] {
      const out: string[] = [];
      ensureOpened(out);

      const line = rawLine.trim();
      if (!line.startsWith("data:")) return out;
      const payloadText = line.slice(5).trim();
      if (!payloadText || payloadText === "[DONE]") return out;

      let chunk: CloudCodeChunk;
      try {
        chunk = JSON.parse(payloadText) as CloudCodeChunk;
      } catch {
        return out;
      }

      if (chunk.error) {
        out.push(
          sseLine({
            event_type: "error",
            error: {
              code: chunk.error.status ?? String(chunk.error.code ?? "ERROR"),
              error_type: chunk.error.status ?? "ERROR",
              message: chunk.error.message ?? "Upstream error",
            },
          }),
        );
        return out;
      }

      const response = chunk.response ?? (chunk as unknown as CloudCodeChunk["response"]);
      if (!response || (!response.candidates && !response.usageMetadata)) return out;
      if (response.usageMetadata) {
        const u = response.usageMetadata;
        usage = {
          total_input_tokens: u.promptTokenCount ?? 0,
          total_cached_tokens: u.cachedContentTokenCount ?? 0,
          total_output_tokens: u.candidatesTokenCount ?? 0,
          total_thought_tokens: u.thoughtsTokenCount ?? 0,
          total_tokens: u.totalTokenCount ?? 0,
        };
      }

      const parts = response.candidates?.[0]?.content?.parts ?? [];
      for (const part of parts) {
        if (part.functionCall) {
          hadFunctionCall = true;
          const name = part.functionCall.name ?? "unknown";
          const id = pseudoCallId(name, callIndex++);
          closeText(out);
          closeThought(out);
          const args =
            part.functionCall.args && typeof part.functionCall.args === "object"
              ? (part.functionCall.args as Record<string, unknown>)
              : {};
          startStep(out, stepIndex, { type: "function_call", id, name, arguments: args });
          stopStep(out, stepIndex);
          stepIndex += 1;
          continue;
        }

        if (typeof part.text !== "string") continue;

        if (part.thought) {
          if (!thoughtStepOpened) {
            closeText(out);
            startStep(out, stepIndex, { type: "thought", summary: [] });
            thoughtStepOpened = true;
          }
          if (part.text.length > 0) {
            out.push(
              sseLine({
                event_type: "step.delta",
                index: stepIndex,
                delta: { type: "thought_summary", content: { type: "text", text: part.text } },
              }),
            );
          }
          if (part.thoughtSignature) {
            out.push(
              sseLine({
                event_type: "step.delta",
                index: stepIndex,
                delta: { type: "thought_signature", signature: part.thoughtSignature },
              }),
            );
            closeThought(out);
          }
          continue;
        }

        if (part.text.length === 0) continue;
        if (!textStepOpened) {
          closeThought(out);
          startStep(out, stepIndex, { type: "model_output", content: [] });
          textStepOpened = true;
        }
        out.push(
          sseLine({
            event_type: "step.delta",
            index: stepIndex,
            delta: { type: "text", text: part.text },
          }),
        );
      }

      const candidateFinish = response.candidates?.[0]?.finishReason;
      if (candidateFinish) {
        finishReason = candidateFinish;
        closeThought(out);
        closeText(out);
      }
      return out;
    },

    finish(): string[] {
      if (finished) return [];
      finished = true;
      const out: string[] = [];
      ensureOpened(out);
      closeThought(out);
      closeText(out);

      const status = hadFunctionCall
        ? "requires_action"
        : finishReason && finishReason !== "STOP" && finishReason !== "MAX_TOKENS"
          ? "incomplete"
          : "completed";
      out.push(
        sseLine({
          event_type: "interaction.completed",
          interaction: {
            id: options.interactionId,
            status,
            usage: usage ?? {
              total_input_tokens: 0,
              total_cached_tokens: 0,
              total_output_tokens: 0,
              total_thought_tokens: 0,
              total_tokens: 0,
            },
          },
        }),
      );
      return out;
    },
  };
}

/**
 * Wraps a Cloud Code SSE `ReadableStream<Uint8Array>` into an incremental
 * Interactions SSE stream so frames reach OpenCode as they arrive.
 */
export function cloudCodeStreamToInteractionsStream(
  source: ReadableStream<Uint8Array>,
  options: InteractionsFrameOptions,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const translator = createInteractionsStreamTranslator(options);
  let buffer = "";

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        for (const frame of translator.pushLine(line)) {
          controller.enqueue(encoder.encode(frame));
        }
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.length > 0) {
        for (const frame of translator.pushLine(buffer)) {
          controller.enqueue(encoder.encode(frame));
        }
        buffer = "";
      }
      for (const frame of translator.finish()) {
        controller.enqueue(encoder.encode(frame));
      }
    },
  });

  return source.pipeThrough(transform);
}

/**
 * Reads Cloud Code SSE text and returns the equivalent Interactions SSE text.
 *
 * Kept synchronous and dependency-free so it can be unit tested with literal
 * fixtures captured from the live backend.
 */
export function cloudCodeSseToInteractionsSse(
  bodyText: string,
  options: InteractionsFrameOptions,
): string {
  const translator = createInteractionsStreamTranslator(options);
  const out: string[] = [];
  for (const rawLine of bodyText.split("\n")) {
    out.push(...translator.pushLine(rawLine));
  }
  out.push(...translator.finish());
  return out.join("");
}

/** True when a request was translated from the Interactions shape. */
export function isInteractionsRequest(url: string | undefined): boolean {
  return typeof url === "string" && url.includes("/interactions");
}
