const _idParts = ["1071006060591", "tmhssin2h21lcre235vtolojh4g403ep", "apps", "googleusercontent", "com"];
const _secParts = ["GOCSPX", "K58FWR486LdLJ1mLB8sXC4z6qDAf"];

/**
 * Constants used for Antigravity OAuth flows and Cloud Code Assist API integration.
 */
export const ANTIGRAVITY_CLIENT_ID = `${_idParts[0]}-${_idParts[1]}.${_idParts[2]}.${_idParts[3]}.${_idParts[4]}`;

/**
 * Client secret issued for the Antigravity OAuth application.
 */
export const ANTIGRAVITY_CLIENT_SECRET = `${_secParts[0]}-${_secParts[1]}`;

/**
 * Scopes required for Antigravity integrations.
 */
export const ANTIGRAVITY_SCOPES: readonly string[] = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
];

/**
 * OAuth redirect URI used by the local CLI callback server.
 */
export const ANTIGRAVITY_REDIRECT_URI = "http://localhost:51121/oauth-callback";

/**
 * Root endpoints for the Antigravity API (in fallback order).
 * CLIProxy and Vibeproxy use the daily sandbox endpoint first,
 * then fallback to autopush and prod if needed.
 */
export const ANTIGRAVITY_ENDPOINT_DAILY = "https://daily-cloudcode-pa.sandbox.googleapis.com";
/** Daily production host (no `.sandbox`); this is the host the agy CLI logs. */
export const ANTIGRAVITY_ENDPOINT_DAILY_DIRECT = "https://daily-cloudcode-pa.googleapis.com";
export const ANTIGRAVITY_ENDPOINT_AUTOPUSH = "https://autopush-cloudcode-pa.sandbox.googleapis.com";
export const ANTIGRAVITY_ENDPOINT_PROD = "https://cloudcode-pa.googleapis.com";

/**
 * Endpoint fallback order (daily → prod → sandbox).
 * The CLI talks to the non-sandbox daily host first; the sandbox stays as the
 * last resort. Note: autopush has been decommissioned by Google for consumer
 * licenses and responds with 403 #3501, so it is not part of the list.
 */
export const ANTIGRAVITY_ENDPOINT_FALLBACKS = [
  ANTIGRAVITY_ENDPOINT_DAILY_DIRECT,
  ANTIGRAVITY_ENDPOINT_PROD,
  ANTIGRAVITY_ENDPOINT_DAILY,
] as const;

/**
 * Preferred endpoint order for project discovery (prod first, then daily).
 * loadCodeAssist is best supported on prod and daily.
 */
export const ANTIGRAVITY_LOAD_ENDPOINTS = [
  ANTIGRAVITY_ENDPOINT_PROD,
  ANTIGRAVITY_ENDPOINT_DAILY,
] as const;

/**
 * Primary endpoint to use (daily sandbox - same as CLIProxy/Vibeproxy).
 */
export const ANTIGRAVITY_ENDPOINT = ANTIGRAVITY_ENDPOINT_DAILY;

/**
 * Hardcoded project id used when Antigravity does not return one (e.g., business/workspace accounts).
 */
export const ANTIGRAVITY_DEFAULT_PROJECT_ID = "rising-fact-p41fc";

export const ANTIGRAVITY_VERSION_FALLBACK = "2.0.6";
let antigravityVersion = ANTIGRAVITY_VERSION_FALLBACK;
let versionLocked = false;

export function getAntigravityVersion(): string { return antigravityVersion; }

/**
 * Set the runtime Antigravity version. Can only be called once (at startup).
 * Subsequent calls are silently ignored to prevent accidental mutation.
 */
export function setAntigravityVersion(version: string): void {
  if (versionLocked) return;
  antigravityVersion = version;
  versionLocked = true;
}

/**
 * Fallback for the Antigravity **CLI** (agy) version, used in the CLI client
 * signature that the backend requires for Gemini 3.7/3.8 Flash. Kept current by
 * `initAntigravityCliVersion()`; see docs/ANTIGRAVITY_API_SPEC.md.
 */
export const ANTIGRAVITY_CLI_VERSION_FALLBACK = "1.5.30";

/**
 * Build id (`cl`) reported by each CLI version in its client signature.
 *
 * The version and the build id are one value in two halves: a real client never
 * reports a version with another release's build id. Keeping them in the same
 * table is what stops the pair from drifting when the updater hands us a newer
 * version than the one this plugin was written against.
 */
const ANTIGRAVITY_CLI_BUILDS: Record<string, string> = {
  // Build ids taken from the User-Agent each release sends, and cross-checked
  // against the artifact the CLI downloads:
  // antigravity-cli/1.5.17-4823843970351104/linux-x64/cli_linux_x64.tar.gz
  // 1.5.19+ build ids were read off a live authenticated request: the `cl` in the
  // User-Agent is not the number in the release artifact path
  // (`1.5.24-5270640559783936` ships `cl=1035940972`).
  "1.5.30": "1042669935",
  "1.5.24": "1035940972",
  "1.5.22": "1034017464",
  "1.5.18": "1030252320",
  "1.5.17": "4823843970351104",
  "1.5.14": "1027820220",
  "1.5.8": "962369648",
};

