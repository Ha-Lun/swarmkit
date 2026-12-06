import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { claudeConfigDir, defaultIsAlive, liveHolder, liveHolders } from '../server/livesessions';

const base = mkdtempSync(path.join(homedir(), 'fleet-livesessions-test-'));
const dir = path.join(base, 'sessions');
mkdirSync(dir);
const children: ChildProcess[] = [];
let claudePid = 0;

async function spawnProc(args: string[], argv0?: string): Promise<number> {
  const child = spawn(
    process.execPath,
    ['-e', 'console.log("ready"); setInterval(() => {}, 60_000);', ...args],
    { stdio: ['ignore', 'pipe', 'ignore'], ...(argv0 ? { argv0 } : {}) },
  );
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve());
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`helper exited ${code}`)));
  });
  return child.pid!;
}

beforeAll(async () => {
  claudePid = await spawnProc(['/claude']);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const c of children) c.kill('SIGKILL');
  rmSync(base, { recursive: true, force: true });
});

const PID_FILE = path.join(dir, '999.json');

function writeHolder(overrides: Record<string, unknown>): void {
  writeFileSync(
    PID_FILE,
    JSON.stringify({
      pid: claudePid, // live claude-like process, so the default probe reports it
      sessionId: 'live-1',
      cwd: homedir(),
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'busy',
      ...overrides,
    }),
  );
}

describe('defaultIsAlive', () => {
  it('rejects non-positive / non-integer pids and non-claude live processes', () => {
    expect(defaultIsAlive(0)).toBe(false);
    expect(defaultIsAlive(-1)).toBe(false);
    expect(defaultIsAlive(1.5)).toBe(false);
    expect(defaultIsAlive(Number.NaN)).toBe(false);
    // This vitest/node process is alive, but its cmdline is not claude.
    expect(defaultIsAlive(process.pid)).toBe(false);
  });

  it('checks /proc/<pid>/cmdline argv[0] and later argv basenames', async () => {
    expect(defaultIsAlive(claudePid)).toBe(true);
    expect(defaultIsAlive(await spawnProc([], 'claude'))).toBe(true);
    expect(defaultIsAlive(await spawnProc([], '/tmp/claude/other'))).toBe(false);
    expect(defaultIsAlive(await spawnProc(['notes-about-claude.md']))).toBe(false);

    const aliveWith = (raw: string) => defaultIsAlive(123, { readCmdline: () => raw });
    expect(aliveWith('claude\0')).toBe(true);
    expect(aliveWith('/usr/bin/claude\0--resume\0x\0')).toBe(true);
    expect(aliveWith('node\0/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js\0')).toBe(true);
    expect(aliveWith('/home/u/.local/share/claude/versions/2.1.0\0')).toBe(true);

    expect(aliveWith('vim\0/home/u/claude-notes.md\0')).toBe(false);
    expect(aliveWith('vim\0/repo/.claude/settings.json\0')).toBe(false);
    expect(aliveWith('node\0server/claude-proxy.js\0')).toBe(false);
  });

  it('returns false on EACCES or ENOENT when /proc exists, and falls back to kill(0) only without /proc', () => {
    const kill = vi.fn();
    expect(
      defaultIsAlive(123, {
        readCmdline: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
        hasProc: () => false,
        kill,
      }),
    ).toBe(false);
    expect(kill).not.toHaveBeenCalled();

    expect(
      defaultIsAlive(123, {
        readCmdline: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
        hasProc: () => true,
        kill,
      }),
    ).toBe(false);
    expect(kill).not.toHaveBeenCalled();

    // Non-Linux (/proc absent): falls back to kill(pid, 0) where EPERM counts as alive.
    kill.mockImplementationOnce(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });
    expect(
      defaultIsAlive(123, {
        readCmdline: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
        hasProc: () => false,
        kill,
      }),
    ).toBe(true);
    expect(kill).toHaveBeenCalledWith(123, 0);

    kill.mockImplementationOnce(() => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); });
    expect(
      defaultIsAlive(123, {
        readCmdline: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
        hasProc: () => false,
        kill,
      }),
    ).toBe(false);
  });
});

