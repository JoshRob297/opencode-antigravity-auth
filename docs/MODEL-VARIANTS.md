# Model Variants

OpenCode's variant system lets you configure the thinking budget dynamically without defining separate models for each thinking level.

---

## How Variants Work

When you define a model with `variants`, OpenCode shows variant options in the model picker. Selecting a variant passes the `providerOptions` to the plugin, which extracts the thinking configuration.

> **OpenCode v2:** the variant settings you register on the model (`Model.Variant.settings`) are not forwarded to an OAuth/http-hook provider. The plugin reads `model.variant` from the session `context` hook instead and maps it to `options.thinkingConfig` before dispatch. Without that bridge, every request silently fell back to the lowest tier (2.5.4).

```bash
opencode run "Hello" --model=google/antigravity-claude-opus-4-6-thinking --variant=max
```

---

## Variant Configuration

Define variants in your model configuration:

```json
{
  "antigravity-claude-opus-4-6-thinking": {
    "name": "Claude Opus 4.6 Thinking",
    "limit": { "context": 200000, "output": 64000 },
    "modalities": { "input": ["text", "image", "pdf"], "output": ["text"] },
    "variants": {
      "low": { "thinkingConfig": { "thinkingBudget": 8192 } },
      "max": { "thinkingConfig": { "thinkingBudget": 32768 } }
    }
  }
}
```

---

## Supported Variant Formats

The plugin accepts different variant formats depending on the model family:

| Model Family | Variant Format | Example |
|--------------|----------------|---------|
| **Claude** | `thinkingConfig.thinkingBudget` | `{ "thinkingConfig": { "thinkingBudget": 8192 } }` |
| **Gemini 3** | `thinkingLevel` | `{ "thinkingLevel": "high" }` |
| **Gemini 4** | `thinkingLevel` | `{ "thinkingLevel": "high" }` |
| **Gemini 2.5** | `thinkingConfig.thinkingBudget` | `{ "thinkingConfig": { "thinkingBudget": 8192 } }` |

---

## Gemini 4 Thinking Levels

Gemini 4 backend IDs carry the thinking tier as a suffix (`gemini-4-hydrogen-high`,
`gemini-4-neon-xhigh`, `gemini-4-carbon-medium`). The plugin maps the selected variant
onto the suffixed backend ID and sends `thinkingConfig` with `includeThoughts: true` and
`thinkingLevel` (`low`, `medium`, `high`, or `xhigh`), matching `agy` CLI.

- A `thinkingLevel` from a variant or `providerOptions.google` takes priority over a suffix.
- `thinkingBudget: 28672` (`GEMINI_XHIGH_THINKING_BUDGET`) maps to `-xhigh` and `thinkingLevel: "xhigh"`.
- A legacy `thinkingBudget` does not override an explicit Gemini 4 suffix (`gemini-4-carbon-high`).
- Claude 5.5 (`claude-sonnet-5-5-*`, `claude-opus-5-5-*`) still encodes the tier in the
  backend id only and never receives a Gemini-style `thinkingLevel`.

---

## Gemini 3 Thinking Levels

Gemini 3 models use string-based thinking levels. Available levels differ by model:

| Level | Flash | Pro | Description |
|-------|-------|-----|-------------|
| `minimal` | | | Minimal thinking, lowest latency |
| `low` | | | Light thinking |
| `medium` | | | Balanced thinking |
| `high` | | | Maximum thinking (default) |

> **Note:** The API rejects invalid levels (e.g., `"minimal"` on Pro). Configure variants accordingly.

### Gemini 3.8 Flash Example

```json
{
  "antigravity-gemini-3.8-flash": {
    "name": "Gemini 3.8 Flash (Antigravity)",
    "limit": { "context": 1048576, "output": 65536 },
    "modalities": { "input": ["text", "image", "pdf"], "output": ["text"] },
    "variants": {
      "low": { "thinkingLevel": "low" },
      "medium": { "thinkingLevel": "medium" },
      "high": { "thinkingLevel": "high" }
    }
  }
}
```

> **Note (2026-10-13):** Gemini 3.7 Flash, Gemini 3.6 Flash and Gemini 3.1 Pro moved to **Google AI Ultra / Enterprise-only** and are no longer registered by this plugin for consumer plans. Gemini 3.8 Flash is the only Gemini model available on consumer plans.
>
## Families are learned, not listed

Discovery groups the catalog by structure, not by name: ids that share a base and differ
only by a thinking suffix (`hyperion-minimal`, `hyperion-low`, ...) become one entry with a
variant per suffix, and the request path builds `family-<tier>` from what discovery
recorded. The suffix vocabulary is the backend's, so a tier that did not exist when this
plugin was built works the day an account lists it.

Two guards keep it forward-only. A versioned line (`gemini-3.5-flash`, `claude-opus-4-6`)
still has to be newer than the curated floor. And an unknown suffix is only read as a tier
when the catalog also lists the plain base, so `gemini-2.5-flash` and `gemini-2.5-pro`
never collapse into one model with `flash` and `pro` variants.

