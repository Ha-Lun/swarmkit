// Usage limits: Claude plan-window utilisation (SDK usage probe / rate_limit_event
// messages) plus opencode consumption windows, agy consumption windows and agy plan
// limits (`agy -p /usage --output-format json`). Collectors run in parallel,
// each with its own cache and timeout; one failing never fails the others, it only
// answers available:false (or omits limits) with a short error (no paths, no secrets).
import { execFile as execFileCb } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path, { join } from 'node:path';
import { promisify } from 'node:util';
import type { Options, Query, SDKRateLimitInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { parseObject } from './fsutil.ts';
import { opencodeOff } from './opencodeoff.ts';
import type { GoLimit, UsageLimit, UsageReport, UsageSource, UsageWindow } from '../src/shared/types.ts';

type ClaudeUsage = UsageReport['claude'];
type OpencodeUsage = UsageReport['opencode'];
type AgyUsage = UsageReport['agy'];

const execFileP = promisify(execFileCb);

/** Injectable spawn of a JSON CLI: resolves with stdout, rejects with the exec error. */
export type UsageExec = (file: string, args: string[], opts: { timeout: number; killSignal?: NodeJS.Signals; maxBuffer?: number; cwd?: string }) => Promise<string>;
/** Injectable SDK query factory (the claude probe) so tests supply a fake query. */
export type UsageQueryFactory = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => Query;
/** Injectable clock so tests can drive cache TTLs without waiting. */
type UsageClock = () => number;

export interface UsageOptions {
  /** Injectable fetch for the OpenCode Go usage call; default globalThis.fetch (tests never hit the network). */
  fetch?: typeof globalThis.fetch;
  execFile?: UsageExec;
  now?: UsageClock;
  queryFactory?: UsageQueryFactory;
  /** agy task-root dir; default AGY_TASK_DIR | ~/.agy-tasks. */
  taskDir?: string;
  /** agy result.json scanner; tests inject a hung scan to exercise the timeout. */
  agyRuns?: AgyRunsFn;
  /** Timeout of the agy scan race in ms; default AGY_SCAN_TIMEOUT_MS. */
  agyScanTimeoutMs?: number;
  /** Bypass every cache (the route allows this at most once per 30 s). */
  refresh?: boolean;
  /** Fresh cache store; tests pass a new one so collectors never see other tests' values. */
  state?: UsageState;
}

export interface UsageState {
  caches: Map<string, { atMs: number; value: unknown }>;
  /** Latest-known per-window limits from rate_limit_event messages (atMs: when recorded). */
  limits: Map<RateLimitType, UsageLimit & { atMs: number }>;
  limitsAtMs: number;
  /** Shared in-flight computations per collector key (single-flight). */
  inflight: Map<string, Promise<unknown>>;
  /** No new claude probe before this time (failure backoff). */
  probeBackoffUntilMs: number;
  /** At most one claude probe in flight per state (its shared promise). */
  probeInFlight?: Promise<ClaudeUsage>;
  /** The abort controller of the probe in flight (server shutdown aborts it). */
  probeAbort?: AbortController;
}
export function createUsageState(): UsageState {
  return { caches: new Map(), limits: new Map(), limitsAtMs: 0, inflight: new Map(), probeBackoffUntilMs: 0 };
}
const defaultState = createUsageState();

const CLAUDE_TTL_MS = 5 * 60_000;
const OPENCODE_TTL_MS = 60_000;
const GO_LIMITS_TTL_MS = 120_000;
const GO_LIMITS_FAILURE_TTL_MS = 60_000;
const GO_LIMITS_TIMEOUT_MS = 10_000;
const GO_LIMITS_MAX_BODY = 64 * 1024;
const GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';
/** OpenCode Go asks clients to send their own user agent, not a generic HTTP-library name. */
const GO_USER_AGENT = 'swarmkit-dashboard/0.1';
/** Fixed short errors for the Go limits call (never response bodies, keys or paths). */
const GO_UNAVAILABLE_MSG = 'go limits unavailable';
const GO_NOT_SIGNED_IN_MSG = 'opencode not signed in';
const GO_NO_PLAN_MSG = 'no OpenCode Go plan';
const AGY_TTL_MS = 60_000;
const AGY_LIMITS_TTL_MS = 120_000;
const AGY_LIMITS_FAILURE_TTL_MS = 60_000;
const AGY_LIMITS_TIMEOUT_MS = 15_000;
/** agy -p /usage answers are small; more is a malfunction. */
const AGY_LIMITS_MAX_BUFFER = 1 * 1024 * 1024;
/** Fixed short errors for the agy limits probe (never stdout/paths). */
const AGY_LIMITS_UNAVAILABLE_MSG = 'agy limits unavailable';
const AGY_NOT_LOGGED_IN_MSG = 'agy not logged in';
const AGY_NOT_INSTALLED_MSG = 'agy not installed';
const PROBE_TIMEOUT_MS = 15_000;
/** Probe backoff: after rate_limits_available:false / after an error or timeout. */
const PROBE_UNAVAILABLE_BACKOFF_MS = 5 * 60_000;
const PROBE_ERROR_BACKOFF_MS = 60_000;
const OPENCODE_FAILURE_TTL_MS = 60_000;
/** Exec stdout cap (4 MiB): stats answers are small; more is a malfunction. */
const EXEC_MAX_BUFFER = 4 * 1024 * 1024;
/** Shown when a stats answer exceeded the max buffer (code ERR_CHILD_PROCESS_STDIO_MAXBUFFER). */
const OC_STATS_TOO_LARGE = 'opencode stats output too large';
/** The agy scan races this timeout so a hung scan cannot stall the report. */
const AGY_SCAN_TIMEOUT_MS = 5_000;
const AGY_SCAN_TIMEOUT_MSG = 'agy task scan timed out';
/** agy result.json larger than this is skipped. */
const AGY_MAX_RESULT_BYTES = 1024 * 1024;
const EXEC_TIMEOUT_MS = 5_000;
/** Cheaper than the SDK's transcript scan: the probe only wants the plan limits. */
const SKIP_BEHAVIORS = { skipBehaviors: true } as const;
/** opencode consumption windows, in days. */
const OPENCODE_DAYS = [1, 7, 30] as const;
/** agy consumption windows, in days. */
const AGY_DAYS = [1, 7] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

function nowMs(o: UsageOptions): number {
  return o.now ? o.now() : Date.now();
}

/**
 * Cache-or-compute, single-flight per key (concurrent callers share one computation).
 * Failures and not-available answers are never cached, so they retry; `cacheable`
 * narrows that further.
 */
async function withCache<T extends UsageSource>(
  key: string,
  ttlMs: number,
  o: UsageOptions,
  compute: () => Promise<T>,
  cacheable: (value: T) => boolean = () => true,
): Promise<T> {
  const state = o.state ?? defaultState;
  const now = nowMs(o);
  if (!o.refresh) {
    const entry = state.caches.get(key);
    if (entry && (entry.value as UsageSource).available !== false && now - entry.atMs < ttlMs) return entry.value as T;
  }
  const pending = state.inflight.get(key);
  if (pending) return pending as Promise<T>;
  const run = (async () => {
    const value = await compute();
    // Stamp after compute resolves: a compute that advances the clock winds the
    // freshness counter into its TTL instead of against a pre-compute timestamp.
    if (value.available !== false && cacheable(value)) state.caches.set(key, { atMs: nowMs(o), value });
    return value;
  })();
  state.inflight.set(key, run);
  try {
    return await run;
  } finally {
    if (state.inflight.get(key) === run) state.inflight.delete(key);
  }
}

// --- claude -------------------------------------------------------------

type RateLimitType = 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet';
const RATE_LIMIT_TYPES: RateLimitType[] = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];
/** How long a session record stays trustworthy: 5 h for five_hour, 7 d for the weekly windows. */
const LIMIT_WINDOW_MS: Record<RateLimitType, number> = {
  five_hour: 5 * 60 * 60 * 1000,
  seven_day: 7 * DAY_MS,
  seven_day_opus: 7 * DAY_MS,
  seven_day_sonnet: 7 * DAY_MS,
};

