import { spawn, type ChildProcess } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TranscriptWatcher } from '../server/watch/transcripts.ts';
import type { ServerEvent } from '../src/shared/types.ts';

const T1 = '2025-01-01T10:00:00.000Z';
const T2 = '2025-01-01T10:00:05.000Z';

/** Test-only view of the watcher internals (live map). */
function liveOf(w: TranscriptWatcher): Map<string, { lastAccess: number; mtimeMs: number; path: string }> {
  return (w as unknown as { live: Map<string, { lastAccess: number; mtimeMs: number; path: string }> }).live;
}

const PAD_LINE = 'x'.repeat(400); // a non-JSON padding line for the large-file fixture

const userLine = JSON.stringify({
  type: 'user',
  uuid: 'u1',
  timestamp: T1,
  cwd: '/repo/alpha',
  message: { role: 'user', content: 'Fix the fleet overlays' },
});
const baseAssistant = JSON.stringify({
  type: 'assistant',
  uuid: 'a1',
  timestamp: T2,
  message: {
    id: 'm1',
    model: 'claude-opus-4-5',
    content: [{ type: 'text', text: 'Working on overlays.' }],
    usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  },
});
const appended = JSON.stringify({
  type: 'assistant',
  uuid: 'a2',
  timestamp: '2025-01-01T10:01:00.000Z',
  message: {
    id: 'm2',
    model: 'claude-opus-4-5',
    content: [{ type: 'text', text: 'Overlays are aligned now.' }],
    usage: { input_tokens: 20, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  },
});
const skippedAssistant = JSON.stringify({
  type: 'assistant',
  uuid: 'a9',
  timestamp: T2,
  message: {
    id: 'm9',
    model: 'claude-opus-4-5',
    content: [{ type: 'text', text: 'skip-me text' }],
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  },
});

const skipLine = JSON.stringify({
  type: 'user',
  uuid: 'v1',
  timestamp: T1,
  cwd: '/repo/secret',
  message: { role: 'user', content: 'Hidden session' },
});

function eventKinds(events: ServerEvent[]): string[] {
  return events.filter((e) => e.type === 'node.event').map((e) => (e as { event: { kind: string } }).event.kind);
}

function nodeIdsOf(events: ServerEvent[]): string[] {
  return events
    .filter((e) => e.type === 'node.upsert')
    .map((e) => (e as { node: { id: string } }).node.id);
}

describe('TranscriptWatcher', () => {
  let root: string;
  let projectDir: string;
  let sessionFile: string;
  let seen: ServerEvent[];
  let watcher: TranscriptWatcher;

  beforeAll(async () => {
    root = join(await mkdtemp(join(tmpdir(), 'fleet-watch-')), 'projects');
    projectDir = join(root, 'proj-alpha');
    await mkdir(projectDir, { recursive: true });
    sessionFile = join(projectDir, 'sess1.jsonl');
    await writeFile(sessionFile, `${userLine}\n${baseAssistant}\n`);

    seen = [];
    watcher = new TranscriptWatcher({
      root,
      emit: (e) => seen.push(e),
      skip: (id) => id.startsWith('skip'),
      maxAgeMs: 10 * 60_000,
    });
  });

  afterAll(async () => {
    watcher.stop();
    await rm(root, { recursive: true, force: true });
  });

  it('lists a fresh session with project and title', () => {
    const sessions = watcher.list();
    const found = sessions.find((s) => s.id === 'sess1');
    expect(found).toBeDefined();
    expect(found!.source).toBe('terminal');
    expect(found!.project).toBe('alpha'); // basename of cwd /repo/alpha
    expect(found!.title).toBe('Fix the fleet overlays');
    expect(found!.status).toBe('running'); // file modified just now
    expect(found!.pendingPermissions).toBe(0);
  });

  it('parses the session fully on get()', async () => {
    const detail = await watcher.get('sess1');
    expect(detail).toBeDefined();
    expect(detail!.nodes.map((n) => n.id)).toContain('root');
    const rootNode = detail!.nodes.find((n) => n.id === 'root')!;
    expect(rootNode.result).toBe('Working on overlays.');
    expect(rootNode.events.some((e) => e.kind === 'user')).toBe(true);
    expect(detail!.permissions).toEqual([]);
    // The parse produced activity events and a session.upsert.
    expect(eventKinds(seen)).toContain('user');
    expect(seen.some((e) => e.type === 'session.upsert' && (e as { session: { id: string } }).session.id === 'sess1')).toBe(true);
  });

  it('reflects an appended line delivered in two chunks (partial line buffering)', async () => {
    const before = (await watcher.get('sess1'))!.nodes.find((n) => n.id === 'root')!;
    const eventsBefore = before.events.length;
    const nodesBefore = nodeIdsOf(seen).length;

    // First chunk: a partial line without a trailing newline must not be parsed.
    await appendFile(sessionFile, appended.slice(0, 60));
    await watcher.scanNow();
    const mid = (await watcher.get('sess1'))!.nodes.find((n) => n.id === 'root')!;
    expect(mid.result).toBe(before.result);
    expect(nodeIdsOf(seen).length).toBeLessThanOrEqual(nodesBefore + 2); // at most a no-op refresh
    // Second chunk completes the line; the next scan applies it.
    await appendFile(sessionFile, appended.slice(60) + '\n');
    await watcher.scanNow();
    const after = (await watcher.get('sess1'))!.nodes.find((n) => n.id === 'root')!;
    expect(after.result).toBe('Overlays are aligned now.');
    expect(eventKinds(seen)).toContain('text');
    expect(after.events.length).toBeGreaterThan(eventsBefore);
  });

  it('hides skipped sessions', async () => {
    const skippedDir = join(root, 'proj-beta');
    await mkdir(skippedDir, { recursive: true });
    const file = join(skippedDir, 'skipme.jsonl');
    await writeFile(file, `${skipLine}\n${skippedAssistant}\n`);
    await watcher.scanNow();
    expect(watcher.list().some((s) => s.id === 'skipme')).toBe(false);
    expect(await watcher.get('skipme')).toBeUndefined();
  });

  it('exposes recentCwds newest first and survives start()/stop()', () => {
    const cwds = watcher.recentCwds();
    expect(cwds).toContain('/repo/alpha');
    expect(cwds[0]).toBe('/repo/alpha');
    const before = watcher.list().length;
    watcher.start();
    watcher.stop();
    expect(watcher.list().length).toBeGreaterThanOrEqual(before);
  });

  // --- findings -----------------------------------------------------------

  it('keeps the partial last line of the initial full parse for the next tail', async () => {
    // File on disk ends mid-line, without a trailing newline.
    const temp = join(await mkdtemp(join(tmpdir(), 'fleet-watch2-')), 'projects');
    const dir = join(temp, 'p');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'part.jsonl');
    await writeFile(file, `${userLine}\n${appended.slice(0, 30)}`); // partial line, no '\n'
    const w = new TranscriptWatcher({ root: temp, emit: (e) => seen.push(e), skip: () => false });
    try {
      const detail = await w.get('part');
      const root0 = detail!.nodes.find((n) => n.id === 'root')!;
      expect(root0.result).toBeUndefined(); // the partial line could not be parsed yet
      expect(root0.description).toBe('Fix the fleet overlays');
      await appendFile(file, appended.slice(30) + '\n');
      await w.scanNow();
      const after = (await w.get('part'))!.nodes.find((n) => n.id === 'root')!;
      expect(after.result).toBe('Overlays are aligned now.'); // the completed line was applied
    } finally {
      w.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('detects truncation/rewrite: rebuilds the tree and emits node.upserts + session.upsert', async () => {
    const temp = join(await mkdtemp(join(tmpdir(), 'fleet-watch3-')), 'projects');
    const dir = join(temp, 'p');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'trunc.jsonl');
    await writeFile(file, `${userLine}\n${baseAssistant}\n`);
    const w = new TranscriptWatcher({ root: temp, emit: (e) => seen.push(e), skip: () => false });
    try {
      await w.get('trunc');
      const eventsBefore = seen.length;
      // Truncated + rewritten from scratch.
      const rewritten = JSON.stringify({
        type: 'user',
        uuid: 'u2',
        timestamp: T1,
        cwd: '/repo/alpha',
        message: { role: 'user', content: 'Rebuilt session content' },
      });
      await writeFile(file, `${rewritten}\n${skippedAssistant}\n`);
      await w.scanNow();
      const ups = nodeIdsOf(seen.slice(eventsBefore));
      expect(ups).toContain('root'); // node.upsert for every node
      expect(seen.slice(eventsBefore).some((e) => e.type === 'session.upsert' && (e as { session: { id: string } }).session.id === 'trunc')).toBe(true);
      // The rebuilt tree reflects the rewritten content, not stale state.
      const after = (await w.get('trunc'))!.nodes.find((n) => n.id === 'root')!;
      expect(after.result).toBe('skip-me text');
      expect(after.prompt).toBe('Rebuilt session content');
    } finally {
      w.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('evicts stale live sessions with a final session.upsert and keeps the live cap at 20', async () => {
    const temp = join(await mkdtemp(join(tmpdir(), 'fleet-watch4-')), 'projects');
    const dir = join(temp, 'p');
    await mkdir(dir, { recursive: true });
    const w = new TranscriptWatcher({ root: temp, emit: (e) => seen.push(e), skip: () => false });
    try {
      // One session that gets stale: parsed, then aged out (old mtime, last access 12 min ago).
      const staleFile = join(dir, 'stale.jsonl');
      await writeFile(staleFile, `${userLine}\n${baseAssistant}\n`);
      const past = Date.now() - 20 * 60_000;
      await utimes(staleFile, past / 1000, past / 1000);
      await w.get('stale');
      expect(liveOf(w).size).toBe(1);
      const live = liveOf(w).get('stale')!;
      live.lastAccess = Date.now() - 12 * 60_000;
      // Plus 22 fresh files: the cap (20) must keep the live map bounded.
      for (let i = 1; i <= 22; i++) {
        const f = join(dir, `fresh${i}.jsonl`);
        await writeFile(f, `${userLine}\n${baseAssistant}\n`);
      }
      for (let tick = 0; tick < 14; tick++) {
        await w.scanNow();
        expect(liveOf(w).size).toBeLessThanOrEqual(20);
      }
      expect(liveOf(w).has('stale')).toBe(false); // evicted
      const lastUps = seen.map((e) => (e as { type: string; session?: { id: string } })).filter(
        (e) => e.type === 'session.upsert' && e.session?.id === 'stale',
      );
      expect(lastUps.length).toBeGreaterThan(0); // final session.upsert with the head state
      // get() can still re-load an evicted session on demand.
      expect(await w.get('stale')).toBeDefined();
    } finally {
      w.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('deletes live sessions whose skipFn turns true during the tail loop', async () => {
    const temp = join(await mkdtemp(join(tmpdir(), 'fleet-watch5-')), 'projects');
    const dir = join(temp, 'p');
    await mkdir(dir, { recursive: true });
    let skipNow = false;
    const skip = (): boolean => skipNow;
    const w = new TranscriptWatcher({ root: temp, emit: (e) => seen.push(e), skip });
    try {
      await writeFile(join(dir, 'dyn.jsonl'), `${userLine}\n${baseAssistant}\n`);
      await w.get('dyn');
      expect(liveOf(w).size).toBe(1);
      skipNow = true;
      await w.scanNow();
      expect(liveOf(w).size).toBe(0); // deleted in the live loop
      skipNow = false;
    } finally {
      w.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('parses only the tail of a file larger than 4 MB and keeps the head title', async () => {
    const temp = join(await mkdtemp(join(tmpdir(), 'fleet-watch6-')), 'projects');
    const dir = join(temp, 'p');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'big.jsonl');
    const tailLine = JSON.stringify({
      type: 'assistant',
      uuid: 'a99',
      timestamp: '2025-01-01T10:30:00.000Z',
      message: {
        id: 'm99',
        model: 'claude-opus-4-5',
        content: [{ type: 'text', text: 'End of the big session.' }],
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    const bigFirst = JSON.stringify({
      type: 'user',
      uuid: 'u0',
      timestamp: T1,
      cwd: '/repo/alpha',
      message: { role: 'user', content: 'Big session: budget check' },
    });
    // A much later user prompt lives inside the parsed tail: the head title must win.
    const tailUser = JSON.stringify({
      type: 'user',
      uuid: 'u5',
      timestamp: T2,
      message: { role: 'user', content: 'Tail prompt: late follow-up' },
    });
    const padding = Array.from({ length: 12_000 }, () => PAD_LINE).join('\n') + '\n'; // ~5 MB
    await writeFile(file, `${bigFirst}\n${padding}${tailUser}\n${tailLine}\n`);
    const w = new TranscriptWatcher({ root: temp, emit: (e) => seen.push(e), skip: () => false });
    try {
      const summary = w.list().find((s) => s.id === 'big')!;
      expect(summary.title).toBe('Big session: budget check'); // head read, no full parse needed
      const detail = await w.get('big');
      expect(detail!.title).toBe('Big session: budget check'); // preserved despite tail-only tree
      // The head's first prompt wins over the tail's later user prompt everywhere.
      expect(detail!.title).not.toBe('Tail prompt: late follow-up');
      const root = detail!.nodes.find((n) => n.id === 'root')!;
      expect(root.description).toBe('Big session: budget check');
      expect(root.prompt).toBe('Big session: budget check');
      expect(root.lastActivity).toBe('End of the big session.'); // activity follows the latest tail message
      expect(detail!.nodes.some((n) => n.id === 'root')).toBe(true);
      expect(detail!.nodes.find((n) => n.id === 'root')!.result).toBe('End of the big session.');
      // Broadcast summaries carry the head title too, not the tail prompt.
      const upserts = seen.filter(
        (e) => e.type === 'session.upsert' && (e as { session?: { id?: string; title?: string } }).session?.id === 'big',
      );
      expect(upserts.length).toBeGreaterThan(0);
      expect(upserts.every((e) => (e as { session?: { title?: string } }).session?.title === 'Big session: budget check')).toBe(true);
      // The early padding was not converted into thousands of events.
      const emitted = seen.filter((e) => e.type === 'node.event' && (e as { sessionId?: string }).sessionId === 'big').length;
      expect(emitted).toBeLessThan(50);
    } finally {
      w.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });
});

describe('TranscriptWatcher: terminal status from the live-session registry', () => {
  type TreePeek = Map<string, { tree: { nodes: Map<string, { status: string }> } }>;

  /** Read-only view on the watcher's live map trees. */
  function treesOf(w: TranscriptWatcher): TreePeek {
    return (w as unknown as { live: TreePeek }).live;
  }

  let claudeProc: ChildProcess | undefined;
  let claudePid = 0;

  beforeAll(async () => {
    claudeProc = spawn(
      process.execPath,
      ['-e', 'console.log("ready"); setInterval(() => {}, 60_000);', '/claude'],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise<void>((resolve, reject) => {
      claudeProc.stdout!.once('data', () => resolve());
      claudeProc.once('error', reject);
      claudeProc.once('exit', (code) => reject(new Error(`helper exited ${code}`)));
    });
    claudePid = claudeProc.pid!;
  });

  afterAll(() => {
    claudeProc?.kill('SIGKILL');
  });

  const holderRecord = (sessionId: string, status: string): string =>
    JSON.stringify({
      pid: claudePid, // live claude-like process, so the default probe reports it
      sessionId,
      cwd: '/repo/holder',
      kind: 'interactive',
      entrypoint: 'cli',
      status,
    });

  /** A temp CLAUDE_CONFIG_DIR (sessions/) + projects root, and a watcher for it. */
  async function setup(): Promise<{
    temp: string;
    projects: string;
    sessionsDir: string;
    seen: ServerEvent[];
    watcher: TranscriptWatcher;
  }> {
    const temp = await mkdtemp(join(tmpdir(), 'fleet-liveholder-'));
    const projects = join(temp, 'projects');
    const sessionsDir = join(temp, 'sessions');
    await mkdir(projects, { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    const seen: ServerEvent[] = [];
    const watcher = new TranscriptWatcher({ root: projects, emit: (e) => seen.push(e), skip: () => false });
    return { temp, projects, sessionsDir, seen, watcher };
  }

  async function withConfigDir(temp: string, fn: () => Promise<void>): Promise<void> {
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = temp;
    try {
      await fn();
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  }

  it('a live holder decides the status: busy -> running, idle -> idle', async () => {
    const { temp, projects, sessionsDir, watcher } = await setup();
    try {
      // Both transcripts are long past the mtime cap: without holders they would be done.
      await mkdir(join(projects, 'p'), { recursive: true });
      await writeFile(join(projects, 'p', 'busy-held.jsonl'), `${userLine}\n${baseAssistant}\n`);
      await writeFile(join(projects, 'p', 'idle-held.jsonl'), `${userLine}\n${baseAssistant}\n`);
      const past = Date.now() - 10 * 60_000;
      await utimes(join(projects, 'p', 'busy-held.jsonl'), past / 1000, past / 1000);
      await utimes(join(projects, 'p', 'idle-held.jsonl'), past / 1000, past / 1000);
      await writeFile(join(sessionsDir, `${process.pid}.json`), holderRecord('busy-held', 'busy'));
      await writeFile(join(sessionsDir, `${process.pid}-second.json`), holderRecord('idle-held', 'idle'));
      await withConfigDir(temp, async () => {
        await watcher.scanNow(); // primes the holder snapshot
        const list = watcher.list();
        expect(list.find((s) => s.id === 'busy-held')!.status).toBe('running'); // busy beats the mtime cap
        expect(list.find((s) => s.id === 'idle-held')!.status).toBe('idle'); // idle holder, any mtime
      });
    } finally {
      watcher.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('without a holder the mtime cap applies: done after 30 s, running before', async () => {
    const { temp, projects, watcher, seen } = await setup();
    try {
      await mkdir(join(projects, 'p'), { recursive: true });
      await writeFile(join(projects, 'p', 'aged.jsonl'), `${userLine}\n${baseAssistant}\n`);
      await writeFile(join(projects, 'p', 'fresh.jsonl'), `${userLine}\n${baseAssistant}\n`);
      const past = Date.now() - 40_000;
      await utimes(join(projects, 'p', 'aged.jsonl'), past / 1000, past / 1000);
      await withConfigDir(temp, async () => {
        await watcher.scanNow();
        const list = watcher.list();
        expect(list.find((s) => s.id === 'aged')!.status).toBe('done'); // 40 s old, no holder
        expect(list.find((s) => s.id === 'fresh')!.status).toBe('running'); // written right now
        // The broadcast summaries agree with list().
        const upserts = seen.filter(
          (e) => e.type === 'session.upsert' &&
            ((e as { session?: { id?: string; status?: string } }).session?.id === 'aged'),
        );
        expect(upserts.every((e) => (e as { session?: { status?: string } }).session?.status === 'done')).toBe(true);
      });
    } finally {
      watcher.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('a waiting permission beats a busy holder', async () => {
    const { temp, projects, sessionsDir, watcher } = await setup();
    try {
      await mkdir(join(projects, 'p'), { recursive: true });
      await writeFile(join(projects, 'p', 'waitf.jsonl'), `${userLine}\n${baseAssistant}\n`);
      await writeFile(join(sessionsDir, `${process.pid}.json`), holderRecord('waitf', 'busy'));
      await withConfigDir(temp, async () => {
        await watcher.get('waitf');
        // Simulate a node blocked on a permission decision.
        const node = treesOf(watcher).get('waitf')!.tree.nodes.get('root')!;
        node.status = 'waiting';
        await watcher.scanNow();
        expect(watcher.list().find((s) => s.id === 'waitf')!.status).toBe('waiting');
      });
    } finally {
      watcher.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });
});

describe('TranscriptWatcher resumable', () => {
  it('ended + transcript + cwd + turn → true; no turn or missing cwd → false', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fleet-resumable-watch-'));
    const projects = join(temp, 'projects');
    const sessionsDir = join(temp, 'sessions');
    await mkdir(join(projects, 'p'), { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    const cwdDir = await mkdtemp(join(tmpdir(), 'fleet-resumable-cwd-'));
    const seen: ServerEvent[] = [];
    const watcher = new TranscriptWatcher({ root: projects, emit: (e) => seen.push(e), skip: () => false });
    try {
      const userFor = (cwd: string): string =>
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          timestamp: T1,
          cwd,
          message: { role: 'user', content: 'Do the thing' },
        });
      // Aged 2 min so the mtime cap reads them as done without a holder.
      const old = Date.now() - 120_000;
      await writeFile(join(projects, 'p', 'good.jsonl'), `${userFor(cwdDir)}\n${baseAssistant}\n`);
      await writeFile(join(projects, 'p', 'noturn.jsonl'), `${userFor(cwdDir)}\n`);
      await writeFile(
        join(projects, 'p', 'nocwd.jsonl'),
        `${userFor('/nonexistent-fleet-xyz')}\n${baseAssistant}\n`,
      );
      for (const f of ['good.jsonl', 'noturn.jsonl', 'nocwd.jsonl']) {
        const p = join(projects, 'p', f);
        await utimes(p, old / 1000, old / 1000);
      }
      const prev = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = temp;
      try {
        await watcher.scanNow();
        const list = watcher.list();
        expect(list.find((s) => s.id === 'good')!.status).toBe('done');
        expect(list.find((s) => s.id === 'good')!.resumable).toBe(true);
        expect(list.find((s) => s.id === 'noturn')!.status).toBe('done');
        expect(list.find((s) => s.id === 'noturn')!.resumable).toBe(false);
        expect(list.find((s) => s.id === 'nocwd')!.status).toBe('done');
        expect(list.find((s) => s.id === 'nocwd')!.resumable).toBe(false);
        // A turn appended within list()'s 1 s refresh throttle: the cached head is stale,
        // so the turn check must key on the fresh stat, not the old head.key.
        const noturn = join(projects, 'p', 'noturn.jsonl');
        await appendFile(noturn, `${baseAssistant}\n`);
        await utimes(noturn, old / 1000 + 1, old / 1000 + 1);
        expect(watcher.list().find((s) => s.id === 'noturn')!.resumable).toBe(true);
      } finally {
        if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prev;
      }
    } finally {
      watcher.stop();
      await rm(temp, { recursive: true, force: true });
      await rm(cwdDir, { recursive: true, force: true });
    }
  });

  it('running sessions are never resumable', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fleet-resumable-live-'));
    const projects = join(temp, 'projects');
    const sessionsDir = join(temp, 'sessions');
    await mkdir(join(projects, 'p'), { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    const seen: ServerEvent[] = [];
    const watcher = new TranscriptWatcher({ root: projects, emit: (e) => seen.push(e), skip: () => false });
    try {
      // Written just now: the mtime cap reads it as running.
      await writeFile(join(projects, 'p', 'fresh.jsonl'), `${userLine}\n${baseAssistant}\n`);
      const prev = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = temp;
      try {
        await watcher.scanNow();
        const found = watcher.list().find((s) => s.id === 'fresh')!;
        expect(found.status).toBe('running');
        expect(found.resumable).toBe(false);
      } finally {
        if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prev;
      }
    } finally {
      watcher.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('scans past 64 KB of trailing user/tool_result lines and finds needles straddling chunk boundaries', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fleet-resumable-big-'));
    const projects = join(temp, 'projects');
    const sessionsDir = join(temp, 'sessions');
    await mkdir(join(projects, 'p'), { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    const cwdDir = await mkdtemp(join(tmpdir(), 'fleet-resumable-big-cwd-'));
    const watcher = new TranscriptWatcher({ root: projects, emit: () => {}, skip: () => false });
    try {
      const userHead = JSON.stringify({
        type: 'user',
        uuid: 'u1',
        timestamp: T1,
        cwd: cwdDir,
        message: { role: 'user', content: 'Long tail session' },
      });
      const bigToolUser = JSON.stringify({
        type: 'user',
        uuid: 'u-tool',
        timestamp: T2,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'x'.repeat(70 * 1024) }] },
      });
      // Straddling boundary: '"type":"assistant"' midpoint at size - 64 KB.
      const prefix = JSON.stringify({ type: 'user', uuid: 'u0', message: { role: 'user', content: 'p'.repeat(70_000) } });
      const afterNeedle = baseAssistant.slice(19) + '\n';
      const padShell = JSON.stringify({ type: 'user', uuid: 'u-pad', message: { role: 'user', content: '' } });
      const padLen = 64 * 1024 - 9 - Buffer.byteLength(afterNeedle) - Buffer.byteLength(padShell + '\n');
      const padLine = JSON.stringify({ type: 'user', uuid: 'u-pad', message: { role: 'user', content: 'x'.repeat(padLen) } });

      await writeFile(join(projects, 'p', 'long-turn.jsonl'), `${userHead}\n${baseAssistant}\n${bigToolUser}\n`);
      await writeFile(join(projects, 'p', 'boundary.jsonl'), `${userHead}\n${prefix}\n${baseAssistant}\n${padLine}\n`);
      await writeFile(join(projects, 'p', 'long-turnless.jsonl'), `${userHead}\n${bigToolUser}\n`);

      const old = Date.now() - 180_000;
      for (const f of ['long-turn.jsonl', 'boundary.jsonl', 'long-turnless.jsonl']) {
        await utimes(join(projects, 'p', f), old / 1000, old / 1000);
      }
      const prev = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = temp;
      try {
        await watcher.scanNow();
        const list = watcher.list();
        expect(list.find((s) => s.id === 'long-turn')!.resumable).toBe(true);
        expect(list.find((s) => s.id === 'boundary')!.resumable).toBe(true);
        expect(list.find((s) => s.id === 'long-turnless')!.resumable).toBe(false);
      } finally {
        if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prev;
      }
    } finally {
      watcher.stop();
      await rm(temp, { recursive: true, force: true });
      await rm(cwdDir, { recursive: true, force: true });
    }
  });
});

describe('TranscriptWatcher retention', () => {
  /** Test-only view of the watcher head cache. */
  function headsOf(w: TranscriptWatcher): Map<string, { mtimeMs: number; key: string }> {
    return (w as unknown as { heads: Map<string, { mtimeMs: number; key: string }> }).heads;
  }

  function transcriptFor(title: string): string {
    const user = JSON.stringify({
      type: 'user',
      uuid: 'u1',
      timestamp: T1,
      cwd: '/repo/alpha',
      message: { role: 'user', content: title },
    });
    return `${user}\n${baseAssistant}\n`;
  }

  it('lists transcripts up to 14 days old (default window)', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fleet-retention-age-'));
    const projects = join(temp, 'projects');
    const dir = join(projects, 'p');
    await mkdir(dir, { recursive: true });
    const watcher = new TranscriptWatcher({ root: projects, emit: () => {}, skip: () => false });
    try {
      const day = 86_400_000;
      const now = Date.now();
      await writeFile(join(dir, 'old13.jsonl'), transcriptFor('Thirteen days old'));
      await writeFile(join(dir, 'old20.jsonl'), transcriptFor('Twenty days old'));
      for (const [name, age] of [['old13.jsonl', 13], ['old20.jsonl', 20]] as const) {
        const past = now - age * day;
        await utimes(join(dir, name), past / 1000, past / 1000);
      }
      const ids = new Set(watcher.list().map((s) => s.id));
      expect(ids.has('old13')).toBe(true);
      expect(ids.has('old20')).toBe(false);
      expect(headsOf(watcher).has('old20')).toBe(false);
    } finally {
      watcher.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('caps the listing and the head cache at the newest 300 transcripts', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fleet-retention-cap-'));
    const projects = join(temp, 'projects');
    const dir = join(projects, 'p');
    await mkdir(dir, { recursive: true });
    const watcher = new TranscriptWatcher({ root: projects, emit: () => {}, skip: () => false });
    try {
      const now = Date.now();
      const total = 305;
      for (let i = 0; i < total; i++) {
        const file = join(dir, `hw${i}.jsonl`);
        await writeFile(file, transcriptFor(`Session ${i}`));
        // hw0 is the newest, hw304 the oldest.
        const mtime = now - i * 60_000;
        await utimes(file, mtime / 1000, mtime / 1000);
      }
      const ids = new Set(watcher.list().map((s) => s.id));
      expect(ids.size).toBe(300);
      expect(ids.has('hw0')).toBe(true);
      expect(ids.has('hw299')).toBe(true);
      expect(ids.has('hw300')).toBe(false);
      expect(ids.has('hw304')).toBe(false);
      const heads = headsOf(watcher);
      // Unchanged files stay cached by path:mtime:size (no re-read on the next pass).
      const cached = heads.get('hw0');
      expect(cached).toBeDefined();
      watcher.list();
      expect(heads.get('hw0')).toBe(cached);
    } finally {
      watcher.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('adopt() returns false for a transcript older than 14 days', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fleet-retention-adopt-age-'));
    const projects = join(temp, 'projects');
    const dir = join(projects, 'p');
    await mkdir(dir, { recursive: true });
    const seen: ServerEvent[] = [];
    const watcher = new TranscriptWatcher({ root: projects, emit: (e) => seen.push(e), skip: () => false });
    try {
      await writeFile(join(dir, 'ancient.jsonl'), transcriptFor('Ancient session'));
      const past = Date.now() - 20 * 86_400_000;
      await utimes(join(dir, 'ancient.jsonl'), past / 1000, past / 1000);
      expect(watcher.adopt('ancient')).toBe(false);
      expect(headsOf(watcher).has('ancient')).toBe(false);
      expect(seen.some((e) => e.type === 'session.upsert')).toBe(false);
    } finally {
      watcher.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('adopt() returns false when the transcript is outside the newest 300', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fleet-retention-adopt-cap-'));
    const projects = join(temp, 'projects');
    const dir = join(projects, 'p');
    await mkdir(dir, { recursive: true });
    const seen: ServerEvent[] = [];
    const watcher = new TranscriptWatcher({ root: projects, emit: (e) => seen.push(e), skip: () => false });
    try {
      const now = Date.now();
      for (let i = 0; i < 300; i++) {
        const file = join(dir, `hw${i}.jsonl`);
        await writeFile(file, transcriptFor(`Session ${i}`));
        await utimes(file, (now - i * 60_000) / 1000, (now - i * 60_000) / 1000);
      }
      expect(new Set(watcher.list().map((s) => s.id)).size).toBe(300);
      // Older than every cached head but still inside the 14-day window.
      await writeFile(join(dir, 'too-old.jsonl'), transcriptFor('Too old for the top 300'));
      const past = now - 301 * 60_000;
      await utimes(join(dir, 'too-old.jsonl'), past / 1000, past / 1000);
      expect(watcher.adopt('too-old')).toBe(false);
      expect(seen.some((e) => e.type === 'session.upsert' && (e as { session?: { id?: string } }).session?.id === 'too-old')).toBe(false);
    } finally {
      watcher.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('emits session.removed when a head is trimmed out of the newest 300', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fleet-retention-trim-removed-'));
    const projects = join(temp, 'projects');
    const dir = join(projects, 'p');
    await mkdir(dir, { recursive: true });
    const seen: ServerEvent[] = [];
    const watcher = new TranscriptWatcher({ root: projects, emit: (e) => seen.push(e), skip: () => false });
    try {
      const now = Date.now();
      for (let i = 0; i < 300; i++) {
        const file = join(dir, `hw${i}.jsonl`);
        await writeFile(file, transcriptFor(`Session ${i}`));
        await utimes(file, (now - i * 60_000) / 1000, (now - i * 60_000) / 1000);
      }
      expect(new Set(watcher.list().map((s) => s.id)).size).toBe(300);
      seen.length = 0;
      await writeFile(join(dir, 'hw-new.jsonl'), transcriptFor('Brand new session'));
      await watcher.scanNow();
      const removed = seen.filter((e) => e.type === 'session.removed');
      expect(removed.some((e) => (e as { sessionId?: string }).sessionId === 'hw299')).toBe(true);
      expect(headsOf(watcher).has('hw299')).toBe(false);
    } finally {
      watcher.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('list() within 1 s does not re-stat: a new file appears only after 1 s or a scan', async () => {
    vi.useFakeTimers();
    try {
      const temp = await mkdtemp(join(tmpdir(), 'fleet-retention-throttle-'));
      const projects = join(temp, 'projects');
      const dir = join(projects, 'p');
      await mkdir(dir, { recursive: true });
      const watcher = new TranscriptWatcher({ root: projects, emit: () => {}, skip: () => false });
      try {
        await writeFile(join(dir, 'first.jsonl'), transcriptFor('First'));
        expect(new Set(watcher.list().map((s) => s.id)).has('first')).toBe(true);
        await writeFile(join(dir, 'second.jsonl'), transcriptFor('Second'));
        // Within the same second the new file is still invisible.
        expect(new Set(watcher.list().map((s) => s.id)).has('second')).toBe(false);
        vi.advanceTimersByTime(1100);
        expect(new Set(watcher.list().map((s) => s.id)).has('second')).toBe(true);
        // A scan always refreshes, even inside the throttle window.
        await writeFile(join(dir, 'third.jsonl'), transcriptFor('Third'));
        await watcher.scanNow();
        expect(new Set(watcher.list().map((s) => s.id)).has('third')).toBe(true);
      } finally {
        watcher.stop();
        await rm(temp, { recursive: true, force: true });
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('TranscriptWatcher concurrency and cwd cap', () => {
  it('serializes parseFull/refreshLive per session id across scanNow(), get() and writtenPaths()', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fleet-watch-conc-'));
    const projects = join(temp, 'projects');
    const dir = join(projects, 'p');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'conc.jsonl'), `${userLine}\n${baseAssistant}\n`);
    const w = new TranscriptWatcher({ root: projects, emit: () => {}, skip: () => false });
    type Priv = {
      parseFull: (file: string, id: string) => Promise<unknown>;
      refreshLive: (live: unknown) => Promise<unknown>;
    };
    const priv = w as unknown as Priv;
    const origParse = priv.parseFull.bind(w);
    const origRefresh = priv.refreshLive.bind(w);
    let inFlight = 0;
    let maxInFlight = 0;
    let parseCalls = 0;
    vi.spyOn(priv, 'parseFull').mockImplementation(async (file, id) => {
      parseCalls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      try {
        return await origParse(file, id);
      } finally {
        inFlight--;
      }
    });
    vi.spyOn(priv, 'refreshLive').mockImplementation(async (live) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      try {
        return await origRefresh(live);
      } finally {
        inFlight--;
      }
    });
    try {
      const [, detail, paths] = await Promise.all([w.scanNow(), w.get('conc'), w.writtenPaths('conc')]);
      expect(detail?.id).toBe('conc');
      expect(paths).toEqual([]);
      expect(parseCalls).toBe(1);
      expect(maxInFlight).toBe(1);
    } finally {
      w.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('re-checks skipFn after awaits in get() before storing or emitting', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fleet-watch-skip-await-'));
    const projects = join(temp, 'projects');
    const dir = join(projects, 'p');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'adopt1.jsonl'), `${userLine}\n${baseAssistant}\n`);
    await writeFile(join(dir, 'adopt2.jsonl'), `${userLine}\n${baseAssistant}\n`);
    const skipped = new Set<string>();
    const events: ServerEvent[] = [];
    const w = new TranscriptWatcher({ root: projects, emit: (e) => events.push(e), skip: (id) => skipped.has(id) });
    try {
      // Case 1: skipFn becomes true during refreshHolders().
      const priv = w as unknown as {
        refreshHolders: () => Promise<void>;
        parseFull: (file: string, id: string) => Promise<unknown>;
      };
      const origRefreshHolders = priv.refreshHolders.bind(w);
      vi.spyOn(priv, 'refreshHolders').mockImplementationOnce(async () => {
        await origRefreshHolders();
        skipped.add('adopt1');
      });
      expect(await w.get('adopt1')).toBeUndefined();
      expect(liveOf(w).has('adopt1')).toBe(false);
      expect(events.some((e) => e.type === 'session.upsert' && e.session.id === 'adopt1')).toBe(false);

      // Case 2: skipFn becomes true during parseFull().
      const origParse = priv.parseFull.bind(w);
      vi.spyOn(priv, 'parseFull').mockImplementationOnce(async (file, id) => {
        const res = await origParse(file, id);
        skipped.add('adopt2');
        return res;
      });
      expect(await w.get('adopt2')).toBeUndefined();
      expect(liveOf(w).has('adopt2')).toBe(false);
      expect(events.some((e) => e.type === 'session.upsert' && e.session.id === 'adopt2')).toBe(false);
    } finally {
      w.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('caps cwds at 500 retaining the most recent entries', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fleet-watch-cwds-cap-'));
    const projects = join(temp, 'projects');
    const dir = join(projects, 'p');
    await mkdir(dir, { recursive: true });
    const w = new TranscriptWatcher({ root: projects, emit: () => {}, skip: () => false });
    const writeBatch = async (prefix: string, count: number, baseMs: number) => {
      for (let i = 0; i < count; i++) {
        const file = join(dir, `${prefix}${i}.jsonl`);
        const line = JSON.stringify({
          type: 'user',
          uuid: `u-${prefix}-${i}`,
          timestamp: T1,
          cwd: `/repo/${prefix}-${i}`,
          message: { role: 'user', content: `Session ${prefix} ${i}` },
        });
        await writeFile(file, `${line}\n`);
        const mtime = (baseMs - i * 100) / 1000;
        await utimes(file, mtime, mtime);
      }
    };
    try {
      const now = Date.now();
      await writeBatch('a', 260, now - 100_000);
      w.list();
      expect(w.recentCwds()).toHaveLength(260);
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
      await writeBatch('b', 260, now);
      await w.scanNow();
      const cwds = w.recentCwds();
      expect(cwds).toHaveLength(500);
      expect(cwds[0]).toBe('/repo/b-0');
      expect(cwds).not.toContain('/repo/a-259');
    } finally {
      w.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });
});
