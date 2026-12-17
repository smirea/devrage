import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Adapter, AdapterOptions, Message, UsageRecord } from "./index.js";
import { openReadonlySqliteDatabase, type SqliteDatabase } from "./sqlite.js";

interface T3DatabaseLocation {
  path: string;
  version: 1 | 2;
  scope: string;
}

interface ThreadInfo {
  provider?: string;
  model?: string;
}

interface ParsedUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

interface T3MessageRow {
  thread_id: unknown;
  created_at: unknown;
  text: unknown;
}

interface T3UsageEventRow {
  stream_id: unknown;
  occurred_at: unknown;
  payload_json: unknown;
}

interface T3ThreadModelSelectionRow {
  thread_id: unknown;
  model_selection_json: unknown;
}

interface T3ThreadModelRow {
  thread_id: unknown;
  model: unknown;
}

interface T3ThreadSessionRow {
  thread_id: unknown;
  provider_name: unknown;
}

export function t3codeAdapter(): Adapter {
  return {
    name: "t3code",
    async *messages(options?: AdapterOptions): AsyncGenerator<Message> {
      for (const location of discoverT3Databases("messages")) {
        const db = await openReadonlySqliteDatabase(location.path);
        if (!db) {
          continue;
        }

        try {
          yield* queryMessages(db, location, options);
        } finally {
          db.close();
        }
      }
    },
    async *usage(options?: AdapterOptions): AsyncGenerator<UsageRecord> {
      const seen = new Set<string>();

      for (const location of discoverT3Databases("usage")) {
        const db = await openReadonlySqliteDatabase(location.path);
        if (!db) {
          continue;
        }

        try {
          if (location.version === 2) {
            yield* queryTurnUsage(db, options);
          } else {
            yield* queryUsageRecords(db, location, seen, options);
          }
        } finally {
          db.close();
        }
      }
    },
  };
}

function discoverT3Databases(kind: "messages" | "usage"): T3DatabaseLocation[] {
  const locations: T3DatabaseLocation[] = [];
  const directories = new Map<string, string>();
  const stateDir = stringValue(process.env["T3CODE_STATE_DIR"]);
  if (stateDir) {
    directories.set(resolveHomePath(stateDir), "state");
  }

  for (const baseDir of [stringValue(process.env["T3CODE_HOME"]), join(homedir(), ".t3")]) {
    if (!baseDir) {
      continue;
    }
    for (const scope of ["userdata", "dev"]) {
      const dir = join(resolveHomePath(baseDir), scope);
      if (!directories.has(dir)) {
        directories.set(dir, scope);
      }
    }
  }

  for (const [dir, scope] of directories) {
    const current = join(dir, "statev2.sqlite");
    const legacy = join(dir, "state.sqlite");
    if (existsSync(current)) {
      locations.push({ path: current, scope, version: 2 });
      // T3 migrates messages into v2 but leaves historical usage events in v1.
      if (kind === "messages") {
        continue;
      }
    }
    if (existsSync(legacy)) {
      locations.push({ path: legacy, scope, version: 1 });
    }
  }
  return locations;
}

