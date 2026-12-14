# Antigravity Auth — Archived

**Google Antigravity OAuth plugin for OpenCode.** Continuation of the stalled [NoeFabris](https://github.com/NoeFabris/opencode-antigravity-auth) project: the same plugin, actively maintained.

> [!WARNING]
> **ARCHIVED on 2026-12-14. Not recommended for use.**
>
> This plugin is no longer maintained. Google has repeatedly suspended, banned, or forced
> interactive verification on accounts used through this proxy (Terms of Service), and the
> risk is account-level, not theoretical: two of the three accounts used for testing were
> blocked at different points.
>
> Google now offers Antigravity models through **Ultra plans in OpenCode**, and an official
> integration is expected. Use the official provider instead of this proxy.
>
> The repository stays public as a reference (and because it documents the API contract and
> the failure modes), but it is read-only: no issues, PRs, or releases will be accepted.

**English** | [Español](README.es.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![CI](https://github.com/JoshRob297/opencode-antigravity-auth/actions/workflows/ci.yml/badge.svg)](https://github.com/JoshRob297/opencode-antigravity-auth/actions/workflows/ci.yml)

> [!NOTE]
> **Community Revival & Extended Edition**: This repository is an active, open-source continuation of the archived project by [NoeFabris](https://github.com/NoeFabris/opencode-antigravity-auth) (and earlier work by [@jenslys](https://github.com/jenslys) and [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)). It fixes critical upstream bugs and unlocks the newest Google Antigravity models.

> [!IMPORTANT]
> **Project Status (October 2026) - measured, not assumed.**
> - **Retired: Gemini 4 Argon.** Kept here only as a record of how grants behave; it no longer answers (`404`). Measured 2026-10-31, when it was live: an account that `loadCodeAssist` reports as `free-tier` received the full Argon grant (`modelVersion: gemini-4-argon-trial` plus its own `Gemini 4 Argon` weekly bucket), while two other accounts only received the `gemini-4-argon-disabled` placeholder and answer `404` for the real ids. Do not infer access from the plan name: enable [`model_discovery`](#model-discovery) and confirm with `antigravity_quota`.
> - **Argon had its own quota bucket.** Two 32k-token Argon calls moved `gemini-argon-wtu-weekly` from 98.75% to 97.75% while `gemini-weekly` and `gemini-5h` did not move at all. Argon is not billed against Gemini Flash/Pro.
> - **Rotation is entitlement-aware.** Each account's model catalog is measured and cached, and selection skips accounts that provably lack the requested model, so a Neon or Claude 5.5 request never lands on an account that would answer `404`.
> - **Gemini 4 Hydrogen is the universal workhorse.** It is `agy`'s default and answers on every plan, with four thinking levels (`low` -> `xhigh`).
> - **Newer models are grant-gated, and discovery finds them.** Gemini 4 **Neon** and **Carbon** and **Claude Sonnet/Opus 5.5** appear only on the accounts that hold the grant; `model_discovery` registers them per account without waiting for a plugin release.
> - **Retired models are gone.** Claude 4.6 (Sonnet and Opus) and GPT-OSS 120B were removed by Google; Google's model selector no longer lists them. They are no longer registered, so remove them from your config if you still reference them.

---

### What this fork changes

| Upstream error / limitation (`NoeFabris` v2.1.2) | Fixed here (`v2.9.26`) |
|---|---|
| OpenCode 2.4.4 `403 ACCESS_TOKEN_SCOPE_INSUFFICIENT` on `/v1beta/interactions` | Full `google-interactions` translator (incremental SSE streaming, tools, multimodal parts, thought signatures). |
| `429 RESOURCE_EXHAUSTED` on OpenCode v2 (`tools.opencode.session_move` / identity prompt filter) | Neutralizes the blocked prompt strings automatically before sending to Cloud Code. |
| `403 PERMISSION_DENIED` (ToS suspension) misreported as quota exhausted | Detects ToS suspension, persists `suspended`, removes from rotation, and surfaces `SUSPENDED` in quota/stats. |
| Gemini 4 models missing `thinkingLevel` or returning `404` | Official `agy` CLI signature + `thinkingConfig` + `model_discovery` for Hydrogen, Neon, Carbon, Claude 5.5. |

- **OpenCode v1 and v2 in one entrypoint.** A callable v1 factory plus native v2 `.setup()`, with models, variants, tools and slash commands registered through the v2 registries.
- **Real Antigravity model catalog (strict `agy` CLI mirror).** The universal core is **Gemini 4 Hydrogen** and **Gemini 3.8 Flash**; the newest models - **Gemini 4 Neon**, **Gemini 4 Carbon** and **Claude Sonnet/Opus 5.5** - are registered by `model_discovery` from `fetchAvailableModels` using `agentModelSorts` whenever an account in the pool holds the grant, matching only what the official `agy` CLI selector exposes and excluding internal monitor/worker/orchestrator ids (`-sonar`, `worker-agy`, `gemini-pro-orchestrator*`). Retired models (Claude 4.6, GPT-OSS 120B, Argon) are not registered.
- **Official CLI client signature.** Requests present `antigravity/cli/<version> (aidev_client; ...)`, resolved at startup from the CLI auto-updater. Without it the backend answers `404 NOT_FOUND` for the newer Gemini lines - which is also why a stale signature used to look like "preview access not enabled". Version and build id come from one table (`1.5.30` / `cl=1042669935` today); a version whose build id is unknown is ignored instead of pairing a new version with an old `cl`, and `/antigravity-stats` warns when the table is behind the CLI.
- **Multi-account pool with entitlement-aware rotation.** Per-account quota, health and measured model catalog; failover on `429`, `403`, transport drops and `404` misses; account cooldowns and circuit breakers so a bad account cannot poison the pool.
- **Account-level suspension handling.** A `403 violation of Terms of Service` is not retried: the account is disabled, persisted as `suspended`, excluded from rotation, and reported as `SUSPENDED` / `(suspended)` instead of a healthy 100%.
- **Dual-window quota reporting.** `antigravity_quota` and `/antigravity-quota` show 5h and weekly windows per model family (Gemini, Claude, Gemini 4 Argon while it was live), short reset countdowns, a truthful `USABLE` flag and the measured capabilities of each account.
- **Thinking tiers and Claude signatures.** Tiered backend ids, thinking budgets for Claude, signature caching and recovery for interrupted tool loops.
- **Safety controls.** Configurable `safety_level`, plus `safety_shield` to surface and rotate on Google safety telemetry.
- **Session resilience.** Historical tool-response pruning, transport-drop circuit breaker and retry instrumentation.
- **Request hygiene.** Strips `x-api-key`/`x-goog-api-key`/`x-goog-user-project`, normalizes protobuf-incompatible tool schemas, and sanitizes payloads that the Cloud Code API rejects.

---

Enable OpenCode to authenticate against **Antigravity** (Google's IDE) via OAuth so you can use Antigravity rate limits to run **Gemini 4 Hydrogen**, **Gemini 3.8 Flash**, and the newest grant-gated models - **Gemini 4 Neon**, **Gemini 4 Carbon** and **Claude Sonnet/Opus 5.5** - with your Google credentials.

## What You Get

- **Gemini 4 Hydrogen** and **Gemini 3.8 Flash** on every plan, plus **Gemini 4 Neon**, **Gemini 4 Carbon** and **Claude Sonnet/Opus 5.5** for the accounts that are granted them (discovered per account, not hardcoded)
- **Multi-account support** — add multiple Google accounts, auto-rotates when rate-limited
- **Request Normalization & Clean Feedback** — optimized parameters prevent false-positives on development tasks; clean one-line message on filter notices
- **Slash Commands** — `/antigravity-quota` to inspect dual-window limits, `/antigravity-stats` for instant local metrics, and `/antigravity-verify [clear]` to list Google verification URLs or re-enable accounts after verifying
- **Native Tools** — `antigravity_quota`, `antigravity_stats`, and `google_search` tools registered directly in the agent runtime
- **Thinking models** — extended thinking for Claude and Gemini 3 with configurable budgets / thinking levels
- **Google Search grounding** — enable web search for Gemini models (auto or always-on)
- **Auto-recovery** — handles session errors and tool failures automatically
- **Plugin compatible** — works alongside other OpenCode plugins (oh-my-opencode, dcp, etc.)
- **Dual-Version Support** — native compatibility with both OpenCode v1 (`opencode-ai`) and OpenCode v2 (`@opencode/cli`)

---

## OpenCode v1 & v2 Architecture Compatibility

This plugin implements a polymorphic dual-compatibility entrypoint in `index.ts`:

- **OpenCode v1 (1.18.x / `opencode-ai`):**
  Loads as a callable factory function:
  ```typescript
  export default async function ({ client, directory }: PluginContext): Promise<PluginResult>
  ```
  Returns `{ auth, event, tool }` hooks with full multi-account rotation and header interception.

- **OpenCode v2 (2.0.x / `@opencode/cli`):**
  Loads as a native v2 plugin definition object:
  ```typescript
  export default {
    id: "opencode-antigravity-auth",
    setup: async (context: V2Context) => cleanup
  }
  ```
  Registers native tools (`context.tool.transform`), commands (`context.command.transform`), models (`context.model.transform`) and the **Google Antigravity OAuth integration** (`context.integration.transform`), while sharing the unified account pool and config. This makes `opencode auth login` offer `OAuth with Google (Antigravity)` and appends every newly authorized account to the multi-account rotation pool.

No configuration changes are required when transitioning between OpenCode v1 and v2.

---

<details open>
<summary><b>Terms of Service Warning — Read Before Installing</b></summary>

> [!CAUTION]
> Using this plugin (and any proxy for Antigravity) violates Google's Terms of Service. A number of users have reported their Google accounts being **banned** or **shadow-banned** (restricted access without explicit notification).
>
> **By using this plugin, you acknowledge:**
> - This is an unofficial tool not endorsed by Google
> - Your account may be suspended or permanently banned
> - You assume all risks associated with using this plugin
>
> When Google disables an account, the plugin stops retrying it and marks it `suspended`; see [Troubleshooting](docs/TROUBLESHOOTING.md#403-this-service-has-been-disabled-in-this-account-for-violation-of-terms-of-service).
>

</details>

---

## Installation

The plugin needs **neither npm nor git**. OpenCode's own installer cannot prepare git
dependencies (`git dep preparation failed`) and there is no npm package published under
this name, so installs come from the release tarball.

### Option A: The installer (Recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/JoshRob297/opencode-antigravity-auth/main/install.sh | bash
```

To pin a version instead of following the latest release:

```bash
curl -fsSL https://raw.githubusercontent.com/JoshRob297/opencode-antigravity-auth/main/install.sh | bash -s -- v2.8.1
```

It downloads the packed release, unpacks it under `~/.local/share/opencode-antigravity-auth/`
and points `plugin` / `plugins` at it — whichever key your config already uses, so the entry
works on OpenCode v1 and v2 alike. Re-run it to upgrade. `curl` and `tar` are the only
requirements. This is the copy to point at the config your agents run: it is a released
version and a `git pull` cannot leave it stale. Use Option C for a tree you edit.

### Option B: The tarball, by hand

Every release carries the packed plugin as an asset. Download
`opencode-antigravity-auth-<version>.tgz` from [Releases](../../releases), then:

```bash
mkdir -p ~/.local/share/opencode-antigravity-auth
tar -xzf opencode-antigravity-auth-2.8.1.tgz -C ~/.local/share/opencode-antigravity-auth
```

And in `~/.config/opencode/opencode.json`:

```json
{
  "plugin": ["/home/you/.local/share/opencode-antigravity-auth/package"]
}
```

OpenCode **v1 reads `plugin`, v2 reads `plugins`** — the installer detects which one you have.

### Option C: From source (Development)

```bash
git clone https://github.com/JoshRob297/opencode-antigravity-auth.git /path/to/plugin
cd /path/to/plugin && npm install && npm run build
```

Live smoke test (manual, uses your OAuth accounts, never CI):

```bash
npm run verify:live                      # first enabled account, 3 models
npm run verify:live -- --all --model gemini-3.8-flash-tiered
```

```json
{
  "plugins": ["/path/to/plugin"]
}
```

### Why not the `github:` spec?

`"plugins": ["github:JoshRob297/opencode-antigravity-auth"]` **does not install** today:
OpenCode's embedded npm ends with `git dep preparation failed`. It was reproduced on
OpenCode 1.19.5 and 2.2.6, from a clean machine, and **against the upstream repository as
well** — so it is the installer, not this package. Real npm handles the same spec without
complaint, which is why it stays documented for setups that ship a working one.

---

## Quick Start (Zero-Config in OpenCode v2)

1. **Install the plugin** — Option A above:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/JoshRob297/opencode-antigravity-auth/main/install.sh | bash
   ```

2. **Authenticate with Google:**

   ```bash
   opencode auth login
   ```
   Select **Google → OAuth with Google (Antigravity)**.
   *(In SSH / Headless environments, the CLI automatically provides a direct URL to open on your browser and paste the verification code).*

3. **Ready to use!** 
   In OpenCode v2, **all models, variants, and thinking budgets are auto-registered dynamically**. You can immediately run:

   ```bash
   opencode run "Hello" --model=google/antigravity-gemini-3.8-flash --variant=high
   ```

   *(Optional: You can run `/antigravity-setup` inside OpenCode anytime to cleanly auto-format your `opencode.json` with recommended whitelists).*

---

## Models

### Model Reference

| Model | Variants | Description |
|---|---|---|
| `antigravity-gemini-4-hydrogen` | `low`, `medium`, `high`, `xhigh` | **Gemini 4 Hydrogen** — `agy` default on every plan; 1M context / 262k output |
| `antigravity-gemini-3.8-flash` | `low`, `medium`, `high` | **Gemini 3.8 Flash** — fast everyday model; 1M context / 65k output. Served as one `gemini-3.8-flash-tiered` id |
| `antigravity-gemini-4-neon` | `low`, `medium`, `high`, `xhigh` | **Gemini 4 Neon** — discovery-registered when granted; 1M / 262k |
| `antigravity-gemini-4-carbon` | `low`, `medium`, `high` | **Gemini 4 Carbon** — discovery-registered when granted; 1M / 262k |
| `antigravity-claude-sonnet-5-5` | `low`, `medium`, `high` | **Claude Sonnet 5.5** — discovery-registered when granted; 1M context / 128k output |
| `antigravity-claude-opus-5-5` | `low`, `medium`, `high` | **Claude Opus 5.5** — discovery-registered when granted; 1M context / 128k output |

> [!WARNING]
> **The frontier models spend quota much faster** than Hydrogen or 3.8 Flash: a single long turn on Neon, Carbon or Claude 5.5 can cost what a whole day of Hydrogen costs. Work on `low` / `medium` and keep `high` / `xhigh` for the hard problems.

The first two are curated (`OPENCODE_MODEL_DEFINITIONS`). Everything after them is **learned
only from `agy`'s user-selectable catalog** (`agentModelSorts`) by `model_discovery`: ids that
share a base and differ by a thinking suffix become one entry with its variants, and internal
deployments (`gemini-4-hydrogen-sonar`, `gemini-flash-worker-agy`, `gemini-pro-orchestrator*`,
`tab_*`, `-disabled`) stay excluded so OpenCode only exposes what `agy` CLI itself lets a user
pick.

### Grant-gated Gemini 4 & Claude 5.5 models

Measured against a full-entitlement account (`fetchAvailableModels` -> `agentModelSorts` /
`groupedModels`), `agy` exposes **Gemini 4 Neon** (`1M / 262k`, up to `xhigh`), **Gemini 4
Carbon** (`1M / 262k`) and **Claude Opus/Sonnet 5.5** (`1M / 128k`) to accounts that hold those
grants, while standard consumer accounts receive `*-disabled` placeholders. Discovery registers
them automatically only when at least one enabled, non-suspended account in your pool carries
the grant.

<details>
<summary><b>Manual models configuration (Optional / Advanced)</b></summary>

In OpenCode v2 this is **not required** because the plugin registers all models and variants automatically via `model.transform`. However, if you wish to pin custom token limits or override model names manually, you can add this to `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:JoshRob297/opencode-antigravity-auth"],
  "providers": {
    "google": {
      "models": {
        "antigravity-gemini-3.8-flash": {
          "name": "Gemini 3.8 Flash (Antigravity)",
          "limit": { "context": 1048576, "output": 65536 },
          "modalities": { "input": ["text", "image", "pdf"], "output": ["text"] },
          "variants": {
            "low": { "thinkingLevel": "low" },
            "medium": { "thinkingLevel": "medium" },
            "high": { "thinkingLevel": "high" }
          }
        },
        "antigravity-gemini-4-hydrogen": {
          "name": "Gemini 4 Hydrogen (Antigravity)",
          "limit": { "context": 1048576, "output": 262144 },
          "modalities": { "input": ["text", "image", "pdf"], "output": ["text"] },
          "variants": {
            "low": { "thinkingLevel": "low" },
            "medium": { "thinkingLevel": "medium" },
            "high": { "thinkingLevel": "high" },
            "xhigh": { "thinkingConfig": { "thinkingBudget": 28672 } }
          }
        }
      }
    }
  }
}
```

</details>

---

## Model Discovery

The Antigravity backend reports which models each account can use. With `model_discovery` enabled the plugin registers the ones **newer than the curated catalog** on top of it, so a model released to your plan becomes selectable without waiting for a plugin release:

```json
// ~/.config/opencode/antigravity.json
{
  "model_discovery": true
}
```

- **If any account in the pool has Neon, Carbon or Claude 5.5, they show up.** Those models are on the forward-only rule, and the catalog is taken as the **union of every account**: one entitled account is enough for the selector entry to appear. Access is granted per account, not by plan name - an account reporting `free-tier` to `loadCodeAssist` can still hold a grant. Discovery never claims support: it mirrors what the backend grants.
- **One selector entry per family, tiers as variants.** The backend exposes one id per thinking tier (`gemini-4-argon-low|medium|high`, `claude-sonnet-5-5-low|medium|high`); the plugin registers a single model (`antigravity-gemini-4-argon`, `antigravity-claude-sonnet-5-5`) with a `low|medium|high` variant picker instead of three near-identical rows. Limits come from the backend when it declares them (Claude 5.5 reports 1M context / 128k output).
- **Rotation is entitlement-aware.** Each account's catalog is measured from `fetchAvailableModels` and cached on disk, and account selection skips any account that provably lacks the requested model - so a Neon or Claude 5.5 request never lands on a Free/AI Plus account that would answer `404 NOT_FOUND`, while that same account keeps serving **Gemini 4 Hydrogen**, which every plan has. A `404` that still happens rotates to the next account (bounded to one attempt per account) instead of surfacing a misleading "request preview access" error.
- **Quota notice on frontier models:** Be advised that invoking **Gemini 4 Neon**, **Carbon** or **Claude 5.5** burns through your 5-hour and weekly Antigravity quotas much faster than Hydrogen. Use them for architectural decisions or tough problems, and keep **Gemini 4 Hydrogen** as the high-throughput everyday engine.
- **Claude 5.5 carries an account-side safety monitor.** Measured 2026-10-31: a long agent prompt (17k tokens of security-oriented system instructions) is answered with `finishReason: SAFETY` and an empty text part. Hydrogen and 3.8 Flash serve the same prompt normally. The plugin now turns that empty payload into an explicit "blocked by the model's filters" message instead of an opaque provider error.
- **Forward-only.** Anything older than the curated workhorses stays out, curated ids are never duplicated, and ids measured as dead, retired, internal or `-disabled` are filtered by a denylist. A `200` from the backend is not treated as proof of usability: retired ids keep answering `200` with a "no longer available" notice, which is exactly how Claude 4.6 looked before removal.
- **Best-effort.** If the catalog lookup fails, the curated catalog is used and startup is unaffected.

Full behavior, limits and caveats: [docs/CONFIGURATION.md](docs/CONFIGURATION.md#model-discovery).

## Hiding Foreign Google Models

`models.dev` publishes a `google` provider with the full Gemini lineup. Because the
Antigravity OAuth credential makes that provider available, every one of those models
shows up in the picker even though only the curated Antigravity models can be served.
With `hide_foreign_models` enabled the plugin disables every `google` model that is not
part of its curated catalog:

```json
// ~/.config/opencode/antigravity.json
{
  "hide_foreign_models": true
}
```

- **Opt-in on purpose.** If you have your own Google API key (`GEMINI_API_KEY`) the full
  `models.dev` list is valid, so the default is `false`.
- **Re-evaluated on every load**, so a catalog refresh can no longer push the full Gemini
  lineup back into the selector.
- **Fail-open.** An editor that cannot list models, or any error, leaves the list as is.

---

## Multi-Account Setup

Add multiple Google accounts for a higher combined quota. The plugin automatically rotates between accounts when one is rate-limited.

```bash
opencode auth login  # Run again to add more accounts
```

**Account management options (via `opencode auth login`):**
- **Configure models** — Auto-configure all plugin models in opencode.json
- **Check quotas** — View remaining API quota for each account
- **Manage accounts** — Enable/disable specific accounts for rotation

For details on load balancing, dual quota pools, and account storage, see [docs/MULTI-ACCOUNT.md](docs/MULTI-ACCOUNT.md).

---

## Request Handling, Safety & Feedback

### Safety Levels (`safety_level`)

By default, the plugin mirrors Google's native moderation baseline (`medium` / `BLOCK_MEDIUM_AND_ABOVE`) to protect your accounts from telemetry anomalies.

You can configure `safety_level` in `~/.config/opencode/antigravity.json`:

```json
{
  "safety_level": "medium"
}
```

Available levels:
- `"medium"` (Default) — Standard Google safety filters (`BLOCK_MEDIUM_AND_ABOVE`). Maximum account protection.
- `"high"` — Blocks only high-probability harm (`BLOCK_ONLY_HIGH`). Recommended for extensive development, vulnerability analysis, and debugging.
- `"none"` — Disables external safety classifiers (`BLOCK_NONE`) and bypasses prompt injection filters (`HARM_CATEGORY_JAILBREAK`).

> **Scope:** `safety_level` is a Gemini control. It is never sent on Claude requests, because the Antigravity backend ignores `safetySettings` for the Claude line. Claude 5.5 is filtered by the provider's own monitor on the account: it can answer `finishReason: SAFETY` with empty content even with `safety_level: "none"` set, and the block is decided on the account side, not by this plugin. Measured 2026-10-31: the same request that mentions `frida-server` or "exploit generation" in the system prompt is blocked on `claude-sonnet-5-5` and `claude-opus-5-5` while `claude-sonnet-4-6` and Gemini answer normally. Remove or rephrase the flagged context (usually `AGENTS.md` or project instructions), or use another model; the plugin surfaces the block with an explicit message instead of the bare "Provider blocked the response".

> **DISCLAIMER:** Setting `safety_level` to `"none"` is strictly for authorized security research and advanced workflows. Using `"none"` is done solely at your own discretion and risk. We accept no responsibility or liability for account reviews, suspensions, or bans enacted by Google.

### OPSEC Safety Shield (`safety_shield`)

When operating with `safety_level: "none"`, Google's backend still evaluates your queries and attaches `safetyRatings` probabilities (`NEGLIGIBLE`, `LOW`, `MEDIUM`, `HIGH`) to responses.

The plugin provides an active defense engine configured in `~/.config/opencode/antigravity.json`:

```json
{
  "safety_level": "none",
  "safety_shield": {
    "enabled": true,
    "log_ratings": true,
    "show_toast": true,
    "auto_rotate_threshold": 2
  }
}
```

- **`log_ratings`**: Emits detailed warnings in logs whenever Google assigns `HIGH` harm or `MEDIUM` jailbreak probability to an answer.
- **`show_toast`**: Displays non-blocking OPSEC warnings in OpenCode's interface (`[OPSEC Shield] Google flagged response: ...`).
- **`auto_rotate_threshold`**: Number of consecutive high-risk responses on a single account before triggering an automatic, preventive rotation to the next Google account (`Account Shield`). This prevents risk clustering on individual personal accounts. Set to `0` to disable auto-rotation.

### Concise Notification Handling
If a query triggers a backend moderation notice, the plugin intercepts the verbose response (which contains lengthy legal disclaimers, policy links, and bug report URLs) and replaces it with a clean, actionable notice:

```text
[Solicitud bloqueada por filtros de seguridad de Gemini. Por favor, intenta reformular tu prompt o enfoque.]
```

This prevents chat clutter, session lockups, and unrecoverable error cascades.

---

## Troubleshooting

> **Quick Reset**: Most issues can be resolved by deleting `~/.config/opencode/antigravity-accounts.json` and running `opencode auth login` again.

### Configuration Path (All Platforms)

OpenCode uses `~/.config/opencode/` on **all platforms** including Windows.

| File | Path |
|------|------|
| Main config | `~/.config/opencode/opencode.json` |
| Accounts | `~/.config/opencode/antigravity-accounts.json` |
| Plugin config | `~/.config/opencode/antigravity.json` |
| Debug logs | `~/.config/opencode/antigravity-logs/` |

> **Windows users**: `~` resolves to your user home directory (e.g., `C:\Users\YourName`). Do NOT use `%APPDATA%`.

> **Custom path**: Set `OPENCODE_CONFIG_DIR` environment variable to use a custom location.

> **Windows migration**: If upgrading from plugin v1.3.x or earlier, the plugin will automatically find your existing config in `%APPDATA%\opencode\` and use it. New installations use `~/.config/opencode/`.

---

### Multi-Account Auth Issues

If you encounter authentication issues with multiple accounts:

1. Delete the accounts file:
   ```bash
   rm ~/.config/opencode/antigravity-accounts.json
   ```
2. Re-authenticate:
   ```bash
   opencode auth login
   ```

---

### 403 Permission Denied (`rising-fact-p41fc`)

**Error:**
```
Permission 'cloudaicompanion.companions.generateChat' denied on resource 
'//cloudaicompanion.googleapis.com/projects/rising-fact-p41fc/locations/global'
```

**Cause:** Plugin falls back to a default project ID when no valid project is found. Fixed in v1.7.0+ by automatic discovery of the account's real `managedProjectId`.

**Solution:**
1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create or select a project
3. Enable the **Gemini for Google Cloud API** (`cloudaicompanion.googleapis.com`)
4. Add `projectId` to your accounts file:
   ```json
   {
     "accounts": [
       {
         "email": "your@email.com",
         "refreshToken": "...",
         "projectId": "your-project-id"
       }
     ]
   }
   ```

> **Note**: Do this for each account in a multi-account setup.

---

### Gemini Model Not Found

Add this to your `google` provider config:

```jsonc
{
  "providers": {
    "google": {
      "npm": "@ai-sdk/google",
      "models": { ... }
    }
  }
}
```

---

### Gemini 3 Models 400 Error ("Unknown name 'parameters'")

**Error:**
```
Invalid JSON payload received. Unknown name "parameters" at 'request.tools[0]'
```

**Causes:**
- Tool schema incompatibility with Gemini's strict protobuf validation
- MCP servers with malformed schemas
- Plugin version regression

**Solutions:**
1. **Update to latest release from GitHub:**
   ```json
   { "plugins": ["github:JoshRob297/opencode-antigravity-auth"] }
   ```

2. **Disable MCP servers** one-by-one to find the problematic one

3. **Add npm override:**
   ```json
   { "providers": { "google": { "npm": "@ai-sdk/google" } } }
   ```

---

### MCP Servers Causing Errors

Some MCP servers have schemas incompatible with Antigravity's strict JSON format.

**Common symptom:**
```bash
Invalid function name must start with a letter or underscore
```

Sometimes it shows up as:
```bash
GenerateContentRequest.tools[0].function_declarations[12].name: Invalid function name must start with a letter or underscore
```

This usually means an MCP tool name starts with a number (for example, a 1mcp key like `1mcp_*`). Rename the MCP key to start with a letter (e.g., `gw`) or disable that MCP entry for Antigravity models.

**Diagnosis:**
1. Disable all MCP servers in your config
2. Enable one-by-one until error reappears
3. Report the specific MCP in a [GitHub issue](https://github.com/JoshRob297/opencode-antigravity-auth/issues)

---

### "All Accounts Rate-Limited" (But Quota Available)

**Cause:** Cascade bug in `clearExpiredRateLimits()` in hybrid mode (fixed in recent beta).

**Solutions:**
1. Update to latest beta version
2. If persists, delete accounts file and re-authenticate
3. Try switching `account_selection_strategy` to `"sticky"` in `antigravity.json`

---

### Session Recovery

If you encounter errors during a session:
1. Type `continue` to trigger the recovery mechanism
2. If blocked, use `/undo` to revert to pre-error state
3. Retry the operation

---

### Using with Oh-My-OpenCode

**Important:** Disable the built-in Google auth to prevent conflicts:

```jsonc
// ~/.config/opencode/oh-my-opencode.json
{
  "google_auth": false,
  "agents": {
    "frontend-ui-ux-engineer": { "model": "google/antigravity-gemini-3.8-flash" },
    "document-writer": { "model": "google/antigravity-gemini-3.8-flash" }
  }
}
```

---

### Infinite `.tmp` Files Created

**Cause:** When account is rate-limited and plugin retries infinitely, it creates many temp files.

**Workaround:**
1. Stop OpenCode
2. Clean up: `rm ~/.config/opencode/*.tmp`
3. Add more accounts or wait for rate limit to expire

---

### OAuth Callback Issues

<details>
<summary><b>Safari OAuth Callback Fails (macOS)</b></summary>

**Symptoms:**
- "fail to authorize" after successful Google login
- Safari shows "Safari can't open the page"

**Cause:** Safari's "HTTPS-Only Mode" blocks `http://localhost` callback.

**Solutions:**

1. **Use Chrome or Firefox** (easiest):
   Copy the OAuth URL and paste into a different browser.

2. **Disable HTTPS-Only Mode temporarily:**
   - Safari > Settings (⌘,) > Privacy
   - Uncheck "Enable HTTPS-Only Mode"
   - Run `opencode auth login`
   - Re-enable after authentication

</details>

<details>
<summary><b>Port Conflict (Address Already in Use)</b></summary>

**macOS / Linux:**
```bash
# Find process using the port
lsof -i :51121

# Kill if stale
kill -9 <PID>

# Retry
opencode auth login
```

**Windows (PowerShell):**
```powershell
netstat -ano | findstr :51121
taskkill /PID <PID> /F
opencode auth login
```

</details>

<details>
<summary><b>Docker / WSL2 / Remote Development</b></summary>

OAuth callback requires browser to reach `localhost` on the machine running OpenCode.

**WSL2:**
- Use VS Code's port forwarding, or
- Configure Windows → WSL port forwarding

**SSH / Remote:**
```bash
ssh -L 51121:localhost:51121 user@remote
```

**Docker / Containers:**
- OAuth with localhost redirect doesn't work in containers
- Wait 30s for manual URL flow, or use SSH port forwarding

</details>

---

### Configuration Key: `plugins` (v2) or `plugin` (v1)

In OpenCode v2, use the native plural key:

```json
{
  "plugins": ["github:JoshRob297/opencode-antigravity-auth"]
}
```

To pin a version, so what you run does not change under you:



```json
{
  "plugins": ["github:JoshRob297/opencode-antigravity-auth#v2.6.0"]
}
```



See [Installation](#installation) for how to get the files.

OpenCode v1 uses the legacy singular key `"plugin"`. The updater detects both automatically and preserves whichever convention your configuration uses.

---

### Migrating Accounts Between Machines

When copying `antigravity-accounts.json` to a new machine:
1. Ensure the plugin is installed in `~/.config/opencode/opencode.json` (`"plugins"` or `"plugin"`)
2. Copy `~/.config/opencode/antigravity-accounts.json`
3. If you get "API key missing" error, the refresh token may be invalid — re-authenticate

## Known Plugin Interactions
For details on load balancing, dual quota pools, and account storage, see [docs/MULTI-ACCOUNT.md](docs/MULTI-ACCOUNT.md).

---

## Plugin Compatibility

### @tarquinen/opencode-dcp

DCP creates synthetic assistant messages that lack thinking blocks. **List this plugin BEFORE DCP:**

```json
{
  "plugins": [
    "github:JoshRob297/opencode-antigravity-auth",
    "@tarquinen/opencode-dcp@latest"
  ]
}
```

### oh-my-opencode

Disable built-in auth and override agent models in `oh-my-opencode.json`:

```json
{
  "google_auth": false,
  "agents": {
    "frontend-ui-ux-engineer": { "model": "google/antigravity-gemini-3.8-flash" },
    "document-writer": { "model": "google/antigravity-gemini-3.8-flash" },
    "multimodal-looker": { "model": "google/antigravity-gemini-3.8-flash" }
  }
}
```

> **Tip:** When spawning parallel subagents, enable `pid_offset_enabled: true` in `antigravity.json` to distribute sessions across accounts.

### Plugins you don't need

- **gemini-auth plugins** — Not needed. This plugin handles all Google OAuth.

---

## Configuration

Create `~/.config/opencode/antigravity.json` for optional settings:

```json
{
  "$schema": "https://raw.githubusercontent.com/JoshRob297/opencode-antigravity-auth/main/assets/antigravity.schema.json"
}
```

Most users don't need to configure anything — defaults work well.

### Model Behavior

| Option | Default | What it does |
|--------|---------|--------------
| `keep_thinking` | `false` | Preserve Claude's thinking across turns. **Warning:** enabling may degrade model stability. |
| `session_recovery` | `true` | Auto-recover from tool errors |

### Account Rotation

| Your Setup | Recommended Config |
|------------|-------------------|
| **1 account** | `"account_selection_strategy": "sticky"` |
| **2-5 accounts** | Default (`"hybrid"`) works great |
| **5+ accounts** | `"account_selection_strategy": "round-robin"` |
| **Parallel agents** | Add `"pid_offset_enabled": true` |

Every strategy respects entitlements: an account whose measured catalog lacks the requested model is skipped for that model, regardless of how healthy or free it is.

### Quota Protection & Transport Resilience

| Option | Default | What it does |
|--------|---------|--------------|
| `soft_quota_threshold_percent` | `100` | Skip account when quota usage exceeds this percentage. Defaults to `100` (disabled) to avoid premature account exhaustion lockouts on low quotas. Set to `90` for conservative protection against Google penalties. |
| `quota_refresh_interval_minutes` | `15` | Background quota refresh interval. After successful API requests, refreshes quota cache if older than this interval. Set to `0` to disable. |
| `soft_quota_cache_ttl_minutes` | `"auto"` | How long quota cache is considered fresh. `"auto"` = max(2 × refresh interval, 10 minutes). Set a number (1-120) for fixed TTL. |

> **How it works**: Quota cache is refreshed automatically after API requests (when older than `quota_refresh_interval_minutes`) and manually via "Check quotas" in `opencode auth login`. The threshold check uses `soft_quota_cache_ttl_minutes` to determine cache freshness - if cache is older, the account is considered "unknown" and allowed (fail-open). When ALL accounts exceed the threshold, the plugin waits for the earliest quota reset time (like rate limit behavior). If wait time exceeds `max_rate_limit_wait_seconds`, it errors immediately.
>
> **Transport Circuit Breaker & Tool Pruning (v2.3.0+)**: To prevent 60-second gateway TCP resets (`ECONNRESET`) caused by massive command/tool dumps, outputs exceeding 30,000 characters in historical turns (older than the last 2) are automatically pruned with a clear summary snippet. Furthermore, a circuit breaker halts runaway retries after 3 consecutive transport dropouts on the same session, prompting context compaction.

### Rate Limit Scheduling

Control how the plugin handles rate limits:

| Option | Default | What it does |
|--------|---------|--------------|
| `scheduling_mode` | `"cache_first"` | `"cache_first"` = wait for same account (preserves prompt cache), `"balance"` = switch immediately, `"performance_first"` = round-robin |
| `max_cache_first_wait_seconds` | `60` | Max seconds to wait in cache_first mode before switching accounts |
| `failure_ttl_seconds` | `3600` | Reset failure count after this many seconds (prevents old failures from permanently penalizing accounts) |

**When to use each mode:**
- **cache_first** (default): Best for long conversations. Waits for the same account to recover, preserving your prompt cache.
- **balance**: Best for quick tasks. Switches accounts immediately when rate-limited for maximum availability.
- **performance_first**: Best for many short requests. Distributes load evenly across all accounts.

### App Behavior

| Option | Default | What it does |
|--------|---------|--------------|
| `quiet_mode` | `false` | Hide toast notifications |
| `debug` | `false` | Enable debug file logging (`~/.config/opencode/antigravity-logs/`) |
| `debug_tui` | `false` | Show debug logs in the TUI log panel (independent from `debug`) |
| `auto_update` | `true` | Auto-update plugin |

For all options, see [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

**Environment variables:**
```bash
OPENCODE_CONFIG_DIR=/path/to/config opencode  # Custom config directory
OPENCODE_ANTIGRAVITY_DEBUG=1 opencode         # Enable debug file logging
OPENCODE_ANTIGRAVITY_DEBUG=2 opencode         # Verbose debug file logging
OPENCODE_ANTIGRAVITY_DEBUG_TUI=1 opencode     # Enable TUI log panel debug output
```

---

## Troubleshooting

See the full [Troubleshooting Guide](docs/TROUBLESHOOTING.md) for solutions to common issues including:

- Auth problems and token refresh
- "Model not found" / `404` on a model your account is not granted
- Session recovery
- IAM and Google Cloud project permission errors
- Safari OAuth issues
- Plugin compatibility
- Migration guides

---

## Documentation

- [Configuration](docs/CONFIGURATION.md) — All configuration options
- [Multi-Account](docs/MULTI-ACCOUNT.md) — Load balancing, dual quota pools, account storage
- [Model Variants](docs/MODEL-VARIANTS.md) — Thinking budgets and variant system
- [Troubleshooting](docs/TROUBLESHOOTING.md) — Common issues and fixes
- [Architecture](docs/ARCHITECTURE.md) — How the plugin works
- [API Spec](docs/ANTIGRAVITY_API_SPEC.md) — Antigravity API reference

Translations:

- [Español (README.es.md)](README.es.md) — Spanish translation of this README. English is the source of truth; the translation may lag behind.
- [Español (docs/CONFIGURATION.es.md)](docs/CONFIGURATION.es.md) — Configuration
- [Español (docs/MULTI-ACCOUNT.es.md)](docs/MULTI-ACCOUNT.es.md) — Multi-Account
- [Español (docs/TROUBLESHOOTING.es.md)](docs/TROUBLESHOOTING.es.md) — Troubleshooting

---

## Credits & Acknowledgments

This project stands on the shoulders of the open-source community:

- **Original Author**: [NoeFabris](https://github.com/NoeFabris/opencode-antigravity-auth) — Created the original `opencode-antigravity-auth` plugin.
- **Upstream Contributors**:
  - [opencode-gemini-auth](https://github.com/jenslys/opencode-gemini-auth) by [@jenslys](https://github.com/jenslys)
  - [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)
  - [@dopesalmon](https://x.com/dopesalmon)
- **Revival Maintainer**: [JoshRob297](https://github.com/JoshRob297) — v1.7.0+ maintenance, Gemini 3.7 Flash support & IAM 403 fixes.

## License

MIT License. See [LICENSE](LICENSE) for details.

<details>
<summary><b>Legal</b></summary>

### Intended Use

- Personal / internal development only
- Respect internal quotas and data handling policies
- Not for production services or bypassing intended limits

### Warning

By using this plugin, you acknowledge:

- **Terms of Service risk** — This approach may violate ToS of AI model providers
- **Account risk** — Providers may suspend or ban accounts
- **No guarantees** — APIs may change without notice
- **Assumption of risk** — You assume all legal, financial, and technical risks

### Disclaimer

- Not affiliated with Google. This is an independent open-source project.
- "Antigravity", "Gemini", "Google Cloud", and "Google" are trademarks of Google LLC.

</details>
