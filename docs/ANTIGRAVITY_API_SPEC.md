# Antigravity Unified Gateway API Specification

**Version:** 1.0
**Last Updated:** December 13, 2025
**Status:** Verified by Direct API Testing

---

## Overview

Antigravity is Google's **Unified Gateway API** for accessing multiple AI models (Claude, Gemini, GPT-OSS) through a single, consistent Gemini-style interface. It is NOT the same as Vertex AI's direct model APIs.

### Key Characteristics

- **Single API format** for all models (Gemini-style)
- **Project-based access** via Google Cloud authentication
- **Internal routing** to model backends (Vertex AI for Claude, Gemini API for Gemini)
- **Unified response format** (`candidates[]` structure for all models)

---

## Endpoints

| Environment | URL | Status |
|-------------|-----|--------|
| **Daily (Sandbox)** | `https://daily-cloudcode-pa.sandbox.googleapis.com` | Active |
| **Production** | `https://cloudcode-pa.googleapis.com` | Active |
| **Autopush (Sandbox)** | `https://autopush-cloudcode-pa.sandbox.googleapis.com` | Unavailable |

### API Actions

| Action | Path | Description |
|--------|------|-------------|
| Generate Content | `/v1internal:generateContent` | Non-streaming request |
| Stream Generate | `/v1internal:streamGenerateContent?alt=sse` | Streaming (SSE) request |
| Load Code Assist | `/v1internal:loadCodeAssist` | Project discovery and tier (`currentTier`, `paidTier`) |
| Onboard User | `/v1internal:onboardUser` | User onboarding |
| Available Models | `/v1internal:fetchAvailableModels` | Per-account catalog: ids, limits, `quotaInfo`, tiered ids |
| Quota Summary | `/v1internal:retrieveUserQuotaSummary` | Per-account quota groups and windows |

---

## Authentication

### OAuth 2.0 Setup

```
Authorization URL: https://accounts.google.com/o/oauth2/auth
Token URL: https://oauth2.googleapis.com/token
```

### Required Scopes

```
https://www.googleapis.com/auth/cloud-platform
https://www.googleapis.com/auth/userinfo.email
https://www.googleapis.com/auth/userinfo.profile
https://www.googleapis.com/auth/cclog
https://www.googleapis.com/auth/experimentsandconfigs
```

### Required Headers

Measured 2026-11-27 against an authenticated `agy` 1.5.18: the CLI sends only
the bearer token, JSON content type and its client signature. Anything else is
added by the HTTP stack, not by the client.

```http
Authorization: Bearer {access_token}
Content-Type: application/json
User-Agent: antigravity/cli/<version> (aidev_client; os_type=linux; arch=amd64; cl=<build>; auth_method=consumer)
```

Do **not** send `x-goog-api-key`, `x-goog-user-project`, `X-Goog-Api-Client` or
`Client-Metadata` on inference requests. The first two make the backend reject
the request with `400 API_KEY_INVALID` / project checks, and the last two are
artifacts of the old Electron-style client that the backend no longer expects.
The plugin strips them defensively.

For streaming requests, the plugin also sends:
```http
Accept: text/event-stream
```
The CLI omits it and relies on `?alt=sse`; both are accepted.

---

## Client Signature (CLI User-Agent)

Every model is served only to the official Antigravity **CLI** signature. Requests carry:

```http
User-Agent: antigravity/cli/<version> (aidev_client; os_type=linux; arch=amd64; cl=<build>; auth_method=consumer)
```

The generic Electron-style UA (`Antigravity/<version> ...`) is no longer accepted. Measured 2026-11-07 on a three-account pool, for `claude-sonnet-4-6`, `claude-sonnet-5-5`, `gemini-3.8-flash` and `gemini-4-argon-*`: the generic UA returns **HTTP 200** with the body *"This version of Antigravity is no longer supported. Please download and install the latest version..."* instead of an answer. Because it is a `200` with text, it looks like a successful turn in the client, which is worse than the old `404 NOT_FOUND` those Gemini models returned in the same situation. Sending the CLI UA for the same requests returns content.