describe('liveHolder', () => {
  it('finds a matching live holder from the sessions dir', async () => {
    writeHolder({});
    const holder = await liveHolder('live-1', { dir });
    expect(holder).toEqual({
      pid: claudePid,
      kind: 'interactive',
      status: 'busy',
      entrypoint: 'cli',
    });
  });

  it('ignores a dead pid (injected isAlive) and honors an injected alive probe', async () => {
    writeHolder({ pid: 4_242_424 });
    expect(await liveHolder('live-1', { dir, isAlive: () => false })).toBeUndefined();
    const holder = await liveHolder('live-1', { dir, isAlive: pid => pid === 4_242_424 });
    expect(holder?.pid).toBe(4_242_424); // the pid itself need not be ours: probes decide
  });

  it('ignores *.key files and unparseable *.json files', async () => {
    writeHolder({});
    writeFileSync(path.join(dir, '777.key'), '{"pid":1,"sessionId":"live-1"}');
    writeFileSync(path.join(dir, '888.json'), '{not json at all');
    expect(await liveHolder('live-1', { dir, isAlive: () => false })).toBeUndefined();
    // The well-formed file still wins over the noise.
    const holder = await liveHolder('live-1', { dir, isAlive: () => true });
    expect(holder?.pid).toBe(claudePid);
  });

  it('ignores records for other session ids and missing dirs', async () => {
    writeHolder({});
    expect(await liveHolder('live-2', { dir, isAlive: () => true })).toBeUndefined();
    rmSync(PID_FILE);
    expect(await liveHolder('live-1', { dir, isAlive: () => true })).toBeUndefined();
    expect(await liveHolder('live-1', { dir: path.join(dir, 'missing'), isAlive: () => true })).toBeUndefined();
  });

  it('defaults dir to CLAUDE_CONFIG_DIR (or ~/.claude) + sessions', () => {
    const prev = process.env.CLAUDE_CONFIG_DIR;
    try {
      delete process.env.CLAUDE_CONFIG_DIR;
      expect(claudeConfigDir()).toBe(path.join(homedir(), '.claude'));
      process.env.CLAUDE_CONFIG_DIR = base;
      expect(claudeConfigDir()).toBe(base);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  });
});

describe('liveHolders', () => {
  const bulkDir = path.join(base, 'sessions-bulk');

  /** Bulk read against an explicit dir: see the cached default-dir behavior separately. */
  it('maps session ids to {pid,status} and filters dead/invalid records', async () => {
    mkdirSync(bulkDir, { recursive: true });
    const bulkFile = path.join(bulkDir, `${claudePid}.json`);
    writeFileSync(bulkFile, JSON.stringify({
      pid: claudePid, // alive via the default probe
      sessionId: 'bulk-1',
      status: 'busy',
      kind: 'interactive',
      entrypoint: 'cli',
    }));
    writeFileSync(path.join(bulkDir, '888.json'), '{not json');
    writeFileSync(path.join(bulkDir, '999.json'), JSON.stringify({ pid: claudePid, sessionId: '', status: 'busy' }));
    writeFileSync(path.join(bulkDir, '1000.json'), JSON.stringify({ pid: claudePid, sessionId: 'bulk-2', status: 'idle' }));
    writeFileSync(path.join(bulkDir, 'non-claude.json'), JSON.stringify({ pid: process.pid, sessionId: 'bulk-3', status: 'busy' }));
    const holders = await liveHolders({ dir: bulkDir });
    expect(holders.get('bulk-1')).toMatchObject({ pid: claudePid, status: 'busy' });
    expect(holders.get('bulk-2')).toMatchObject({ pid: claudePid, status: 'idle' });
    expect(holders.has('bulk-3')).toBe(false); // live non-claude pid rejected
    expect(holders.size).toBe(2);
  });

  it('caches the default dir (2 s TTL) and re-reads when the dir changed', async () => {
    const cacheBase = mkdtempSync(path.join(homedir(), 'fleet-livesessions-bulk-'));
    const sessions = path.join(cacheBase, 'sessions');
    mkdirSync(sessions);
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cacheBase;
    try {
      writeFileSync(path.join(sessions, `${claudePid}.json`), JSON.stringify({
        pid: claudePid, sessionId: 'cache-1', status: 'busy',
      }));
      const first = await liveHolders();
      expect(first.get('cache-1')?.status).toBe('busy');
      // No dir change in between (TTL window): the very same cached map comes back.
      const second = await liveHolders();
      expect(second).toBe(first);
      // A new holder file changes the dir mtime: the cache is invalidated immediately.
      writeFileSync(path.join(sessions, '555.json'), JSON.stringify({
        pid: claudePid, sessionId: 'cache-2', status: 'idle',
      }));
      const third = await liveHolders();
      expect(first.has('cache-2')).toBe(false); // the cached snapshot did not know it
      expect(third.get('cache-2')?.status).toBe('idle');
      // An explicit dir/probe bypasses the cache entirely.
      rmSync(path.join(sessions, '555.json'));
      expect(await liveHolders({ dir: sessions, isAlive: (pid) => pid === claudePid })).not.toBe(first);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
      rmSync(cacheBase, { recursive: true, force: true });
    }
  });

  it('keeps the first record for a session id even if it is not a live holder', async () => {
    // liveHolder keeps the first ALIVE record; the bulk map does the same.
    const tieDir = path.join(base, 'sessions-tie');
    mkdirSync(tieDir, { recursive: true });
    writeFileSync(path.join(tieDir, 'a.json'), JSON.stringify({ pid: 0, sessionId: 'tie', status: 'idle' }));
    writeFileSync(path.join(tieDir, `${claudePid}.json`), JSON.stringify({ pid: claudePid, sessionId: 'tie', status: 'busy' }));
    const holders = await liveHolders({ dir: tieDir });
    expect(holders.get('tie')?.status).toBe('busy'); // the dead record (pid 0) was skipped
  });
});