/** The usage endpoint answers 0-100 (never rescaled); clamps to 0-100. */
function utilisationOf(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return Math.min(100, Math.max(0, Math.round(raw)));
}

/** rate_limit_event utilization: a fraction strictly between 0 and 1 is upscaled to percent. */
function eventUtilisationOf(raw: unknown, rejected = false): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  // A rejected event at exactly 1 means the window is full (100 %); otherwise 1 stays 1 %.
  if (rejected && raw === 1) return 100;
  return utilisationOf(raw > 0 && raw < 1 ? raw * 100 : raw);
}

/** Latest-known per-window limits from the SDK's rate_limit_event messages. */

/** Session fallback: built from the newest rate_limit_event of each window type. */
function claudeFromSession(state: UsageState, now: number): ClaudeUsage {
  const fresh: Array<[RateLimitType, UsageLimit & { atMs: number }]> = [...state.limits].filter(([type, limit]) => {
    // A record can no longer describe the plan once its window has reset (resetsAt
    // in the past) or once the record is older than its own window.
    const resetInPast = limit.resetsAt !== null && Date.parse(limit.resetsAt) <= now;
    return !resetInPast && now - limit.atMs <= LIMIT_WINDOW_MS[type];
  });
  if (fresh.length === 0) return { available: false, asOf: null, error: 'no limits recorded yet' };
  const out: ClaudeUsage = { available: true, asOf: new Date(state.limitsAtMs).toISOString(), source: 'session' };
  for (const [type, { utilization, resetsAt }] of fresh) {
    if (type === 'five_hour') out.fiveHour = { utilization, resetsAt };
    else if (type === 'seven_day') out.sevenDay = { utilization, resetsAt };
    else if (type === 'seven_day_opus') out.sevenDayOpus = { utilization, resetsAt };
    else out.sevenDaySonnet = { utilization, resetsAt };
  }
  return out;
}

/**
 * Records the latest-known plan limits from an SDK 'rate_limit_event' message so
 * /api/usage still answers between probes (and when the experimental usage call
 * is unavailable). Broader rateLimitType variants ('overage', ...) are ignored.
 */
export function noteRateLimit(info: SDKRateLimitInfo, state: UsageState = defaultState): void {
  const type = info?.rateLimitType;
  if (!type || !(RATE_LIMIT_TYPES as string[]).includes(type)) return;
  const rejected = (info as { status?: unknown })?.status === 'rejected';
  let utilization = eventUtilisationOf(info.utilization, rejected);
  // A rejected window with no usable figure is full, not unknown: record 100.
  if (utilization === null && rejected) utilization = 100;
  if (utilization === null) return;
  const resetsAt =
    typeof info.resetsAt === 'number' && info.resetsAt > 0 ? new Date(info.resetsAt * 1000).toISOString() : null;
  state.limits.set(type as RateLimitType, { utilization, resetsAt, atMs: Date.now() });
  state.limitsAtMs = Date.now();
}

