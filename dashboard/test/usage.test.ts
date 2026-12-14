// Usage collectors: opencode stats parsing, fallback paths, agy result.json windows,
// cache TTLs with a fake clock, the claude probe mapping (including its finally) and the
// OpenCode Go plan-limits fetch (fake auth.json / opencode.db + mocked fetch, never the network).
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, Query, SDKRateLimitInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type {
  AgyRun,
  UsageExec,
  UsageQueryFactory,
  UsageOptions,
} from '../server/usage.ts';
import { createUsageState, getUsage, noteRateLimit } from '../server/usage.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

// Every test runs against an empty XDG_DATA_HOME and XDG_CONFIG_HOME: the Go collector
// never reads the real opencode auth.json nor calls the network, and a real
// opencode-off file on the machine never affects existing tests.
const realXdg = process.env.XDG_DATA_HOME;
const realConfigXdg = process.env.XDG_CONFIG_HOME;
let emptyXdg: string;
let emptyConfigXdg: string;
beforeAll(async () => {
  emptyXdg = await mkdtemp(join(tmpdir(), 'usage-xdg-empty-'));
  emptyConfigXdg = await mkdtemp(join(tmpdir(), 'usage-config-empty-'));
  process.env.XDG_DATA_HOME = emptyXdg;
  process.env.XDG_CONFIG_HOME = emptyConfigXdg;
  vi.stubGlobal('fetch', async () => {
    throw new Error('network disabled in tests');
  });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  if (realXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = realXdg;
  if (realConfigXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = realConfigXdg;
  await rm(emptyXdg, { recursive: true, force: true });
  await rm(emptyConfigXdg, { recursive: true, force: true });
});
/** Epoch seconds a day ahead of the real clock: session records with it are never stale. */
const FUTURE_RESET = Math.floor(Date.now() / 1000) + 86_400;

/**
 * Collectors that don't care about claude inject this instead of the SDK default,
 * so no real probe process is ever spawned in tests.
 */
const noProbeFactory: UsageQueryFactory = () => {
  throw new Error('no probe in this test');
};

interface QueryRecord {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
  usages: Array<Promise<unknown>>;
  interrupts: number;
}

function fakeQuery(
  usage: (q: QueryRecord) => Promise<unknown>,
): { factory: UsageQueryFactory; queries: QueryRecord[] } {
  const queries: QueryRecord[] = [];
  const factory: UsageQueryFactory = ({ prompt, options }) => {
    const record: QueryRecord = { prompt, options, usages: [], interrupts: 0 };
    queries.push(record);
    const q = {
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: (opts: unknown) => {
        void opts;
        const p = usage(record);
        record.usages.push(p);
        return p;
      },
      interrupt: async () => {
        record.interrupts += 1;
      },
    } as unknown as Query;
    return q;
  };
  return { factory, queries };
}

function clockOf(): { now: () => number; advance: (ms: number) => void } {
  let t = 1_000_000_000_000;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

/** exec counting calls, returning a canned stdout for `opencode stats --days N --json`. */
function fakeStats(responses: Record<string, string>): { exec: UsageExec; calls: string[] } {
  const calls: string[] = [];
  const exec: UsageExec = async (file, args, execOpts) => {
    void execOpts;
    calls.push(`${file} ${args.join(' ')}`);
    if (file === 'agy') throw Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
    if (file !== 'opencode') throw Object.assign(new Error(`not opencode: ${file}`), { code: 'ENOENT' });
    const daysIdx = args.indexOf('--days');
    const days = daysIdx >= 0 ? args[daysIdx + 1] : args[0];
    const body = responses[days ?? ''];
    if (body === undefined) throw new Error(`no canned stats for days=${days}`);
    return body;
  };
  return { exec, calls };
}

/** Only opencode invocations: the shared fake also records the `agy -p /usage` call. */
function opencodeCallsOnly(calls: string[]): string[] {
  return calls.filter((c) => c.startsWith('opencode '));
}

/** Fast fake for tests that don't care about collectors: never spawns, answers ENOENT for any binary. */
const enoentExec: UsageExec = async () => {
  throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
};

describe('opencode collector', () => {
  it('parses tokens (input+output+reasoning+cache read/write) and cost per window', async () => {
    const responses: Record<string, string> = {
      '1': JSON.stringify({ tokens: { input: 10, output: 20, reasoning: 3, cache: { read: 40, write: 5 } }, cost: 0.12 }),
      '7': JSON.stringify({ tokens: { input: 100, output: 200, reasoning: 30, cache: { read: 400, write: 50 } }, cost: 1.2 }),
      '30': JSON.stringify({ tokens: { input: 1, output: 2 }, cost: 0.01 }),
    };
    const { exec, calls } = fakeStats(responses);
    const report = await getUsage({ execFile: exec, queryFactory: noProbeFactory, state: createUsageState(), taskDir: join(tmpdir(), 'no-such-usage-stats-dir') });
    expect(report.opencode.available).toBe(true);
    expect(report.opencode.windows).toHaveLength(3);
    expect(report.opencode.windows.map((w) => w.days)).toEqual([1, 7, 30]);
    expect(report.opencode.windows[0]).toEqual({ days: 1, tokens: 78, costUsd: 0.12 });
    expect(report.opencode.windows[1]!.tokens).toBe(780);
    expect(report.opencode.windows[2]!.tokens).toBe(3);
    // execFile, never a shell: exactly three direct invocations
    expect(calls.filter((c) => c.includes('--days 1')).every((c) => c === 'opencode stats --days 1 --json')).toBe(true);
  });

  it('answers available:false with a reason when the binary is missing', async () => {
    const exec: UsageExec = async () => {
      throw Object.assign(new Error('spawn opencode ENOENT'), { code: 'ENOENT' });
    };
    const report = await getUsage({ execFile: exec, queryFactory: noProbeFactory, taskDir: join(tmpdir(), 'no-such-usage-dir'), state: createUsageState() });
    expect(report.opencode).toMatchObject({ available: false, asOf: null, error: 'opencode not installed' });
  });

  it('a failing opencode collector does not fail the others', async () => {
    const exec: UsageExec = async () => {
      throw new Error('stats exploded');
    };
    const agyDir = await mkdtemp(join(tmpdir(), 'usage-empty-'));
    try {
      const report = await getUsage({ execFile: exec, queryFactory: noProbeFactory, taskDir: agyDir, state: createUsageState() });
      expect(report.opencode.available).toBe(false);
      expect(report.opencode.error).toBe('opencode stats failed');
      expect(report.agy).toBeDefined();
      expect(report.claude).toBeDefined();
    } finally {
      await rm(agyDir, { recursive: true, force: true });
    }
  });
});

describe('agy collector', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'usage-agy-'));
    await mkdir(join(dir, 'repo-a', 'fresh-ok'), { recursive: true });
    await mkdir(join(dir, 'repo-a', 'fresh-stop'), { recursive: true });
    await mkdir(join(dir, 'repo-b', 'stale-ok'), { recursive: true });
    await writeFile(join(dir, 'repo-a', 'fresh-ok', 'result.json'), JSON.stringify({
      ok: true,
      usage: { input: 10, output: 5, reasoning: 2, cache_read: 8 },
    }));
    await writeFile(join(dir, 'repo-a', 'fresh-stop', 'result.json'), JSON.stringify({
      ok: false,
      stopped_by: 'timeout',
      usage: { input: 1, output: 0, cache_read: 1 },
    }));
    await writeFile(join(dir, 'repo-b', 'stale-ok', 'result.json'), JSON.stringify({
      ok: true,
      usage: { input: 900, output: 400, reasoning: 100, cache_read: 600 },
    }));
    // 8 days ago: outside both windows
    const ago = new Date(Date.now() - 8 * DAY_MS);
    await utimes(join(dir, 'repo-b', 'stale-ok', 'result.json'), ago, ago);
    // a still-running task (no result.json yet) is simply absent
    await mkdir(join(dir, 'repo-a', 'running'), { recursive: true });
    await writeFile(join(dir, 'repo-a', 'running', 'pid'), '1234');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('aggregates tokens/runs/stopped per window by result.json mtime', async () => {
    const report = await getUsage({ execFile: enoentExec, queryFactory: noProbeFactory, taskDir: dir, state: createUsageState() });
    expect(report.agy.available).toBe(true);
    expect(report.agy.windows).toHaveLength(2);
    const [day1, day7] = report.agy.windows;
    // fresh-ok=25 tokens, fresh-stop=2 tokens; stale (8 d) is outside both windows.
    expect(day1).toEqual({ days: 1, tokens: 27, runs: 2, stopped: 1 });
    expect(day7).toEqual({ days: 7, tokens: 27, runs: 2, stopped: 1 });
  });

  it('answers available:false when the task dir is missing', async () => {
    const report = await getUsage({ execFile: enoentExec, queryFactory: noProbeFactory, taskDir: join(dir, 'no-such-dir'), state: createUsageState() });
    expect(report.agy).toMatchObject({ available: false, asOf: null, error: 'agy task dir unreadable' });
  });
});

