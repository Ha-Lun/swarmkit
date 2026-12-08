// Push notifications: the subscription store ($XDG_CONFIG_HOME/swarmkit/push.json) and the
// notifier that turns ServerEvents into pushes. Sending itself lives in webpush.ts.
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PushEvents, PushPayload, PushSendResult, Runtime, ServerEvent, SessionSummary, Status, WorkerTask } from '../src/shared/types.ts';
import { generateVapidKeys, type PushTarget, type SendOptions, type SendOutcome, type VapidKeys } from './webpush.ts';

const MAX_SUBSCRIPTIONS = 20;
const DEFAULT_WARMUP_MS = 45_000;
const RECENT_WORKER_MS = 60_000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_NOTIFICATIONS = 30;
const PUSH_TTL_S = 3600;
/** A first-seen session counts as just changed when it was active this recently. */
const RECENT_SESSION_MS = 60_000;
/** One "Finished" per session per this long (a terminal exit right after a turn re-reports it). */
const FINISHED_COOLDOWN_MS = 45_000;
/** State kept per session/worker is capped; the oldest entries go first. */
const MAX_TRACKED = 2000;
/** Hard cap on the push store file we are willing to read (holds the VAPID private key). */
const MAX_PUSH_STORE_BYTES = 1024 * 1024;

function capMap<K, V>(m: Map<K, V>): void {
  for (const k of m.keys()) {
    if (m.size <= MAX_TRACKED) break;
    m.delete(k);
  }
}

/** Serialises concurrent writers so overlapping updates cannot clobber each other. */
let writeChain: Promise<void> = Promise.resolve();

function enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeChain.then(fn);
  // A failure must not jam the chain for later callers.
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function configBase(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return xdg && path.isAbsolute(xdg) ? path.resolve(xdg) : path.join(os.homedir(), '.config');
}

export interface StoredSubscription extends PushTarget {
  events: PushEvents;
  label: string;
  createdAt: number;
}

export interface PushStore {
  /** The VAPID keypair, generated and saved on first use. */
  keys(): Promise<VapidKeys>;
  list(): Promise<StoredSubscription[]>;
  get(endpoint: string): Promise<StoredSubscription | undefined>;
  /** Insert or replace by endpoint; at the cap the oldest is evicted. */
  upsert(sub: StoredSubscription): Promise<void>;
  /** True when something was removed. */
  remove(endpoint: string): Promise<boolean>;
}

/** $XDG_CONFIG_HOME/swarmkit/push.json, default ~/.config/swarmkit/push.json. */
export function pushFilePath(): string {
  return path.join(configBase(), 'swarmkit', 'push.json');
}

interface StoreData {
  vapid?: VapidKeys;
  subscriptions: StoredSubscription[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isVapidKeys(v: unknown): v is VapidKeys {
  if (!isPlainObject(v)) return false;
  return typeof v.publicKey === 'string' && v.publicKey.length > 0 && typeof v.privateKey === 'string' && v.privateKey.length > 0;
}

function isStoredSubscription(v: unknown): v is StoredSubscription {
  if (!isPlainObject(v)) return false;
  if (typeof v.endpoint !== 'string' || v.endpoint.length === 0) return false;
  if (typeof v.label !== 'string') return false;
  if (typeof v.createdAt !== 'number' || !Number.isFinite(v.createdAt)) return false;
  if (!isPlainObject(v.keys) || typeof v.keys.p256dh !== 'string' || typeof v.keys.auth !== 'string') return false;
  if (
    !isPlainObject(v.events) ||
    typeof v.events.waiting !== 'boolean' ||
    typeof v.events.finished !== 'boolean' ||
    typeof v.events.error !== 'boolean' ||
    typeof v.events.workers !== 'boolean'
  ) {
    return false;
  }
  return true;
}

function cloneSubscription(sub: StoredSubscription): StoredSubscription {
  return {
    endpoint: sub.endpoint,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    events: {
      waiting: sub.events.waiting,
      finished: sub.events.finished,
      error: sub.events.error,
      workers: sub.events.workers,
    },
    label: sub.label,
    createdAt: sub.createdAt,
  };
}

function parseStoreData(raw: string): StoreData | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  let vapid: VapidKeys | undefined;
  if (parsed.vapid !== undefined) {
    if (!isVapidKeys(parsed.vapid)) return null;
    vapid = { publicKey: parsed.vapid.publicKey, privateKey: parsed.vapid.privateKey };
  }
  if (parsed.subscriptions !== undefined && !Array.isArray(parsed.subscriptions)) return null;
  const subscriptions: StoredSubscription[] = [];
  if (Array.isArray(parsed.subscriptions)) {
    for (const item of parsed.subscriptions) {
      if (isStoredSubscription(item)) subscriptions.push(cloneSubscription(item));
    }
  }
  return vapid ? { vapid, subscriptions } : { subscriptions };
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('push store directory is not a plain directory');
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error('push store directory is owned by another user');
  }
  if ((st.mode & 0o077) !== 0) await chmod(dir, 0o700);
}