/** Maps the probe response to the claude block; not-available falls back to the session record. */
function claudeFromProbe(res: {
  subscription_type: string | null;
  rate_limits_available: boolean;
  rate_limits: {
    five_hour?: { utilization: number | null; resets_at: string | null } | null;
    seven_day?: { utilization: number | null; resets_at: string | null } | null;
    seven_day_opus?: { utilization: number | null; resets_at: string | null } | null;
    seven_day_sonnet?: { utilization: number | null; resets_at: string | null } | null;
  } | null;
}, state: UsageState, now: number): ClaudeUsage {
  if (!res.rate_limits_available || !res.rate_limits) return claudeFromSession(state, now);
  const as = (w: { utilization: number | null; resets_at: string | null } | null | undefined): UsageLimit | undefined =>
    w ? { utilization: utilisationOf(w.utilization), resetsAt: w.resets_at ?? null } : undefined;
  const out: ClaudeUsage = {
    available: true,
    asOf: new Date(now).toISOString(),
    subscription: res.subscription_type ?? undefined,
    source: 'probe',
  };
  const fiveHour = as(res.rate_limits.five_hour);
  const sevenDay = as(res.rate_limits.seven_day);
  const sevenDayOpus = as(res.rate_limits.seven_day_opus);
  const sevenDaySonnet = as(res.rate_limits.seven_day_sonnet);
  if (fiveHour) out.fiveHour = fiveHour;
  if (sevenDay) out.sevenDay = sevenDay;
  if (sevenDayOpus) out.sevenDayOpus = sevenDayOpus;
  if (sevenDaySonnet) out.sevenDaySonnet = sevenDaySonnet;
  return out;
}

/**
 * Never yields a message: streaming-input mode keeps the queue open, so the probe
 * sends nothing and bills nothing. Finishes when the abort signal fires, so
 * `.return()` and the SDK's input loop end.
 */
function neverYieldingPrompt(signal: AbortSignal): AsyncGenerator<SDKUserMessage> {
  return (async function* (): AsyncGenerator<SDKUserMessage> {
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
  })();
}

/** Aborts a probe in flight on that state (server shutdown); the CLI child is killed with it. */
export function abortUsageProbe(state: UsageState = defaultState): void {
  state.probeAbort?.abort();
}

async function runProbe(o: UsageOptions): Promise<ClaudeUsage> {
  const state = o.state ?? defaultState;
  if (state.probeInFlight) return state.probeInFlight;
  const run = (async () => {
    const aborted = new AbortController();
    state.probeAbort = aborted;
    const prompt = neverYieldingPrompt(aborted.signal);
    const options: Options = {
      cwd: os.homedir(),
      settingSources: [],
      // No user/project/plugin MCP servers, no tools, every permission request denied.
      mcpServers: {},
      strictMcpConfig: true,
      tools: [],
      canUseTool: async () => ({ behavior: 'deny', message: 'usage probe' }),
      // The probe must leave no trace: no transcript under ~/.claude/projects.
      persistSession: false,
      abortController: aborted,
    };
    let q: Query | undefined;
    let timer: NodeJS.Timeout | undefined;
    let backoffMs = PROBE_ERROR_BACKOFF_MS;
    try {
      q = o.queryFactory!({ prompt, options });
      const res = await Promise.race([
        q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(SKIP_BEHAVIORS),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            aborted.abort();
            reject(new Error('usage probe timed out'));
          }, PROBE_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
      if (res.rate_limits_available && res.rate_limits) backoffMs = 0;
      else backoffMs = PROBE_UNAVAILABLE_BACKOFF_MS;
      return claudeFromProbe(res, state, nowMs(o));
    } catch {
      // Unavailable or failed: the session record (or nothing) is the best answer.
      return claudeFromSession(state, nowMs(o));
    } finally {
      if (timer) clearTimeout(timer);
      state.probeBackoffUntilMs = backoffMs > 0 ? nowMs(o) + backoffMs : 0;
      // ALWAYS close: interrupt the query (bounded: a hanging interrupt must not stall
      // the report), end the iterable, abort the CLI.
      let closeTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.resolve(q?.interrupt?.()).catch(() => {}),
        new Promise<void>((resolve) => {
          closeTimer = setTimeout(resolve, 1_000);
          closeTimer.unref();
        }),
      ]);
      if (closeTimer) clearTimeout(closeTimer);
      aborted.abort();
      void prompt.return(undefined).catch(() => {});
      if (state.probeAbort === aborted) state.probeAbort = undefined;
    }
  })();
  const settled = run.finally(() => {
    if (state.probeInFlight === settled) state.probeInFlight = undefined;
  });
  state.probeInFlight = settled;
  return settled;
}

async function collectClaude(o: UsageOptions): Promise<ClaudeUsage> {
  const state = o.state ?? defaultState;
  if (o.queryFactory === undefined) return claudeFromSession(state, nowMs(o)); // no SDK usable here
  try {
    const entry = state.caches.get('claude');
    const cached = entry && !o.refresh && nowMs(o) - entry.atMs < CLAUDE_TTL_MS;
    // Inside the failure backoff: the session record answers, no new probe —
    // refresh bypasses the cache TTL, never this backoff.
    if (!cached && nowMs(o) < state.probeBackoffUntilMs) return claudeFromSession(state, nowMs(o));
    // Only real probe answers are cached; session fallbacks follow the probe backoff instead.
    return await withCache('claude', CLAUDE_TTL_MS, o, () => runProbe(o), (v) => v.source === 'probe');
  } catch {
    return claudeFromSession(state, nowMs(o));
  }
}