describe('cache TTL', () => {
  it('reuses collector values within their TTL and recomputes after it', async () => {
    const responses: Record<string, string> = {
      '1': JSON.stringify({ tokens: { input: 3 } }),
      '7': JSON.stringify({ tokens: { input: 3 } }),
      '30': JSON.stringify({ tokens: { input: 3 } }),
    };
    let stats = fakeStats(responses);
    const clock = clockOf();
    const state = createUsageState();
    const agyDir = await mkdtemp(join(tmpdir(), 'usage-empty-'));
    const base = (): UsageOptions => ({ execFile: stats.exec, queryFactory: noProbeFactory, now: clock.now, taskDir: agyDir, state });
    try {
      await getUsage(base()); // prime: opencode + agy computed, claude from session (no factory)
      expect(opencodeCallsOnly(stats.calls).length).toBe(3);

      clock.advance(30_000);
      const warm = await getUsage(base());
      expect(opencodeCallsOnly(stats.calls).length).toBe(3); // exec never invoked again: all within TTL
      expect(warm.opencode.windows[0]!.tokens).toBe(3);

      clock.advance(61_000); // opencode/agy caches (60 s) expire
      const after = fakeStats(responses);
      stats = after;
      const cold = await getUsage(base());
      expect(opencodeCallsOnly(after.calls).length).toBe(3);
      expect(cold.opencode.available).toBe(true);
    } finally {
      await rm(agyDir, { recursive: true, force: true });
    }
  });

  it('refresh:1 bypasses the caches', async () => {
    const responses: Record<string, string> = {
      '1': JSON.stringify({ tokens: { input: 2 } }),
      '7': JSON.stringify({ tokens: { input: 2 } }),
      '30': JSON.stringify({ tokens: { input: 2 } }),
    };
    const { exec, calls } = fakeStats(responses);
    const state = createUsageState();
    const agyDir = await mkdtemp(join(tmpdir(), 'usage-empty-'));
    try {
      await getUsage({ execFile: exec, queryFactory: noProbeFactory, taskDir: agyDir, state });
      expect(opencodeCallsOnly(calls).length).toBe(3);
      await getUsage({ execFile: exec, queryFactory: noProbeFactory, taskDir: agyDir, state, refresh: true });
      expect(opencodeCallsOnly(calls).length).toBe(6); // all windows recomputed despite the fresh TTL
    } finally {
      await rm(agyDir, { recursive: true, force: true });
    }
  });
});

describe('claude probe', () => {
  const probeResponse = {
    session: {},
    subscription_type: 'max',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 42, resets_at: '2026-01-01T00:00:00.000Z' },
      seven_day: null,
      seven_day_opus: { utilization: 11, resets_at: null },
    },
  };

  it('maps the usage response and always closes the query', async () => {
    const { factory, queries } = fakeQuery(() => Promise.resolve(probeResponse));
    const report = await getUsage({ execFile: enoentExec, queryFactory: factory, taskDir: join(tmpdir(), 'no-such-usage-dir'), state: createUsageState() });
    expect(report.claude).toMatchObject({
      available: true,
      source: 'probe',
      subscription: 'max',
      fiveHour: { utilization: 42, resetsAt: '2026-01-01T00:00:00.000Z' },
      sevenDayOpus: { utilization: 11, resetsAt: null },
    });
    expect(report.claude.sevenDay).toBeUndefined();
    expect(report.claude.sevenDaySonnet).toBeUndefined();

    const [q] = queries;
    expect(q.options.settingSources).toEqual([]);
    expect(q.options.mcpServers).toEqual({});
    expect(q.options.strictMcpConfig).toBe(true);
    expect(q.options.tools).toEqual([]);
    await expect(
      q.options.canUseTool!('Bash', {}, { signal: new AbortController().signal, toolUseID: 't' } as never),
    ).resolves.toMatchObject({ behavior: 'deny' });
    expect(q.options.cwd).toBe(os.homedir());
    // The probe leaves no trace: no transcript under ~/.claude/projects.
    expect(q.options.persistSession).toBe(false);
    // Streaming-input mode: a real async-iterable prompt (generator instance, not a function).
    expect(q.prompt[Symbol.asyncIterator]).toBeTypeOf('function');
    expect((q.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]().next).toBeTypeOf('function');
    expect(q.interrupts).toBe(1); // closed in finally
  });

  it('rate_limits_available:false falls back to the latest rate_limit_event record', async () => {
    const state = createUsageState();
    noteRateLimit({
      rateLimitType: 'five_hour',
      utilization: 0.43, // 0-1 fraction: normalised to 43
      resetsAt: FUTURE_RESET,
    } as SDKRateLimitInfo, state);
    const { factory, queries } = fakeQuery(() =>
      Promise.resolve({ subscription_type: null, rate_limits_available: false, rate_limits: null }),
    );
    const report = await getUsage({ execFile: enoentExec, queryFactory: factory, taskDir: join(tmpdir(), 'no-such-usage-dir'), state });
    expect(report.claude).toMatchObject({
      available: true,
      source: 'session',
      fiveHour: { utilization: 43, resetsAt: new Date(FUTURE_RESET * 1000).toISOString() },
    });
    expect(queries[0]!.interrupts).toBe(1);
  });

  it('a throwing probe never fails the report and still closes the query', async () => {
    const state = createUsageState();
    noteRateLimit({
      rateLimitType: 'seven_day',
      utilization: 180, // out of range: clamped to 100
      resetsAt: undefined,
    } as SDKRateLimitInfo, state);
    const { factory, queries } = fakeQuery(() => Promise.reject(new Error('usage endpoint down')));
    const report = await getUsage({ execFile: enoentExec, queryFactory: factory, taskDir: join(tmpdir(), 'no-such-usage-dir'), state });
    expect(report.claude).toMatchObject({ available: true, source: 'session' });
    expect(report.claude.fiveHour).toBeUndefined();
    expect(report.claude.sevenDay).toMatchObject({ utilization: 100, resetsAt: null });
    expect(queries[0]!.interrupts).toBe(1);
    expect(report.opencode).toBeDefined();
    expect(report.agy).toBeDefined();
  });

  it('no rate_limit_event record at all: a failed probe answers available:false, unknown types are ignored', async () => {
    const state = createUsageState();
    noteRateLimit({ rateLimitType: 'overage', utilization: 99 } as SDKRateLimitInfo, state); // must be ignored
    const { factory } = fakeQuery(() => Promise.reject(new Error('down')));
    const report = await getUsage({ execFile: enoentExec, queryFactory: factory, taskDir: join(tmpdir(), 'no-such-usage-dir'), state });
    expect(report.claude).toMatchObject({ available: false, error: 'no limits recorded yet' });
  });
});