async function writeStoreFile(file: string, data: StoreData): Promise<void> {
  await ensurePrivateDir(path.dirname(file));
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  // No unlink here: with O_EXCL an EEXIST failure means the tmp name belongs to a file
  // this call did not create, so it must be left alone.
  const handle = await open(
    tmp,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.chmod(0o600);
    const buf = Buffer.from(JSON.stringify(data), 'utf8');
    let off = 0;
    while (off < buf.length) {
      const { bytesWritten } = await handle.write(buf, off, buf.length - off);
      off += bytesWritten;
    }
    await handle.datasync().catch(() => undefined);
  } catch (e) {
    await handle.close().catch(() => undefined);
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
  await handle.close().catch(() => undefined);
  try {
    await rename(tmp, file);
  } catch (e) {
    // A failed rename must not leave tmp (which holds the VAPID private key) on disk.
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
}

export function createPushStore(file = pushFilePath(), generate: () => VapidKeys = generateVapidKeys): PushStore {
  let cached: StoreData | undefined;
  let loadPromise: Promise<StoreData> | undefined;

  async function readFromDisk(): Promise<StoreData> {
    let handle;
    try {
      // O_NONBLOCK: a FIFO planted at the path must not hang open() before the isFile() check.
      handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { subscriptions: [] };
      }
      throw new Error('push store cannot be opened');
    }
    try {
      const st = await handle.stat();
      if (!st.isFile()) throw new Error('push store is not a regular file');
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw new Error('push store is owned by another user');
      }
      if (st.size > MAX_PUSH_STORE_BYTES) throw new Error('push store is too large');
      if ((st.mode & 0o077) !== 0) await handle.chmod(0o600);
      const buf = Buffer.alloc(st.size);
      let off = 0;
      while (off < buf.length) {
        const { bytesRead } = await handle.read(buf, off, buf.length - off, off);
        if (bytesRead === 0) break;
        off += bytesRead;
      }
      const raw = buf.subarray(0, off).toString('utf8');
      const parsed = parseStoreData(raw);
      if (!parsed) throw new Error('push store is not valid JSON');
      return parsed;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  function load(): Promise<StoreData> {
    if (cached) return Promise.resolve(cached);
    if (!loadPromise) {
      loadPromise = readFromDisk()
        .then((data) => {
          cached = data;
          return data;
        })
        .finally(() => {
          loadPromise = undefined;
        });
    }
    return loadPromise;
  }

  return {
    async keys(): Promise<VapidKeys> {
      const current = await load();
      if (current.vapid) return { ...current.vapid };
      return enqueueWrite(async () => {
        const latest = await load();
        if (latest.vapid) return { ...latest.vapid };
        const generated = generate();
        const vapid: VapidKeys = { publicKey: generated.publicKey, privateKey: generated.privateKey };
        const next: StoreData = { vapid, subscriptions: latest.subscriptions };
        await writeStoreFile(file, next);
        cached = next;
        return { ...vapid };
      });
    },

    async list(): Promise<StoredSubscription[]> {
      const current = await load();
      return current.subscriptions.map(cloneSubscription);
    },

    async get(endpoint: string): Promise<StoredSubscription | undefined> {
      const current = await load();
      const found = current.subscriptions.find(s => s.endpoint === endpoint);
      return found ? cloneSubscription(found) : undefined;
    },

    async upsert(sub: StoredSubscription): Promise<void> {
      await enqueueWrite(async () => {
        const current = await load();
        const subs = current.subscriptions.map(cloneSubscription);
        const idx = subs.findIndex(s => s.endpoint === sub.endpoint);
        const existing = idx >= 0 ? subs[idx] : undefined;
        if (existing) {
          subs[idx] = { ...cloneSubscription(sub), createdAt: existing.createdAt };
        } else {
          while (subs.length >= MAX_SUBSCRIPTIONS) {
            let oldestIdx = 0;
            for (let i = 1; i < subs.length; i++) {
              const cur = subs[i];
              const oldest = subs[oldestIdx];
              if (cur && oldest && cur.createdAt < oldest.createdAt) oldestIdx = i;
            }
            subs.splice(oldestIdx, 1);
          }
          subs.push(cloneSubscription(sub));
        }
        const next: StoreData = current.vapid ? { vapid: current.vapid, subscriptions: subs } : { subscriptions: subs };
        await writeStoreFile(file, next);
        cached = next;
      });
    },

    async remove(endpoint: string): Promise<boolean> {
      return enqueueWrite(async () => {
        const current = await load();
        const idx = current.subscriptions.findIndex(s => s.endpoint === endpoint);
        if (idx < 0) return false;
        const subs = current.subscriptions.filter(s => s.endpoint !== endpoint).map(cloneSubscription);
        const next: StoreData = current.vapid ? { vapid: current.vapid, subscriptions: subs } : { subscriptions: subs };
        await writeStoreFile(file, next);
        cached = next;
        return true;
      });
    },
  };
}

export type Sender = (target: PushTarget, payload: string, keys: VapidKeys, opts: SendOptions) => Promise<SendOutcome>;

export interface NotifierDeps {
  store: PushStore;
  send: Sender;
  /** VAPID subject passed to send. */
  subject: string;
  /** Current project/title of a session, for permission.request (which carries neither). */
  sessionInfo?: (sessionId: string) => Pick<SessionSummary, 'project' | 'title'> | undefined;
  /** Final text and error of a session's root node, for finished/error pushes. */
  sessionText?: (sessionId: string) => { lastText?: string; error?: string } | undefined;
  /** Redacts lock-screen text (defaults to identity; the server passes secret redaction). */
  redact?: (text: string) => string;
  now?: () => number;
  /** After start/baseline, events only update state for this long (default 45_000). */
  warmupMs?: number;
}

export interface PushNotifier {
  /** Feed every broadcast ServerEvent; synchronous, sends in the background, never throws. */
  observe(event: ServerEvent): void;
  /** Record current state without notifying (call once at startup). */
  baseline(sessions: SessionSummary[], workers: WorkerTask[]): void;
  /** One `test` push to one stored subscription. */
  sendTest(endpoint: string): Promise<PushSendResult>;
  /** One plan-limit push for a Claude session (honours the error toggle, rate limit, warm-up). */
  notifyLimit(args: NotifyLimitArgs): void;
}

/** Arguments of the single plan-limit push: the old session and its fallback (if any). */
export interface NotifyLimitArgs {
  oldId: string;
  title: string;
  resetsAt: string | null;
  fallback: { sessionId: string; runtime: Runtime } | null;
}

function truncateText(text: string): string {
  return text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT - 1)}…`;
}

function makePayload(title: string, body: string, tag: string, url: string): PushPayload {
  return {
    title: truncateText(title),
    body: truncateText(body),
    tag,
    url,
  };
}

function formatSessionLabel(info?: Pick<SessionSummary, 'project' | 'title'>): string | undefined {
  if (!info) return undefined;
  if (info.project && info.title) return `${info.project}: ${info.title}`;
  return info.project || info.title || undefined;
}

// Lock-screen lines are single-line: collapse runs of whitespace.
function collapseWs(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Room for the detail line, so the session context after it survives MAX_TEXT. */
const DETAIL_MAX = 80;

function capDetail(text: string): string {
  return text.length <= DETAIL_MAX ? text : `${text.slice(0, DETAIL_MAX - 1)}…`;
}

// Every helper below gets `clean` (redact, then collapse whitespace) or `redact`
// and applies it to the raw value first: redaction matches whole secret values,
// so a secret that was sliced, split or reflowed beforehand would slip through.
type Clean = (text: string) => string;

function projectSuffix(project: string | undefined, clean: Clean): string {
  const text = project ? clean(project) : '';
  return text ? ` · ${text}` : '';
}

function toolSummary(input: Record<string, unknown>, clean: Clean): string | undefined {
  // First identifying field that is a string, in a fixed order.
  for (const key of ['command', 'file_path', 'path', 'url', 'pattern', 'description'] as const) {
    const value = input[key];
    const text = typeof value === 'string' ? clean(value) : '';
    if (text) return text;
  }
  return undefined;
}

function questionText(input: Record<string, unknown>, clean: Clean): string | undefined {
  const questions = input.questions;
  if (!Array.isArray(questions)) return undefined;
  const first = questions[0] as { question?: unknown } | undefined;
  const text = first && typeof first.question === 'string' ? clean(first.question) : '';
  return text || undefined;
}

function planHeadline(input: Record<string, unknown>, redact: (text: string) => string): string | undefined {
  if (typeof input.plan !== 'string') return undefined;
  for (const line of redact(input.plan).split('\n')) {
    // Strip markdown heading markers and surrounding spaces.
    const stripped = collapseWs(line.replace(/^[#\s]+/, ''));
    if (stripped) return stripped;
  }
  return undefined;
}

function workerKey(w: Pick<WorkerTask, 'lane' | 'repo' | 'slug'>): string {
  return `${w.lane}/${w.repo}/${w.slug}`;
}

function workerTitle(state: 'ok' | 'not-ok' | 'unfinished'): string {
  if (state === 'ok') return 'Worker ok';
  if (state === 'not-ok') return 'Worker NOT ok';
  return 'Worker stopped';
}

export function createPushNotifier(deps: NotifierDeps): PushNotifier {
  const now = deps.now ?? Date.now;
  const warmupMs = deps.warmupMs ?? DEFAULT_WARMUP_MS;
  const redact = deps.redact ?? ((text: string) => text);
  const clean: Clean = text => collapseWs(redact(text));

  /** Title, then the capped detail line over the session context. The parts arrive
   *  already cleaned; the final redact pass is a backstop for any future caller. */
  function lockScreen(title: string, line: string, context: string, tag: string, url: string): PushPayload {
    return makePayload(redact(title), redact(`${capDetail(line)}\n${context}`), tag, url);
  }
  const lastStatus = new Map<string, Status>();
  const workerStates = new Map<string, WorkerTask['state']>();
  const openWaits = new Set<string>();
  const lastFinished = new Map<string, number>();
  const workerEnded = new Map<string, number | undefined>();
  const pendingStopped = new Set<string>();
  const sentTimestamps: number[] = [];
  let startedAt = now();

  function inWarmup(): boolean {
    return now() - startedAt < warmupMs;
  }

  function allowNotification(): boolean {
    const t = now();
    while (sentTimestamps.length > 0 && t - sentTimestamps[0]! >= RATE_WINDOW_MS) {
      sentTimestamps.shift();
    }
    if (sentTimestamps.length >= RATE_MAX_NOTIFICATIONS) return false;
    sentTimestamps.push(t);
    return true;
  }

  async function fanOut(kind: keyof PushEvents, payload: PushPayload): Promise<void> {
    const subs = await deps.store.list();
    const targets = subs.filter(sub => sub.events[kind]);
    if (targets.length === 0 || !allowNotification()) return;
    const keys = await deps.store.keys();
    const body = JSON.stringify(payload);
    const opts: SendOptions = { subject: deps.subject, urgency: 'high', ttl: PUSH_TTL_S };
    await Promise.all(
      targets.map(async (sub) => {
        try {
          const outcome = await deps.send(sub, body, keys, opts);
          if (outcome.result === 'gone') {
            await deps.store.remove(sub.endpoint);
          }
        } catch (err) {
          console.warn('push send failed:', err);
        }
      }),
    );
  }

  function notify(kind: keyof PushEvents, payload: PushPayload): void {
    if (inWarmup()) return;
    void fanOut(kind, payload).catch((err) => {
      console.warn('push notify failed:', err);
    });
  }

  function handleSessionUpsert(session: SessionSummary): void {
    const seen = lastStatus.get(session.id);
    const next = session.status;
    lastStatus.delete(session.id); // re-insert: Map order = recency, for capMap
    lastStatus.set(session.id, next);
    capMap(lastStatus);
    // First sight is the baseline, unless the session was active just now (seen mid-turn).
    const prev = seen ?? (now() - session.updatedAt < RECENT_SESSION_MS ? 'running' : undefined);
    if (prev === undefined || prev === next) return;

    const tag = session.id;
    const url = `/?session=${encodeURIComponent(session.id)}`;
    const context = clean(formatSessionLabel(session) ?? session.id);

    if (next === 'waiting') {
      if (!openWaits.has(session.id)) {
        openWaits.add(session.id);
        const title = `Needs you${projectSuffix(session.project, clean)}`;
        notify('waiting', lockScreen(title, 'Waiting for your input', context, tag, url));
      }
      return;
    }

    openWaits.delete(session.id);

    if ((prev === 'running' || prev === 'waiting') && (next === 'idle' || next === 'done')) {
      if (inWarmup()) return; // a suppressed one must not start the cooldown
      const last = lastFinished.get(session.id);
      if (last !== undefined && now() - last < FINISHED_COOLDOWN_MS) return;
      lastFinished.set(session.id, now());
      capMap(lastFinished);
      const rawText = deps.sessionText?.(session.id)?.lastText;
      const line = (rawText && clean(rawText)) || 'Done';
      const title = `Finished${projectSuffix(session.project, clean)}`;
      notify('finished', lockScreen(title, line, context, tag, url));
    } else if (next === 'error') {
      // A plan-limit error carries its own notice (notifyLimit): skip the generic one.
      if (session.limitReached) return;
      const rawError = deps.sessionText?.(session.id)?.error;
      const line = (rawError && clean(rawError)) || 'The session stopped with an error';
      const title = `Error${projectSuffix(session.project, clean)}`;
      notify('error', lockScreen(title, line, context, tag, url));
    }
  }

  function handlePermissionRequest(event: Extract<ServerEvent, { type: 'permission.request' }>): void {
    const req = event.request;
    if (openWaits.has(req.sessionId)) return;
    openWaits.add(req.sessionId);

    const info = deps.sessionInfo?.(req.sessionId);
    const who = clean(formatSessionLabel(info) ?? 'a session');
    const url = `/?session=${encodeURIComponent(req.sessionId)}`;
    let title: string;
    let line: string;
    if (req.kind === 'question') {
      title = `Question${projectSuffix(info?.project, clean)}`;
      line = questionText(req.input, clean) ?? 'Claude is asking you something';
    } else if (req.kind === 'plan') {
      title = `Plan ready${projectSuffix(info?.project, clean)}`;
      line = planHeadline(req.input, redact) ?? 'Plan ready for approval';
    } else {
      title = `Needs approval${projectSuffix(info?.project, clean)}`;
      const titled = typeof req.title === 'string' ? clean(req.title) : '';
      if (titled) {
        line = titled;
      } else {
        const summary = toolSummary(req.input, clean);
        line = summary ? `${req.tool}: ${summary}` : req.tool;
      }
    }
    notify('waiting', lockScreen(title, line, who, req.sessionId, url));
  }

  function handleWorkersUpdate(workers: WorkerTask[]): void {
    const t = now();
    for (const worker of workers) {
      const key = workerKey(worker);
      const prev = workerStates.get(key);
      const prevEnded = workerEnded.get(key);
      const next = worker.state;
      workerStates.set(key, next);
      workerEnded.set(key, worker.endedAt);
      capMap(workerStates);
      capMap(workerEnded);
      if (next === 'running') {
        pendingStopped.delete(key);
        continue;
      }
      let notifyAs: 'ok' | 'not-ok' | 'unfinished' | undefined;
      if (next === 'unfinished') {
        // A worker read between its exit and result.json looks unfinished for one scan: wait for a second.
        if (prev === 'running') pendingStopped.add(key);
        else if (prev === 'unfinished' && pendingStopped.delete(key)) notifyAs = 'unfinished';
      } else {
        pendingStopped.delete(key);
        const fromLive = prev === 'running' || prev === 'unfinished';
        // A resume that started and ended between two scans: same state, new endedAt.
        const reEnded = (prev === 'ok' || prev === 'not-ok') && worker.endedAt !== undefined && worker.endedAt !== prevEnded;
        const freshEnded = prev === undefined && !inWarmup() && worker.endedAt !== undefined && t - worker.endedAt <= RECENT_WORKER_MS;
        if (fromLive || reEnded || freshEnded) notifyAs = next;
      }
      if (!notifyAs) continue;
      const body = `${worker.lane}/${worker.slug}` + (worker.model ? ` · ${worker.model}` : '');
      notify('workers', makePayload(workerTitle(notifyAs), body, `worker:${key}`, '/?workers=1'));
    }
  }

  return {
    observe(event: ServerEvent): void {
      try {
        switch (event.type) {
          case 'session.upsert':
            handleSessionUpsert(event.session);
            break;
          case 'session.removed':
            lastStatus.delete(event.sessionId);
            openWaits.delete(event.sessionId);
            lastFinished.delete(event.sessionId);
            break;
          case 'permission.request':
            handlePermissionRequest(event);
            break;
          case 'permission.resolved':
            openWaits.delete(event.sessionId);
            break;
          case 'workers.update':
            handleWorkersUpdate(event.workers);
            break;
          case 'hello':
          case 'node.upsert':
          case 'node.event':
            break;
        }
      } catch (err) {
        console.warn('push observe failed:', err);
      }
    },

    baseline(sessions: SessionSummary[], workers: WorkerTask[]): void {
      lastStatus.clear();
      workerStates.clear();
      openWaits.clear();
      for (const s of sessions) {
        lastStatus.set(s.id, s.status);
      }
      for (const w of workers) {
        workerStates.set(workerKey(w), w.state);
        workerEnded.set(workerKey(w), w.endedAt);
      }
      startedAt = now();
    },

    async sendTest(endpoint: string): Promise<PushSendResult> {
      const payload: PushPayload = {
        title: 'SwarmKit',
        body: 'Test notification',
        tag: 'test',
        url: '/',
        test: true,
      };
      try {
        // Inside the try: a corrupt store must resolve 'error', not throw a 500.
        const sub = await deps.store.get(endpoint);
        if (!sub) return 'error';
        const keys = await deps.store.keys();
        const outcome = await deps.send(sub, JSON.stringify(payload), keys, {
          subject: deps.subject,
          urgency: 'high',
          ttl: PUSH_TTL_S,
        });
        if (outcome.result === 'gone') {
          await deps.store.remove(endpoint);
        }
        return outcome.result;
      } catch (err) {
        console.warn('push sendTest failed:', err);
        return 'error';
      }
    },

    notifyLimit(args: NotifyLimitArgs): void {
      const url = `/?session=${encodeURIComponent(args.fallback?.sessionId ?? args.oldId)}`;
      const when = args.resetsAt ? ` (resets ${new Date(args.resetsAt).toLocaleString()})` : '';
      const body = args.fallback
        ? `Continued on ${args.fallback.runtime}: ${args.title}${when}`
        : `No fallback lane free: ${args.title}${when}`;
      notify('error', makePayload('Claude limit reached', body, args.oldId, url));
    },
  };
}

/** Exported for tests: the payload builder's truncation limit. */
export const MAX_TEXT = 120;
export type { PushPayload };