// --- opencode -----------------------------------------------------------

class MissingBinaryError extends Error {}
class OutputTooLargeError extends Error {}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function fieldOf(data: Record<string, unknown>, ...names: string[]): number | undefined {
  for (const name of names) {
    const v = data[name];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return undefined;
}

/** Token bucket tolerating the documented `tokens:{input,output,reasoning,cache:{read,write}}` shape and snake_case cache keys. */
function opencodeTokens(data: Record<string, unknown>): number {
  const bucket = data.tokens;
  const src: Record<string, unknown> =
    bucket && typeof bucket === 'object' && !Array.isArray(bucket) ? (bucket as Record<string, unknown>) : data;
  const cache = src.cache;
  const cacheObj: Record<string, unknown> =
    cache && typeof cache === 'object' && !Array.isArray(cache) ? (cache as Record<string, unknown>) : {};
  return (
    num(fieldOf(src, 'input')) +
    num(fieldOf(src, 'output')) +
    num(fieldOf(src, 'reasoning')) +
    num(fieldOf(cacheObj, 'read', 'cache_read', 'cacheRead')) +
    num(fieldOf(cacheObj, 'write', 'cache_write', 'cacheWrite'))
  );
}

/** USD spend of one stats answer (estimate); undefined when the CLI gave no cost figure. */
function opencodeCost(data: Record<string, unknown>): number | undefined {
  const cost = data.cost;
  if (typeof cost === 'number' && Number.isFinite(cost)) return cost;
  const nested =
    cost && typeof cost === 'object' && !Array.isArray(cost)
      ? fieldOf(cost as Record<string, unknown>, 'total', 'total_usd', 'usd')
      : undefined;
  return nested ?? fieldOf(data, 'costUsd', 'cost_usd', 'total_cost_usd');
}

async function collectOpencode(o: UsageOptions): Promise<OpencodeUsage> {
  const execFile = o.execFile;
  if (execFile === undefined) return { available: false, asOf: null, error: 'opencode not installed', windows: [] };
  const state = o.state ?? defaultState;
  const failed = state.caches.get('opencode:failed');
  if (!o.refresh && failed && nowMs(o) - failed.atMs < OPENCODE_FAILURE_TTL_MS) return failed.value as OpencodeUsage;
  try {
    return await withCache('opencode', OPENCODE_TTL_MS, o, async () => {
      const statsFor = async (days: number): Promise<UsageWindow> => {
        let stdout: string;
        let timer: NodeJS.Timeout | undefined;
        try {
          stdout = await Promise.race([
            execFile('opencode', ['stats', '--days', String(days), '--json'], {
              timeout: EXEC_TIMEOUT_MS,
              killSignal: 'SIGKILL',
              maxBuffer: EXEC_MAX_BUFFER,
              cwd: os.homedir(),
            }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('opencode stats timed out')), EXEC_TIMEOUT_MS + 1_000);
              timer.unref();
            }),
          ]);
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === 'ENOENT') throw new MissingBinaryError();
          if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new OutputTooLargeError();
          throw new Error('opencode stats failed');
        } finally {
          if (timer) clearTimeout(timer);
        }
        const data = parseObject(stdout);
        const window: UsageWindow = { days, tokens: opencodeTokens(data) };
        const cost = opencodeCost(data);
        if (cost !== undefined) window.costUsd = cost;
        return window;
      };
      // The three windows are independent: run them in parallel, each with its own timeout.
      const windows = await Promise.all(OPENCODE_DAYS.map(statsFor));
      state.caches.delete('opencode:failed');
      return { available: true, asOf: new Date(nowMs(o)).toISOString(), windows };
    });
  } catch (err) {
    if (err instanceof MissingBinaryError) return { available: false, asOf: null, error: 'opencode not installed', windows: [] };
    const error = err instanceof OutputTooLargeError ? OC_STATS_TOO_LARGE : 'opencode stats failed';
    const value: OpencodeUsage = { available: false, asOf: null, error, windows: [] };
    // Non-ENOENT failures are remembered briefly so a broken CLI is not respawned on every poll.
    state.caches.set('opencode:failed', { atMs: nowMs(o), value });
    return value;
  }
}

// --- opencode Go plan limits ---------------------------------------------

class GoUnavailableError extends Error {}
class GoNotSignedInError extends Error {}
class GoNoPlanError extends Error {}

const GO_AUTH_MAX_BYTES = 64 * 1024;

interface GoCredential { token: string; orgId?: string }

function goDataDir(): string {
  const x = process.env.XDG_DATA_HOME;
  return join(x && path.isAbsolute(x) ? x : join(os.homedir(), '.local', 'share'), 'opencode');
}

/** Picks the token and optional workspace id out of one `{type:'api'|'oauth', key|access, metadata?}` value. */
function goCredentialFrom(e: Record<string, unknown>): GoCredential | undefined {
  const token = e.type === 'api' || e.type === 'key' ? e.key : e.type === 'oauth' ? e.access : undefined;
  if (typeof token !== 'string' || token === '') return undefined;
  const meta = e.metadata;
  const orgId = typeof meta === 'object' && meta !== null ? (meta as Record<string, unknown>).orgID : undefined;
  return { token, ...(typeof orgId === 'string' && orgId !== '' ? { orgId } : {}) };
}