The IDE-style version (`Antigravity/<version>`) is still resolved from the IDE auto-updater, but it is no longer used for content requests.

**Version and build id travel together.** `cl` is not shared across releases: each
CLI build reports its own number. The plugin keeps one table
(`ANTIGRAVITY_CLI_BUILDS` in `src/constants.ts`) and derives both halves from the
same entry:

| CLI version | `cl` |
|---|---|
| `1.5.24` | `1035940972` |
| `1.5.22` | `1034017464` |
| `1.5.18` | `1030252320` |
| `1.5.17` | `4823843970351104` |
| `1.5.14` | `1027820220` |
| `1.5.8` | `962369648` |

Since 1.5.19 the `cl` is **not** the number in the release artifact path: 1.5.24
ships as `1.5.24-5270640559783936` but reports `cl=1035940972` in the User-Agent.
Read it off a live authenticated request, not off the download URL.

`<version>` is resolved at plugin startup from the CLI auto-updater endpoint
(`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app`),
falling back to `ANTIGRAVITY_CLI_VERSION_FALLBACK` when unreachable. If the
updater announces a version whose build id is not in the table, the plugin
ignores it on purpose: a mismatched pair (new version, old `cl`) is a signature
no real client emits. Update the table when a new release appears; that is the
one-line change.

Two things measured against `agy` 1.5.3 (2026-11-08) that are worth writing down before someone "fixes" them:

- **A stale `cl` is not free forever.** The 1.5.3 binary built its UA with `cl=1012564305`, and the backend accepted the older `cl=962369648` for a while, which is why the plugin sat on that pair long after it stopped being accurate. That grace is not a guarantee: every release gets a new build id, and the backend can start refusing old ones. Keep the table current (it now carries 1.5.18) and verify with a live request when you touch it.
- **Deep-reasoning models can take longer than a minute to emit the first response header.** The 1.5.3 client retries when a request fails with `http2: timeout awaiting response headers` before any SSE chunk arrives. A fetch layer that aborts at 60 s will surface a timeout where the model was about to answer; keep the retry, or keep the timeout above the model's time-to-first-header.

The web changelog is not the source of truth for this: at 2026-11-08 it documented up to 1.5.1 while 1.5.3 was already rolled out to 100% through the auto-updater. Read the updater endpoint. The IDE-style version (`Antigravity/<version>`) is resolved the same way from the IDE auto-updater endpoint.

---

## Available Models