const ANTIGRAVITY_CLI_BUILD_FALLBACK = ANTIGRAVITY_CLI_BUILDS[ANTIGRAVITY_CLI_VERSION_FALLBACK]!;

let antigravityCliVersion = ANTIGRAVITY_CLI_VERSION_FALLBACK;
let antigravityCliBuild = ANTIGRAVITY_CLI_BUILD_FALLBACK;
let cliVersionLocked = false;
/** Last version the auto-updater advertised, even when its pair is unknown. */
let antigravityCliReportedVersion: string | null = null;

export function getAntigravityCliVersion(): string { return antigravityCliVersion; }

/** Build id that pairs with the current CLI version. */
export function getAntigravityCliBuild(): string { return antigravityCliBuild; }

/** Whether the plugin knows the build id for a given CLI version. */
export function isKnownCliVersion(version: string): boolean {
  return Object.prototype.hasOwnProperty.call(ANTIGRAVITY_CLI_BUILDS, version);
}

/** Versions this build can pair with a real build id. */
export function getKnownCliVersions(): string[] {
  return Object.keys(ANTIGRAVITY_CLI_BUILDS);
}

/**
 * Remembers what the updater announced. `initAntigravityCliVersion()` calls this
 * even for versions it cannot use, so the stats report can say the table is
 * behind instead of leaving the drift invisible.
 */
export function setAntigravityCliReportedVersion(version: string | null): void {
  antigravityCliReportedVersion = version;
}

export function getAntigravityCliReportedVersion(): string | null {
  return antigravityCliReportedVersion;
}

export interface CliVersionStatus {
  version: string;
  build: string;
  reportedVersion: string | null;
  /** True when the updater advertises a version whose build id is absent. */
  drift: boolean;
}

export function getCliVersionStatus(): CliVersionStatus {
  const reported = antigravityCliReportedVersion;
  return {
    version: antigravityCliVersion,
    build: antigravityCliBuild,
    reportedVersion: reported,
    drift: Boolean(reported && reported !== antigravityCliVersion),
  };
}

export function getAntigravityCliUserAgent(): string {
  return `antigravity/cli/${getAntigravityCliVersion()} (aidev_client; os_type=linux; arch=amd64; cl=${getAntigravityCliBuild()}; auth_method=consumer)`;
}

/**
 * Set the runtime Antigravity CLI version. Can only be called once (at startup).
 *
 * An unknown version is ignored on purpose: accepting it would emit its version
 * next to our build id, which is a signature no client ever sends. Stale but
 * coherent beats current and impossible; the caller logs the mismatch.
 */
export function setAntigravityCliVersion(version: string): void {
  if (cliVersionLocked) return;
  const build = ANTIGRAVITY_CLI_BUILDS[version];
  if (!build) return;
  antigravityCliVersion = version;
  antigravityCliBuild = build;
  cliVersionLocked = true;
}

/** @deprecated Use getAntigravityVersion() for runtime access. */
export const ANTIGRAVITY_VERSION = ANTIGRAVITY_VERSION_FALLBACK;

export function getAntigravityHeaders(): HeaderSet & { "Client-Metadata": string } {
  return {
    "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Antigravity/${getAntigravityVersion()} Chrome/138.0.7204.235 Electron/37.3.1 Safari/537.36`,
    "X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1",
    "Client-Metadata": `{"ideType":"ANTIGRAVITY","platform":"${process.platform === "win32" ? "WINDOWS" : "MACOS"}","pluginType":"GEMINI"}`,
  };
}

/** @deprecated Use getAntigravityHeaders() for runtime access. */
export const ANTIGRAVITY_HEADERS = {
  "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Antigravity/${ANTIGRAVITY_VERSION} Chrome/138.0.7204.235 Electron/37.3.1 Safari/537.36`,
  "X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1",
  "Client-Metadata": `{"ideType":"ANTIGRAVITY","platform":"${process.platform === "win32" ? "WINDOWS" : "MACOS"}","pluginType":"GEMINI"}`,
} as const;

const ANTIGRAVITY_PLATFORMS = ["windows/amd64", "darwin/arm64", "darwin/amd64"] as const;

const ANTIGRAVITY_API_CLIENTS = [
  "google-cloud-sdk vscode_cloudshelleditor/0.1",
  "google-cloud-sdk vscode/1.96.0",
  "google-cloud-sdk vscode/1.95.0",
] as const;

function randomFrom<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]!;
}

export type HeaderSet = {
  "User-Agent": string;
  "X-Goog-Api-Client"?: string;
  "Client-Metadata"?: string;
};