const GO_DB_MIN_NODE = [22, 13];

/** `readOnly` is only honoured from Node 22.13: an older runtime must never open the db read-write. */
function nodeSupportsReadOnlySqlite(): boolean {
  const [maj = 0, min = 0] = process.versions.node.split('.').map(Number);
  return maj > GO_DB_MIN_NODE[0]! || (maj === GO_DB_MIN_NODE[0]! && min >= GO_DB_MIN_NODE[1]!);
}

/**
 * opencode 2.x keeps credentials in its SQLite db (`credential` table, `value` = JSON of the same
 * shape as an auth.json entry, `active` = the connection in use) and only imports the legacy
 * auth.json once, so the file goes stale after a re-login. Read-only and bounded: the first usable
 * active row, `opencode-go` before the Zen `opencode` one, newest first. Undefined (caller falls
 * back to auth.json) only when there is no db file, it is not a regular file / not a database, or it
 * has no `credential` table. Once the table exists the db is the source of truth: no usable row is
 * "not signed in", never a stale file; a locked or otherwise unreadable db is "unavailable".
 */
async function readGoCredentialDb(): Promise<GoCredential | undefined> {
  if (!nodeSupportsReadOnlySqlite()) return undefined;
  const dbPath = join(goDataDir(), 'opencode.db');
  let st;
  try {
    st = await lstat(dbPath);
  } catch {
    return undefined;
  }
  if (!st.isFile()) return undefined;
  let sqlite: typeof import('node:sqlite');
  try {
    sqlite = await import('node:sqlite');
  } catch {
    return undefined;
  }
  let db: InstanceType<typeof sqlite.DatabaseSync> | undefined;
  let rows: Array<{ value?: unknown }>;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    rows = db
      .prepare(
        `SELECT value FROM credential WHERE integration_id IN ('opencode-go', 'opencode') AND active = 1 AND length(CAST(value AS BLOB)) <= ?
         ORDER BY (integration_id = 'opencode-go') DESC, time_updated DESC LIMIT 5`,
      )
      .all(GO_AUTH_MAX_BYTES) as Array<{ value?: unknown }>;
  } catch (err) {
    const ec = (err as { errcode?: unknown } | null)?.errcode;
    const es = String((err as { errstr?: unknown } | null)?.errstr ?? '');
    // A busy/locked db says nothing about the credential: do not fall back to a possibly stale file.
    if ((typeof ec === 'number' && ((ec & 0xff) === 5 || (ec & 0xff) === 6)) || /locked|busy/i.test(es)) throw new GoUnavailableError();
    // Not a database, or no credential table: nothing newer than auth.json to prefer.
    if ((typeof ec === 'number' && (ec & 0xff) === 26) || /no such table/i.test(String((err as { message?: unknown } | null)?.message ?? es))) return undefined;
    throw new GoUnavailableError();
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  for (const row of rows) {
    if (typeof row.value !== 'string') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
    const cred = goCredentialFrom(parsed as Record<string, unknown>);
    if (cred) return cred;
  }
  throw new GoNotSignedInError();
}

/**
 * Credential for the Go call: the opencode 2.x db first, else the legacy auth.json (an object keyed
 * by provider id; the `opencode-go` entry, else the Zen `opencode` one). The workspace id
 * (`metadata.orgID`) is sent as `x-opencode-org-id` only when the entry carries one.
 * The returned token lives only in the caller's local variable for one request.
 */
async function readGoCredential(): Promise<GoCredential> {
  const fromDb = await readGoCredentialDb();
  if (fromDb) return fromDb;
  let raw: string;
  let fh;
  try {
    // O_NONBLOCK so a FIFO at the path cannot hang the open; only a small regular file is read.
    fh = await open(join(goDataDir(), 'auth.json'), fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const st = await fh.stat();
    if (!st.isFile() || st.size > GO_AUTH_MAX_BYTES) throw new Error('not a small file');
    raw = await fh.readFile('utf8');
  } catch {
    throw new GoNotSignedInError();
  } finally {
    await fh?.close().catch(() => {});
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new GoNotSignedInError();
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new GoNotSignedInError();
  for (const id of ['opencode-go', 'opencode']) {
    const entry = (data as Record<string, unknown>)[id];
    if (typeof entry !== 'object' || entry === null) continue;
    const cred = goCredentialFrom(entry as Record<string, unknown>);
    if (cred) return cred;
  }
  throw new GoNotSignedInError();
}

/** Reads at most `max` bytes of the body; larger (by header or stream) is a malfunction. */
async function readLimitedBody(res: Response, max: number): Promise<string> {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > max) throw new GoUnavailableError();
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) throw new GoUnavailableError();
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

function goMeter(window: GoLimit['window'], raw: unknown, now: number): GoLimit {
  if (typeof raw !== 'object' || raw === null) throw new GoUnavailableError();
  const m = raw as Record<string, unknown>;
  const pct = typeof m.percent === 'number' ? m.percent : m.usagePercent;
  if (typeof pct !== 'number' || !Number.isFinite(pct)) throw new GoUnavailableError();
  let resetsAt: string | null = null;
  if (typeof m.resetsAt === 'string' && Number.isFinite(Date.parse(m.resetsAt))) resetsAt = new Date(m.resetsAt).toISOString();
  else if (typeof m.resetInSec === 'number' && Number.isFinite(m.resetInSec) && m.resetInSec >= 0 && m.resetInSec <= 400 * 86_400) {
    resetsAt = new Date(now + m.resetInSec * 1000).toISOString();
  }
  return { window, utilization: Math.max(0, Math.min(100, pct)), resetsAt, limited: m.status === 'rate-limited' };
}

/** Both known shapes: `{usage:{rolling,weekly,monthly}}` and the original `{rollingUsage,weeklyUsage,monthlyUsage}`. */
function parseGoLimits(text: string, now: number): GoLimit[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new GoUnavailableError();
  }
  if (typeof data !== 'object' || data === null) throw new GoUnavailableError();
  const d = data as Record<string, unknown>;
  const u = typeof d.usage === 'object' && d.usage !== null ? (d.usage as Record<string, unknown>) : undefined;
  const pick = (a: string, b: string): unknown => (u ? u[a] : d[b]);
  const out: GoLimit[] = [];
  for (const [window, a, b] of [['rolling', 'rolling', 'rollingUsage'], ['weekly', 'weekly', 'weeklyUsage'], ['monthly', 'monthly', 'monthlyUsage']] as const) {
    const raw = pick(a, b);
    if (raw !== undefined && raw !== null) out.push(goMeter(window, raw, now));
  }
  if (out.length === 0) throw new GoUnavailableError();
  return out;
}

