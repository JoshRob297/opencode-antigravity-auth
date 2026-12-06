import { describe, expect, it } from "vitest";
import {
  cloudCodeSseToInteractionsSse,
  cloudCodeStreamToInteractionsStream,
  isInteractionsRequest,
} from "./interactions-stream";

/**
 * OpenCode 2.4.4 parses `google-interactions` frames. Every assertion here is
 * about the frame contract it enforces, using a Cloud Code body captured from a
 * live request so the shapes match what the backend really sends.
 */

const cloudSse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;

const textBody =
  cloudSse({
    response: {
      candidates: [{ content: { parts: [{ text: "Listo. " }] } }],
      usageMetadata: { promptTokenCount: 10, totalTokenCount: 12 },
    },
  }) +
  cloudSse({
    response: {
      candidates: [{ content: { parts: [{ thoughtSignature: "sig", text: "" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
      modelVersion: "gemini-4-hydrogen",
    },
  });

function frames(sse: string): Array<Record<string, any>> {
  return sse
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()));
}

describe("cloudCodeSseToInteractionsSse", () => {
  it("opens with interaction.created and closes with interaction.completed", () => {
    const out = frames(cloudCodeSseToInteractionsSse(textBody, { interactionId: "i1" }));
    expect(out[0]?.event_type).toBe("interaction.created");
    expect(out.at(-1)?.event_type).toBe("interaction.completed");
    expect(out.at(-1)?.interaction?.status).toBe("completed");
  });

  it("emits a text step with the assistant output", () => {
    const out = frames(cloudCodeSseToInteractionsSse(textBody, { interactionId: "i1" }));
    const start = out.find((f) => f.event_type === "step.start");
    expect(start?.step?.type).toBe("model_output");
    const delta = out.find((f) => f.event_type === "step.delta" && f.delta?.type === "text");
    expect(delta?.delta?.text).toBe("Listo. ");
  });

  it("keeps reasoning in a thought step, not as assistant text", () => {
    const body = cloudSse({
      response: {
        candidates: [{ content: { parts: [{ thought: true, text: "pensando" }] } }],
      },
    });
    const out = frames(cloudCodeSseToInteractionsSse(body, { interactionId: "i1" }));
    const start = out.find((f) => f.event_type === "step.start" && f.step?.type === "thought");
    expect(start).toBeDefined();
    expect(out.some((f) => f.delta?.type === "thought_summary" && f.delta.content.text === "pensando")).toBe(true);
  });

  it("turns a functionCall into a function_call step with arguments", () => {
    const body = cloudSse({
      response: {
        candidates: [
          {
            content: {
              parts: [{ functionCall: { name: "read_file", args: { path: "a.ts" } } }],
            },
          },
        ],
      },
    });
    const out = frames(cloudCodeSseToInteractionsSse(body, { interactionId: "i1" }));
    const start = out.find((f) => f.event_type === "step.start");
    expect(start?.step?.type).toBe("function_call");
    expect(start?.step?.name).toBe("read_file");
    // The frames carry arguments as an object; OpenCode rejects a JSON string.
    expect(start?.step?.arguments).toEqual({ path: "a.ts" });
    // No arguments_delta: OpenCode appends it to the step payload, which
    // duplicated the JSON and broke the tool call.
    expect(out.some((f) => f.delta?.type === "arguments_delta")).toBe(false);
  });

  it("reports requires_action when the turn ended in a function call", () => {
    // Otherwise the client treats the tool call as the final answer and loops.
    const body = cloudSse({
      response: {
        candidates: [{ content: { parts: [{ functionCall: { name: "read", args: { path: "f.txt" } } }] } }],
      },
    });
    const out = frames(cloudCodeSseToInteractionsSse(body, { interactionId: "i1" }));
    expect(out.at(-1)?.interaction?.status).toBe("requires_action");
  });

  it("still reports completed for a plain text answer", () => {
    const out = frames(cloudCodeSseToInteractionsSse(textBody, { interactionId: "i1" }));
    expect(out.at(-1)?.interaction?.status).toBe("completed");
  });

  it("carries usage into interaction.completed", () => {
    const out = frames(cloudCodeSseToInteractionsSse(textBody, { interactionId: "i1" }));
    expect(out.at(-1)?.interaction?.usage).toMatchObject({
      total_input_tokens: 10,
      total_output_tokens: 2,
      total_tokens: 12,
    });
  });

  it("surfaces an error envelope as an error frame", () => {
    const body = cloudSse({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota" } });
    const out = frames(cloudCodeSseToInteractionsSse(body, { interactionId: "i1" }));
    const err = out.find((f) => f.event_type === "error");
    expect(err?.error?.message).toBe("quota");
  });

  it("ignores malformed lines instead of throwing", () => {
    const body = "data: {not json}\n\ndata: [DONE]\n\n";
    expect(() => cloudCodeSseToInteractionsSse(body, { interactionId: "i1" })).not.toThrow();
  });

  it("every emitted frame uses a known event_type", () => {
    const known = new Set([
      "step.start",
      "step.delta",
      "step.stop",
      "interaction.created",
      "interaction.status_update",
      "interaction.completed",
      "error",
    ]);
    for (const frame of frames(cloudCodeSseToInteractionsSse(textBody, { interactionId: "i1" }))) {
      expect(known.has(frame.event_type)).toBe(true);
    }
  });
});

describe("step lifecycle invariants", () => {
  /**
   * OpenCode's Interactions parser keys open steps by index and throws
   * `Interactions step.stop without step.start` as soon as a stop arrives for
   * an index that was never started (or already stopped). Cloud Code sends
   * thoughts, text and function calls interleaved, so the translator must
   * close the open step before opening the next one.
   */
  function assertBalanced(sse: string): void {
    const open = new Set<number>();
    for (const frame of frames(sse)) {
      if (frame.event_type === "step.start") {
        expect(open.has(frame.index)).toBe(false);
        open.add(frame.index);
      } else if (frame.event_type === "step.stop") {
        expect(open.has(frame.index)).toBe(true);
        open.delete(frame.index);
      }
    }
    expect([...open]).toEqual([]);
  }

  it("closes a thought step before a function call opens", () => {
    const body = cloudSse({
      response: {
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: "pensando" },
                { functionCall: { name: "read", args: { path: "f.txt" } } },
              ],
            },
          },
        ],
      },
    });
    const out = cloudCodeSseToInteractionsSse(body, { interactionId: "i1" });
    assertBalanced(out);
    const types = frames(out)
      .filter((f) => f.event_type === "step.start")
      .map((f) => f.step?.type);
    expect(types).toEqual(["thought", "function_call"]);
  });

  it("closes a thought step before model output opens", () => {
    const body = cloudSse({
      response: {
        candidates: [
          { content: { parts: [{ thought: true, text: "pienso" }] } },
          { content: { parts: [{ text: "Hola." }] }, finishReason: "STOP" },
        ],
      },
    });
    assertBalanced(cloudCodeSseToInteractionsSse(body, { interactionId: "i1" }));
  });

  it("closes model output before a thought step resumes", () => {
    const body = cloudSse({
      response: {
        candidates: [
          { content: { parts: [{ text: "Hola." }, { thought: true, text: "otra vez" }] } },
        ],
      },
    });
    assertBalanced(cloudCodeSseToInteractionsSse(body, { interactionId: "i1" }));
  });

  it("does not stop a thought step twice when a signature closes it", () => {
    const body = cloudSse({
      response: {
        candidates: [{ content: { parts: [{ thought: true, text: "pienso", thoughtSignature: "sig" }] } }],
        finishReason: "STOP",
      },
    });
    assertBalanced(cloudCodeSseToInteractionsSse(body, { interactionId: "i1" }));
  });

  it("keeps text plus trailing signature balanced", () => {
    assertBalanced(cloudCodeSseToInteractionsSse(textBody, { interactionId: "i1" }));
  });
});