> **Gemini 4 ("Argon") needs no plugin release.** Its ids are `gemini-4-argon-{low,medium,high}` and the grant is **per account** (measured 2026-10-31: a `free-tier` account had it, other accounts only received the `gemini-4-argon-disabled` placeholder). It is deliberately not in the curated catalog: enable [`model_discovery`](CONFIGURATION.md#model-discovery) and one `antigravity-gemini-4-argon` entry with `low`/`medium`/`high` variants is registered for the accounts that have it. Requests must carry the CLI User-Agent, which the plugin sets automatically.

### Canonical id vs `-tiered` and `xhigh` round-trip

- **Canonical name wins over `-tiered`:** when the backend lists both `family-<tier>` and `family-tiered-<tier>` (or `family-<tier>-tiered`, such as `gemini-4-hydrogen-high` alongside `gemini-4-hydrogen-tiered-high`), `familyIdOf` and `isCoveredByCuratedCatalog` strip `-tiered` and tier suffixes to a fixed point regardless of suffix order so discovery produces a single entry (`antigravity-gemini-4-hydrogen`) instead of a duplicate `-tiered` row. On the request path, the plain canonical id without `-tiered` (`gemini-4-hydrogen-<tier>`) is preferred over the `-tiered` deployment.
- **`xhigh` uses a dedicated `thinkingBudget` round-trip:** OpenCode's `ModelThinkingLevel` cannot express `xhigh`, so Gemini families that advertise `-xhigh` declare that variant as `thinkingConfig: { thinkingBudget: 28672 }` (`GEMINI_XHIGH_THINKING_BUDGET`, distinct from `high` = `24576` and Claude `max` = `32768`), ordered directly above `high`, and the request resolver maps `28672` unambiguously back to `-xhigh`.

---

## Claude Thinking Budget

Claude models use token-based thinking budgets (in tokens):

| Variant | Budget | Description |
|---------|--------|-------------|
| `low` | 8192 | Light thinking |
| `max` | 32768 | Maximum thinking |

### Claude Example

```json
{
  "antigravity-claude-opus-4-6-thinking": {
    "name": "Claude Opus 4.6 Thinking (Antigravity)",
    "limit": { "context": 200000, "output": 64000 },
    "modalities": { "input": ["text", "image", "pdf"], "output": ["text"] },
    "variants": {
      "low": { "thinkingConfig": { "thinkingBudget": 8192 } },
      "max": { "thinkingConfig": { "thinkingBudget": 32768 } }
    }
  }
}
```

You can define custom budgets:

```json
{
  "variants": {
    "minimal": { "thinkingConfig": { "thinkingBudget": 4096 } },
    "low": { "thinkingConfig": { "thinkingBudget": 8192 } },
    "medium": { "thinkingConfig": { "thinkingBudget": 16384 } },
    "high": { "thinkingConfig": { "thinkingBudget": 24576 } },
    "max": { "thinkingConfig": { "thinkingBudget": 32768 } }
  }
}
```

---

## Legacy Budget Format (Deprecated)

For Gemini 3 models, the old `thinkingBudget` format is still supported but deprecated:

| Budget Range | Maps to Level |
|--------------|---------------|
| ≤ 8192 | low |
| ≤ 16384 | medium |
| > 16384 | high |

**Recommended:** Use `thinkingLevel` directly for Gemini 3 models.

---

## Tier-Suffixed Names

Tier-suffixed model names are still accepted:

- `antigravity-claude-opus-4-6-thinking-low`
- `antigravity-claude-opus-4-6-thinking-medium`
- `antigravity-claude-opus-4-6-thinking-high`
- `antigravity-gemini-3.8-flash-low`
- `antigravity-gemini-3.8-flash-medium`
- `antigravity-gemini-3.8-flash-high`

Field names are unchanged for 3.8 Flash: the tier kept moving in a variant, but
since 2026-12-04 the backend serves the model as one `gemini-3.8-flash-tiered` id
and reads the level from `thinkingConfig.thinkingLevel`. `-low` / `-medium` /
`-high` still resolve, they just map onto that single id plus the matching level
instead of three separate backend ids. The tier is no longer part of the request
model name, so anything comparing backend ids should expect
`gemini-3.8-flash-tiered` for every level.

However, **we recommend using simplified model names with variants** for:

- **Cleaner model picker** — 7 models instead of 12+
- **Simpler config** — No need to configure both `antigravity-` and `-preview` versions
- **Automatic quota routing** — Plugin handles model name transformation
- **Flexible budgets** — Define any budget, not just preset tiers
- **Future-proof** — Works with OpenCode's native variant system

---

## Benefits of Variants

| Before (tier-suffixed) | After (variants) |
|------------------------|------------------|
| 12+ separate models | 4 models with variants |
| Fixed thinking budgets | Customizable budgets |
| Cluttered model picker | Clean model picker |
| Hard to add new tiers | Easy to add new variants |