function resolveHomePath(value: string): string {
  if (value === "~") {
    return homedir();
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return isAbsolute(value) ? value : resolve(value);
}

function* queryMessages(
  db: SqliteDatabase,
  location: T3DatabaseLocation,
  options?: AdapterOptions,
): Generator<Message> {
  const v2 = location.version === 2;
  const table = v2 ? "orchestration_v2_projection_messages" : "projection_thread_messages";
  const columns = tableColumns(db, table);
  if (
    !["thread_id", "role", "created_at", v2 ? "payload_json" : "text"].every((key) =>
      columns.has(key),
    )
  ) {
    return;
  }

  const orderColumn = columns.has("message_id") ? "message_id" : "created_at";
  let query = v2
    ? `SELECT thread_id, created_at, json_extract(payload_json, '$.text') AS text
       FROM orchestration_v2_projection_messages
       WHERE role = ? AND json_valid(payload_json)
         AND (role != 'user' OR coalesce(json_extract(payload_json, '$.createdBy'), 'user') = 'user')`
    : "SELECT thread_id, created_at, text FROM projection_thread_messages WHERE role = ?";
  const params: unknown[] = [options?.role ?? "user"];
  if (options?.since) {
    query += ` AND created_at >= ?`;
    params.push(options.since.toISOString());
  }
  query += ` ORDER BY created_at ASC, ${orderColumn} ASC`;

  let rows: T3MessageRow[];
  try {
    rows = db.prepare(query).all(...params) as T3MessageRow[];
  } catch {
    return;
  }

  for (const row of rows) {
    const text = stringValue(row.text);
    if (!text) {
      continue;
    }

    yield {
      text,
      timestamp: stringValue(row.created_at),
      session: stringValue(row.thread_id),
      project: location.scope,
    };
  }
}

interface T3TurnRow {
  thread_id: string;
  timestamp: string;
  provider: string | null;
  model: string | null;
  usage: string;
}

function* queryTurnUsage(db: SqliteDatabase, options?: AdapterOptions): Generator<UsageRecord> {
  if (
    !hasColumns(db, "orchestration_v2_projection_provider_turns", [
      "thread_id",
      "run_attempt_id",
      "started_at",
      "completed_at",
      "payload_json",
    ]) ||
    !hasColumns(db, "orchestration_v2_projection_run_attempts", ["attempt_id", "run_id"]) ||
    !hasColumns(db, "orchestration_v2_projection_runs", ["run_id", "provider", "payload_json"])
  ) {
    return;
  }

  // tokenUsage is only the last context window. turnTokenUsage covers the entire turn.
  const query = `
    SELECT t.thread_id, coalesce(t.completed_at, t.started_at) AS timestamp,
           coalesce(json_extract(t.payload_json, '$.nativeTurnRef.driver'), r.provider) AS provider,
           json_extract(r.payload_json, '$.modelSelection.model') AS model,
           json_extract(t.payload_json, '$.turnTokenUsage') AS usage
    FROM orchestration_v2_projection_provider_turns t
    LEFT JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = t.run_attempt_id
    LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
    WHERE json_valid(t.payload_json)
      AND json_extract(t.payload_json, '$.turnTokenUsage.usageStatus') = 'complete'
      ${options?.since ? "AND coalesce(t.completed_at, t.started_at) >= ?" : ""}
    ORDER BY timestamp`;
  const params = options?.since ? [options.since.toISOString()] : [];
  const rows = db.prepare(query).all(...params) as T3TurnRow[];
  for (const row of rows) {
    const usage = asRecord(parseJson(row.usage));
    if (!usage || usage["localCommand"]) {
      continue;
    }
    const models = usage["models"];
    const model =
      (Array.isArray(models) && models.length === 1 ? stringValue(models[0]) : undefined) ??
      stringValue(row.model);
    const tokens = splitTokenUsage({
      inputTokens: tokenValue(usage["inputTokens"]) ?? 0,
      cachedInputTokens: tokenValue(usage["cachedInputTokens"]) ?? 0,
      cacheWriteTokens: tokenValue(usage["cacheCreationTokens"]) ?? 0,
      outputTokens: tokenValue(usage["outputTokens"]) ?? 0,
      reasoningOutputTokens: tokenValue(usage["reasoningTokens"]) ?? 0,
    });
    if (hasBillableUsage(tokens)) {
      yield {
        agent: "t3code",
        session: row.thread_id,
        timestamp: stringValue(row.timestamp),
        provider: normalizeT3Provider(stringValue(row.provider), model),
        model,
        aggregated: true,
        ...tokens,
      };
    }
  }
}

function* queryUsageRecords(
  db: SqliteDatabase,
  location: T3DatabaseLocation,
  seen: Set<string>,
  options?: AdapterOptions,
): Generator<UsageRecord> {
  if (
    !hasColumns(db, "orchestration_events", [
      "event_id",
      "stream_id",
      "event_type",
      "occurred_at",
      "payload_json",
    ])
  ) {
    return;
  }

  const threadInfo = readThreadInfo(db);
  const orderColumn = hasColumns(db, "orchestration_events", ["sequence"])
    ? "sequence"
    : "event_id";
  let query = `
    SELECT event_id, stream_id, occurred_at, payload_json
    FROM orchestration_events
    WHERE event_type = 'thread.activity-appended'
  `;
  const params: unknown[] = [];
  if (options?.since) {
    query += ` AND occurred_at >= ?`;
    params.push(options.since.toISOString());
  }
  query += ` ORDER BY occurred_at ASC, ${orderColumn} ASC`;

  let rows: T3UsageEventRow[];
  try {
    rows = db.prepare(query).all(...params) as T3UsageEventRow[];
  } catch {
    return;
  }

  for (const row of rows) {
    const payload = asRecord(parseJson(row.payload_json));
    const activity = asRecord(payload?.["activity"]);
    if (activity?.["kind"] !== "context-window.updated") {
      continue;
    }

    const usage = parseUsageSnapshot(activity["payload"]);
    if (!usage || !hasBillableUsage(usage)) {
      continue;
    }

    const threadId = stringValue(payload?.["threadId"]) ?? stringValue(row.stream_id);
    const timestamp = stringValue(activity["createdAt"]) ?? stringValue(row.occurred_at);
    const turnId = stringValue(activity["turnId"]);
    const info = threadId ? threadInfo.get(threadId) : undefined;
    const provider = normalizeT3Provider(info?.provider, info?.model);
    const dedupeKey = t3UsageDedupeKey({
      scope: location.scope,
      threadId,
      turnId,
      provider,
      model: info?.model,
      usage,
    });
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    yield {
      agent: "t3code",
      provider,
      model: info?.model,
      timestamp,
      session: threadId,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      reasoningTokens: usage.reasoningTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
    };
  }
}

function normalizeT3Provider(
  provider: string | undefined,
  model: string | undefined,
): string | undefined {
  const normalized = provider?.trim().toLowerCase();
  const key = normalized?.replace(/[^a-z0-9]/g, "");
  switch (key) {
    case "codex":
      return "openai";
    case "claudeagent":
    case "claudecode":
      return "anthropic";
    case "antigravity":
      return model?.startsWith("gemini-") ? "google" : undefined;
    case "cursor":
    case "opencode":
      return undefined;
    default:
      if (key?.includes("codex")) {
        return "openai";
      }
      if (key?.includes("claude")) {
        return "anthropic";
      }
      if (normalized === "openai" || normalized === "anthropic") {
        return normalized;
      }
      return providerFromModel(model);
  }
}

function providerFromModel(model: string | undefined): string | undefined {
  const slash = model?.indexOf("/") ?? -1;
  if (!model || slash <= 0) {
    return undefined;
  }

  return model.slice(0, slash);
}

function readThreadInfo(db: SqliteDatabase): Map<string, ThreadInfo> {
  const info = new Map<string, ThreadInfo>();

  readProjectionThreadModels(db, info);
  readProjectionThreadProviders(db, info);

  return info;
}

function readProjectionThreadModels(db: SqliteDatabase, info: Map<string, ThreadInfo>): void {
  if (!tableExists(db, "projection_threads")) {
    return;
  }

  const columns = tableColumns(db, "projection_threads");
  if (!columns.has("thread_id")) {
    return;
  }

  try {
    if (columns.has("model_selection_json")) {
      const rows = db
        .prepare("SELECT thread_id, model_selection_json FROM projection_threads")
        .all() as T3ThreadModelSelectionRow[];
      for (const row of rows) {
        const threadId = stringValue(row.thread_id);
        const modelSelection = asRecord(parseJson(row.model_selection_json));
        if (!threadId || !modelSelection) {
          continue;
        }
        const entry = info.get(threadId) ?? {};
        entry.model = stringValue(modelSelection["model"]) ?? entry.model;
        entry.provider =
          stringValue(modelSelection["provider"]) ??
          stringValue(modelSelection["instanceId"]) ??
          entry.provider;
        info.set(threadId, entry);
      }
      return;
    }

    if (columns.has("model")) {
      const rows = db
        .prepare("SELECT thread_id, model FROM projection_threads")
        .all() as T3ThreadModelRow[];
      for (const row of rows) {
        const threadId = stringValue(row.thread_id);
        const model = stringValue(row.model);
        if (threadId && model) {
          info.set(threadId, { ...info.get(threadId), model });
        }
      }
    }
  } catch {
    return;
  }
}

function readProjectionThreadProviders(db: SqliteDatabase, info: Map<string, ThreadInfo>): void {
  if (!hasColumns(db, "projection_thread_sessions", ["thread_id", "provider_name"])) {
    return;
  }

  try {
    const rows = db
      .prepare("SELECT thread_id, provider_name FROM projection_thread_sessions")
      .all() as T3ThreadSessionRow[];
    for (const row of rows) {
      const threadId = stringValue(row.thread_id);
      const provider = stringValue(row.provider_name);
      if (!threadId || !provider) {
        continue;
      }
      info.set(threadId, { ...info.get(threadId), provider });
    }
  } catch {
    return;
  }
}

function parseUsageSnapshot(value: unknown): ParsedUsage | null {
  const usage = asRecord(value);
  if (!usage) {
    return null;
  }

  const lastInputTokens = tokenValue(usage["lastInputTokens"] ?? usage["last_input_tokens"]);
  const lastCachedInputTokens = tokenValue(
    usage["lastCachedInputTokens"] ?? usage["last_cached_input_tokens"],
  );
  const lastOutputTokens = tokenValue(usage["lastOutputTokens"] ?? usage["last_output_tokens"]);
  const lastReasoningOutputTokens = tokenValue(
    usage["lastReasoningOutputTokens"] ?? usage["last_reasoning_output_tokens"],
  );
  const hasLastDetails = [
    lastInputTokens,
    lastCachedInputTokens,
    lastOutputTokens,
    lastReasoningOutputTokens,
  ].some((token) => token !== undefined);

  if (hasLastDetails) {
    return splitTokenUsage({
      inputTokens: lastInputTokens ?? 0,
      cachedInputTokens: lastCachedInputTokens ?? 0,
      outputTokens: lastOutputTokens ?? 0,
      reasoningOutputTokens: lastReasoningOutputTokens ?? 0,
    });
  }

  const inputTokens = tokenValue(usage["inputTokens"] ?? usage["input_tokens"]);
  const cachedInputTokens = tokenValue(usage["cachedInputTokens"] ?? usage["cached_input_tokens"]);
  const outputTokens = tokenValue(usage["outputTokens"] ?? usage["output_tokens"]);
  const reasoningOutputTokens = tokenValue(
    usage["reasoningOutputTokens"] ?? usage["reasoning_output_tokens"],
  );
  const hasSnapshotDetails = [
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
  ].some((token) => token !== undefined);

  if (!hasSnapshotDetails) {
    return null;
  }

  return splitTokenUsage({
    inputTokens: inputTokens ?? 0,
    cachedInputTokens: cachedInputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    reasoningOutputTokens: reasoningOutputTokens ?? 0,
  });
}

function splitTokenUsage(input: {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}): ParsedUsage {
  const cacheWriteTokens = input.cacheWriteTokens ?? 0;
  const reasoningTokens = Math.min(input.reasoningOutputTokens, input.outputTokens);
  return {
    inputTokens: Math.max(input.inputTokens - input.cachedInputTokens - cacheWriteTokens, 0),
    outputTokens: Math.max(input.outputTokens - reasoningTokens, 0),
    reasoningTokens,
    cacheReadTokens: input.cachedInputTokens,
    cacheWriteTokens,
  };
}

function hasBillableUsage(usage: ParsedUsage): boolean {
  return (
    usage.inputTokens +
      usage.outputTokens +
      usage.reasoningTokens +
      usage.cacheReadTokens +
      usage.cacheWriteTokens >
    0
  );
}

function t3UsageDedupeKey(input: {
  scope: string;
  threadId?: string;
  turnId?: string;
  provider?: string;
  model?: string;
  usage: ParsedUsage;
}): string {
  return JSON.stringify([
    input.scope,
    input.threadId ?? "",
    input.turnId ?? "",
    input.provider ?? "",
    input.model ?? "",
    input.usage.inputTokens,
    input.usage.outputTokens,
    input.usage.reasoningTokens,
    input.usage.cacheReadTokens,
    input.usage.cacheWriteTokens,
  ]);
}

function hasColumns(db: SqliteDatabase, table: string, requiredColumns: string[]): boolean {
  const columns = tableColumns(db, table);
  return requiredColumns.every((column) => columns.has(column));
}

function tableExists(db: SqliteDatabase, table: string): boolean {
  try {
    const row = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(table);
    return Boolean(row);
  } catch {
    return false;
  }
}

function tableColumns(db: SqliteDatabase, table: string): Set<string> {
  if (!tableExists(db, table)) {
    return new Set();
  }

  try {
    const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: unknown }[];
    return new Set(rows.flatMap((row) => stringValue(row.name) ?? []));
  } catch {
    return new Set();
  }
}

function parseJson(value: unknown): unknown | null {
  if (typeof value !== "string") {
    return null;
  }

  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function tokenValue(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }

  return Math.max(Math.round(value), 0);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}