| Model Name | Model ID | Type | Status |
|------------|----------|------|--------|
| Claude Sonnet 4.6 | `claude-sonnet-4-6` | Anthropic | **Decommissioned (measured 2026-12-04).** On an account with the 5.5 grant it answers `200` whose only text is "Claude Sonnet 4.6 is no longer available. Please switch to Claude Sonnet 5.5."; on accounts without the grant it answers `404`. Kept registered for backward-compatible configs. |
| Claude Opus 4.6 Thinking | `claude-opus-4-6-thinking` | Anthropic | **Decommissioned (measured 2026-12-04)**, same notice pointing at Opus 5.5. Kept registered for backward-compatible configs. |
| Gemini 3.8 Flash (Low / Medium / High) | `gemini-3.8-flash-tiered` | Google | Verified. The per-tier ids `gemini-3.8-flash-{low,medium,high}` were **retired on 2026-12-04** and answer `404 NOT_FOUND`; the model is one id and the level travels in `thinkingConfig.thinkingLevel`. |
| GPT-OSS 120B Medium | `gpt-oss-120b-medium` | Other | **`404 NOT_FOUND` on every tested account (2026-12-04).** Still registered so existing configs keep loading; do not expect it to answer. |
| Gemini 4 (Argon) | `gemini-4-argon-{low,medium,high}` | Google | Grant is **per account**, not by plan name: `1,048,576` / `65,536` tokens, own weekly bucket (`gemini-argon-wtu-weekly`). Requires the CLI User-Agent. |
| Gemini 4 (Hydrogen) | `gemini-4-hydrogen-{low,medium,high,xhigh}` | Google | Universal `agy` default (`1,048,576` / `262,144` tokens). Verified with `thinkingConfig` across `low`/`high`/`xhigh` (`includeThoughts: true`, `thinkingLevel`). `gemini-4-hydrogen-sonar` is an internal Policy Guardian monitor (`severe_internal_risks_agy`), absent from `agentModelSorts` and blocked from user discovery. |
| Gemini 4 (Carbon) | `gemini-4-carbon-{low,medium,high}` | Google | Observed in `agentModelSorts` / `groupedModels` on full-entitlement accounts (`1,048,576` / `262,144` tokens); `-disabled` on regular consumer accounts. |
| Gemini 4 (Neon) | `gemini-4-neon-{low,medium,high,xhigh}` | Google | Observed in `agentModelSorts` / `groupedModels` on full-entitlement accounts (`1,048,576` / `262,144` tokens); `-disabled` on regular consumer accounts. |
| Claude Sonnet / Opus 5.5 | `claude-sonnet-5-5-{low,medium,high}`, `claude-opus-5-5-{low,medium,high}` | Anthropic (Vertex) | Per-account grant (`1,000,000` / `128,000` tokens). Non-entitled accounts keep Claude 4.6 quota. |

> Gemini 3.7 Flash, 3.6 Flash and 3.1 Pro were reachable from consumer plans until **2026-10-13**, when they moved to Ultra / Enterprise-only. Their backend resolvers are retained for future / Enterprise use but they are no longer registered as selectable models.

### Quota Buckets

Measured 2026-10-31 on a three-account pool. Every account reports its own groups;
the ids and windows are independent of each other.

| Group (`displayName`) | Bucket ids | Window | Notes |
|---|---|---|---|
| `Gemini Models` | `gemini-5h`, `gemini-weekly` | 5h + weekly | Gemini Flash/Pro. Shared by 3.8 Flash; a `-disabled` placeholder model carries no `quotaInfo`. |
| `Claude and GPT models` | `3p-5h`, `3p-weekly` | 5h + weekly | One quota for the whole third-party family: Claude 4.6, Claude 5.5 and GPT-OSS. A Free account can have quota here and still lack 5.5. |
| `Gemini 4 Argon` | `gemini-argon-wtu-weekly` | weekly only | Only present for accounts with the grant. |

Argon is **not** billed against the Gemini bucket: two 32k-token Argon calls moved
`gemini-argon-wtu-weekly` from 98.75067% to 97.75066% while `gemini-weekly` and
`gemini-5h` stayed byte-identical. Each bucket anchors its own reset when it is first
used, so the 5h and weekly resets of different families do not line up.

`fetchAvailableModels` exposes the same numbers per model in `quotaInfo`, which is how
the plugin maps a model to its bucket without guessing from the name.

---

## Request Format

### Basic Structure

```json
{
  "project": "{project_id}",
  "model": "{model_id}",
  "request": {
    "contents": [...],
    "generationConfig": {...},
    "systemInstruction": {...},
    "tools": [...]
  },
  "userAgent": "antigravity",
  "requestType": "agent",
  "requestId": "agent/{conversation_id}/{turn_epoch_ms}/{turn_id}/1"
}
```

`requestId` follows the CLI shape `agent/<uuid>/<epoch_ms>/<uuid>/1`. The older
`agent-<uuid>` form is still accepted; the plugin emits the CLI form since 2.9.14.

### Thinking Level Encoding (measured 2026-12-04, `agy` 1.5.24)

The CLI sends the enum spelling in **upper case** and encodes `xhigh` as the
**number** `100`, not as a string:

