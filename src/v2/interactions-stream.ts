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
 * Reads Cloud Code SSE text and returns the equivalent Interactions SSE text.
 *
 * Kept synchronous and dependency-free so it can be unit tested with literal
 * fixtures captured from the live backend.
 */
export function cloudCodeSseToInteractionsSse(
  bodyText: string,
  options: InteractionsFrameOptions,
): string {
  const out: string[] = [];
  let stepIndex = 0;
  let textStepOpened = false;
  let thoughtStepOpened = false;
  let completed = false;
  let usage: Record<string, number> | undefined;
  let callIndex = 0;
  let hadFunctionCall = false;

  out.push(
    sseLine({ event_type: "interaction.created", interaction: { id: options.interactionId } }),
  );
  out.push(
    sseLine({ event_type: "interaction.status_update", interaction_id: options.interactionId, status: "in_progress" }),
  );

  for (const rawLine of bodyText.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payloadText = line.slice(5).trim();
    if (!payloadText || payloadText === "[DONE]") continue;

    let chunk: CloudCodeChunk;
    try {
      chunk = JSON.parse(payloadText) as CloudCodeChunk;
    } catch {
      continue;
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
      continue;
    }

    // The Cloud Code body arrives in two shapes depending on the host: the
    // canonical `{ response: { candidates } }` wrapper, and a bare
    // `{ candidates }` (measured on daily, 2026-12-04). Handle both, otherwise
    // the translated stream is empty while the backend answered with real text.
    const response = chunk.response ?? (chunk as unknown as CloudCodeChunk["response"]);
    if (!response || (!response.candidates && !response.usageMetadata)) continue;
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
        if (textStepOpened) {
          out.push(sseLine({ event_type: "step.stop", index: stepIndex }));
          stepIndex += 1;
          textStepOpened = false;
        }
        // The Interactions schema carries `arguments` as an object, not as a JSON
        // string (OpenCode reads `Object.keys(step.arguments)`), and it rejects the
        // whole frame otherwise with "Invalid ... stream event".
        const args =
          part.functionCall.args && typeof part.functionCall.args === "object"
            ? (part.functionCall.args as Record<string, unknown>)
            : {};
        out.push(
          sseLine({
            event_type: "step.start",
            index: stepIndex,
            // Arguments live in the step only. Emitting an `arguments_delta` as
            // well made OpenCode concatenate the payload twice
            // (`{"path":...}{"path":...}`), and the tool call failed to parse.
            step: { type: "function_call", id, name, arguments: args },
          }),
        );
        out.push(sseLine({ event_type: "step.stop", index: stepIndex }));
        stepIndex += 1;
        continue;
      }

      if (typeof part.text !== "string") continue;

      if (part.thought) {
        if (!thoughtStepOpened) {
          out.push(
            sseLine({
              event_type: "step.start",
              index: stepIndex,
              step: { type: "thought", summary: [] },
            }),
          );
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
          out.push(sseLine({ event_type: "step.stop", index: stepIndex }));
          stepIndex += 1;
          thoughtStepOpened = false;
        }
        continue;
      }

      if (part.text.length === 0) continue;
      if (!textStepOpened) {
        out.push(
          sseLine({
            event_type: "step.start",
            index: stepIndex,
            step: { type: "model_output", content: [] },
          }),
        );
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

    if (response.candidates?.[0]?.finishReason) {
      if (thoughtStepOpened) {
        out.push(sseLine({ event_type: "step.stop", index: stepIndex }));
        stepIndex += 1;
        thoughtStepOpened = false;
      }
      if (textStepOpened) {
        out.push(sseLine({ event_type: "step.stop", index: stepIndex }));
        stepIndex += 1;
        textStepOpened = false;
      }
    }
  }

  if (thoughtStepOpened) {
    out.push(sseLine({ event_type: "step.stop", index: stepIndex }));
    stepIndex += 1;
  }
  if (textStepOpened) {
    out.push(sseLine({ event_type: "step.stop", index: stepIndex }));
  }

  // `requires_action` is what tells the client "stop here and run the tools".
  // Reporting `completed` after a function call made OpenCode treat the tool call
  // as the final answer, so it re-issued the same call and never fed the result
  // back (observed as an endless `→ Read f.txt` loop).
  const finishReason = /"finishReason"\s*:\s*"([A-Z_]+)"/.exec(bodyText)?.[1];
  const status =
    hadFunctionCall
      ? "requires_action"
      : finishReason && finishReason !== "STOP" && finishReason !== "MAX_TOKENS"
        ? "incomplete"
        : "completed";
  completed = true;
  if (completed) {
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
  }

  return out.join("");
}

/** True when a request was translated from the Interactions shape. */
export function isInteractionsRequest(url: string | undefined): boolean {
  return typeof url === "string" && url.includes("/interactions");
}