describe("isInteractionsRequest", () => {
  it("detects the Interactions endpoint and nothing else", () => {
    expect(isInteractionsRequest("https://generativelanguage.googleapis.com/v1beta/interactions")).toBe(true);
    expect(
      isInteractionsRequest("https://generativelanguage.googleapis.com/v1beta/models/x:streamGenerateContent"),
    ).toBe(false);
    expect(isInteractionsRequest(undefined)).toBe(false);
  });
});

describe("bare candidates shape", () => {
  it("parses the unwrapped body the daily host returns", () => {
    // Measured 2026-12-04: daily-cloudcode-pa answers `{"candidates":[...]}`
    // without the `{"response": ...}` wrapper. Expecting only the wrapper made
    // the translated stream empty even though the backend produced text.
    const body =
      `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: "Hola." }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
        modelVersion: "gemini-4-hydrogen",
      })}\n\n`;
    const out = frames(cloudCodeSseToInteractionsSse(body, { interactionId: "i1" }));
    const delta = out.find((f) => f.event_type === "step.delta" && f.delta?.type === "text");
    expect(delta?.delta?.text).toBe("Hola.");
  });
});

describe("translateInteractionsBody (tool traffic)", () => {
  /**
   * Interactions sends tool traffic as top-level entries, not inside `content`.
   * Dropping them made the model re-issue the same call forever, which is the
   * `→ Read f.txt` loop observed on 2026-12-04.
   */
  it("maps a top-level function_call onto a model turn", async () => {
    const { translateInteractionsBody } = await import("../plugin/request");
    const translated = translateInteractionsBody({
      input: [{ type: "function_call", id: "c1", name: "read", arguments: { path: "f.txt" } }],
    });
    const contents = (translated as any).contents;
    expect(contents[0].role).toBe("model");
    expect(contents[0].parts[0].functionCall).toEqual({ name: "read", args: { path: "f.txt" } });
  });

  it("maps a top-level function_result onto a user turn", async () => {
    const { translateInteractionsBody } = await import("../plugin/request");
    const translated = translateInteractionsBody({
      input: [
        { type: "function_call", id: "c1", name: "read", arguments: { path: "f.txt" } },
        { type: "function_result", call_id: "c1", name: "read", result: { content: "hola mundo" } },
      ],
    });
    const contents = (translated as any).contents;
    expect(contents[1].role).toBe("user");
    expect(contents[1].parts[0].functionResponse.name).toBe("read");
    expect(contents[1].parts[0].functionResponse.response).toEqual({ content: "hola mundo" });
  });

  it("keeps a user turn and a tool turn in order", async () => {
    const { translateInteractionsBody } = await import("../plugin/request");
    const translated = translateInteractionsBody({
      input: [
        { type: "user_input", content: [{ type: "text", text: "lee f.txt" }] },
        { type: "function_call", id: "c1", name: "read", arguments: { path: "f.txt" } },
        { type: "function_result", call_id: "c1", name: "read", result: { content: "x" } },
      ],
    });
    const roles = (translated as any).contents.map((c: any) => c.role);
    expect(roles).toEqual(["user", "model", "user"]);
  });

  it("maps image/audio/video/document parts to inlineData or fileData", async () => {
    const { translateInteractionsBody } = await import("../plugin/request");
    const translated = translateInteractionsBody({
      input: [
        {
          type: "user_input",
          content: [
            { type: "text", text: "mira esto" },
            { type: "image", mime_type: "image/png", data: "AAAA" },
            { type: "document", mime_type: "application/pdf", uri: "https://example.com/a.pdf" },
          ],
        },
      ],
    });
    const parts = (translated as any).contents[0].parts;
    expect(parts).toEqual([
      { text: "mira esto" },
      { inlineData: { mimeType: "image/png", data: "AAAA" } },
      { fileData: { mimeType: "application/pdf", fileUri: "https://example.com/a.pdf" } },
    ]);
  });

  it("preserves top-level thought and function_call signature", async () => {
    const { translateInteractionsBody } = await import("../plugin/request");
    const translated = translateInteractionsBody({
      input: [
        { type: "thought", signature: "sig_1", summary: [{ type: "text", text: "razono" }] },
        { type: "function_call", id: "c1", name: "read", arguments: { path: "f.txt" }, signature: "sig_2" },
      ],
    });
    const contents = (translated as any).contents;
    expect(contents[0]).toEqual({
      role: "model",
      parts: [{ thought: true, text: "razono", thoughtSignature: "sig_1" }],
    });
    expect(contents[1]).toEqual({
      role: "model",
      parts: [{ functionCall: { name: "read", args: { path: "f.txt" } }, thoughtSignature: "sig_2" }],
    });
  });

  it("flattens array function_result payloads instead of spreading numeric keys", async () => {
    const { translateInteractionsBody } = await import("../plugin/request");
    const translated = translateInteractionsBody({
      input: [
        {
          type: "function_result",
          call_id: "c1",
          name: "read",
          result: [{ type: "text", text: "linea 1" }, { type: "text", text: "linea 2" }],
        },
      ],
    });
    const resp = (translated as any).contents[0].parts[0].functionResponse.response;
    expect(resp).toEqual({ result: "linea 1\nlinea 2" });
  });
});

describe("cloudCodeStreamToInteractionsStream", () => {
  it("streams chunks incrementally across split byte boundaries", async () => {
    const encoder = new TextEncoder();
    const mid = Math.floor(textBody.length / 2);
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(textBody.slice(0, mid)));
        controller.enqueue(encoder.encode(textBody.slice(mid)));
        controller.close();
      },
    });
    const translated = cloudCodeStreamToInteractionsStream(source, { interactionId: "s1" });
    const full = await new Response(translated).text();
    const out = frames(full);
    expect(out[0]?.event_type).toBe("interaction.created");
    expect(out.some((f) => f.event_type === "step.delta" && f.delta?.text === "Listo. ")).toBe(true);
    expect(out.at(-1)?.event_type).toBe("interaction.completed");
  });
});