type GoLimitsCacheValue = UsageSource & { limits?: GoLimit[] };

async function fetchGoLimits(o: UsageOptions): Promise<GoLimit[]> {
  const cred = await readGoCredential();
  const doFetch = o.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await doFetch(GO_USAGE_URL, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(GO_LIMITS_TIMEOUT_MS),
      headers: {
        accept: 'application/json',
        'user-agent': GO_USER_AGENT,
        authorization: `Bearer ${cred.token}`,
        ...(cred.orgId ? { 'x-opencode-org-id': cred.orgId } : {}),
      },
    });
  } catch {
    throw new GoUnavailableError();
  }
  try {
    if (res.status === 401) throw new GoNotSignedInError();
    if (res.status === 403) throw new GoNoPlanError();
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new GoUnavailableError();
    }
    return parseGoLimits(await readLimitedBody(res, GO_LIMITS_MAX_BODY), nowMs(o));
  } catch (err) {
    if (err instanceof GoNotSignedInError || err instanceof GoNoPlanError) throw err;
    throw new GoUnavailableError();
  }
}

async function collectGoLimits(o: UsageOptions): Promise<{ limits?: GoLimit[]; error?: string }> {
  const state = o.state ?? defaultState;
  const failed = state.caches.get('go-limits:failed');
  if (!o.refresh && failed && nowMs(o) - failed.atMs < GO_LIMITS_FAILURE_TTL_MS) return failed.value as { error: string };
  try {
    const cached = await withCache<GoLimitsCacheValue>('go-limits', GO_LIMITS_TTL_MS, o, async () => {
      const limits = await fetchGoLimits(o);
      state.caches.delete('go-limits:failed');
      return { available: true, asOf: new Date(nowMs(o)).toISOString(), limits };
    });
    return { limits: cached.limits };
  } catch (err) {
    const error = err instanceof GoNotSignedInError ? GO_NOT_SIGNED_IN_MSG : err instanceof GoNoPlanError ? GO_NO_PLAN_MSG : GO_UNAVAILABLE_MSG;
    const value = { error };
    state.caches.set('go-limits:failed', { atMs: nowMs(o), value });
    return value;
  }
}

// --- agy ----------------------------------------------------------------

class AgyScanTimeoutError extends Error {}

type AgyRunsFn = (dir: string) => Promise<AgyRun[]>;

export interface AgyRun {
  mtimeMs: number;
  tokens: number;
  stopped: boolean;
}

/** `usage` of one result.json: input + output + reasoning + cache_read. */
function agyTokens(data: Record<string, unknown>): number {
  const usage = data.usage;
  const src: Record<string, unknown> =
    usage && typeof usage === 'object' && !Array.isArray(usage) ? (usage as Record<string, unknown>) : {};
  return num(src.input) + num(src.output) + num(src.reasoning) + num(src.cache_read);
}

/** Opens without following symlinks or blocking, re-checks the handle, reads at most the cap. */
async function readBounded(path: string): Promise<string> {
  const fh = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > AGY_MAX_RESULT_BYTES) throw new Error('result.json skipped');
    const buf = Buffer.alloc(Math.min(st.size, AGY_MAX_RESULT_BYTES));
    let off = 0;
    while (off < buf.length) {
      const { bytesRead } = await fh.read(buf, off, buf.length - off, off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    return buf.toString('utf8', 0, off);
  } finally {
    await fh.close();
  }
}

