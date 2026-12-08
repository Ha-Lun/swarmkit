// Push store persistence/eviction and push notifier event-to-notification rules.
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPushNotifier,
  createPushStore,
  MAX_TEXT,
  pushFilePath,
  type PushPayload,
  type PushStore,
  type Sender,
  type StoredSubscription,
} from '../server/push.ts';
import type { PushTarget, SendOptions, VapidKeys } from '../server/webpush.ts';
import type { PermissionRequest, PushEvents, PushSendResult, SessionSummary, WorkerTask } from '../src/shared/types.ts';

const TEST_KEYS: VapidKeys = { publicKey: 'pub-key-test', privateKey: 'priv-key-test' };

function allEvents(overrides: Partial<PushEvents> = {}): PushEvents {
  return {
    waiting: true,
    finished: true,
    error: true,
    workers: true,
    ...overrides,
  };
}

function makeSub(
  endpoint: string,
  overrides: Partial<StoredSubscription> = {},
): StoredSubscription {
  return {
    endpoint,
    keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    events: allEvents(),
    label: 'Test Device',
    createdAt: 1_000,
    ...overrides,
  };
}

function makeSession(
  overrides: Partial<SessionSummary> & Pick<SessionSummary, 'id' | 'status'>,
): SessionSummary {
  return {
    source: 'page',
    project: 'proj',
    cwd: '/tmp/proj',
    title: 'Fix bug',
    startedAt: 1_000,
    updatedAt: 1_000,
    costUsd: 0,
    nodeCount: 1,
    pendingPermissions: 0,
    resumable: false,
    ...overrides,
  };
}

function makeWorker(
  overrides: Partial<WorkerTask> & Pick<WorkerTask, 'slug' | 'state'>,
): WorkerTask {
  return {
    lane: 'opencode',
    repo: 'repo-1',
    startedAt: 1_000,
    elapsedS: 10,
    denied: 0,
    toolCounts: {},
    ...overrides,
  };
}

function makePermission(
  overrides: Partial<PermissionRequest> & Pick<PermissionRequest, 'id' | 'sessionId'>,
): PermissionRequest {
  return {
    nodeId: 'root',
    tool: 'Bash',
    input: {},
    createdAt: 1_000,
    ...overrides,
  };
}

function makeFakeStore(initial: StoredSubscription[] = [], keys: VapidKeys = TEST_KEYS): PushStore {
  const subs = new Map<string, StoredSubscription>(initial.map(s => [s.endpoint, { ...s }]));
  return {
    async keys() {
      return { ...keys };
    },
    async list() {
      return [...subs.values()].map(s => ({ ...s, keys: { ...s.keys }, events: { ...s.events } }));
    },
    async get(endpoint) {
      const s = subs.get(endpoint);
      return s ? { ...s, keys: { ...s.keys }, events: { ...s.events } } : undefined;
    },
    async upsert(sub) {
      const existing = subs.get(sub.endpoint);
      subs.set(sub.endpoint, {
        ...sub,
        keys: { ...sub.keys },
        events: { ...sub.events },
        createdAt: existing ? existing.createdAt : sub.createdAt,
      });
    },
    async remove(endpoint) {
      return subs.delete(endpoint);
    },
  };
}

interface RecordedSend {
  target: PushTarget;
  payload: PushPayload;
  keys: VapidKeys;
  opts: SendOptions;
}