describe('claude probe backoff', () => {
  const unavailable = { subscription_type: null, rate_limits_available: false, rate_limits: null };

  it('rate_limits_available:false: no second probe within 5 min, one after; refresh does not skip it', async () => {
    const clock = clockOf();
    const state = createUsageState();
    const { factory, queries } = fakeQuery(() => Promise.resolve(unavailable));
    const run = (refresh = false) => getUsage({ queryFactory: factory, state, now: clock.now, refresh, execFile: async () => '{}', taskDir: join(tmpdir(), 'no-such-usage-dir') });
    await run();
    expect(queries).toHaveLength(1);
    clock.advance(4 * 60_000);
    await run();
    expect(queries).toHaveLength(1);
    clock.advance(61_000);
    await run();
    expect(queries).toHaveLength(2);
    await run(true);
    expect(queries).toHaveLength(2); // refresh bypasses the cache TTL, never the backoff
  });

  it('an error backs off 60 s', async () => {
    const clock = clockOf();
    const state = createUsageState();
    const { factory, queries } = fakeQuery(() => Promise.reject(new Error('down')));
    const run = () => getUsage({ queryFactory: factory, state, now: clock.now, execFile: async () => '{}', taskDir: join(tmpdir(), 'no-such-usage-dir') });
    await run();
    clock.advance(30_000);
    await run();
    expect(queries).toHaveLength(1);
    clock.advance(31_000);
    await run();
    expect(queries).toHaveLength(2);
  });
});

describe('utilisation scaling', () => {
  it('probe utilization is 0-100 and never rescaled (1 stays 1); clamped both ways', async () => {
    const { factory } = fakeQuery(() =>
      Promise.resolve({
        subscription_type: 'pro',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 1, resets_at: null },
          seven_day: { utilization: 0.5, resets_at: null },
          seven_day_opus: { utilization: 250, resets_at: null },
          seven_day_sonnet: { utilization: -5, resets_at: null },
        },
      }),
    );
    const report = await getUsage({ execFile: enoentExec, queryFactory: factory, taskDir: join(tmpdir(), 'no-such-usage-dir'), state: createUsageState() });
    expect(report.claude.fiveHour!.utilization).toBe(1);
    expect(report.claude.sevenDay!.utilization).toBe(1); // 0.5 rounds, not x100
    expect(report.claude.sevenDayOpus!.utilization).toBe(100);
    expect(report.claude.sevenDaySonnet!.utilization).toBe(0);
  });
});

describe('single-flight', () => {
  it('concurrent calls share one opencode exec per window', async () => {
    const stats = fakeStats({ '1': '{}', '7': '{}', '30': '{}' });
    const slow: UsageExec = async (...a) => {
      await new Promise((r) => setTimeout(r, 20));
      return stats.exec(...a);
    };
    const state = createUsageState();
    const agyDir = await mkdtemp(join(tmpdir(), 'usage-empty-'));
    try {
      await Promise.all([1, 2, 3].map(() => getUsage({ execFile: slow, queryFactory: noProbeFactory, taskDir: agyDir, state })));
      expect(opencodeCallsOnly(stats.calls)).toHaveLength(3);
    } finally {
      await rm(agyDir, { recursive: true, force: true });
    }
  });

  it('negative-caches a non-ENOENT opencode failure for 60 s', async () => {
    let opencodeCalls = 0;
    const exec: UsageExec = async (file) => {
      if (file === 'opencode') opencodeCalls += 1;
      if (file === 'agy') throw Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
      throw new Error('boom');
    };
    const clock = clockOf();
    const state = createUsageState();
    const o = { execFile: exec, queryFactory: noProbeFactory, state, now: clock.now, taskDir: join(tmpdir(), 'no-such-usage-dir') };
    await getUsage(o);
    await getUsage(o);
    expect(opencodeCalls).toBe(3); // one parallel round (three windows), the second poll is negative-cached
    clock.advance(61_000);
    await getUsage(o);
    expect(opencodeCalls).toBe(6);
  });
});