/** Scans the result.json of every finished task: the same three-level layout as the workers panel. */
async function agyRuns(dir: string): Promise<AgyRun[]> {
  const repos = (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  const runs: AgyRun[] = [];
  for (const repo of repos) {
    let tasks: string[];
    try {
      tasks = (await readdir(join(dir, repo), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      continue; // unreadable repo dir: skip it, scan the rest
    }
    for (const slug of tasks) {
      const resultPath = join(dir, repo, slug, 'result.json');
      let st;
      try {
        st = await lstat(resultPath);
      } catch {
        continue; // still running (no result yet)
      }
      // Regular files only (no symlinks, FIFOs, devices) and bounded in size.
      if (!st.isFile() || st.size > AGY_MAX_RESULT_BYTES) continue;
      try {
        const data = parseObject(await readBounded(resultPath));
        runs.push({
          mtimeMs: st.mtimeMs,
          tokens: agyTokens(data),
          stopped: data.stopped_by !== undefined || data.ok === false,
        });
      } catch {
        continue; // an unreadable result.json must not fail the whole window
      }
    }
  }
  return runs;
}

function agyWindows(runs: AgyRun[], now: number): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const days of AGY_DAYS) {
    const inWindow = runs.filter((r) => now - r.mtimeMs <= days * DAY_MS);
    windows.push({
      days,
      tokens: inWindow.reduce((sum, r) => sum + r.tokens, 0),
      runs: inWindow.length,
      stopped: inWindow.filter((r) => r.stopped).length,
    });
  }
  return windows;
}

class AgyLimitsUnavailableError extends Error {}

/** Shim so the not-logged-in signal survives without exporting a new error class. */
class AgyNotLoggedInErrorShim extends Error {}

export interface AgyLimit { group: string; window: '5h' | 'weekly'; utilization: number | null; resetsAt: string | null }

function containsNotLoggedIn(s: string): boolean {
  return s.toLowerCase().includes('not logged in');
}

/** "Gemini Models" -> "Gemini", "Claude and GPT models" -> "Claude/GPT"; unknown names pass through. */
function shortAgyGroup(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes('gemini')) return 'Gemini';
  if (lower.includes('claude') || lower.includes('gpt') || lower.includes('3p')) return 'Claude/GPT';
  return name;
}

/** Parses `agy -p /usage --output-format json`; throws unavailable / not-logged-in. Empty limits also throw. */
function parseAgyLimits(stdout: string): AgyLimit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new AgyLimitsUnavailableError();
  }
  if (!parsed || typeof parsed !== 'object' || (parsed as { status?: unknown }).status !== 'SUCCESS') {
    throw new AgyLimitsUnavailableError();
  }
  const groups = (parsed as { command?: { data?: { groups?: unknown } } }).command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) throw new AgyLimitsUnavailableError();
  const out: AgyLimit[] = [];
  for (const g of groups) {
    if (!g || typeof g !== 'object') continue;
    const name = typeof (g as { name?: unknown }).name === 'string' ? (g as { name: string }).name : '';
    // SwarmKit retired Argon (bench/FINDINGS.md); its separate quota is noise here.
    if (name.toLowerCase().includes('argon')) continue;
    const group = shortAgyGroup(name);
    const buckets = (g as { buckets?: unknown }).buckets;
    if (!Array.isArray(buckets)) continue;
    for (const b of buckets) {
      if (!b || typeof b !== 'object') continue;
      const w = (b as { window?: unknown }).window;
      if (w !== '5h' && w !== 'weekly') continue;
      const rf = (b as { remaining_fraction?: unknown }).remaining_fraction;
      let utilization: number | null = null;
      if (typeof rf === 'number' && Number.isFinite(rf)) {
        utilization = Math.min(100, Math.max(0, Math.round((1 - rf) * 100)));
      }
      const rt = (b as { reset_time?: unknown }).reset_time;
      out.push({ group, window: w, utilization, resetsAt: typeof rt === 'string' && rt ? rt : null });
    }
  }
  if (out.length === 0) throw new AgyLimitsUnavailableError();
  return out;
}

type AgyLimitsCacheValue = UsageSource & { limits?: AgyLimit[] };

async function collectAgyLimits(o: UsageOptions): Promise<{ limits?: AgyLimit[]; error?: string }> {
  const execFile = o.execFile;
  if (execFile === undefined) return { error: AGY_NOT_INSTALLED_MSG };
  const state = o.state ?? defaultState;
  const failed = state.caches.get('agy-limits:failed');
  if (!o.refresh && failed && nowMs(o) - failed.atMs < AGY_LIMITS_FAILURE_TTL_MS) return failed.value as { error: string };
  try {
    const cached = await withCache<AgyLimitsCacheValue>('agy-limits', AGY_LIMITS_TTL_MS, o, async () => {
      let stdout: string;
      let timer: NodeJS.Timeout | undefined;
      try {
        stdout = await Promise.race([
          execFile('agy', ['-p', '/usage', '--output-format', 'json'], {
            timeout: AGY_LIMITS_TIMEOUT_MS,
            killSignal: 'SIGKILL',
            maxBuffer: AGY_LIMITS_MAX_BUFFER,
            cwd: os.homedir(),
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('agy limits timed out')), AGY_LIMITS_TIMEOUT_MS + 1_000);
            timer.unref();
          }),
        ]);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'ENOENT') throw new MissingBinaryError();
        const hay = [(err as { stdout?: unknown }).stdout, (err as { stderr?: unknown }).stderr, (err as Error).message]
          .filter((v): v is string => typeof v === 'string')
          .join('\n');
        if (containsNotLoggedIn(hay)) throw new AgyNotLoggedInErrorShim();
        if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new AgyLimitsUnavailableError();
        throw new AgyLimitsUnavailableError();
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (containsNotLoggedIn(stdout)) throw new AgyNotLoggedInErrorShim();
      const limits = parseAgyLimits(stdout);
      state.caches.delete('agy-limits:failed');
      return { available: true, asOf: new Date(nowMs(o)).toISOString(), limits };
    });
    return { limits: cached.limits };
  } catch (err) {
    let error = AGY_LIMITS_UNAVAILABLE_MSG;
    if (err instanceof MissingBinaryError) error = AGY_NOT_INSTALLED_MSG;
    else if (err instanceof AgyNotLoggedInErrorShim) error = AGY_NOT_LOGGED_IN_MSG;
    const value = { error };
    state.caches.set('agy-limits:failed', { atMs: nowMs(o), value });
    return value;
  }
}