function makeRecorder(resultFor?: (endpoint: string) => PushSendResult): {
  calls: RecordedSend[];
  send: Sender;
} {
  const calls: RecordedSend[] = [];
  const send: Sender = async (target, payload, keys, opts) => {
    calls.push({ target, payload: JSON.parse(payload) as PushPayload, keys, opts });
    return { result: resultFor ? resultFor(target.endpoint) : 'ok' };
  };
  return { calls, send };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

describe('pushFilePath', () => {
  let previousXdg: string | undefined;

  beforeEach(() => {
    previousXdg = process.env.XDG_CONFIG_HOME;
  });

  afterEach(() => {
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdg;
  });

  it('resolves under $XDG_CONFIG_HOME when set and falls back to ~/.config', () => {
    process.env.XDG_CONFIG_HOME = '/tmp/custom-xdg';
    expect(pushFilePath()).toBe(path.join('/tmp/custom-xdg', 'swarmkit', 'push.json'));

    delete process.env.XDG_CONFIG_HOME;
    expect(pushFilePath()).toBe(path.join(homedir(), '.config', 'swarmkit', 'push.json'));
  });
});

describe('createPushStore', () => {
  let tmpDir: string;
  let previousXdg: string | undefined;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'fleet-push-store-'));
    previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tmpDir;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdg;
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('generates and persists VAPID keys with 0o600 file mode and 0o700 dir mode', async () => {
    const file = pushFilePath();
    const generate = vi.fn(() => TEST_KEYS);
    const store = createPushStore(file, generate);

    expect(await store.keys()).toEqual(TEST_KEYS);
    expect(await store.keys()).toEqual(TEST_KEYS);
    expect(generate).toHaveBeenCalledTimes(1);

    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    const entries = await readdir(path.dirname(file));
    expect(entries.filter(f => f.endsWith('.tmp'))).toEqual([]);

    // A fresh store reads the persisted keys without invoking the generator again.
    const generate2 = vi.fn(() => ({ publicKey: 'other', privateKey: 'other' }));
    const reloaded = createPushStore(file, generate2);
    expect(await reloaded.keys()).toEqual(TEST_KEYS);
    expect(generate2).not.toHaveBeenCalled();
  });

  it('missing storage reads as empty; corrupt storage throws and is never overwritten', async () => {
    const file = path.join(tmpDir, 'missing.json');
    const missingStore = createPushStore(file, () => TEST_KEYS);
    expect(await missingStore.list()).toEqual([]);

    const corruptFile = path.join(tmpDir, 'corrupt.json');
    await writeFile(corruptFile, 'not valid json{{{');
    const corruptStore = createPushStore(corruptFile, () => TEST_KEYS);

    await expect(corruptStore.list()).rejects.toThrow();
    await expect(corruptStore.keys()).rejects.toThrow();
    // A failed load is never cached as empty nor overwritten with a new keypair.
    expect(await readFile(corruptFile, 'utf8')).toBe('not valid json{{{');
    await expect(corruptStore.list()).rejects.toThrow();
    expect(await readFile(corruptFile, 'utf8')).toBe('not valid json{{{');
  });

  it('a non-ENOENT read error throws instead of resetting the store', async () => {
    // A directory at the file path fails to open with EISDIR, not ENOENT.
    const dirAsFile = path.join(tmpDir, 'is-a-dir');
    await mkdir(dirAsFile, { recursive: true });
    const store = createPushStore(dirAsFile, () => TEST_KEYS);
    await expect(store.list()).rejects.toThrow();
  });

  it('rejects a symlinked store file and an oversized one', async () => {
    const realFile = path.join(tmpDir, 'real.json');
    await writeFile(realFile, JSON.stringify({ subscriptions: [] }));
    const linkFile = path.join(tmpDir, 'link.json');
    await symlink(realFile, linkFile);
    await expect(createPushStore(linkFile, () => TEST_KEYS).list()).rejects.toThrow();

    const bigFile = path.join(tmpDir, 'big.json');
    await writeFile(bigFile, Buffer.alloc(1024 * 1024 + 1, 'x'));
    await expect(createPushStore(bigFile, () => TEST_KEYS).list()).rejects.toThrow();
  });

  it('tightens a pre-existing loose config dir to 0700 on write', async () => {
    const { chmod } = await import('node:fs/promises');
    await chmod(tmpDir, 0o755);
    const file = path.join(tmpDir, 'swarmkit-loose', 'push.json');
    await mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
    await chmod(path.dirname(file), 0o755);
    const store = createPushStore(file, () => TEST_KEYS);
    await store.upsert(makeSub('https://push.example/1', { createdAt: 5_000 }));
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('leaves no tmp file behind when the rename fails', async () => {
    const file = path.join(tmpDir, 'rename-fail.json');
    await writeFile(file, JSON.stringify({ subscriptions: [] }));
    const store = createPushStore(file, () => TEST_KEYS);
    // Warm the cache, then swap the file for a directory so rename(tmp, file) fails.
    expect(await store.list()).toEqual([]);
    await rm(file);
    await mkdir(file, { recursive: true });
    await expect(store.upsert(makeSub('https://push.example/1', { createdAt: 5_000 }))).rejects.toThrow();
    const leftovers = (await readdir(tmpDir)).filter(f => f.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('upserts by endpoint preserving createdAt, removes, and persists across instances', async () => {
    const file = path.join(tmpDir, 'subs.json');
    const store = createPushStore(file, () => TEST_KEYS);

    await store.upsert(makeSub('https://push.example/1', { label: 'First', createdAt: 5_000 }));
    await store.upsert(
      makeSub('https://push.example/1', {
        label: 'Updated',
        events: allEvents({ finished: false }),
        createdAt: 99_999,
      }),
    );

    const got = await store.get('https://push.example/1');
    expect(got?.label).toBe('Updated');
    expect(got?.events.finished).toBe(false);
    expect(got?.createdAt).toBe(5_000);

    const reloaded = createPushStore(file, () => TEST_KEYS);
    expect(await reloaded.list()).toHaveLength(1);
    expect(await reloaded.remove('https://push.example/missing')).toBe(false);
    expect(await reloaded.remove('https://push.example/1')).toBe(true);
    expect(await reloaded.list()).toEqual([]);

    const raw = JSON.parse(await readFile(file, 'utf8')) as { subscriptions: StoredSubscription[] };
    expect(raw.subscriptions).toEqual([]);
  });

  it('evicts the subscription with the oldest createdAt when inserting a 21st', async () => {
    const file = path.join(tmpDir, 'cap.json');
    const store = createPushStore(file, () => TEST_KEYS);

    for (let i = 0; i < 20; i++) {
      // Put the oldest createdAt in the middle (index 7) to ensure eviction is by createdAt, not FIFO.
      const createdAt = i === 7 ? 10 : 1_000 + i;
      await store.upsert(makeSub(`https://push.example/${i}`, { createdAt }));
    }
    await store.upsert(makeSub('https://push.example/20', { createdAt: 2_000 }));

    const list = await store.list();
    expect(list).toHaveLength(20);
    expect(list.some(s => s.endpoint === 'https://push.example/7')).toBe(false);
    expect(list.some(s => s.endpoint === 'https://push.example/20')).toBe(true);
  });

  it('serialises concurrent upserts without losing entries', async () => {
    const file = path.join(tmpDir, 'concurrent.json');
    const store = createPushStore(file, () => TEST_KEYS);

    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.upsert(makeSub(`https://push.example/c-${i}`, { createdAt: 100 + i })),
      ),
    );

    expect(await store.list()).toHaveLength(10);
  });
});

describe('createPushNotifier', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('never notifies on first sight and baseline suppresses initial state', async () => {
    let clock = 100_000;
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => clock,
      warmupMs: 0,
    });

    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'done' }) });
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's2', status: 'error' }) });
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's3', status: 'waiting' }) });
    await flush();
    expect(rec.calls).toHaveLength(0);

    notifier.baseline(
      [makeSession({ id: 's4', status: 'running' })],
      [makeWorker({ slug: 'w1', state: 'running' })],
    );
    await flush();
    expect(rec.calls).toHaveLength(0);

    // Transition from baselined running -> done notifies.
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's4', status: 'done' }) });
    await flush();
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]?.payload.title).toBe('Finished · proj');
  });

  it('suppresses notifications during warm-up while still updating state', async () => {
    let clock = 1_000;
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => clock,
    });

    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'running' }) });
    clock = 45_999; // 44_999 ms elapsed: still in default 45_000 ms warm-up
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'idle' }) });
    await flush();
    expect(rec.calls).toHaveLength(0);

    // State was updated to idle during warm-up, so going running -> done after warm-up notifies once.
    clock = 46_000;
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'running' }) });
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'done' }) });
    await flush();
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]?.payload.title).toBe('Finished · proj');
  });

  it('notifies finished on running->idle and waiting->done, and error on ->error', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => 10_000,
      warmupMs: 0,
    });

    notifier.baseline(
      [
        makeSession({ id: 's/1', status: 'running', project: 'app', title: 'Task A' }),
        makeSession({ id: 's2', status: 'waiting', project: 'api', title: 'Task B' }),
        makeSession({ id: 's3', status: 'running', project: 'web', title: 'Task C' }),
        makeSession({ id: 's4', status: 'idle', project: 'cli', title: 'Task D' }),
      ],
      [],
    );

    notifier.observe({
      type: 'session.upsert',
      session: makeSession({ id: 's/1', status: 'idle', project: 'app', title: 'Task A' }),
    });
    notifier.observe({
      type: 'session.upsert',
      session: makeSession({ id: 's2', status: 'done', project: 'api', title: 'Task B' }),
    });
    notifier.observe({
      type: 'session.upsert',
      session: makeSession({ id: 's3', status: 'error', project: 'web', title: 'Task C' }),
    });
    // idle -> done should not notify
    notifier.observe({
      type: 'session.upsert',
      session: makeSession({ id: 's4', status: 'done', project: 'cli', title: 'Task D' }),
    });
    await flush();

    expect(rec.calls).toHaveLength(3);
    expect(rec.calls[0]?.payload).toEqual({
      title: 'Finished · app',
      body: 'Done\napp: Task A',
      tag: 's/1',
      url: '/?session=s%2F1',
    });
    expect(rec.calls[0]?.opts).toEqual({
      subject: 'mailto:test@example.com',
      urgency: 'high',
      ttl: 3600,
    });
    expect(rec.calls[1]?.payload).toEqual({
      title: 'Finished · api',
      body: 'Done\napi: Task B',
      tag: 's2',
      url: '/?session=s2',
    });
    expect(rec.calls[2]?.payload).toEqual({
      title: 'Error · web',
      body: 'The session stopped with an error\nweb: Task C',
      tag: 's3',
      url: '/?session=s3',
    });
  });

  it('deduplicates waiting + permission.request and notifies again after permission.resolved', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      sessionInfo: (id) => (id === 's1' ? { project: 'myproj', title: 'Refactor' } : undefined),
      now: () => 10_000,
      warmupMs: 0,
    });

    notifier.baseline([makeSession({ id: 's1', status: 'running', project: 'myproj', title: 'Refactor' })], []);

    // ->waiting followed by permission.request sends only one Needs you.
    notifier.observe({
      type: 'session.upsert',
      session: makeSession({ id: 's1', status: 'waiting', project: 'myproj', title: 'Refactor' }),
    });
    notifier.observe({
      type: 'permission.request',
      request: makePermission({ id: 'p1', sessionId: 's1', kind: 'question', title: 'Which DB?' }),
    });
    await flush();
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]?.payload).toEqual({
      title: 'Needs you · myproj',
      body: 'Waiting for your input\nmyproj: Refactor',
      tag: 's1',
      url: '/?session=s1',
    });

    // After permission.resolved, a new permission.request sends again.
    notifier.observe({ type: 'permission.resolved', sessionId: 's1', id: 'p1', allow: true });
    notifier.observe({
      type: 'permission.request',
      request: makePermission({ id: 'p2', sessionId: 's1', kind: 'plan', title: 'Approve plan' }),
    });
    await flush();
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[1]?.payload).toEqual({
      title: 'Plan ready · myproj',
      body: 'Plan ready for approval\nmyproj: Refactor',
      tag: 's1',
      url: '/?session=s1',
    });

    // Question kind + unknown sessionInfo falls back to "a session".
    notifier.observe({
      type: 'permission.request',
      request: makePermission({ id: 'p3', sessionId: 's-unknown', kind: 'question', title: 'Pick one' }),
    });
    await flush();
    expect(rec.calls).toHaveLength(3);
    expect(rec.calls[2]?.payload).toEqual({
      title: 'Question',
      body: 'Claude is asking you something\na session',
      tag: 's-unknown',
      url: '/?session=s-unknown',
    });

    // Leaving waiting via session.upsert clears openWaits so a later permission.request notifies again.
    notifier.observe({
      type: 'session.upsert',
      session: makeSession({ id: 's1', status: 'running', project: 'myproj', title: 'Refactor' }),
    });
    notifier.observe({
      type: 'permission.request',
      request: makePermission({ id: 'p4', sessionId: 's1' }),
    });
    await flush();
    expect(rec.calls).toHaveLength(4);
    expect(rec.calls[3]?.payload.title).toBe('Needs approval · myproj');
  });

  it('respects per-subscription event toggles and removes gone subscriptions', async () => {
    const store = makeFakeStore([
      makeSub('https://push.example/no-finished', { events: allEvents({ finished: false }) }),
      makeSub('https://push.example/gone', { events: allEvents() }),
      makeSub('https://push.example/keep', { events: allEvents() }),
    ]);
    const rec = makeRecorder(ep => (ep.endsWith('/gone') ? 'gone' : 'ok'));
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => 10_000,
      warmupMs: 0,
    });

    notifier.baseline([makeSession({ id: 's1', status: 'running' })], []);
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'done' }) });
    await flush();

    expect(rec.calls.map(c => c.target.endpoint).sort()).toEqual([
      'https://push.example/gone',
      'https://push.example/keep',
    ]);
    expect(await store.get('https://push.example/gone')).toBeUndefined();
    expect(await store.get('https://push.example/keep')).toBeDefined();
    expect(await store.get('https://push.example/no-finished')).toBeDefined();
  });

  it('notifies for worker transitions and recent first-sight completions after warm-up', async () => {
    let clock = 100_000;
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => clock,
      warmupMs: 45_000,
    });

    notifier.baseline(
      [],
      [
        makeWorker({ slug: 'w-ok', state: 'running', model: 'glm-5' }),
        makeWorker({ slug: 'w-fail', state: 'running' }),
        makeWorker({ slug: 'w-stop', state: 'running' }),
      ],
    );

    // Advance past warm-up.
    clock += 45_000;

    notifier.observe({
      type: 'workers.update',
      workers: [
        makeWorker({ slug: 'w-ok', state: 'ok', model: 'glm-5' }),
        makeWorker({ slug: 'w-fail', state: 'not-ok' }),
        makeWorker({ slug: 'w-stop', state: 'unfinished' }),
        // First sight ended 10 s ago -> notifies.
        makeWorker({ slug: 'w-fast', state: 'ok', endedAt: clock - 10_000, model: 'opus' }),
        // First sight ended 10 min ago -> does NOT notify.
        makeWorker({ slug: 'w-old', state: 'ok', endedAt: clock - 600_000 }),
      ],
    });
    await flush();

    // w-stop's first 'unfinished' only arms the stopped notice (it may be a worker mid-exit).
    expect(rec.calls).toHaveLength(3);
    notifier.observe({
      type: 'workers.update',
      workers: [makeWorker({ slug: 'w-stop', state: 'unfinished' })],
    });
    await flush();
    expect(rec.calls).toHaveLength(4);
    expect(rec.calls[0]?.payload).toEqual({
      title: 'Worker ok',
      body: 'opencode/w-ok · glm-5',
      tag: 'worker:opencode/repo-1/w-ok',
      url: '/?workers=1',
    });
    expect(rec.calls[1]?.payload.title).toBe('Worker NOT ok');
    expect(rec.calls[1]?.payload.body).toBe('opencode/w-fail');
    expect(rec.calls[2]?.payload).toEqual({
      title: 'Worker ok',
      body: 'opencode/w-fast · opus',
      tag: 'worker:opencode/repo-1/w-fast',
      url: '/?workers=1',
    });
    expect(rec.calls[3]?.payload.title).toBe('Worker stopped');
  });

  it('caps notifications at 30 per rolling 60 s across multiple subscriptions', async () => {
    let clock = 100_000;
    const store = makeFakeStore([
      makeSub('https://push.example/1'),
      makeSub('https://push.example/2'),
    ]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => clock,
      warmupMs: 0,
    });

    const sessions = Array.from({ length: 35 }, (_, i) => makeSession({ id: `s-${i}`, status: 'running' }));
    notifier.baseline(sessions, []);

    for (let i = 0; i < 32; i++) {
      notifier.observe({ type: 'session.upsert', session: makeSession({ id: `s-${i}`, status: 'done' }) });
    }
    await flush();
    // 30 notifications * 2 subscriptions = 60 send calls; 31st & 32nd dropped.
    expect(rec.calls).toHaveLength(60);

    // Advance 60 s: window rolls over and notifications resume.
    clock += 60_000;
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's-32', status: 'done' }) });
    await flush();
    expect(rec.calls).toHaveLength(62);
  });

  it('truncates title and body to MAX_TEXT (120) chars with trailing ellipsis', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      sessionInfo: () => ({ project: 'proj', title: 'A'.repeat(200) }),
      now: () => 10_000,
      warmupMs: 0,
    });

    notifier.observe({
      type: 'permission.request',
      request: makePermission({ id: 'p1', sessionId: 's1', title: 'B'.repeat(200) }),
    });
    await flush();

    const payload = rec.calls[0]?.payload;
    expect(payload?.body.length).toBe(MAX_TEXT);
    expect(payload?.body.endsWith('…')).toBe(true);
  });

  it('ignores hello/node events, cleans up on session.removed, and never throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const failingSend: Sender = async () => {
      throw new Error('boom');
    };
    const notifier = createPushNotifier({
      store,
      send: failingSend,
      subject: 'mailto:test@example.com',
      now: () => 10_000,
      warmupMs: 0,
    });

    notifier.baseline([makeSession({ id: 's1', status: 'running' })], []);
    notifier.observe({ type: 'hello', sessions: [makeSession({ id: 's2', status: 'done' })] });
    notifier.observe({ type: 'session.removed', sessionId: 's1' });
    // After removal, seeing s1 as done is first sight; last active long ago -> does not send.
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'done', updatedAt: 10_000 - 120_000 }) });
    await flush();
    expect(warn).not.toHaveBeenCalled();

    // Failing send inside background fan-out logs via console.warn and never throws synchronously.
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'running' }) });
    expect(() => {
      notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'error' }) });
    }).not.toThrow();
    await flush();
    expect(warn).toHaveBeenCalled();
  });

  it('sendTest returns error for unknown endpoint, sends test payload, and removes on gone', async () => {
    const store = makeFakeStore([
      makeSub('https://push.example/ok'),
      makeSub('https://push.example/gone'),
    ]);
    const rec = makeRecorder(ep => (ep.endsWith('/gone') ? 'gone' : 'ok'));
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
    });

    expect(await notifier.sendTest('https://push.example/missing')).toBe('error');
    expect(await notifier.sendTest('https://push.example/ok')).toBe('ok');
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]?.payload).toEqual({
      title: 'SwarmKit',
      body: 'Test notification',
      tag: 'test',
      url: '/',
      test: true,
    });
    expect(rec.calls[0]?.opts.urgency).toBe('high');

    expect(await notifier.sendTest('https://push.example/gone')).toBe('gone');
    expect(await store.get('https://push.example/gone')).toBeUndefined();
  });

  it('sendTest returns error instead of throwing when the store read fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken: PushStore = {
      ...makeFakeStore(),
      get: async () => {
        throw new Error('corrupt store');
      },
    };
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store: broken,
      send: rec.send,
      subject: 'mailto:test@example.com',
    });
    await expect(notifier.sendTest('https://push.example/1')).resolves.toBe('error');
    expect(rec.calls).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
  });
  it('review fixes: recent first sight, finished cooldown, unfinished then ok, resume re-end, muted kinds skip the rate limit', async () => {
    let clock = 1_000_000;
    const store = makeFakeStore([{ ...makeSub('https://push.example/1'), events: { waiting: true, finished: true, error: true, workers: false } }]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({ store, send: rec.send, subject: 'mailto:t@example.com', now: () => clock, warmupMs: 0 });

    // First sight of a session active 5 s ago, now done -> Finished.
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 'a', status: 'done', updatedAt: clock - 5_000 }) });
    // Terminal exit re-reports the same turn within 45 s -> no second Finished.
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 'a', status: 'running', updatedAt: clock }) });
    clock += 20_000;
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 'a', status: 'done', updatedAt: clock }) });
    await flush();
    expect(rec.calls.map(c => c.payload.title)).toEqual(['Finished · proj']);

    // 40 worker notifications for a muted kind must not use up the rate limit.
    for (let i = 0; i < 40; i++) {
      notifier.observe({ type: 'workers.update', workers: [makeWorker({ slug: `w${i}`, state: 'ok', endedAt: clock - 1_000 })] });
    }
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 'b', status: 'running', updatedAt: clock }) });
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 'b', status: 'error', updatedAt: clock }) });
    await flush();
    expect(rec.calls.map(c => c.payload.title)).toEqual(['Finished · proj', 'Error · proj']);
  });

  it('workers: unfinished then ok notifies ok once; a resume ending between scans notifies again', async () => {
    let clock = 1_000_000;
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({ store, send: rec.send, subject: 'mailto:t@example.com', now: () => clock, warmupMs: 0 });
    notifier.baseline([], [makeWorker({ slug: 'w', state: 'running' })]);
    notifier.observe({ type: 'workers.update', workers: [makeWorker({ slug: 'w', state: 'unfinished' })] });
    notifier.observe({ type: 'workers.update', workers: [makeWorker({ slug: 'w', state: 'ok', endedAt: clock })] });
    await flush();
    expect(rec.calls.map(c => c.payload.title)).toEqual(['Worker ok']);
    clock += 60_000;
    notifier.observe({ type: 'workers.update', workers: [makeWorker({ slug: 'w', state: 'not-ok', endedAt: clock })] });
    await flush();
    expect(rec.calls.map(c => c.payload.title)).toEqual(['Worker ok', 'Worker NOT ok']);
  });

  it('suppresses the generic error for a limit session and sends one limit push', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => 10_000,
      warmupMs: 0,
    });

    notifier.baseline([makeSession({ id: 'old', status: 'running' })], []);
    // The refused turn's error upsert already carries limitReached: no generic Error.
    notifier.observe({
      type: 'session.upsert',
      session: {
        ...makeSession({ id: 'old', status: 'error' }),
        limitReached: { window: 'five_hour', resetsAt: null, fallback: null },
      },
    });
    await flush();
    expect(rec.calls).toHaveLength(0);

    notifier.notifyLimit({ oldId: 'old', title: 'Fix bug', resetsAt: null, fallback: { sessionId: 'new', runtime: 'agy' } });
    await flush();
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]?.payload).toEqual({
      title: 'Claude limit reached',
      body: 'Continued on agy: Fix bug',
      tag: 'old',
      url: '/?session=new',
    });
  });

  it('limit push without a lane points at the old session and names the reset time', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => 10_000,
      warmupMs: 0,
    });
    const resetsAt = '2026-11-02T00:00:00.000Z';
    notifier.notifyLimit({ oldId: 'old', title: 'Fix bug', resetsAt, fallback: null });
    await flush();
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]?.payload.title).toBe('Claude limit reached');
    expect(rec.calls[0]?.payload.body).toContain('No fallback lane free: Fix bug');
    expect(rec.calls[0]?.payload.body).toContain('resets');
    expect(rec.calls[0]?.payload.tag).toBe('old');
    expect(rec.calls[0]?.payload.url).toBe('/?session=old');
  });

  it('limit pushes honour the error event toggle', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1', { events: allEvents({ error: false }) })]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => 10_000,
      warmupMs: 0,
    });
    notifier.notifyLimit({ oldId: 'old', title: 'Fix bug', resetsAt: null, fallback: { sessionId: 'new', runtime: 'opencode' } });
    await flush();
    expect(rec.calls).toHaveLength(0);
  });
});