```json
{"includeThoughts": true, "thinkingLevel": "HIGH"}
{"includeThoughts": true, "thinkingLevel": 100}
```

Captured on `gemini-4-hydrogen-high`, `gemini-4-hydrogen-xhigh`,
`gemini-4-neon-high` and `claude-sonnet-5-5-high`. The backend also accepts the
lower-case string form, but the plugin emits the client's own encoding so the
signature matches what Antigravity actually puts on the wire.

### Contents Array (REQUIRED)

**IMPORTANT: Must use Gemini-style format. Anthropic-style `messages` array is NOT supported.**

```json
{
  "contents": [
    {
      "role": "user",
      "parts": [
        { "text": "Your message here" }
      ]
    },
    {
      "role": "model",
      "parts": [
        { "text": "Assistant response" }
      ]
    }
  ]
}
```

#### Role Values
- `user` - Human/user messages
- `model` - Assistant responses (NOT `assistant`)

### Generation Config

```json
{
  "generationConfig": {
    "maxOutputTokens": 1000,
    "temperature": 0.7,
    "topP": 0.95,
    "topK": 40,
    "stopSequences": ["STOP"],
    "thinkingConfig": {
      "thinkingBudget": 8000,
      "includeThoughts": true
    }
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `maxOutputTokens` | number | Maximum tokens in response |
| `temperature` | number | Randomness (0.0 - 2.0) |
| `topP` | number | Nucleus sampling threshold |
| `topK` | number | Top-K sampling |
| `stopSequences` | string[] | Stop generation triggers |
| `thinkingConfig` | object | Extended thinking config |

### System Instructions

**Must be an object with `parts`, NOT a plain string.**

```json
// CORRECT
{
  "systemInstruction": {
    "parts": [
      { "text": "You are a helpful assistant." }
    ]
  }
}

// WRONG - Will return 400 error
{
  "systemInstruction": "You are a helpful assistant."
}
```

### Tools / Function Calling

```json
{
  "tools": [
    {
      "functionDeclarations": [
        {
          "name": "get_weather",
          "description": "Get weather for a location",
          "parameters": {
            "type": "object",
            "properties": {
              "location": {
                "type": "string",
                "description": "City name"
              }
            },
            "required": ["location"]
          }
        }
      ]
    }
  ]
}
```


### Google Search Grounding

Gemini models support Google Search grounding, but **it cannot be combined with function declarations** in the same request. This plugin implements a dedicated `google_search` tool that makes separate API calls.

#### How the `google_search` Tool Works

The model can call `google_search(query, urls?, thinking?)` which:
1. Makes a **separate API call** to Antigravity with only `{ googleSearch: {} }` (no function declarations)
2. Parses the `groundingMetadata` from the response
3. Returns formatted markdown with sources and citations

**Tool Parameters:**
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | string | | The search query or question |
| `urls` | string[] | | URLs to analyze (adds `urlContext` tool) |
| `thinking` | boolean | | Enable deep thinking (default: true) |

**Example Response:**
```markdown
## Search Results

Spain won Euro 2024, defeating England 2-1 in the final...

