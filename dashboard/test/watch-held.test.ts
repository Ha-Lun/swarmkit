import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, utimes, writeFile, readFile, rename } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TranscriptWatcher } from '../server/watch/transcripts.ts';
import type { ServerEvent } from '../src/shared/types.ts';

const T1 = '2025-01-01T10:00:00.000Z';
const T2 = '2025-01-01T10:00:05.000Z';

const userLine = JSON.stringify({
  type: 'user',
  uuid: 'u1',
  timestamp: T1,
  cwd: '/repo/oldheld',
  message: { role: 'user', content: 'Old held session prompt' },
});
const assistantLine = JSON.stringify({
  type: 'assistant',
  uuid: 'a1',
  timestamp: T2,
  message: {
    id: 'm1',
    model: 'claude-opus-4-5',
    content: [{ type: 'text', text: 'Held reply.' }],
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});

describe('TranscriptWatcher held sessions', () => {
  let base: string;
  let projectsDir: string;
  let sessionsDir: string;
  let holderFile: string;
  let oldFile: string;
  let events: ServerEvent[];
  let watcher: TranscriptWatcher;
  let prevConfigDir: string | undefined;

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

    base = await mkdtemp(path.join(tmpdir(), 'fleet-watch-held-'));
    prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = base;
    projectsDir = path.join(base, 'projects');
    sessionsDir = path.join(base, 'sessions');
    await mkdir(path.join(projectsDir, 'proj-old'), { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    // A transcript outside the 14-day listing window (mtime set below), held by a live claude.
    oldFile = path.join(projectsDir, 'proj-old', 'old-held-id.jsonl');
    await writeFile(oldFile, `${userLine}\n${assistantLine}\n`);
    const old = new Date(Date.now() - 20 * 24 * 60 * 60_000);
    await utimes(oldFile, old, old);
    holderFile = path.join(sessionsDir, `${claudePid}.json`);
    await writeFile(holderFile, JSON.stringify({
      pid: claudePid, // alive via the default probe
      sessionId: 'old-held-id',
      cwd: '/repo/oldheld',
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'idle',
      tmux: 'desk:@6.%5',
    }));

    events = [];
    watcher = new TranscriptWatcher({
      root: projectsDir,
      emit: (e) => events.push(e),
      skip: () => false,
      maxAgeMs: 14 * 24 * 60 * 60_000,
    });
  });

  afterAll(async () => {
    watcher.stop();
    claudeProc?.kill('SIGKILL');
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    rmSync(base, { recursive: true, force: true });
  });

  it('populates the holders before list() and lists held sessions outside the window', async () => {
    await watcher.scanNow();
    const list = watcher.list();
    const held = list.find(s => s.id === 'old-held-id');
    expect(held).toBeDefined();
    expect(held!.status).toBe('idle'); // a live idle holder decides the status
    expect(held!.title).toBe('Old held session prompt');
    expect(held!.project).toBe('oldheld');
    expect(held!.terminal).toEqual({ pane: true, busy: false });
  });

  it('marks a Remote Control holder read-only with its claude.ai link, never a pane', async () => {
    const original = await readFile(holderFile, 'utf8');
    // Replace via rename so the sessions dir mtime changes and the 2 s holder cache refills.
    const put = async (text: string) => {
      await writeFile(`${holderFile}.tmp`, text);
      await rename(`${holderFile}.tmp`, holderFile);
    };
    await put(JSON.stringify({
      ...JSON.parse(original),
      entrypoint: 'sdk-cli',
      bridgeSessionId: 'session_01ABCdef',
    }));
    try {
      await watcher.scanNow();
      const held = watcher.list().find(s => s.id === 'old-held-id');
      expect(held!.terminal).toEqual({ pane: false, busy: false, remote: 'https://claude.ai/code/session_01ABCdef' });
      // A malformed bridge id is not turned into a link; the SDK entrypoint then hides it as before.
      await put(JSON.stringify({ ...JSON.parse(original), entrypoint: 'sdk-cli', bridgeSessionId: 'session_x/../evil' }));
      await watcher.scanNow();
      expect(watcher.list().find(s => s.id === 'old-held-id')?.terminal).toBeUndefined();
    } finally {
      await put(original);
      await watcher.scanNow();
    }
  });

  it('skips a holder whose transcript does not exist yet', async () => {
    await writeFile(path.join(sessionsDir, 'fresh.json'), JSON.stringify({
      pid: claudePid,
      sessionId: 'no-transcript',
      kind: 'interactive',
      status: 'idle',
    }));
    await watcher.scanNow();
    expect(watcher.list().find(s => s.id === 'no-transcript')).toBeUndefined();
  });

  it('emits a session.upsert when a holder appears and again when it disappears', async () => {
    const upsertsFor = (id: string) =>
      events.filter((e): e is Extract<ServerEvent, { type: 'session.upsert' }> =>
        e.type === 'session.upsert' && e.session.id === id);
    // The holder is present from beforeAll: the first scan emitted the "appeared" upsert
    // and list() shows the held summary with its terminal marker.
    const appeared = upsertsFor('old-held-id');
    expect(appeared.length).toBeGreaterThanOrEqual(1);
    const before = appeared[appeared.length - 1]!.session;
    expect(before.status).toBe('idle');
    expect(before.terminal).toEqual({ pane: true, busy: false });

    // The claude process exits: the holder file goes away. The very next scan must
    // tell the clients (the tab would otherwise stick at idle forever) and remove
    // the aged-out held session from connected clients.
    await rm(holderFile);
    events.length = 0;
    await watcher.scanNow();
    const upserts = upsertsFor('old-held-id');
    expect(upserts.length).toBeGreaterThanOrEqual(1);
    const after = upserts[upserts.length - 1]!.session;
    expect(after.status).toBe('done'); // old mtime, no holder: the session ended
    expect(after.terminal).toBeUndefined();
    expect(events.some(e => e.type === 'session.removed' && e.sessionId === 'old-held-id')).toBe(true);
    // Gone from the listing again: outside the window and no longer held.
    expect(watcher.list().find(s => s.id === 'old-held-id')).toBeUndefined();
  });

  it('reports a vanished holder through get() too, and a fresh transcript reads ended', async () => {
    // Fresh transcript (mtime now) held by a busy claude: listed as running.
    const file = path.join(projectsDir, 'proj-old', 'gone-via-get.jsonl');
    await writeFile(file, `${userLine}\n${assistantLine}\n`);
    const holderFile2 = path.join(sessionsDir, 'gone-get.json');
    await writeFile(holderFile2, JSON.stringify({
      pid: claudePid,
      sessionId: 'gone-via-get',
      cwd: '/repo/oldheld',
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'busy',
      tmux: '%8',
    }));
    const seen: ServerEvent[] = [];
    const w = new TranscriptWatcher({
      root: projectsDir,
      emit: (e) => seen.push(e),
      skip: () => false,
      maxAgeMs: 14 * 24 * 60 * 60_000,
    });
    await w.scanNow();
    seen.length = 0;
    await rm(holderFile2);
    // get() refreshes the holders as well: the disappearance must surface here too,
    // and the fresh mtime must not read as "running" once the holder is gone.
    const detail = await w.get('gone-via-get');
    const upserts = seen.filter((e): e is Extract<ServerEvent, { type: 'session.upsert' }> =>
      e.type === 'session.upsert' && e.session.id === 'gone-via-get');
    expect(upserts.length).toBeGreaterThanOrEqual(1);
    const after = upserts[upserts.length - 1]!.session;
    expect(after.status).toBe('done');
    expect(after.terminal).toBeUndefined();
    // In heads (inside the listing window), so session.removed is NOT emitted.
    expect(seen.some(e => e.type === 'session.removed' && e.sessionId === 'gone-via-get')).toBe(false);
    expect(detail).toBeDefined();
    w.stop();
  });

  it('answers fileInfo and transcriptPath for a held session outside heads', async () => {
    // The 20-day-old session's holder again: it is outside the listing window, so
    // resume/commands/artifacts must still find it through the held head.
    await writeFile(holderFile, JSON.stringify({
      pid: claudePid,
      sessionId: 'old-held-id',
      cwd: '/repo/oldheld',
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'idle',
      tmux: 'desk:@6.%5',
    }));
    await watcher.scanNow();
    const info = watcher.fileInfo('old-held-id');
    expect(info?.cwd).toBe('/repo/oldheld');
    expect(watcher.transcriptPath('old-held-id')).toBe(oldFile);
  });

  it('expires holder-gone marks after FRESH_MS and clears ids that become page-owned', async () => {
    const goneOf = (w: TranscriptWatcher) => (w as unknown as { holderGone: Map<string, number> }).holderGone;
    const seen: ServerEvent[] = [];
    const skipped = new Set<string>();
    const w = new TranscriptWatcher({
      root: projectsDir,
      emit: (e) => seen.push(e),
      skip: (id) => skipped.has(id),
      maxAgeMs: 14 * 24 * 60 * 60_000,
    });
    // Fresh transcript held by a busy claude, then the holder vanishes: marked gone.
    const file = path.join(projectsDir, 'proj-old', 'gone-marks.jsonl');
    await writeFile(file, `${userLine}\n${assistantLine}\n`);
    const holderFile2 = path.join(sessionsDir, 'gone-marks.json');
    await writeFile(holderFile2, JSON.stringify({
      pid: claudePid,
      sessionId: 'gone-marks',
      cwd: '/repo/oldheld',
      kind: 'interactive',
      status: 'busy',
    }));
    await w.scanNow();
    await rm(holderFile2);
    await w.scanNow();
    expect(goneOf(w).get('gone-marks')).toBeGreaterThan(0);

    // The id is resumed as a page session (skipFn turns true): the mark is cleared
    // before the skip continue, so a later holder-less scan reads it normally.
    skipped.add('gone-marks');
    await w.scanNow();
    expect(goneOf(w).get('gone-marks')).toBeUndefined();

    // A mark older than FRESH_MS is pruned by the scan (the transcript is stale by then).
    goneOf(w).set('expired-mark', Date.now() - 11 * 60_000);
    await w.scanNow();
    expect(goneOf(w).get('expired-mark')).toBeUndefined();
    w.stop();
  });

  it('caches missing held transcripts across unchanged list() calls until a rescan or holder change', async () => {
    const seen: ServerEvent[] = [];
    const w = new TranscriptWatcher({
      root: projectsDir,
      emit: (e) => seen.push(e),
      skip: () => false,
      maxAgeMs: 14 * 24 * 60 * 60_000,
    });
    const missHolder = path.join(sessionsDir, 'missing-held.json');
    const missTranscript = path.join(projectsDir, 'proj-old', 'missing-held.jsonl');
    const putHolder = async (status: string) => {
      await writeFile(`${missHolder}.tmp`, JSON.stringify({
        pid: claudePid,
        sessionId: 'missing-held',
        cwd: '/repo/oldheld',
        kind: 'interactive',
        entrypoint: 'cli',
        status,
      }));
      await rename(`${missHolder}.tmp`, missHolder);
    };
    try {
      await putHolder('idle');
      await w.scanNow();

      const spy = vi.spyOn(
        w as unknown as { findFileSync: (id: string) => string | undefined },
        'findFileSync',
      );
      expect(w.list().find(s => s.id === 'missing-held')).toBeUndefined();
      const callsAfterFirstList = spy.mock.calls.length;
      const missCallsAfterFirst = spy.mock.calls.filter(([id]) => id === 'missing-held').length;
      expect(missCallsAfterFirst).toBe(1);

      // Second list() with an unchanged snapshot skips findFileSync completely.
      expect(w.list().find(s => s.id === 'missing-held')).toBeUndefined();
      expect(spy.mock.calls.length).toBe(callsAfterFirstList);

      // Creating the transcript outside the 14-day window: found after a holder change
      // via refreshHolders() (get() triggers refreshHolders without refreshHeadsSync).
      await writeFile(missTranscript, `${userLine}\n${assistantLine}\n`);
      const old = new Date(Date.now() - 20 * 24 * 60 * 60_000);
      await utimes(missTranscript, old, old);
      await putHolder('busy');
      seen.length = 0;
      await w.get('nonexistent-trigger');
      expect(seen.some(
        e => e.type === 'session.upsert' && e.session.id === 'missing-held' && e.session.status === 'running',
      )).toBe(true);
      expect(spy.mock.calls.filter(([id]) => id === 'missing-held').length).toBe(2);

      // Also verify rescan clears heldMiss: remove the transcript, re-miss it, recreate it, then scanNow().
      await rm(missTranscript);
      (w as unknown as { heldHeads: Map<string, unknown> }).heldHeads.delete('missing-held');
      await w.scanNow(); // clears heldMiss; list() misses again
      expect(w.list().find(s => s.id === 'missing-held')).toBeUndefined();
      expect(w.list().find(s => s.id === 'missing-held')).toBeUndefined();
      expect(spy.mock.calls.filter(([id]) => id === 'missing-held').length).toBe(3);

      await writeFile(missTranscript, `${userLine}\n${assistantLine}\n`);
      await utimes(missTranscript, old, old);
      await w.scanNow();
      const found = w.list().find(s => s.id === 'missing-held');
      expect(found).toBeDefined();
      expect(found!.status).toBe('running');
      expect(spy.mock.calls.filter(([id]) => id === 'missing-held').length).toBe(4);
    } finally {
      w.stop();
      await rm(missHolder, { force: true });
      await rm(missTranscript, { force: true });
    }
  });

  it('does not re-scan a held id whose transcript path exists as a directory on a second list()', async () => {
    const w = new TranscriptWatcher({
      root: projectsDir,
      emit: () => {},
      skip: () => false,
      maxAgeMs: 14 * 24 * 60 * 60_000,
    });
    const dirHolder = path.join(sessionsDir, 'dir-held.json');
    const dirTranscript = path.join(projectsDir, 'proj-old', 'dir-held.jsonl');
    try {
      await mkdir(dirTranscript, { recursive: true });
      await writeFile(dirHolder, JSON.stringify({
        pid: claudePid,
        sessionId: 'dir-held',
        cwd: '/repo/oldheld',
        kind: 'interactive',
        entrypoint: 'cli',
        status: 'idle',
      }));
      await w.scanNow();

      const spy = vi.spyOn(
        w as unknown as { findFileSync: (id: string) => string | undefined },
        'findFileSync',
      );
      expect(w.list().find(s => s.id === 'dir-held')).toBeUndefined();
      const callsAfterFirstList = spy.mock.calls.length;
      expect(spy.mock.calls.filter(([id]) => id === 'dir-held').length).toBe(1);

      // Second list() with an unchanged snapshot skips findFileSync completely.
      expect(w.list().find(s => s.id === 'dir-held')).toBeUndefined();
      expect(spy.mock.calls.length).toBe(callsAfterFirstList);
    } finally {
      w.stop();
      await rm(dirHolder, { force: true });
      await rm(dirTranscript, { recursive: true, force: true });
    }
  });
});