describe('push notification content', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('tool permission uses req.title when present', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      sessionInfo: () => ({ project: 'myproj', title: 'Refactor' }),
      now: () => 10_000,
      warmupMs: 0,
    });
    notifier.observe({
      type: 'permission.request',
      request: makePermission({ id: 'p1', sessionId: 's1', kind: 'tool', tool: 'Bash', title: 'Claude wants to run npm test', input: { command: 'npm test' } }),
    });
    await flush();
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]?.payload.title).toBe('Needs approval · myproj');
    expect(rec.calls[0]?.payload.body).toBe('Claude wants to run npm test\nmyproj: Refactor');
  });

  it('tool permission falls back to tool and input summary', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      sessionInfo: () => ({ project: 'myproj', title: 'Refactor' }),
      now: () => 10_000,
      warmupMs: 0,
    });
    notifier.observe({
      type: 'permission.request',
      request: makePermission({ id: 'p1', sessionId: 's1', kind: 'tool', tool: 'Bash', input: { command: 'npm test' } }),
    });
    await flush();
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]?.payload.title).toBe('Needs approval · myproj');
    expect(rec.calls[0]?.payload.body).toBe('Bash: npm test\nmyproj: Refactor');
  });

  it('question permission uses the first question text', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      sessionInfo: () => ({ project: 'myproj', title: 'Refactor' }),
      now: () => 10_000,
      warmupMs: 0,
    });
    notifier.observe({
      type: 'permission.request',
      request: makePermission({ id: 'p1', sessionId: 's1', kind: 'question', input: { questions: [{ question: 'Which DB?' }] } }),
    });
    await flush();
    expect(rec.calls[0]?.payload.title).toBe('Question · myproj');
    expect(rec.calls[0]?.payload.body).toBe('Which DB?\nmyproj: Refactor');
  });

  it('question permission falls back without a question', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      sessionInfo: () => ({ project: 'myproj', title: 'Refactor' }),
      now: () => 10_000,
      warmupMs: 0,
    });
    notifier.observe({
      type: 'permission.request',
      request: makePermission({ id: 'p1', sessionId: 's1', kind: 'question', input: {} }),
    });
    await flush();
    expect(rec.calls[0]?.payload.body).toBe('Claude is asking you something\nmyproj: Refactor');
  });

  it('plan permission uses the first plan line without markers', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      sessionInfo: () => ({ project: 'myproj', title: 'Refactor' }),
      now: () => 10_000,
      warmupMs: 0,
    });
    notifier.observe({
      type: 'permission.request',
      request: makePermission({ id: 'p1', sessionId: 's1', kind: 'plan', input: { plan: '\n## Add tests\nsecond line' } }),
    });
    await flush();
    expect(rec.calls[0]?.payload.title).toBe('Plan ready · myproj');
    expect(rec.calls[0]?.payload.body).toBe('Add tests\nmyproj: Refactor');
  });

  it('waiting upsert says what is wanted', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => 10_000,
      warmupMs: 0,
    });
    notifier.baseline([makeSession({ id: 's1', status: 'running', project: 'myproj', title: 'Refactor' })], []);
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'waiting', project: 'myproj', title: 'Refactor' }) });
    await flush();
    expect(rec.calls[0]?.payload.title).toBe('Needs you · myproj');
    expect(rec.calls[0]?.payload.body).toBe('Waiting for your input\nmyproj: Refactor');
  });

  it('finished uses the root final text', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => 10_000,
      warmupMs: 0,
      sessionText: () => ({ lastText: 'All done here' }),
    });
    notifier.baseline([makeSession({ id: 's1', status: 'running', project: 'myproj', title: 'Refactor' })], []);
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'done', project: 'myproj', title: 'Refactor' }) });
    await flush();
    expect(rec.calls[0]?.payload.title).toBe('Finished · myproj');
    expect(rec.calls[0]?.payload.body).toBe('All done here\nmyproj: Refactor');
  });

  it('finished falls back to Done without text', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => 10_000,
      warmupMs: 0,
    });
    notifier.baseline([makeSession({ id: 's1', status: 'running', project: 'myproj', title: 'Refactor' })], []);
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'done', project: 'myproj', title: 'Refactor' }) });
    await flush();
    expect(rec.calls[0]?.payload.body).toBe('Done\nmyproj: Refactor');
  });

  it('error uses the recorded message else the fallback', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => 10_000,
      warmupMs: 0,
      sessionText: () => ({ error: 'Boom failed' }),
    });
    notifier.baseline([makeSession({ id: 's1', status: 'running', project: 'myproj', title: 'Refactor' })], []);
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'error', project: 'myproj', title: 'Refactor' }) });
    await flush();
    expect(rec.calls[0]?.payload.title).toBe('Error · myproj');
    expect(rec.calls[0]?.payload.body).toBe('Boom failed\nmyproj: Refactor');

    const rec2 = makeRecorder();
    const notifier2 = createPushNotifier({
      store,
      send: rec2.send,
      subject: 'mailto:test@example.com',
      now: () => 10_000,
      warmupMs: 0,
    });
    notifier2.baseline([makeSession({ id: 's1', status: 'running', project: 'myproj', title: 'Refactor' })], []);
    notifier2.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'error', project: 'myproj', title: 'Refactor' }) });
    await flush();
    expect(rec2.calls[0]?.payload.body).toBe('The session stopped with an error\nmyproj: Refactor');
  });

  it('redacts secrets from the lock-screen payload', async () => {
    const secret = 'sk-live-abcdef123456';
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      sessionInfo: () => ({ project: 'myproj', title: 'Refactor' }),
      now: () => 10_000,
      warmupMs: 0,
      redact: (text) => text.split(secret).join('[secret:TOKEN]'),
    });
    notifier.observe({
      type: 'permission.request',
      request: makePermission({ id: 'p1', sessionId: 's1', kind: 'tool', tool: 'Bash', input: { command: `curl ${secret}` } }),
    });
    await flush();
    const payload = JSON.stringify(rec.calls[0]?.payload);
    expect(payload).not.toContain(secret);
    expect(payload).toContain('[secret:TOKEN]');
  });

  // Redaction matches whole secret values, so it must run before any slicing or
  // whitespace collapsing: a cut or reflowed secret no longer matches.
  it('redacts a long secret in the final reply before truncating it', async () => {
    const secret = `sk-proj-${'x'.repeat(150)}`;
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      sessionText: () => ({ lastText: `The key is ${secret} and it works` }),
      now: () => 10_000,
      warmupMs: 0,
      redact: (text) => text.split(secret).join('[secret:KEY]'),
    });
    notifier.baseline([makeSession({ id: 's1', status: 'running', project: 'myproj', title: 'Refactor' })], []);
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'idle', project: 'myproj', title: 'Refactor' }) });
    await flush();
    const payload = JSON.stringify(rec.calls[0]?.payload);
    expect(payload).not.toContain('xxxxxxxxxx');
    expect(rec.calls[0]?.payload.body).toBe('The key is [secret:KEY] and it works\nmyproj: Refactor');
  });

  it('redacts a multi-line secret in a plan before taking its first line', async () => {
    const secret = '-----BEGIN KEY-----\nabc123def456\n-----END KEY-----';
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      sessionInfo: () => ({ project: 'myproj', title: 'Refactor' }),
      now: () => 10_000,
      warmupMs: 0,
      redact: (text) => text.split(secret).join('[secret:PEM]'),
    });
    notifier.observe({
      type: 'permission.request',
      request: makePermission({ id: 'p1', sessionId: 's1', kind: 'plan', tool: 'ExitPlanMode', input: { plan: `${secret}\n\n# Rotate keys` } }),
    });
    await flush();
    const payload = JSON.stringify(rec.calls[0]?.payload);
    expect(payload).not.toContain('BEGIN KEY');
    expect(rec.calls[0]?.payload.body).toBe('[secret:PEM]\nmyproj: Refactor');
  });

  it('caps the detail line so the session context still fits', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      sessionText: () => ({ lastText: 'word '.repeat(60) }),
      now: () => 10_000,
      warmupMs: 0,
    });
    notifier.baseline([makeSession({ id: 's1', status: 'running', project: 'myproj', title: 'Refactor' })], []);
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'idle', project: 'myproj', title: 'Refactor' }) });
    await flush();
    const [line, context] = (rec.calls[0]?.payload.body ?? '').split('\n');
    expect(line!.length).toBeLessThanOrEqual(80);
    expect(line!.endsWith('…')).toBe(true);
    expect(context).toBe('myproj: Refactor');
  });

  it('collapses whitespace in body lines', async () => {
    const store = makeFakeStore([makeSub('https://push.example/1')]);
    const rec = makeRecorder();
    const notifier = createPushNotifier({
      store,
      send: rec.send,
      subject: 'mailto:test@example.com',
      now: () => 10_000,
      warmupMs: 0,
      sessionText: () => ({ lastText: 'line1\n  line2\tline3' }),
    });
    notifier.baseline([makeSession({ id: 's1', status: 'running', project: 'myproj', title: 'Refactor' })], []);
    notifier.observe({ type: 'session.upsert', session: makeSession({ id: 's1', status: 'done', project: 'myproj', title: 'Refactor' }) });
    await flush();
    expect(rec.calls[0]?.payload.body).toBe('line1 line2 line3\nmyproj: Refactor');
  });
});