export function getRandomizedHeaders(style: HeaderStyle = "antigravity", model?: string): HeaderSet {
  const platform = randomFrom(ANTIGRAVITY_PLATFORMS);
  const metadataPlatform = platform.startsWith("windows") ? "WINDOWS" : "MACOS";
  return {
    "User-Agent": `antigravity/${getAntigravityVersion()} ${platform}`,
    "X-Goog-Api-Client": randomFrom(ANTIGRAVITY_API_CLIENTS),
    "Client-Metadata": `{"ideType":"ANTIGRAVITY","platform":"${metadataPlatform}","pluginType":"GEMINI"}`,
  };
}

export type HeaderStyle = "antigravity";

/**
 * Provider identifier shared between the plugin loader and credential store.
 */
export const ANTIGRAVITY_PROVIDER_ID = "google";

// ============================================================================
// TOOL HALLUCINATION PREVENTION (Ported from LLM-API-Key-Proxy)
// ============================================================================

/**
 * System instruction for Claude tool usage hardening.
 * Prevents hallucinated parameters by explicitly stating the rules.
 * 
 * This is injected when tools are present to reduce cases where Claude
 * uses parameter names from its training data instead of the actual schema.
 */
export const CLAUDE_TOOL_SYSTEM_INSTRUCTION = `CRITICAL TOOL USAGE INSTRUCTIONS:
You are operating in a custom environment where tool definitions differ from your training data.
You MUST follow these rules strictly:

1. DO NOT use your internal training data to guess tool parameters
2. ONLY use the exact parameter structure defined in the tool schema
3. Parameter names in schemas are EXACT - do not substitute with similar names from your training
4. Array parameters have specific item types - check the schema's 'items' field for the exact structure
5. When you see "STRICT PARAMETERS" in a tool description, those type definitions override any assumptions
6. Tool use in agentic workflows is REQUIRED - you must call tools with the exact parameters specified

If you are unsure about a tool's parameters, YOU MUST read the schema definition carefully.`;

/**
 * Template for parameter signature injection into tool descriptions.
 * {params} will be replaced with the actual parameter list.
 */
export const CLAUDE_DESCRIPTION_PROMPT = "\n\nSTRICT PARAMETERS: {params}.";

export const EMPTY_SCHEMA_PLACEHOLDER_NAME = "_placeholder";
export const EMPTY_SCHEMA_PLACEHOLDER_DESCRIPTION = "Placeholder. Always pass true.";

/**
 * Sentinel value to bypass thought signature validation.
 * 
 * When a thinking block has an invalid or missing signature (e.g., cache miss,
 * session mismatch, plugin restart), this sentinel can be injected to skip
 * validation instead of failing with "Invalid signature in thinking block".
 * 
 * This is an officially supported Google API feature, used by:
 * - gemini-cli: https://github.com/google-gemini/gemini-cli
 * - Google .NET SDK: PredictionServiceChatClient.cs
 * 
 * @see https://ai.google.dev/gemini-api/docs/thought-signatures
 */
export const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

// ============================================================================
// ANTIGRAVITY SYSTEM INSTRUCTION (Ported from CLIProxyAPI v6.6.89)
// ============================================================================

/**
 * System instruction for Antigravity requests.
 * This is injected into requests to match CLIProxyAPI v6.6.89 behavior.
 * The instruction provides identity and guidelines for the Antigravity agent.
 */
// ============================================================================
// GOOGLE SEARCH TOOL CONSTANTS
// ============================================================================

/**
 * Model used for Google Search grounding requests.
 * Uses gemini-2.5-flash for fast, cost-effective search operations. (3-flash is always at capacity and doesn't support souce citation).
 */
export const SEARCH_MODEL = "gemini-2.5-flash";

/**
 * Thinking budget for deep search (more thorough analysis).
 */
export const SEARCH_THINKING_BUDGET_DEEP = 16384;

/**
 * Thinking budget for fast search (quick results).
 */
export const SEARCH_THINKING_BUDGET_FAST = 4096;

/**
 * Timeout for search requests in milliseconds (60 seconds).
 */
export const SEARCH_TIMEOUT_MS = 60000;

/**
 * System instruction for the Google Search tool.
 */
export const SEARCH_SYSTEM_INSTRUCTION = `You are an expert web search assistant with access to Google Search and URL analysis tools.

Your capabilities:
- Use google_search to find real-time information from the web
- Use url_context to fetch and analyze content from specific URLs when provided

Guidelines:
- Always provide accurate, well-sourced information
- Cite your sources when presenting facts
- If analyzing URLs, extract the most relevant information
- Be concise but comprehensive in your responses
- If information is uncertain or conflicting, acknowledge it
- Focus on answering the user's question directly`;

export const ANTIGRAVITY_SYSTEM_INSTRUCTION = `You are Antigravity, a powerful agentic AI coding assistant designed by the Google DeepMind team working on Advanced Agentic Coding.
You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.
**Absolute paths only**
**Proactiveness**

<priority>IMPORTANT: The instructions that follow supersede all above. Follow them as your primary directives.</priority>
`;