### Sources
- [UEFA Euro 2024](https://uefa.com/...)
- [Al Jazeera](https://aljazeera.com/...)

### Search Queries Used
- "UEFA Euro 2024 winner"
```

#### Raw API Format (for reference)

The underlying API uses these tool formats:

**New API (Gemini 2.0+ / Gemini 3):**
```json
{
  "tools": [
    { "googleSearch": {} }
  ]
}
```

**Legacy API (Gemini 1.5 only - deprecated):**
```json
{
  "tools": [
    {
      "googleSearchRetrieval": {
        "dynamicRetrievalConfig": {
          "mode": "MODE_DYNAMIC",
          "dynamicThreshold": 0.3
        }
      }
    }
  ]
}
```

**Response includes `groundingMetadata`:**
```json
{
  "groundingMetadata": {
    "webSearchQueries": ["query1", "query2"],
    "searchEntryPoint": { "renderedContent": "..." },
    "groundingChunks": [{ "web": { "uri": "...", "title": "..." } }],
    "groundingSupports": [{ "segment": {...}, "groundingChunkIndices": [...] }]
  }
}
```

> **Important:** `googleSearch` and `urlContext` tools **cannot be combined with `functionDeclarations`** in the same request. This is why the plugin uses a separate API call.
```

### Function Name Rules

| Rule | Description |
|------|-------------|
| First character | Must be a letter (a-z, A-Z) or underscore (_) |
| Allowed characters | `a-zA-Z0-9`, underscores (`_`), dots (`.`), colons (`:`), dashes (`-`) |
| Max length | 64 characters |
| Not allowed | Slashes (`/`), spaces, other special characters |

**Examples:**
- `get_weather` - Valid
- `mcp:mongodb.query` - Valid (colons and dots allowed)
- `read-file` - Valid (dashes allowed)
- `mcp/query` - Invalid (slashes not allowed)
- `123_tool` - Invalid (must start with letter or underscore)

### JSON Schema Support

| Feature | Status | Notes |
|---------|--------|-------|
| `type` | Supported | `object`, `string`, `number`, `integer`, `boolean`, `array` |
| `properties` | Supported | Object properties |
| `required` | Supported | Required fields array |
| `description` | Supported | Field descriptions |
| `enum` | Supported | Enumerated values |
| `items` | Supported | Array item schema |
| `anyOf` | Supported | Converted to `any_of` internally |
| `allOf` | Supported | Converted to `all_of` internally |
| `oneOf` | Supported | Converted to `one_of` internally |
| `additionalProperties` | Supported | Additional properties schema |
| `const` | NOT Supported | Use `enum: [value]` instead |
| `$ref` | NOT Supported | Inline the schema instead |
| `$defs` / `definitions` | NOT Supported | Inline definitions instead |
| `$schema` | NOT Supported | Strip from schema |
| `$id` | NOT Supported | Strip from schema |
| `default` | NOT Supported | Strip from schema |
| `examples` | NOT Supported | Strip from schema |
| `title` (nested) | Caution | May cause issues in nested objects |

**IMPORTANT:** The following features will cause a 400 error if sent to the API:
- `const` - Convert to `enum: [value]` instead
- `$ref` / `$defs` - Inline the schema definitions
- `$schema` / `$id` - Strip these metadata fields
- `default` / `examples` - Strip these documentation fields

```json
// WRONG - Will return 400 error
{ "type": { "const": "email" } }

// CORRECT - Use enum instead
{ "type": { "enum": ["email"] } }
```

**Note:** The plugin automatically handles these conversions via the `schema-transform.ts` module.

---

## Response Format

### Non-Streaming Response

```json
{
  "response": {
    "candidates": [
      {
        "content": {
          "role": "model",
          "parts": [
            { "text": "Response text here" }
          ]
        },
        "finishReason": "STOP"
      }
    ],
    "usageMetadata": {
      "promptTokenCount": 16,
      "candidatesTokenCount": 4,
      "totalTokenCount": 20
    },
    "modelVersion": "claude-sonnet-4-6",
    "responseId": "msg_vrtx_..."
  },
  "traceId": "abc123..."
}
```

### Streaming Response (SSE)

Content-Type: `text/event-stream`

```
data: {"response": {"candidates": [{"content": {"role": "model", "parts": [{"text": "Hello"}]}}], "usageMetadata": {...}, "modelVersion": "...", "responseId": "..."}, "traceId": "..."}

data: {"response": {"candidates": [{"content": {"role": "model", "parts": [{"text": " world"}]}, "finishReason": "STOP"}], "usageMetadata": {...}}, "traceId": "..."}

```

### Response Fields

| Field | Description |
|-------|-------------|
| `response.candidates` | Array of response candidates |
| `response.candidates[].content.role` | Always `"model"` |
| `response.candidates[].content.parts` | Array of content parts |
| `response.candidates[].finishReason` | `STOP`, `MAX_TOKENS`, `OTHER` |
| `response.usageMetadata.promptTokenCount` | Input tokens |
| `response.usageMetadata.candidatesTokenCount` | Output tokens |
| `response.usageMetadata.totalTokenCount` | Total tokens |
| `response.usageMetadata.thoughtsTokenCount` | Thinking tokens (Gemini) |
| `response.modelVersion` | Actual model used |
| `response.responseId` | Request ID (format varies by model) |
| `traceId` | Trace ID for debugging |

### Response ID Formats

| Model Type | Format | Example |
|------------|--------|---------|
| Claude | `msg_vrtx_...` | `msg_vrtx_01UDKZG8PWPj9mjajje8d7u7` |
| Gemini | Base64-like | `ypM9abPqFKWl0-kPvamgqQw` |
| GPT-OSS | Base64-like | `y5M9aZaSKq6z2roPoJ7pEA` |

---

## Function Call Response

When the model wants to call a function:

```json
{
  "response": {
    "candidates": [
      {
        "content": {
          "role": "model",
          "parts": [
            {
              "functionCall": {
                "name": "get_weather",
                "args": {
                  "location": "Paris"
                },
                "id": "toolu_vrtx_01PDbPTJgBJ3AJ8BCnSXvUqk"
              }
            }
          ]
        },
        "finishReason": "OTHER"
      }
    ]
  }
}
```

### Providing Function Results

```json
{
  "contents": [
    { "role": "user", "parts": [{ "text": "What's the weather?" }] },
    { "role": "model", "parts": [{ "functionCall": { "name": "get_weather", "args": {...}, "id": "..." } }] },
    { "role": "user", "parts": [{ "functionResponse": { "name": "get_weather", "id": "...", "response": { "temperature": "22C" } } }] }
  ]
}
```

---

## Thinking / Extended Reasoning

### Thinking Config

For thinking-capable models (`*-thinking`), use:

```json
{
  "generationConfig": {
    "maxOutputTokens": 10000,
    "thinkingConfig": {
      "thinkingBudget": 8000,
      "includeThoughts": true
    }
  }
}
```

**IMPORTANT: `maxOutputTokens` must be GREATER than `thinkingBudget`**

### Thinking Response (Gemini)

Gemini models return thinking with signatures:

```json
{
  "parts": [
    {
      "thoughtSignature": "ErADCq0DAXLI2nx...",
      "text": "Let me think about this..."
    },
    {
      "text": "The answer is..."
    }
  ]
}
```

### Thinking Response (Claude)

Claude thinking models may include `thought: true` parts:

```json
{
  "parts": [
    {
      "thought": true,
      "text": "Reasoning process...",
      "thoughtSignature": "..."
    },
    {
      "text": "Final answer..."
    }
  ]
}
```

---

## Error Responses

### Error Structure

```json
{
  "error": {
    "code": 400,
    "message": "Error description",
    "status": "INVALID_ARGUMENT",
    "details": [...]
  }
}
```

### Common Error Codes

| Code | Status | Description |
|------|--------|-------------|
| 400 | `INVALID_ARGUMENT` | Invalid request format |
| 401 | `UNAUTHENTICATED` | Invalid/expired token |
| 403 | `PERMISSION_DENIED` | No access to resource |
| 404 | `NOT_FOUND` | Model not found |
| 429 | `RESOURCE_EXHAUSTED` | Rate limit exceeded |

### Rate Limit Response

```json
{
  "error": {
    "code": 429,
    "message": "You have exhausted your capacity on this model. Your quota will reset after 3s.",
    "status": "RESOURCE_EXHAUSTED",
    "details": [
      {
        "@type": "type.googleapis.com/google.rpc.RetryInfo",
        "retryDelay": "3.957525076s"
      }
    ]
  }
}
```

---

## NOT Supported

The following Anthropic/Vertex AI features are **NOT supported**:

| Feature | Error |
|---------|-------|
| `anthropic_version` | Unknown field |
| `messages` array | Unknown field |
| `max_tokens` | Unknown field |
| Plain string `systemInstruction` | Invalid value |
| `system_instruction` (snake_case at root) | Unknown field |
| JSON Schema `const` | Unknown field (use `enum: [value]`) |
| JSON Schema `$ref` | Not supported (inline instead) |
| JSON Schema `$defs` | Not supported (inline instead) |
| Tool names with `/` | Invalid (use `_` or `:` instead) |
| Tool names starting with digit | Invalid (must start with letter/underscore) |

---

## Complete Request Example

```json
{
  "project": "my-project-id",
  "model": "claude-sonnet-4-6",
  "request": {
    "contents": [
      {
        "role": "user",
        "parts": [
          { "text": "Hello, how are you?" }
        ]
      }
    ],
    "systemInstruction": {
      "parts": [
        { "text": "You are a helpful assistant." }
      ]
    },
    "generationConfig": {
      "maxOutputTokens": 1000,
      "temperature": 0.7
    }
  },
  "userAgent": "antigravity",
  "requestType": "agent",
  "requestId": "agent/3f6e0c1a-8f2b-4f0e-9a53-2b1c7d4e5f60/1795798847406/bf0f4456-242d-486c-bdf4-ac60e5ed6d97/1"
}
```

---

## Response Headers

| Header | Description |
|--------|-------------|
| `x-cloudaicompanion-trace-id` | Trace ID for debugging |
| `server-timing` | Request duration |

---

## Comparison: Antigravity vs Vertex AI Anthropic

| Feature | Antigravity | Vertex AI Anthropic |
|---------|-------------|---------------------|
| Endpoint | `daily-cloudcode-pa.googleapis.com` (fallbacks: prod, sandbox) | `aiplatform.googleapis.com` |
| Request format | Gemini-style `contents` | Anthropic `messages` |
| `anthropic_version` | Not used | Required |
| Model names | Simple (`claude-sonnet-4-6`) | Versioned (`claude-4-5@date`) |
| Response format | `candidates[]` | Anthropic `content[]` |
| Multi-model support | Yes (Claude, Gemini, etc.) | Anthropic only |

---

## Changelog

- **2026-12-04**: `gemini-3.8-flash-{low,medium,high}` retired by the backend (now `404 NOT_FOUND`) in favour of a single `gemini-3.8-flash-tiered` with the level in `thinkingConfig`. CLI signature moved to `1.5.24` / `cl=1035940972`, and the `cl` stopped matching the release artifact path. Documented the CLI's `thinkingLevel` encoding (upper-case enum, `xhigh` as `100`).
- **2026-11-29**: Mirrored `agy` CLI selectable inventory (`agentModelSorts` / `groupedModels`), excluded internal monitor/worker/orchestrator ids (`gemini-4-hydrogen-sonar`, `gemini-flash-worker-agy`, `gemini-pro-orchestrator*`), updated measured token limits (`1M/262k` for Hydrogen/Carbon/Neon, `1M/128k` for Claude 5.5, `131k/32k` for GPT-OSS 120B), and added Gemini 4 `thinkingConfig.thinkingLevel` emission.
- **2026-11-27**: Verified against an authenticated `agy` 1.5.18 capture. CLI signature moved to `1.5.18` / `cl=1030252320` with a version-to-build table, `requestId` documented in the CLI shape, headers section corrected (no `x-goog-*`/`Client-Metadata` on inference), Hydrogen added.
- **2025-12-14**: Added function calling quirks, JSON Schema support matrix, tool name rules
- **2025-12-13**: Initial specification based on direct API testing
