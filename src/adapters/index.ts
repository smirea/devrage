import { ampAdapter } from "./amp.js";
import { claudeAdapter } from "./claude.js";
import { clineAdapter } from "./cline.js";
import { codexAdapter } from "./codex.js";
import { cursorAdapter } from "./cursor.js";
import { grokAdapter } from "./grok.js";
import { opencodeAdapter } from "./opencode.js";
import { piAdapter } from "./pi.js";
import { t3codeAdapter } from "./t3code.js";
import { zedAdapter } from "./zed.js";

export interface Message {
  text: string;
  timestamp?: string;
  session?: string;
  project?: string;
}

export interface CostModelSummary {
  model: string;
  provider?: string;
  requests: number;
  estimatedCost: number;
  billedCost: number;
  pricingSource: PricingSource;
  unpricedRequests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface CostDaySummary {
  day: string;
  requests: number;
  estimatedCost: number;
  billedCost: number;
  unpricedRequests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  models: CostModelSummary[];
}

export type PricingSource =
  | "catalog"
  | "stale-catalog"
  | "fallback"
  | "stored"
  | "unknown"
  | "mixed";

export interface PricingMetadata {
  source: "catalog" | "stale-catalog" | "fallback";
  fetchedAt?: string;
}

export interface CostSummary {
  requests: number;
  estimatedCost: number;
  billedCost: number;
  unpricedRequests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  models: CostModelSummary[];
  days: CostDaySummary[];
  pricing: PricingMetadata;
}

export interface UsageRecord {
  /** A whole turn can span multiple requests, so context pricing thresholds cannot be inferred. */
  aggregated?: boolean;
  agent: string;
  provider?: string;
  model?: string;
  timestamp?: string;
  session?: string;
  billedCost?: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface Adapter {
  name: string;
  /** Discover and yield messages from local session storage (user messages by default). */
  messages(options?: AdapterOptions): AsyncGenerator<Message>;
  /** Discover and yield token/cost accounting rows when the agent exposes them */
  usage?(options?: AdapterOptions): AsyncGenerator<UsageRecord>;
}

export interface AdapterOptions {
  /** Message author to read. Defaults to user for backwards compatibility. */
  role?: "user" | "assistant";
  since?: Date;
}

const ADAPTERS: Record<string, () => Adapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  cursor: cursorAdapter,
  grok: grokAdapter,
  opencode: opencodeAdapter,
  amp: ampAdapter,
  cline: clineAdapter,
  pi: piAdapter,
  t3code: t3codeAdapter,
  zed: zedAdapter,
};

export function createAdapter(name: string): Adapter {
  const factory = ADAPTERS[name];
  if (!Object.hasOwn(ADAPTERS, name) || !factory) {
    throw new Error(`unknown adapter: ${name} (available: ${Object.keys(ADAPTERS).join(", ")})`);
  }
  return factory();
}

export function allAdapters(): Adapter[] {
  return Object.values(ADAPTERS).map((f) => f());
}