describe('agy scan hardening', () => {
  it('skips symlinked and oversized result.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usage-agy-h-'));
    try {
      const ok = JSON.stringify({ ok: true, usage: { input: 5 } });
      await mkdir(join(dir, 'r', 'good'), { recursive: true });
      await mkdir(join(dir, 'r', 'link'), { recursive: true });
      await mkdir(join(dir, 'r', 'big'), { recursive: true });
      await writeFile(join(dir, 'r', 'good', 'result.json'), ok);
      await writeFile(join(dir, 'target.json'), ok);
      await symlink(join(dir, 'target.json'), join(dir, 'r', 'link', 'result.json'));
      await writeFile(join(dir, 'r', 'big', 'result.json'), JSON.stringify({ ok: true, usage: { input: 5 }, pad: 'x'.repeat(1024 * 1024 + 1) }));
      const report = await getUsage({ execFile: enoentExec, queryFactory: noProbeFactory, taskDir: dir, state: createUsageState() });
      expect(report.agy.windows[0]).toEqual({ days: 1, tokens: 5, runs: 1, stopped: 0 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('noteRateLimit', () => {
  it('overwrites the per-window record and ignores unknown types and non-numeric utilisation', async () => {
    const state = createUsageState();
    noteRateLimit({ rateLimitType: 'seven_day_sonnet', utilization: 200, resetsAt: 0 } as SDKRateLimitInfo, state);
    noteRateLimit({ rateLimitType: 'overage', utilization: 99 } as SDKRateLimitInfo, state); // unknown window: ignored
    noteRateLimit({ rateLimitType: 'five_hour', utilization: undefined, resetsAt: 100 } as SDKRateLimitInfo, state); // ignored
    noteRateLimit({ rateLimitType: 'five_hour', utilization: 64, resetsAt: FUTURE_RESET } as SDKRateLimitInfo, state);
    const { factory } = fakeQuery(() =>
      Promise.resolve({ subscription_type: null, rate_limits_available: false, rate_limits: null }),
    );
    const report = await getUsage({ execFile: enoentExec, queryFactory: factory, taskDir: join(tmpdir(), 'no-such-usage-dir'), state });
    expect(report.claude.source).toBe('session');
    expect(report.claude.sevenDaySonnet).toEqual({ utilization: 100, resetsAt: null });
    expect(report.claude.fiveHour).toEqual({ utilization: 64, resetsAt: new Date(FUTURE_RESET * 1000).toISOString() });
  });
});

describe('review fixes', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const unavailable = { subscription_type: null, rate_limits_available: false, rate_limits: null };

  it('drops stale session limits (reset in the past, older than the window); nothing left is unavailable', async () => {
    const state = createUsageState();
    noteRateLimit({ rateLimitType: 'five_hour', utilization: 50, resetsAt: FUTURE_RESET } as SDKRateLimitInfo, state);
    noteRateLimit({ rateLimitType: 'seven_day', utilization: 30, resetsAt: FUTURE_RESET } as SDKRateLimitInfo, state);
    const { factory } = fakeQuery(() => Promise.resolve(unavailable));
    const at = (offsetMs: number) => getUsage({ queryFactory: factory, state, now: () => Date.now() + offsetMs, execFile: async () => '{}', taskDir: join(tmpdir(), 'no-such-usage-dir'), refresh: true });
    // 6 h on: five_hour record is older than 5 h, seven_day still fresh
    const r1 = await at(6 * 3_600_000);
    expect(r1.claude.fiveHour).toBeUndefined();
    expect(r1.claude.sevenDay).toMatchObject({ utilization: 30 });
    // past both resets: nothing left
    const r2 = await at(2 * DAY_MS);
    expect(r2.claude).toMatchObject({ available: false, error: 'no limits recorded yet' });
    // empty session answer carries the same error
    const empty = await getUsage({ execFile: enoentExec, queryFactory: fakeQuery(() => Promise.resolve(unavailable)).factory, taskDir: join(tmpdir(), 'no-such-usage-dir'), state: createUsageState() });
    expect(empty.claude).toMatchObject({ available: false, error: 'no limits recorded yet' });
  });

  it('event utilization of exactly 1 is 1 %, a fraction below 1 is scaled', async () => {
    const state = createUsageState();
    noteRateLimit({ rateLimitType: 'five_hour', utilization: 1, resetsAt: FUTURE_RESET } as SDKRateLimitInfo, state);
    noteRateLimit({ rateLimitType: 'seven_day', utilization: 0.5, resetsAt: FUTURE_RESET } as SDKRateLimitInfo, state);
    const { factory } = fakeQuery(() => Promise.resolve(unavailable));
    const report = await getUsage({ execFile: enoentExec, queryFactory: factory, taskDir: join(tmpdir(), 'no-such-usage-dir'), state });
    expect(report.claude.fiveHour!.utilization).toBe(1);
    expect(report.claude.sevenDay!.utilization).toBe(50);
  });

  it('two states do not share a probe', async () => {
    const release: Array<() => void> = [];
    const { factory, queries } = fakeQuery(() => new Promise((resolve) => { release.push(() => resolve(unavailable)); }));
    const opts = { queryFactory: factory, execFile: async () => '{}', taskDir: join(tmpdir(), 'no-such-usage-dir') };
    const a = getUsage({ ...opts, state: createUsageState() });
    const b = getUsage({ ...opts, state: createUsageState() });
    await vi.waitFor(() => expect(queries).toHaveLength(2));
    release.forEach((r) => r());
    await Promise.all([a, b]);
  });

  it('refresh during a probe backoff does not probe', async () => {
    const clock = clockOf();
    const state = createUsageState();
    const { factory, queries } = fakeQuery(() => Promise.reject(new Error('down')));
    const run = (refresh: boolean) => getUsage({ queryFactory: factory, state, now: clock.now, refresh, execFile: async () => '{}', taskDir: join(tmpdir(), 'no-such-usage-dir') });
    await run(false);
    await run(true);
    expect(queries).toHaveLength(1);
  });

  it('starts the three opencode stats calls in parallel', async () => {
    const started: string[] = [];
    const release: Array<() => void> = [];
    const exec: UsageExec = (file, args) => {
      started.push(`${file} ${args.join(' ')}`);
      if (file === 'agy') return Promise.resolve(JSON.stringify({ status: 'ERROR' }));
      return new Promise<string>((resolve) => { release.push(() => resolve('{}')); });
    };
    const p = getUsage({ execFile: exec, queryFactory: noProbeFactory, taskDir: join(tmpdir(), 'no-such-usage-dir'), state: createUsageState() });
    await vi.waitFor(() => expect(started.filter((c) => c.startsWith('opencode '))).toHaveLength(3));
    expect(started.filter((c) => c.startsWith('opencode stats --days '))).toHaveLength(3);
    expect(started.every((c) => c.startsWith('opencode stats --days ') || c.startsWith('agy '))).toBe(true);
    expect(started.some((c) => c.startsWith('opencode stats --days 1 '))).toBe(true);
    release.forEach((r) => r());
    const report = await p;
    expect(report.opencode.available).toBe(true);
  });

  it('a maxBuffer overflow answers "opencode stats output too large"', async () => {
    const exec: UsageExec = async () => {
      throw Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    };
    const report = await getUsage({ execFile: exec, queryFactory: noProbeFactory, taskDir: join(tmpdir(), 'no-such-usage-dir'), state: createUsageState() });
    expect(report.opencode).toMatchObject({ available: false, error: 'opencode stats output too large' });
  });

  it('a hung agy scan times out after 5 s and the next call retries', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const agyRuns = (): Promise<AgyRun[]> => {
      calls += 1;
      return calls === 1 ? new Promise<AgyRun[]>(() => {}) : Promise.resolve([]);
    };
    const o = { queryFactory: noProbeFactory, execFile: async () => '{}', agyRuns, taskDir: '/x', state: createUsageState() };
    const first = getUsage(o);
    await vi.advanceTimersByTimeAsync(5_001);
    expect((await first).agy).toMatchObject({ available: false, error: 'agy task scan timed out' });
    const second = await getUsage(o);
    expect(calls).toBe(2);
    expect(second.agy.available).toBe(true);
  });
});

describe('agy limits', () => {
  const RESET_5H = '2026-10-25T01:00:00.000Z';
  const RESET_WEEKLY = '2026-11-01T00:00:00.000Z';
  const goodLimits = JSON.stringify({
    status: 'SUCCESS',
    response: 'Gemini Models\tweekly\t100%\n',
    usage: { input: 0, output: 0 },
    command: {
      data: {
        description: 'usage',
        groups: [
          {
            name: 'Gemini Models',
            description: 'g',
            buckets: [
              { id: 'gemini-weekly', name: 'weekly', window: 'weekly', remaining_fraction: 1, reset_time: RESET_WEEKLY },
              { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.75, reset_time: RESET_5H },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'c',
            buckets: [
              { id: '3p-weekly', name: 'weekly', window: 'weekly', remaining_fraction: 1, reset_time: RESET_WEEKLY },
              { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.75, reset_time: RESET_5H },
            ],
          },
          {
            name: 'Gemini 4 Argon',
            description: 'a',
            buckets: [{ id: 'argon-weekly', name: 'weekly', window: 'weekly', remaining_fraction: 0.4, reset_time: RESET_WEEKLY }],
          },
        ],
      },
    },
  });

  function fakeBoth(agy: { stdout?: string; error?: unknown }, opencodeBody = '{}'): {
    exec: UsageExec;
    agyCalls: string[];
    agyOpts: Array<{ timeout?: number; killSignal?: unknown; maxBuffer?: number; cwd?: string }>;
  } {
    const agyCalls: string[] = [];
    const agyOpts: Array<{ timeout?: number; killSignal?: unknown; maxBuffer?: number; cwd?: string }> = [];
    const exec: UsageExec = async (file, args, execOpts) => {
      if (file === 'agy') {
        agyCalls.push(`${file} ${args.join(' ')}`);
        agyOpts.push(execOpts);
        if (agy.error) throw agy.error;
        return agy.stdout ?? '';
      }
      if (file === 'opencode') return opencodeBody;
      throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
    };
    return { exec, agyCalls, agyOpts };
  }

  it('parses both groups and windows with used % (1 -> 0, 0.75 -> 25), dropping Argon', async () => {
    const { exec, agyCalls, agyOpts } = fakeBoth({ stdout: goodLimits });
    const dir = await mkdtemp(join(tmpdir(), 'usage-agy-lim-'));
    try {
      const report = await getUsage({ execFile: exec, queryFactory: noProbeFactory, taskDir: dir, state: createUsageState() });
      expect(agyCalls).toEqual(['agy -p /usage --output-format json']);
      expect(agyOpts[0]).toMatchObject({
        timeout: 15_000,
        killSignal: 'SIGKILL',
        maxBuffer: 1 * 1024 * 1024,
        cwd: os.homedir(),
      });
      expect(report.agy.available).toBe(true);
      expect(report.agy.limits).toHaveLength(4);
      expect(report.agy.limits).toEqual(
        expect.arrayContaining([
          { group: 'Gemini', window: 'weekly', utilization: 0, resetsAt: RESET_WEEKLY },
          { group: 'Gemini', window: '5h', utilization: 25, resetsAt: RESET_5H },
          { group: 'Claude/GPT', window: 'weekly', utilization: 0, resetsAt: RESET_WEEKLY },
          { group: 'Claude/GPT', window: '5h', utilization: 25, resetsAt: RESET_5H },
        ]),
      );
      expect(report.agy.error).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('status != SUCCESS omits limits with a short error', async () => {
    const { exec } = fakeBoth({ stdout: JSON.stringify({ status: 'ERROR', response: 'nope', command: { data: { groups: [] } } }) });
    const dir = await mkdtemp(join(tmpdir(), 'usage-agy-lim-'));
    try {
      const report = await getUsage({ execFile: exec, queryFactory: noProbeFactory, taskDir: dir, state: createUsageState() });
      expect(report.agy.available).toBe(true);
      expect(report.agy.limits).toBeUndefined();
      expect(report.agy.error).toBe('agy limits unavailable');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('unparseable JSON omits limits with a short error', async () => {
    const { exec } = fakeBoth({ stdout: 'not json' });
    const dir = await mkdtemp(join(tmpdir(), 'usage-agy-lim-'));
    try {
      const report = await getUsage({ execFile: exec, queryFactory: noProbeFactory, taskDir: dir, state: createUsageState() });
      expect(report.agy.limits).toBeUndefined();
      expect(report.agy.error).toBe('agy limits unavailable');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('"not logged in" output maps to the logged-out error', async () => {
    const err = Object.assign(new Error('You are not logged into Antigravity'), {
      stdout: 'You are not logged into Antigravity',
      stderr: '',
    });
    const { exec } = fakeBoth({ error: err });
    const dir = await mkdtemp(join(tmpdir(), 'usage-agy-lim-'));
    try {
      const report = await getUsage({ execFile: exec, queryFactory: noProbeFactory, taskDir: dir, state: createUsageState() });
      expect(report.agy.limits).toBeUndefined();
      expect(report.agy.error).toBe('agy not logged in');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('missing binary maps to not installed', async () => {
    const { exec } = fakeBoth({ error: Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' }) });
    const dir = await mkdtemp(join(tmpdir(), 'usage-agy-lim-'));
    try {
      const report = await getUsage({ execFile: exec, queryFactory: noProbeFactory, taskDir: dir, state: createUsageState() });
      expect(report.agy.limits).toBeUndefined();
      expect(report.agy.error).toBe('agy not installed');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('caches successful limits 120 s', async () => {
    const fake = fakeBoth({ stdout: goodLimits });
    const clock = clockOf();
    const state = createUsageState();
    const dir = await mkdtemp(join(tmpdir(), 'usage-agy-lim-'));
    try {
      const base = (): UsageOptions => ({ execFile: fake.exec, queryFactory: noProbeFactory, now: clock.now, taskDir: dir, state });
      await getUsage(base());
      expect(fake.agyCalls.length).toBe(1);
      clock.advance(119_000);
      await getUsage(base());
      expect(fake.agyCalls.length).toBe(1);
      clock.advance(2_000);
      await getUsage(base());
      expect(fake.agyCalls.length).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('negative-caches limits failures 60 s', async () => {
    let calls = 0;
    const exec: UsageExec = async (file) => {
      if (file === 'agy') {
        calls += 1;
        throw new Error('boom');
      }
      return '{}';
    };
    const clock = clockOf();
    const state = createUsageState();
    const dir = await mkdtemp(join(tmpdir(), 'usage-agy-lim-'));
    try {
      const o = { execFile: exec, queryFactory: noProbeFactory, now: clock.now, taskDir: dir, state };
      await getUsage(o);
      await getUsage(o);
      expect(calls).toBe(1);
      clock.advance(61_000);
      await getUsage(o);
      expect(calls).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('consumption windows stay when limits fail', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usage-agy-lim-'));
    try {
      await mkdir(join(dir, 'repo-a', 'done'), { recursive: true });
      await writeFile(
        join(dir, 'repo-a', 'done', 'result.json'),
        JSON.stringify({ ok: true, usage: { input: 10, output: 5, reasoning: 2, cache_read: 8 } }),
      );
      const { exec } = fakeBoth({ error: new Error('limits down') });
      const report = await getUsage({ execFile: exec, queryFactory: noProbeFactory, taskDir: dir, state: createUsageState() });
      expect(report.agy.available).toBe(true);
      expect(report.agy.windows[0]).toEqual({ days: 1, tokens: 25, runs: 1, stopped: 0 });
      expect(report.agy.limits).toBeUndefined();
      expect(report.agy.error).toBe('agy limits unavailable');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports available:true with windows:[] when task dir is missing but limits loaded', async () => {
    const { exec } = fakeBoth({ stdout: goodLimits });
    const report = await getUsage({
      execFile: exec,
      queryFactory: noProbeFactory,
      taskDir: join(tmpdir(), 'no-such-agy-task-dir'),
      state: createUsageState(),
    });
    expect(report.agy.available).toBe(true);
    expect(report.agy.asOf).toEqual(expect.any(String));
    expect(report.agy.windows).toEqual([]);
    expect(report.agy.limits).toHaveLength(4);
    expect(report.agy.error).toBeUndefined();
    expect((report.agy as { limitsError?: string }).limitsError).toBeUndefined();
  });

  it('passes limitsError through when task dir is missing and limits fail', async () => {
    const err = Object.assign(new Error('You are not logged into Antigravity'), {
      stdout: 'You are not logged into Antigravity',
      stderr: '',
    });
    const { exec } = fakeBoth({ error: err });
    const report = await getUsage({
      execFile: exec,
      queryFactory: noProbeFactory,
      taskDir: join(tmpdir(), 'no-such-agy-task-dir-2'),
      state: createUsageState(),
    });
    expect(report.agy).toMatchObject({
      available: false,
      asOf: null,
      error: 'agy task dir unreadable',
      windows: [],
      limitsError: 'agy not logged in',
    });
    expect(report.agy.limits).toBeUndefined();
  });
});

describe('opencode Go limits', () => {
  const KEY = 'sk-test-SECRET-123';
  let xdg: string;

  async function writeAuth(content: unknown): Promise<void> {
    await mkdir(join(xdg, 'opencode'), { recursive: true });
    await writeFile(join(xdg, 'opencode', 'auth.json'), typeof content === 'string' ? content : JSON.stringify(content));
  }
  const NEW_SHAPE = {
    usage: {
      rolling: { status: 'ok', percent: 12.5, resetsAt: '2026-10-29T12:00:00.000Z' },
      weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-02T00:00:00.000Z' },
      monthly: { status: 'ok', percent: 40, resetsAt: '2026-11-30T00:00:00.000Z' },
    },
  };
  type Call = { url: string; init: RequestInit };
  function mockFetch(respond: () => Response | Promise<Response>): { fetch: typeof globalThis.fetch; calls: Call[] } {
    const calls: Call[] = [];
    const f = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return respond();
    }) as typeof globalThis.fetch;
    return { fetch: f, calls };
  }
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
  const run = (o: UsageOptions) => getUsage({ execFile: enoentExec, queryFactory: noProbeFactory, taskDir: '/nonexistent-agy', state: createUsageState(), ...o });

  beforeEach(async () => {
    xdg = await mkdtemp(join(tmpdir(), 'usage-xdg-'));
    process.env.XDG_DATA_HOME = xdg;
  });
  afterEach(async () => {
    process.env.XDG_DATA_HOME = emptyXdg;
    await rm(xdg, { recursive: true, force: true });
  });

  it('maps the {usage:{rolling,weekly,monthly}} shape, sends the fixed URL, redirect:error and bearer key', async () => {
    await writeAuth({ 'opencode-go': { type: 'api', key: KEY, metadata: { orgID: 'wrk_1' } } });
    const m = mockFetch(() => json(NEW_SHAPE));
    const report = await run({ fetch: m.fetch });
    expect(report.opencode.limits).toEqual([
      { window: 'rolling', utilization: 12.5, resetsAt: '2026-10-29T12:00:00.000Z', limited: false },
      { window: 'weekly', utilization: 100, resetsAt: '2026-11-02T00:00:00.000Z', limited: true },
      { window: 'monthly', utilization: 40, resetsAt: '2026-11-30T00:00:00.000Z', limited: false },
    ]);
    expect(report.opencode.limitsError).toBeUndefined();
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]!.url).toBe('https://opencode.ai/zen/go/v1/usage');
    expect(m.calls[0]!.init.redirect).toBe('error');
    expect(m.calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    const h = m.calls[0]!.init.headers as Record<string, string>;
    expect(h.authorization).toBe(`Bearer ${KEY}`);
    expect(h['x-opencode-org-id']).toBe('wrk_1');
    expect(h['user-agent']).toBe('swarmkit-dashboard/0.1');
    expect(JSON.stringify(report)).not.toContain(KEY);
  });

  it('maps the original {rollingUsage,weeklyUsage,monthlyUsage} shape; oauth access token, no org header', async () => {
    await writeAuth({ opencode: { type: 'oauth', access: KEY, refresh: 'r', expires: 1 } });
    const now = 1_000_000_000_000;
    const m = mockFetch(() => json({
      useBalance: false,
      rollingUsage: { status: 'ok', resetInSec: 60, usagePercent: 5 },
      weeklyUsage: { status: 'ok', resetInSec: 3600, usagePercent: 150 },
      monthlyUsage: { status: 'rate-limited', resetInSec: 7200, usagePercent: 99 },
    }));
    const report = await run({ fetch: m.fetch, now: () => now });
    expect(report.opencode.limits).toEqual([
      { window: 'rolling', utilization: 5, resetsAt: new Date(now + 60_000).toISOString(), limited: false },
      { window: 'weekly', utilization: 100, resetsAt: new Date(now + 3_600_000).toISOString(), limited: false },
      { window: 'monthly', utilization: 99, resetsAt: new Date(now + 7_200_000).toISOString(), limited: true },
    ]);
    const h = m.calls[0]!.init.headers as Record<string, string>;
    expect(h.authorization).toBe(`Bearer ${KEY}`);
    expect(h['x-opencode-org-id']).toBeUndefined();
  });

  it.each([
    [401, 'opencode not signed in'],
    [403, 'no OpenCode Go plan'],
    [500, 'go limits unavailable'],
  ])('HTTP %i answers the fixed error and keeps the opencode windows', async (status, msg) => {
    await writeAuth({ 'opencode-go': { type: 'api', key: KEY } });
    const m = mockFetch(() => new Response(`oops ${KEY}`, { status }));
    const report = await run({ fetch: m.fetch });
    expect(report.opencode.limitsError).toBe(msg);
    expect(report.opencode.limits).toBeUndefined();
    expect(report.opencode.windows).toEqual([]);
    expect(JSON.stringify(report)).not.toContain(KEY);
  });

  it('a thrown fetch error (timeout/abort, key in message) and a garbage body are "go limits unavailable"', async () => {
    await writeAuth({ 'opencode-go': { type: 'api', key: KEY } });
    const aborted = await run({ fetch: (async () => { throw new DOMException(`aborted ${KEY}`, 'TimeoutError'); }) as typeof fetch });
    expect(aborted.opencode.limitsError).toBe('go limits unavailable');
    const garbage = await run({ fetch: mockFetch(() => json({ nope: 1 })).fetch });
    expect(garbage.opencode.limitsError).toBe('go limits unavailable');
    expect(JSON.stringify([aborted, garbage])).not.toContain(KEY);
  });

  it('rejects an oversized body (header and stream)', async () => {
    await writeAuth({ 'opencode-go': { type: 'api', key: KEY } });
    const big = JSON.stringify({ ...NEW_SHAPE, pad: 'x'.repeat(70 * 1024) });
    const streamed = await run({ fetch: mockFetch(() => new Response(big, { status: 200 })).fetch });
    expect(streamed.opencode.limitsError).toBe('go limits unavailable');
    const header = await run({ fetch: mockFetch(() => new Response(JSON.stringify(NEW_SHAPE), { status: 200, headers: { 'content-length': '999999' } })).fetch });
    expect(header.opencode.limitsError).toBe('go limits unavailable');
  });

  it('missing file, bad file and missing entry never call fetch', async () => {
    const m = mockFetch(() => json(NEW_SHAPE));
    expect((await run({ fetch: m.fetch })).opencode.limitsError).toBe('opencode not signed in');
    await writeAuth('not json');
    expect((await run({ fetch: m.fetch })).opencode.limitsError).toBe('opencode not signed in');
    await writeAuth({ anthropic: { type: 'api', key: KEY } });
    const report = await run({ fetch: m.fetch });
    expect(report.opencode.limitsError).toBe('opencode not signed in');
    expect(m.calls).toHaveLength(0);
    expect(JSON.stringify(report)).not.toContain(KEY);
  });

  it('caches 120 s, failures 60 s, and refresh bypasses both', async () => {
    await writeAuth({ 'opencode-go': { type: 'api', key: KEY } });
    const clock = clockOf();
    const state = createUsageState();
    const ok = mockFetch(() => json(NEW_SHAPE));
    const base = (extra: Partial<UsageOptions> = {}) => run({ fetch: ok.fetch, now: clock.now, state, ...extra });
    await base();
    clock.advance(119_000);
    await base();
    expect(ok.calls).toHaveLength(1);
    clock.advance(2_000);
    await base();
    expect(ok.calls).toHaveLength(2);
    await base({ refresh: true });
    expect(ok.calls).toHaveLength(3);

    const bad = mockFetch(() => new Response('x', { status: 500 }));
    const st2 = createUsageState();
    const c2 = clockOf();
    const fail = () => run({ fetch: bad.fetch, now: c2.now, state: st2 });
    await fail();
    c2.advance(59_000);
    await fail();
    expect(bad.calls).toHaveLength(1);
    c2.advance(2_000);
    await fail();
    expect(bad.calls).toHaveLength(2);
    await run({ fetch: bad.fetch, now: c2.now, state: st2, refresh: true });
    expect(bad.calls).toHaveLength(3);
  });

  it('ignores a relative XDG_DATA_HOME (falls back to an empty fake home, never the real one)', async () => {
    const prevHome = process.env.HOME;
    process.env.HOME = xdg; // os.homedir() reads HOME: keep the fallback inside the temp dir
    try {
      await mkdir(join(process.cwd(), 'relative-xdg-never'), { recursive: true }).catch(() => {});
      process.env.XDG_DATA_HOME = 'relative-xdg-never';
      const m = mockFetch(() => json(NEW_SHAPE));
      const report = await run({ fetch: m.fetch });
      expect(report.opencode.limitsError).toBe('opencode not signed in');
      expect(m.calls).toHaveLength(0);
    } finally {
      process.env.HOME = prevHome;
      await rm(join(process.cwd(), 'relative-xdg-never'), { recursive: true, force: true });
    }
  });

  it('an oversize auth.json is "not signed in" and no request is made', async () => {
    await writeAuth(JSON.stringify({ 'opencode-go': { type: 'api', key: KEY }, pad: 'x'.repeat(70 * 1024) }));
    const m = mockFetch(() => json(NEW_SHAPE));
    const report = await run({ fetch: m.fetch });
    expect(report.opencode.limitsError).toBe('opencode not signed in');
    expect(m.calls).toHaveLength(0);
  });

  it('a non-file (directory) at the auth.json path is "not signed in"', async () => {
    await mkdir(join(xdg, 'opencode', 'auth.json'), { recursive: true });
    const m = mockFetch(() => json(NEW_SHAPE));
    const report = await run({ fetch: m.fetch });
    expect(report.opencode.limitsError).toBe('opencode not signed in');
    expect(m.calls).toHaveLength(0);
  });

  it('a huge resetInSec gives resetsAt null but keeps the limits', async () => {
    await writeAuth({ 'opencode-go': { type: 'api', key: KEY } });
    const m = mockFetch(() => json({
      rollingUsage: { status: 'ok', resetInSec: 1e15, usagePercent: 5 },
      weeklyUsage: { status: 'ok', resetInSec: 3600, usagePercent: 6 },
      monthlyUsage: { status: 'ok', resetInSec: -5, usagePercent: 7 },
    }));
    const report = await run({ fetch: m.fetch, now: () => 1_000_000_000_000 });
    expect(report.opencode.limitsError).toBeUndefined();
    expect(report.opencode.limits?.map((l) => l.resetsAt)).toEqual([null, new Date(1_000_000_000_000 + 3_600_000).toISOString(), null]);
  });

  // opencode 2.x: credentials live in opencode.db (`credential` table); auth.json is only a stale import.
  async function writeDb(rows: Array<{ integration: string; value: unknown; active: number; updated?: number }>): Promise<DatabaseSync> {
    await mkdir(join(xdg, 'opencode'), { recursive: true });
    const db = new DatabaseSync(join(xdg, 'opencode', 'opencode.db'));
    db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT NOT NULL, label TEXT, value TEXT NOT NULL, active INTEGER, time_updated INTEGER)');
    const ins = db.prepare('INSERT INTO credential (id, integration_id, label, value, active, time_updated) VALUES (?, ?, ?, ?, ?, ?)');
    rows.forEach((r, i) => ins.run(`c${i}`, r.integration, 'l', typeof r.value === 'string' ? r.value : JSON.stringify(r.value), r.active, r.updated ?? i));
    return db;
  }
  const authOf = (m: { calls: Call[] }) => (m.calls[0]!.init.headers as Record<string, string>).authorization;

  it('prefers the active opencode.db credential over a stale auth.json', async () => {
    await writeAuth({ 'opencode-go': { type: 'api', key: 'sk-stale-file' } });
    (await writeDb([
      { integration: 'opencode-go', value: { type: 'key', key: 'sk-old-inactive' }, active: 0, updated: 9 },
      { integration: 'opencode-go', value: { type: 'key', key: KEY, metadata: { orgID: 'wrk_db' } }, active: 1, updated: 5 },
    ])).close();
    const m = mockFetch(() => json(NEW_SHAPE));
    const report = await run({ fetch: m.fetch });
    expect(report.opencode.limits).toHaveLength(3);
    expect(authOf(m)).toBe(`Bearer ${KEY}`);
    expect((m.calls[0]!.init.headers as Record<string, string>)['x-opencode-org-id']).toBe('wrk_db');
    expect(JSON.stringify(report)).not.toContain(KEY);
  });

  it('uses the active Zen opencode db credential when there is no opencode-go one', async () => {
    (await writeDb([{ integration: 'opencode', value: { type: 'oauth', access: KEY }, active: 1 }])).close();
    const m = mockFetch(() => json(NEW_SHAPE));
    await run({ fetch: m.fetch });
    expect(authOf(m)).toBe(`Bearer ${KEY}`);
  });

  it('an existing credential table is the source of truth: no active credential is "not signed in", never auth.json', async () => {
    await writeAuth({ 'opencode-go': { type: 'api', key: KEY } });
    (await writeDb([{ integration: 'opencode-go', value: { type: 'key', key: 'sk-inactive' }, active: 0 }])).close();
    const m = mockFetch(() => json(NEW_SHAPE));
    const report = await run({ fetch: m.fetch });
    expect(report.opencode.limitsError).toBe('opencode not signed in');
    expect(m.calls).toHaveLength(0);
  });

  it('falls back to auth.json when the db has no credential table or is not a database', async () => {
    await writeAuth({ 'opencode-go': { type: 'api', key: KEY } });
    await mkdir(join(xdg, 'opencode'), { recursive: true });
    const empty = new DatabaseSync(join(xdg, 'opencode', 'opencode.db'));
    empty.exec('CREATE TABLE other (x TEXT)');
    empty.close();
    let m = mockFetch(() => json(NEW_SHAPE));
    await run({ fetch: m.fetch });
    expect(authOf(m)).toBe(`Bearer ${KEY}`);

    await writeFile(join(xdg, 'opencode', 'opencode.db'), 'not a database');
    m = mockFetch(() => json(NEW_SHAPE));
    await run({ fetch: m.fetch });
    expect(authOf(m)).toBe(`Bearer ${KEY}`);
  });

  it('a malformed active db row is skipped for the next usable one; none usable is "not signed in" (not auth.json)', async () => {
    await writeAuth({ 'opencode-go': { type: 'api', key: 'sk-stale-file' } });
    (await writeDb([
      { integration: 'opencode-go', value: 'not json', active: 1, updated: 9 },
      { integration: 'opencode', value: { type: 'oauth', access: KEY }, active: 1, updated: 1 },
    ])).close();
    let m = mockFetch(() => json(NEW_SHAPE));
    await run({ fetch: m.fetch });
    expect(authOf(m)).toBe(`Bearer ${KEY}`);

    await rm(join(xdg, 'opencode', 'opencode.db'));
    (await writeDb([{ integration: 'opencode-go', value: 'not json', active: 1 }])).close();
    m = mockFetch(() => json(NEW_SHAPE));
    const report = await run({ fetch: m.fetch });
    expect(report.opencode.limitsError).toBe('opencode not signed in');
    expect(m.calls).toHaveLength(0);
  });

  it('an oversize db value (counted in bytes) is not used', async () => {
    (await writeDb([{ integration: 'opencode-go', value: { type: 'key', key: KEY, pad: 'é'.repeat(40 * 1024) }, active: 1 }])).close();
    const m = mockFetch(() => json(NEW_SHAPE));
    const report = await run({ fetch: m.fetch });
    expect(report.opencode.limitsError).toBe('opencode not signed in');
    expect(m.calls).toHaveLength(0);
  });

  it('skips the db (falls back to auth.json) on a Node below 22.13, where readOnly is not honoured', async () => {
    await writeAuth({ 'opencode-go': { type: 'api', key: 'sk-file' } });
    (await writeDb([{ integration: 'opencode-go', value: { type: 'key', key: KEY }, active: 1 }])).close();
    const desc = Object.getOwnPropertyDescriptor(process.versions, 'node')!;
    Object.defineProperty(process.versions, 'node', { ...desc, value: '22.12.0' });
    try {
      const m = mockFetch(() => json(NEW_SHAPE));
      await run({ fetch: m.fetch });
      expect(authOf(m)).toBe('Bearer sk-file');
    } finally {
      Object.defineProperty(process.versions, 'node', desc);
    }
    const m2 = mockFetch(() => json(NEW_SHAPE));
    await run({ fetch: m2.fetch });
    expect(authOf(m2)).toBe(`Bearer ${KEY}`);
  });

  it('a numeric busy/locked errcode alone (no errstr) is "go limits unavailable"', async () => {
    await writeAuth({ 'opencode-go': { type: 'api', key: 'sk-stale-file' } });
    (await writeDb([{ integration: 'opencode-go', value: { type: 'key', key: KEY }, active: 1 }])).close();
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(() => {
      throw Object.assign(new Error('x'), { errcode: 5 | (2 << 8) });
    });
    try {
      const m = mockFetch(() => json(NEW_SHAPE));
      const report = await run({ fetch: m.fetch });
      expect(report.opencode.limitsError).toBe('go limits unavailable');
      expect(m.calls).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('a locked db is "go limits unavailable" (no stale-file fallback, no request)', async () => {
    await writeAuth({ 'opencode-go': { type: 'api', key: 'sk-stale-file' } });
    const db = await writeDb([{ integration: 'opencode-go', value: { type: 'key', key: KEY }, active: 1 }]);
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('BEGIN EXCLUSIVE');
    try {
      const m = mockFetch(() => json(NEW_SHAPE));
      const report = await run({ fetch: m.fetch });
      expect(report.opencode.limitsError).toBe('go limits unavailable');
      expect(m.calls).toHaveLength(0);
      expect(JSON.stringify(report)).not.toContain(KEY);
    } finally {
      db.exec('ROLLBACK');
      db.close();
    }
  });
});

describe('opencode-off switch', () => {
  let cfgDir = '';
  let dataDir = '';
  let prevCfg: string | undefined;
  let prevData: string | undefined;

  beforeEach(async () => {
    prevCfg = process.env.XDG_CONFIG_HOME;
    prevData = process.env.XDG_DATA_HOME;
    cfgDir = await mkdtemp(join(tmpdir(), 'usage-off-cfg-'));
    dataDir = await mkdtemp(join(tmpdir(), 'usage-off-data-'));
    process.env.XDG_CONFIG_HOME = cfgDir;
    process.env.XDG_DATA_HOME = dataDir;
    await mkdir(join(dataDir, 'opencode'), { recursive: true });
    await writeFile(join(dataDir, 'opencode', 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'sk-test' } }));
  });

  afterEach(async () => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    if (prevData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevData;
    await rm(cfgDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it('skips opencode stats and Go limits when off, then collects again once removed', async () => {
    const offFile = join(cfgDir, 'swarmkit', 'opencode-off');
    await mkdir(join(cfgDir, 'swarmkit'), { recursive: true });
    await writeFile(offFile, '');

    const stats = fakeStats({
      '1': JSON.stringify({ tokens: { input: 10 }, cost: 0.1 }),
      '7': JSON.stringify({ tokens: { input: 20 }, cost: 0.2 }),
      '30': JSON.stringify({ tokens: { input: 30 }, cost: 0.3 }),
    });
    const fetchCalls: string[] = [];
    const mockFetch = (async (url: unknown) => {
      fetchCalls.push(String(url));
      return new Response(
        JSON.stringify({
          usage: {
            rolling: { status: 'ok', percent: 15, resetsAt: '2026-10-29T12:00:00.000Z' },
          },
        }),
        { status: 200 },
      );
    }) as typeof globalThis.fetch;

    const state = createUsageState();
    const opts: UsageOptions = {
      execFile: stats.exec,
      fetch: mockFetch,
      queryFactory: noProbeFactory,
      taskDir: join(tmpdir(), 'no-such-off-agy'),
      state,
    };

    const offReport = await getUsage(opts);
    expect(opencodeCallsOnly(stats.calls)).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
    expect(offReport.opencode).toEqual({ available: false, off: true, asOf: null, windows: [] });

    // Removing the switch file restores collection immediately on the next call.
    await rm(offFile);
    const onReport = await getUsage(opts);
    expect(opencodeCallsOnly(stats.calls)).toHaveLength(3);
    expect(fetchCalls).toHaveLength(1);
    expect(onReport.opencode.available).toBe(true);
    expect(onReport.opencode.off).toBeUndefined();
    expect(onReport.opencode.windows[0]).toMatchObject({ days: 1, tokens: 10 });
    expect(onReport.opencode.limits).toEqual([
      { window: 'rolling', utilization: 15, resetsAt: '2026-10-29T12:00:00.000Z', limited: false },
    ]);

    // Re-creating the switch file takes effect even while the cache is still warm.
    await writeFile(offFile, '');
    const offAgain = await getUsage(opts);
    expect(opencodeCallsOnly(stats.calls)).toHaveLength(3);
    expect(fetchCalls).toHaveLength(1);
    expect(offAgain.opencode).toEqual({ available: false, off: true, asOf: null, windows: [] });
  });
});