async function collectAgyScan(o: UsageOptions, dir: string): Promise<AgyUsage> {
  try {
    return await withCache(`agy:${dir}`, AGY_TTL_MS, o, async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const runs = await Promise.race([
          (o.agyRuns ?? agyRuns)(dir),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new AgyScanTimeoutError()), o.agyScanTimeoutMs ?? AGY_SCAN_TIMEOUT_MS);
            timer.unref();
          }),
        ]);
        return { available: true, asOf: new Date(nowMs(o)).toISOString(), windows: agyWindows(runs, nowMs(o)) };
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
  } catch (err) {
    const error = err instanceof AgyScanTimeoutError ? AGY_SCAN_TIMEOUT_MSG : 'agy task dir unreadable';
    return { available: false, asOf: null, error, windows: [] };
  }
}

async function collectAgy(o: UsageOptions): Promise<AgyUsage> {
  const dir = o.taskDir ?? process.env.AGY_TASK_DIR ?? join(os.homedir(), '.agy-tasks');
  // Scan and limits run in parallel so a cold `agy` spawn never stacks behind the dir scan.
  const [scan, limitsRes] = await Promise.all([collectAgyScan(o, dir), collectAgyLimits(o)]);
  if (scan.available) {
    const out: AgyUsage & { limitsError?: string } = {
      ...scan,
      ...(limitsRes.limits ? { limits: limitsRes.limits } : {}),
      ...(limitsRes.error ? { error: limitsRes.error, limitsError: limitsRes.error } : {}),
    };
    return out;
  }
  if (limitsRes.limits) {
    const out: AgyUsage & { limitsError?: string } = {
      available: true,
      asOf: new Date(nowMs(o)).toISOString(),
      windows: [],
      limits: limitsRes.limits,
      ...(limitsRes.error ? { limitsError: limitsRes.error } : {}),
    };
    return out;
  }
  const out: AgyUsage & { limitsError?: string } = {
    ...scan,
    ...(limitsRes.error ? { limitsError: limitsRes.error } : {}),
  };
  return out;
}

// --- assembly -----------------------------------------------------------

function opencodeOffUsage(): OpencodeUsage {
  return { available: false, off: true, asOf: null, windows: [] };
}

export async function getUsage(opts: UsageOptions = {}): Promise<UsageReport> {
  const execFile: UsageExec =
    opts.execFile ??
    ((file, args, execOpts) => execFileP(file, args, { ...execOpts, killSignal: 'SIGKILL', maxBuffer: EXEC_MAX_BUFFER, cwd: os.homedir(), encoding: 'utf8' }).then((r) => String(r.stdout)));
  const o: UsageOptions = {
    ...opts,
    execFile,
    // Production default: the SDK's own query factory (tests inject a fake).
    queryFactory: opts.queryFactory ?? query,
  };
  const off = opencodeOff();
  // Each collector catches everything itself (its try/catch returns a fallback), so none rejects.
  const [claude, agy, opencode] = await Promise.all([
    collectClaude(o),
    collectAgy(o),
    off
      ? Promise.resolve(opencodeOffUsage())
      : Promise.all([collectOpencode(o), collectGoLimits(o)]).then(([opencodeStats, go]) => ({
          ...opencodeStats,
          ...(go.limits ? { limits: go.limits } : {}),
          ...(go.error ? { limitsError: go.error } : {}),
        })),
  ]);
  // The switch may flip while the collectors run: never hand out OpenCode data once it is off.
  return { claude, opencode: opencodeOff() ? opencodeOffUsage() : opencode, agy };
}

/**
 * Fast lane limits for the plan-limit fallback: only the agy and opencode Go
 * plan limits, without the claude probe, the opencode stats calls or the agy
 * task-dir scan (nothing heavy right after a limit hit).
 */
export async function getLaneLimits(
  opts: UsageOptions = {},
): Promise<Pick<UsageReport, 'agy' | 'opencode'>> {
  const execFile: UsageExec =
    opts.execFile ??
    ((file, args, execOpts) => execFileP(file, args, { ...execOpts, killSignal: 'SIGKILL', maxBuffer: EXEC_MAX_BUFFER, cwd: os.homedir(), encoding: 'utf8' }).then((r) => String(r.stdout)));
  const o: UsageOptions = {
    ...opts,
    execFile,
    queryFactory: opts.queryFactory ?? query,
  };
  const off = opencodeOff();
  const [agyLimits, go] = await Promise.all([
    collectAgyLimits(o),
    off ? Promise.resolve(null) : collectGoLimits(o),
  ]);
  const asOf = new Date(nowMs(o)).toISOString();
  const agy: AgyUsage = agyLimits.limits
    ? { available: true, asOf, windows: [], limits: agyLimits.limits }
    : { available: false, asOf: null, error: agyLimits.error ?? AGY_LIMITS_UNAVAILABLE_MSG, windows: [] };
  const opencode: OpencodeUsage =
    go === null || opencodeOff()
      ? opencodeOffUsage()
      : go.limits
        ? { available: true, asOf, windows: [], limits: go.limits }
        : { available: false, asOf: null, error: go.error, windows: [], limitsError: go.error };
  return { agy, opencode };
}
