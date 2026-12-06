import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { readdir, readFile, stat } from 'node:fs/promises';
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { PermissionRequest, ServerEvent, SessionDetail, SessionSummary } from '../../src/shared/types.ts';
import { applyMessage, createTree, ensureNode, markPlaceholder, setStatus, upsertEvent, type SessionTree } from '../model/reducer.ts';
import { DASHBOARD_ENTRYPOINTS } from '../livesessions.ts';
import type { LiveHolder } from '../livesessions.ts';
import { liveHolders } from '../livesessions.ts';
import { pollWorkers } from '../model/workers.ts';
import { claudeConfigDir } from '../paths.ts';
import { extractLines, fileHasTurnScan, parseObject, readRange } from '../fsutil.ts';

export interface WatcherOptions {
  /** Defaults to ~/.claude/projects. */
  root?: string;
  /** Only sessions modified within this many ms are listed; default 14 days. */
  maxAgeMs?: number;
  emit: (e: ServerEvent) => void;
  /** True for session ids owned by the SDK manager (page sessions): the watcher skips them. */
  skip: (sessionId: string) => boolean;
}

interface HeadEntry {
  /** path:mtime:size cache key. */
  key: string;
  path: string;
  mtimeMs: number;
  cwd: string;
  title: string;
  agent?: string;
  startedAt: number;
}

interface SubState {
  offset: number;
  rest: Buffer;
}

interface LiveSession {
  id: string;
  path: string;
  tree: SessionTree;
  offset: number;
  rest: Buffer;
  mtimeMs: number;
  cwd: string;
  startedAt: number;
  subs: Map<string, SubState>;
  /** Last time get() was called for this session. */
  lastAccess: number;
  lastSummary: string;
}

const HEAD_BYTES = 64 * 1024;
const SCAN_MS = 2000;
/** Sessions older than this mtime age are no longer parsed eagerly by the scan loop. */
const PARSE_FRESH_MS = 2 * 60_000;
/** At most this many sessions are fully parsed per scan tick. */
const PARSE_PER_TICK = 2;
/** Above this file size only the tail is parsed (the head's title is already known). */
const TAIL_BYTES = 4 * 1024 * 1024;
/** Yield to the event loop between this many applied lines. */
const LINE_CHUNK = 2000;
/**
 * Sessions newer than this mtime age are classified as running in summaries (mtime
 * cap only: without a live holder a terminal session is done once it ages past this).
 */
const LIVE_MS = 10 * 60_000;
/** A freshly written session file counts as running in summaries. */
const FRESH_MS = 30_000;
/** A live session not accessed via get() within this many ms can be evicted (when also mtime-stale). */
const ACCESS_MS = 10 * 60_000;
/** Live sessions are capped; the LRU (by lastAccess / mtime) is dropped beyond this. */
const MAX_LIVE = 20;
/** Cached meta.json entries per watcher. */
const MAX_META_CACHE = 500;
/** Max recent working directories retained across scans. */
const MAX_CWDS = 500;
/** Transcripts listed (and head-cached) per watcher: the newest by mtime, the rest are hidden. */
const MAX_HEAD_SESSIONS = 300;
/** Listing window for transcripts, unless the caller overrides it: 14 days. */
const DEFAULT_MAX_AGE_MS = 14 * 24 * 60 * 60_000;

export class TranscriptWatcher {
  private readonly root: string;
  private readonly maxAgeMs: number;
  private readonly emitFn: (e: ServerEvent) => void;
  private readonly skipFn: (id: string) => boolean;
  private heads = new Map<string, HeadEntry>();
  private live = new Map<string, LiveSession>();
  private cwds = new Map<string, number>();
  private metaCache = new Map<string, { mtimeMs: number; size: number; data: Record<string, unknown> }>();
  /** Live-registry snapshot (sessionId -> holder), refreshed from liveHolders() at most every 2 s. */
  private holders = new Map<string, LiveHolder>();
  /** Head cache for held sessions read on demand (outside heads / the listing window). */
  private heldHeads = new Map<string, HeadEntry>();
  /** Held session ids whose transcript was not found on disk yet (skip repeated scans). */
  private heldMiss = new Set<string>();
  /** Resolved once the first scanNow() ran: holders are populated before the first list(). */
  private firstScan: Promise<void> = Promise.resolve();
  /** Terminal permission prompts relayed through the Claude Code hook: sessionId -> id -> request. */
  private terminalPending = new Map<string, Map<string, PermissionRequest>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private scanning = false;
  private lastRefreshMs = 0;
  /** Per-session lock so parseFull/refreshLive never run concurrently on the same LiveSession. */
  private sessionInFlight = new Map<string, Promise<void>>();

  constructor(opts: WatcherOptions) {
    this.root = opts.root ?? join(claudeConfigDir(), 'projects');
    this.maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.emitFn = opts.emit;
    this.skipFn = opts.skip;
  }

  /** Starts scanning and tailing; idempotent. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.scanNow().catch(() => {});
    }, SCAN_MS);
    this.timer.unref?.();
    this.firstScan = this.scanNow().catch(() => {});
  }

  /** Resolves when the initial scan finished (holders populated); safe to await repeatedly. */
  ready(): Promise<void> {
    return this.firstScan;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** One scan pass: refresh the head cache, lazily parse very fresh sessions, tail live sessions, poll workers. */
  async scanNow(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      // Holders first: the head refresh below must not orphan ids that are still held,
      // and appearing/disappearing holders are reported against the last snapshot.
      await this.refreshHolders();
      this.refreshHeadsSync();
      const now = Date.now();
      // Holder-gone marks older than FRESH_MS no longer matter: the transcript is
      // stale by then, so the status is ended regardless.
      for (const [id, goneAt] of this.holderGone) {
        if (now - goneAt >= FRESH_MS) this.holderGone.delete(id);
      }
      await this.evictLive(now);
      // Only sessions modified in the last 2 min are parsed eagerly (at most 2 per tick).
      const fresh: { id: string; head: HeadEntry }[] = [];
      for (const [id, head] of [...this.heads.entries()]) {
        if (this.live.has(id) || this.skipFn(id)) continue;
        if (now - head.mtimeMs < PARSE_FRESH_MS) fresh.push({ id, head });
      }
      fresh.sort((a, b) => b.head.mtimeMs - a.head.mtimeMs);
      let parsed = 0;
      for (const { id, head } of fresh) {
        if (parsed >= PARSE_PER_TICK) break;
        try {
          const didParse = await this.withSessionLock(id, async () => {
            if (this.skipFn(id) || this.live.has(id)) return false;
            const { live, events } = await this.parseFull(head.path, id);
            if (this.skipFn(id)) return false;
            this.live.set(id, live);
            this.flushEvents(events, live);
            return true;
          });
          if (didParse) parsed++;
        } catch {
          // unreadable session file: try again next pass
        }
      }
      // Eager parses can have overshot the cap again: trim once more.
      await this.trimLiveToCap();
      for (const [id] of [...this.live.entries()]) {
        if (this.skipFn(id)) {
          this.live.delete(id);
          continue;
        }
        await this.withSessionLock(id, async () => {
          if (this.skipFn(id)) {
            this.live.delete(id);
            return;
          }
          const current = this.live.get(id);
          if (!current) return;
          const events = await this.refreshLive(current);
          if (this.skipFn(id)) {
            this.live.delete(id);
            return;
          }
          this.flushEvents(events, this.live.get(id) ?? current);
        });
      }
    } finally {
      this.scanning = false;
    }
  }

  /**
   * Drops live sessions that aged out: mtime older than LIVE_MS and not accessed via get()
   * within ACCESS_MS, or whose file is gone; also caps the map at MAX_LIVE (LRU). A final
   * session.upsert (from the head cache when present) is emitted before each drop.
   */
  private async evictLive(now: number): Promise<void> {
    const drop: string[] = [];
    for (const [id, live] of [...this.live.entries()]) {
      if (!this.skipFn(id) && this.holders.has(id)) continue; // a live claude process holds this session: keep it
      if (this.terminalPending.has(id) && !this.skipFn(id)) continue; // a hook holds this session open
      const stale = now - live.mtimeMs > LIVE_MS;
      const unaccessed = now - live.lastAccess > ACCESS_MS;
      if (this.skipFn(id) || (stale && unaccessed)) {
        drop.push(id);
        continue;
      }
      if (stale) {
        // mtime-stale but recently accessed: the file may still have been deleted.
        try {
          await stat(live.path);
        } catch {
          drop.push(id);
        }
      }
    }
    await this.dropLive(drop);
    if (this.live.size > MAX_LIVE) await this.trimLiveToCap();
  }

  /** Cap-only LRU trim (used after eager parses): no file probing needed. */
  private async trimLiveToCap(): Promise<void> {
    if (this.live.size <= MAX_LIVE) return;
    // SkipFn ids are always trim candidates; others only when no hook or holder keeps them.
    const candidates = [...this.live.keys()].filter(id => this.skipFn(id) || (!this.terminalPending.has(id) && !this.holders.has(id)));
    candidates.sort((a, b) => {
      const la = this.live.get(a)!;
      const lb = this.live.get(b)!;
      const ka = Math.max(la.lastAccess, la.mtimeMs);
      const kb = Math.max(lb.lastAccess, lb.mtimeMs);
      return ka - kb;
    });
    const over = Math.min(candidates.length, this.live.size - MAX_LIVE);
    await this.dropLive(candidates.slice(0, over));
  }

  /** The shared drop step: final session.upsert (never for a skipFn id: a page-owned
   *  session must not be overwritten as terminal) then delete. */
  private async dropLive(ids: string[]): Promise<void> {
    for (const id of ids) {
      const live = this.live.get(id);
      if (!live) continue;
      if (!this.skipFn(id)) {
        const head = this.heads.get(id);
        this.emitFn({
          type: 'session.upsert',
          session: head
            ? headSummary(head, this.holders, this.pendingCount(id), this.holderGone.has(id))
            : liveSummary(live, this.holders, this.pendingCount(id), this.holderGone.has(id)),
        });
      }
      this.live.delete(id);
    }
  }

  /** Terminal sessions, most recently updated first. */
  list(): SessionSummary[] {
    if (Date.now() - this.lastRefreshMs >= 1000) {
      this.refreshHeadsSync();
    }
    const out = new Map<string, SessionSummary>();
    for (const [id, head] of this.heads) {
      if (this.skipFn(id)) continue;
      out.set(id, headSummary(head, this.holders, this.pendingCount(id), this.holderGone.has(id)));
    }
    for (const [id, live] of this.live) {
      if (this.skipFn(id)) continue;
      const head = this.heads.get(id);
      const summary = liveSummary(live, this.holders, this.pendingCount(id), this.holderGone.has(id));
      if (!summary.cwd && head) {
        summary.cwd = head.cwd;
        summary.project = basename(head.cwd);
      }
      if (!summary.title && head) summary.title = head.title;
      if (!summary.agent && head?.agent) summary.agent = head.agent;
      out.set(id, summary);
    }
    // Held sessions outside heads (older than the listing window or capped away) stay
    // listed while their claude process lives: their transcript head is read on demand.
    for (const id of this.holders.keys()) {
      if (out.has(id) || this.skipFn(id)) continue;
      const head = this.heldHead(id);
      if (!head) continue; // no transcript yet: nothing to show
      out.set(id, headSummary(head, this.holders, this.pendingCount(id), this.holderGone.has(id)));
    }
    return [...out.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Serializes parseFull/refreshLive per session id so concurrent callers never race on one LiveSession. */
  private async withSessionLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    while (this.sessionInFlight.has(id)) {
      await this.sessionInFlight.get(id);
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.sessionInFlight.set(id, gate);
    try {
      return await fn();
    } finally {
      if (this.sessionInFlight.get(id) === gate) {
        this.sessionInFlight.delete(id);
      }
      release();
    }
  }

  /** Parses the session lazily on first call, then keeps tailing it. */
  async get(sessionId: string): Promise<SessionDetail | undefined> {
    if (this.skipFn(sessionId)) return undefined;
    // Holders (and their diff) before the first summary leaves: the detail must not
    // report a stale holder state the diff has not emitted yet.
    await this.refreshHolders();
    if (this.skipFn(sessionId)) return undefined;
    return this.withSessionLock(sessionId, async () => {
      if (this.skipFn(sessionId)) return undefined;
      let live = this.live.get(sessionId);
      if (!live) {
        const file = await this.findFile(sessionId);
        if (this.skipFn(sessionId) || !file) return undefined;
        try {
          const parsed = await this.parseFull(file, sessionId);
          if (this.skipFn(sessionId)) return undefined;
          live = parsed.live;
          this.live.set(sessionId, live);
          this.flushEvents(parsed.events, live);
        } catch {
          return undefined;
        }
      }
      const events = await this.refreshLive(live);
      if (this.skipFn(sessionId)) {
        this.live.delete(sessionId);
        return undefined;
      }
      live = this.live.get(sessionId) ?? live;
      live.lastAccess = Date.now();
      this.flushEvents(events, live);
      return this.detailFor(live);
    });
  }

  /** Recent cwds from transcripts, most recent first. */
  recentCwds(): string[] {
    return [...this.cwds.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([cwd]) => cwd)
      .filter((cwd) => cwd.length > 0);
  }

  /** The tree node that started a worker with this lane+slug, in any live watcher tree. */
  findWorkerNode(lane: 'agy' | 'opencode', slug: string): { sessionId: string; nodeId: string } | undefined {
    for (const [id, live] of this.live.entries()) {
      if (this.skipFn(id)) {
        this.live.delete(id);
        continue;
      }
      for (const node of live.tree.nodes.values()) {
        if (node.kind === 'worker' && node.worker?.lane === lane && node.worker?.slug === slug) {
          return { sessionId: live.id, nodeId: node.id };
        }
      }
    }
    return undefined;
  }

  /** cwd and transcript mtime of a terminal session, when the file is known. Old held
   *  sessions (outside heads) fall back to the on-demand held head — only while a live
   *  holder actually holds them — so resume/commands/artifacts keep working. */
  fileInfo(id: string): { cwd: string; mtimeMs: number } | undefined {
    const live = this.live.get(id);
    if (live) return { cwd: live.cwd, mtimeMs: live.mtimeMs };
    const head = this.heads.get(id);
    if (head) return { cwd: head.cwd, mtimeMs: head.mtimeMs };
    if (!this.skipFn(id) && this.holders.has(id)) {
      const held = this.heldHead(id);
      if (held) return { cwd: held.cwd, mtimeMs: held.mtimeMs };
    }
    return undefined;
  }

  /** The transcript file followed for a terminal session, when known. */
  transcriptPath(id: string): string | undefined {
    const held = !this.skipFn(id) && this.holders.has(id) ? this.heldHead(id) : undefined;
    return this.live.get(id)?.path ?? this.heads.get(id)?.path ?? held?.path;
  }

  /**
   * Re-adopts a page session whose transcript exists but that the SDK manager just
   * evicted (sync: the manager calls it from its eviction pass, after it stopped
   * owning the id). Refreshes the head entry when the file changed and broadcasts the
   * terminal summary, so the session never disappears from the clients. False when
   * there is no transcript or it aged out of the listing window: the session is gone.
   */
  adopt(sessionId: string): boolean {
    if (this.skipFn(sessionId)) return false;
    const path = this.heads.get(sessionId)?.path ?? this.findFileSync(sessionId);
    if (!path) return false;
    let st: { mtimeMs: number; size: number };
    try {
      const s = statSync(path);
      if (!s.isFile()) return false;
      st = { mtimeMs: s.mtimeMs, size: s.size };
    } catch {
      return false;
    }
    if (Date.now() - st.mtimeMs > this.maxAgeMs) return false;
    let head: HeadEntry;
    try {
      head = this.upsertHead(sessionId, path, st.mtimeMs, st.size);
    } catch {
      return false; // unreadable transcript: treat the session as gone
    }
    this.trimHeads();
    const live = this.live.get(sessionId);
    // Older than the newest MAX_HEAD_SESSIONS transcripts: not listed, so not adopted.
    if (!live && this.heads.get(sessionId) !== head) return false;
    const summary = live
      ? liveSummary(live, this.holders, this.pendingCount(sessionId), this.holderGone.has(sessionId))
      : headSummary(head, this.holders, this.pendingCount(sessionId), this.holderGone.has(sessionId));
    this.emitFn({ type: 'session.upsert', session: summary });
    return true;
  }

  /** Raw paths the terminal session's write tool calls named (Write/Edit/MultiEdit/NotebookEdit). */
  async writtenPaths(id: string): Promise<string[] | undefined> {
    if (this.skipFn(id)) return undefined;
    return this.withSessionLock(id, async () => {
      if (this.skipFn(id)) return undefined;
      let live = this.live.get(id);
      if (!live) {
        const file = await this.findFile(id);
        if (this.skipFn(id) || !file) return undefined;
        try {
          const parsed = await this.parseFull(file, id);
          if (this.skipFn(id)) return undefined;
          live = parsed.live;
          this.live.set(id, live);
          this.flushEvents(parsed.events, live);
        } catch {
          return undefined;
        }
      }
      const events = await this.refreshLive(live);
      if (this.skipFn(id)) {
        this.live.delete(id);
        return undefined;
      }
      live = this.live.get(id) ?? live;
      this.flushEvents(events, live);
      return [...(live.tree.writtenPaths ?? [])];
    });
  }

  /**
   * True once the session's transcript is known (parsed and tailed from here on),
   * polling up to waitMs for a file that is still being created. False for page sessions.
   */
  async hasSession(id: string, waitMs = 0): Promise<boolean> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (await this.get(id)) return true;
      if (Date.now() >= deadline) return false;
      await delay(Math.min(250, Math.max(0, deadline - Date.now())));
    }
  }

  /** Pending terminal-prompt requests of a session (relayed from the Claude Code hook). */
  terminalPermissions(sessionId: string): PermissionRequest[] {
    return [...(this.terminalPending.get(sessionId)?.values() ?? [])];
  }

  pendingCount(sessionId: string): number {
    return this.terminalPending.get(sessionId)?.size ?? 0;
  }

  /** Registers a terminal prompt and tells the clients (permission.request + the waiting summary). */
  addTerminalPermission(request: PermissionRequest): void {
    let map = this.terminalPending.get(request.sessionId);
    if (!map) this.terminalPending.set(request.sessionId, (map = new Map()));
    map.set(request.id, request);
    this.emitFn({ type: 'permission.request', request });
    this.emitSummary(request.sessionId);
  }

  /** Withdraws a terminal prompt (decided, timed out or the hook went away). False when unknown. */
  removeTerminalPermission(sessionId: string, id: string, allow: boolean): boolean {
    const map = this.terminalPending.get(sessionId);
    if (!map?.delete(id)) return false;
    if (map.size === 0) this.terminalPending.delete(sessionId);
    this.emitFn({ type: 'permission.resolved', sessionId, id, allow });
    this.emitSummary(sessionId);
    return true;
  }

  private emitSummary(sessionId: string): void {
    const live = this.live.get(sessionId);
    if (live) this.flushEvents([], live);
  }

  // -------------------------------------------------------------------------

  /** One refresh in flight; a concurrent caller queues behind it (see refreshHolders). */
  private refreshInFlight: Promise<void> | undefined;

  /**
   * Fresh live-registry snapshot (cached in livesessions, at most one dir read per 2 s)
   * plus the diff against the last one. The diff lives here so every caller — the scan
   * loop and get() alike — reports appearing, changing and disappearing holders;
   * otherwise a holder could vanish between two scans and no client would ever hear it.
   * Serialized: a call while one is running awaits it and then runs again, so the prev
   * capture, the holders assignment and the diff never interleave (a slow out-of-order
   * read must not overwrite a newer snapshot without diffing it).
   */
  private async refreshHolders(): Promise<void> {
    while (this.refreshInFlight) {
      try {
        await this.refreshInFlight;
      } catch {
        // A failed run already surfaced what it could; run again on fresh data.
      }
    }
    const run = this.doRefreshHolders();
    this.refreshInFlight = run;
    try {
      await run;
    } finally {
      if (this.refreshInFlight === run) this.refreshInFlight = undefined;
    }
  }

  private async doRefreshHolders(): Promise<void> {
    const prev = this.holders;
    this.holders = await liveHolders();
    this.emitHolderChanges(prev, this.holders);
  }

  /**
   * Emits session.upsert for every id whose holder appeared, changed (pid, status,
   * pane, entrypoint or kind) or disappeared: without this a tab whose claude just
   * exited (or turned busy/idle in the terminal) keeps its stale summary until the
   * next transcript write.
   */
  private emitHolderChanges(prev: Map<string, LiveHolder>, next: Map<string, LiveHolder>): void {
    // Marks for ids that became page-owned (skipFn) are cleared even when the id no
    // longer appears in the registry diff at all.
    for (const id of this.holderGone.keys()) {
      if (this.skipFn(id)) this.holderGone.delete(id);
    }
    const holderSame = (a: LiveHolder | undefined, b: LiveHolder | undefined): boolean =>
      !!a && !!b &&
      a.pid === b.pid &&
      a.status === b.status &&
      a.tmux === b.tmux &&
      a.entrypoint === b.entrypoint &&
      a.kind === b.kind;
    const ids = new Set([...prev.keys(), ...next.keys()]);
    // Clear miss marks for changed and gone holders before building summaries below.
    for (const id of ids) {
      if (!next.has(id) || !holderSame(prev.get(id), next.get(id))) {
        this.heldMiss.delete(id);
      }
    }
    for (const id of ids) {
      const before = prev.get(id);
      const after = next.get(id);
      // A holder is back, or the id became page-owned (skipFn): freshness counts again.
      if (after || this.skipFn(id)) this.holderGone.delete(id);
      if (this.skipFn(id)) continue;
      if (holderSame(before, after)) continue;
      if (!before && !after) continue;
      const gone = after === undefined;
      // The disappearance was already reported: keep the original goneAt.
      if (gone && this.holderGone.has(id)) continue;
      if (gone) this.noteHolderGone(id);
      const summary = this.holderSummary(id);
      if (!summary) continue;
      // The next flushEvents() would build the same summary: record the key so it
      // does not emit a duplicate.
      const live = this.live.get(id);
      if (live) live.lastSummary = JSON.stringify(summary);
      this.emitFn({ type: 'session.upsert', session: summary });
    }
    // Head entries read on demand for gone holders are no longer needed.
    for (const id of prev.keys()) {
      if (!next.has(id)) {
        if (this.heldHeads.delete(id) && !this.heads.has(id) && !this.live.has(id) && !this.skipFn(id)) {
          this.emitFn({ type: 'session.removed', sessionId: id });
        }
      }
    }
  }

  /**
   * Session ids whose holder disappeared, with the time it went away: their summaries
   * read ended (done) even while the transcript is still fresh — the writing process
   * is gone, so the FRESH_MS "running" guess must not resurrect the tab. scanNow()
   * prunes entries older than FRESH_MS (the transcript is stale by then anyway);
   * the cap is only a safety bound.
   */
  private holderGone = new Map<string, number>();

  private noteHolderGone(id: string): void {
    if (this.holderGone.size >= 200) this.holderGone.delete(this.holderGone.keys().next().value!);
    this.holderGone.set(id, Date.now());
  }

  /** The best summary the watcher can build for a holder id right now, undefined when none. */
  private holderSummary(id: string): SessionSummary | undefined {
    if (this.skipFn(id)) return undefined;
    const holderGone = this.holderGone.has(id);
    const live = this.live.get(id);
    if (live) return liveSummary(live, this.holders, this.pendingCount(id), holderGone);
    const head = this.heads.get(id) ?? this.heldHead(id);
    if (!head) return undefined;
    return headSummary(head, this.holders, this.pendingCount(id), holderGone);
  }

  /**
   * Head read on demand for a held session outside heads (older than the listing window or
   * capped away). The cached entry's path is tried before any project-dir scan; cached
   * per path:mtime:size so repeated list() calls cost one stat.
   */
  private heldHead(id: string): HeadEntry | undefined {
    const cur = this.heldHeads.get(id);
    if (!cur && this.heldMiss.has(id)) return undefined;
    const path = cur?.path ?? this.findFileSync(id);
    if (!path) {
      this.heldMiss.add(id);
      return undefined;
    }
    let st: { mtimeMs: number; size: number };
    try {
      const s = statSync(path);
      if (!s.isFile()) {
        if (cur) this.heldHeads.delete(id);
        else this.heldMiss.add(id);
        return undefined;
      }
      st = { mtimeMs: s.mtimeMs, size: s.size };
    } catch {
      if (cur) this.heldHeads.delete(id);
      else this.heldMiss.add(id);
      return undefined;
    }
    const key = `${path}:${st.mtimeMs}:${st.size}`;
    try {
      const head = cur && cur.key === key ? cur : readHeadSync(path, st, key);
      this.heldHeads.set(id, head);
      return head;
    } catch {
      if (!cur) this.heldMiss.add(id);
      return undefined; // a holder with no readable .jsonl yet is skipped
    }
  }

  private flushEvents(events: ServerEvent[], live: LiveSession): void {
    for (const e of events) this.emitFn(e);
    const summary = liveSummary(live, this.holders, this.pendingCount(live.id), this.holderGone.has(live.id));
    const key = JSON.stringify(summary);
    if (key !== live.lastSummary) {
      live.lastSummary = key;
      this.emitFn({ type: 'session.upsert', session: summary });
    }
  }

  /** Full parse of a session file plus its subagent files; tail-only above TAIL_BYTES. */
  private async parseFull(file: string, id: string): Promise<{ live: LiveSession; events: ServerEvent[] }> {
    const st = await stat(file);
    let start = 0;
    if (st.size > TAIL_BYTES) start = st.size - TAIL_BYTES;
    let raw = await readRange(file, start);
    if (start > 0) {
      // Cut ends at the first newline after the truncation point; the head's first-prompt title is known.
      const nl = raw.indexOf(0x0a);
      if (nl >= 0) {
        start += nl + 1;
        raw = raw.subarray(nl + 1);
      } else {
        start += raw.length;
        raw = Buffer.alloc(0);
      }
    }
    const { lines, rest } = extractLines(raw);
    // Kept for the next tail: the bytes after the last complete newline, never re-parsed.
    const offset = start + (raw.length - rest.length);
    // Pre-scan for cwd / first timestamp / agent-setting before building the tree.
    let cwd = '';
    let sawTs = false;
    let startedAt = st.mtimeMs;
    let agentType: string | undefined;
    let headTitle: string | undefined;
    const msgs: Record<string, unknown>[] = [];
    for (const line of lines) {
      const m = parseObject(line);
      if (Object.keys(m).length === 0) continue;
      msgs.push(m);
      const c = str(m.cwd);
      if (c && !cwd) cwd = c;
      const t = tsOf(m.timestamp);
      if (t && !sawTs) {
        startedAt = t;
        sawTs = true;
      }
      if (m.type === 'agent-setting') {
        const a = str(m.agentSetting);
        if (a) agentType = a;
      }
    }
    // A tail-only start has no first timestamp or first prompt: the head read already
    // established both (the tail parse may only fill them when the head had none).
    if (start > 0) {
      let head = this.heads.get(id);
      if (!head) {
        // get() before the first scan/list: derive the head fields now, uncached.
        try {
          head = readHeadSync(file, st, `${file}:${st.mtimeMs}:${st.size}`);
        } catch {
          head = undefined;
        }
      }
      if (head) {
        startedAt = head.startedAt;
        if (head.title) headTitle = head.title;
      }
    }
    const tree = createTree(id, { startedAt, agentType, prompt: headTitle });
    if (headTitle) tree.nodes.get('root')!.description = headTitle;
    if (cwd) tree.cwd = cwd;
    const live: LiveSession = {
      id,
      path: file,
      tree,
      offset,
      rest,
      mtimeMs: st.mtimeMs,
      cwd,
      startedAt,
      subs: new Map<string, SubState>(),
      lastAccess: Date.now(),
      lastSummary: '',
    };
    this.noteCwd(cwd, st.mtimeMs);
    const events: ServerEvent[] = [];
    for (let i = 0; i < msgs.length; i += LINE_CHUNK) {
      for (const m of msgs.slice(i, i + LINE_CHUNK)) events.push(...applyMessage(tree, m));
      if (i + LINE_CHUNK < msgs.length) await setImmediate();
    }
    await this.ensureSubs(live, events);
    return { live, events };
  }

  /** Tails the main file, the subagent files and polls worker result files. */
  private async refreshLive(live: LiveSession): Promise<ServerEvent[]> {
    const events: ServerEvent[] = [];
    let truncated = false;
    try {
      const st = await stat(live.path);
      // rest already holds the bytes after the last complete newline: never read them twice.
      const readFrom = live.offset + live.rest.length;
      truncated = st.size < readFrom; // truncated or rewritten from scratch
      live.mtimeMs = st.mtimeMs;
      if (!truncated && st.size > readFrom) {
        const chunk = await readRange(live.path, readFrom);
        const buf = Buffer.concat([live.rest, chunk]);
        const { lines, rest } = extractLines(buf);
        live.rest = rest;
        live.offset = readFrom + chunk.length - rest.length;
        for (const line of lines) {
          const m = parseObject(line);
          if (Object.keys(m).length === 0) continue;
          const c = str(m.cwd);
          if (c && !live.cwd) live.cwd = c;
          events.push(...applyMessage(live.tree, m));
        }
      }
    } catch {
      // missing/rotated file: keep the last parsed state
    }
    if (!truncated) {
      truncated = await this.ensureSubs(live, events);
    }
    if (truncated) return this.rebuild(live);
    try {
      events.push(...(await pollWorkers(live.tree)));
    } catch {
      // worker result files unreadable: retry next pass
    }
    return events;
  }

  /**
   * A main or subagent file was truncated/rewritten: rebuild the tree from scratch and emit
   * node.upserts for every node plus a session.upsert.
   */
  private async rebuild(live: LiveSession): Promise<ServerEvent[]> {
    const events: ServerEvent[] = [];
    try {
      const parsed = await this.parseFull(live.path, live.id);
      if (this.skipFn(live.id)) return [];
      this.live.set(live.id, parsed.live);
      for (const node of parsed.live.tree.nodes.values()) {
        events.push(upsertEvent(node));
      }
      events.push({ type: 'session.upsert', session: liveSummary(parsed.live, this.holders, this.pendingCount(parsed.live.id), this.holderGone.has(parsed.live.id)) });
    } catch {
      // file vanished mid-rebuild: the old state stands
    }
    return events;
  }

  /** Discovers and tails subagents/agent-<agentId>.jsonl files for a live session. */
  private async ensureSubs(live: LiveSession, events: ServerEvent[]): Promise<boolean> {
    const subDir = join(dirname(live.path), live.id, 'subagents');
    let entries: Dirent[];
    try {
      entries = await readdir(subDir, { withFileTypes: true });
    } catch {
      return false;
    }
    const seen = new Set<string>();
    for (const e of entries) {
      if (typeof e.isSymbolicLink === 'function' && e.isSymbolicLink()) continue;
      if (typeof e.isFile === 'function' && !e.isFile()) continue;
      if (!e.name.endsWith('.jsonl')) continue;
      const path = join(subDir, e.name);
      seen.add(path);
      let state = live.subs.get(path);
      if (!state) {
        state = { offset: 0, rest: Buffer.alloc(0) };
        live.subs.set(path, state);
      }
      try {
        const truncated = await this.syncSub(live, path, state, events);
        if (truncated) return true;
      } catch {
        // unreadable subagent file: retry next pass
      }
    }
    if (live.subs.size > 50) { // keep the sub map bounded
      for (const path of [...live.subs.keys()]) {
        if (!seen.has(path)) live.subs.delete(path);
      }
    }
    return false;
  }

  /** Returns true when the subagent file was truncated/rewritten (the session is rebuilt). */
  private async syncSub(live: LiveSession, path: string, state: SubState, events: ServerEvent[]): Promise<boolean> {
    let st;
    try {
      st = await stat(path);
    } catch {
      // unreadable subagent file: retry next pass
      return false;
    }
    if (st.size < state.offset + state.rest.length) return true; // truncated/rewritten subagent file
    const meta = await this.readMetaCached(path);
    const nodeId = str(meta.toolUseId);
    if (!nodeId) return false;
    if (!live.tree.nodes.has(nodeId)) {
      // The Agent tool_use was not seen in the main thread: build the node from the meta.
      const node = ensureNode(live.tree, nodeId, {
        kind: 'subagent',
        agentType: str(meta.agentType) ?? 'general-purpose',
        description: str(meta.description),
        model: str(meta.model),
        startedAt: Date.now(),
      });
      markPlaceholder(live.tree, nodeId);
      events.push(upsertEvent(node));
    }
    if (state.offset === 0 && state.rest.length === 0) {
      // Initial read; above TAIL_BYTES the subagent file is tail-only.
      let start = 0;
      if (st.size > TAIL_BYTES) start = st.size - TAIL_BYTES;
      let chunk = await readRange(path, start);
      if (start > 0) {
        const nl = chunk.indexOf(0x0a);
        if (nl >= 0) {
          start += nl + 1;
          chunk = chunk.subarray(nl + 1);
        } else {
          start += chunk.length;
          chunk = Buffer.alloc(0);
        }
      }
      const { lines, rest } = extractLines(chunk);
      state.offset = start + (chunk.length - rest.length);
      state.rest = rest;
      for (const line of lines) {
        const m = parseObject(line);
        if (Object.keys(m).length > 0) events.push(...applyMessage(live.tree, m, { nodeId }));
      }
      this.finishSubMeta(live, meta, nodeId, events);
      return false;
    }
    // Incremental tail: rest already holds the bytes after the last newline from the read before last.
    const readFrom = state.offset + state.rest.length;
    const incChunk = await readRange(path, readFrom).catch(() => Buffer.alloc(0));
    if (incChunk.length > 0) {
      const buf = Buffer.concat([state.rest, incChunk]);
      const { lines, rest } = extractLines(buf);
      state.rest = rest;
      state.offset = readFrom + incChunk.length - rest.length;
      for (const line of lines) {
        const m = parseObject(line);
        if (Object.keys(m).length > 0) events.push(...applyMessage(live.tree, m, { nodeId }));
      }
    }
    this.finishSubMeta(live, meta, nodeId, events);
    return false;
  }

  /** Marks a subagent done when its meta.json reports finished. */
  private finishSubMeta(
    live: LiveSession,
    meta: Record<string, unknown>,
    nodeId: string,
    events: ServerEvent[],
  ): void {
    if (meta.finished !== true) return;
    const node = live.tree.nodes.get(nodeId);
    if (node && (node.status === 'running' || node.status === 'waiting')) {
      events.push(...setStatus(live.tree, nodeId, 'done'));
    }
  }

  /**
   * Sync head-cache refresh for list(): stats every transcript, then reads at most 64 KB
   * for the newest MAX_HEAD_SESSIONS files (older ones stay off the list, capped away).
   */
  /** Inserts or refreshes one head-cache entry (cached when path:mtime:size is unchanged). */
  private upsertHead(id: string, path: string, mtimeMs: number, size: number): HeadEntry {
    const key = `${path}:${mtimeMs}:${size}`;
    const cur = this.heads.get(id);
    let head: HeadEntry;
    if (cur && cur.key === key) {
      head = cur;
    } else {
      head = readHeadSync(path, { mtimeMs, size }, key);
    }
    head.mtimeMs = mtimeMs;
    this.heads.set(id, head);
    this.noteCwd(head.cwd, mtimeMs);
    return head;
  }

  /** Emits session.removed for a head-cache drop that orphans a listed session. */
  private emitRemovedIfOrphan(id: string): void {
    if (this.live.has(id)) return;
    if (this.holders.has(id)) return; // still held: list() keeps it via the on-demand head
    if (this.skipFn(id)) return;
    this.emitFn({ type: 'session.removed', sessionId: id });
  }

  private refreshHeadsSync(): void {
    this.lastRefreshMs = Date.now();
    this.heldMiss.clear();
    let projects: Dirent[];
    try {
      projects = readdirSync(this.root, { withFileTypes: true });
    } catch {
      return;
    }
    const now = Date.now();
    /** Stat-only candidates inside the listing window (no file contents read yet). */
    const found: { id: string; path: string; mtimeMs: number; size: number }[] = [];
    for (const d of projects) {
      if (d.isSymbolicLink() || !d.isDirectory()) continue;
      let files: Dirent[];
      try {
        files = readdirSync(join(this.root, d.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        try {
          if (f.isSymbolicLink() || !f.isFile()) continue;
          if (!f.name.endsWith('.jsonl')) continue;
          const id = f.name.slice(0, -'.jsonl'.length);
          if (this.skipFn(id)) continue;
          const path = join(this.root, d.name, f.name);
          const st = statSync(path);
          if (now - st.mtimeMs > this.maxAgeMs) continue;
          found.push({ id, path, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // unreadable file: skip
        }
      }
    }
    // The head cache (and with it the listing) holds the newest transcripts only.
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const alive = new Set<string>();
    for (const { id, path, mtimeMs, size } of found.slice(0, MAX_HEAD_SESSIONS)) {
      alive.add(id);
      try {
        this.upsertHead(id, path, mtimeMs, size);
      } catch {
        // Unreadable between stat and read: drop the stale entry below.
        alive.delete(id);
      }
    }
    for (const id of [...this.heads.keys()]) {
      if (!alive.has(id)) {
        this.heads.delete(id);
        this.emitRemovedIfOrphan(id);
      }
    }
  }

  /** Keeps the head cache at MAX_HEAD_SESSIONS, dropping the oldest mtimes. */
  private trimHeads(): void {
    while (this.heads.size > MAX_HEAD_SESSIONS) {
      let oldestId: string | undefined;
      let oldestMtime = Infinity;
      for (const [id, head] of this.heads) {
        if (head.mtimeMs < oldestMtime) {
          oldestMtime = head.mtimeMs;
          oldestId = id;
        }
      }
      if (oldestId === undefined) return;
      this.heads.delete(oldestId);
      this.emitRemovedIfOrphan(oldestId);
    }
  }

  private noteCwd(cwd: string, mtimeMs: number): void {
    if (!cwd) return;
    const prev = this.cwds.get(cwd);
    if (prev !== undefined && prev >= mtimeMs) return;
    this.cwds.set(cwd, mtimeMs);
    while (this.cwds.size > MAX_CWDS) {
      let oldestCwd: string | undefined;
      let oldestMtime = Infinity;
      for (const [k, t] of this.cwds) {
        if (t < oldestMtime) {
          oldestMtime = t;
          oldestCwd = k;
        }
      }
      if (oldestCwd === undefined) break;
      this.cwds.delete(oldestCwd);
    }
  }

  private async findFile(sessionId: string): Promise<string | undefined> {
    let projects: Dirent[];
    try {
      projects = await readdir(this.root, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const d of projects) {
      if (d.isSymbolicLink?.() || !d.isDirectory?.()) continue;
      const path = join(this.root, d.name, `${sessionId}.jsonl`);
      try {
        const st = await stat(path);
        if (st.isFile() && !st.isSymbolicLink()) return path;
      } catch {
        // next project dir
      }
    }
    return undefined;
  }

  /** Sync findFile(): the transcript path of a session id, when a project dir holds it. */
  private findFileSync(sessionId: string): string | undefined {
    let projects: Dirent[];
    try {
      projects = readdirSync(this.root, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const d of projects) {
      if (d.isSymbolicLink() || !d.isDirectory()) continue;
      const path = join(this.root, d.name, `${sessionId}.jsonl`);
      try {
        if (statSync(path).isFile()) return path;
      } catch {
        // next project dir
      }
    }
    return undefined;
  }

  /** Reads <name>.meta.json next to a subagent file, cached by (mtime,size). */
  private async readMetaCached(jsonlPath: string): Promise<Record<string, unknown>> {
    const metaPath = `${jsonlPath.slice(0, -'.jsonl'.length)}.meta.json`;
    const st = await stat(metaPath).catch(() => undefined);
    if (!st) return {};
    const cached = this.metaCache.get(metaPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.data;
    const data = parseObject(await readFile(metaPath, 'utf8').catch(() => undefined));
    this.metaCache.set(metaPath, { mtimeMs: st.mtimeMs, size: st.size, data });
    if (this.metaCache.size > MAX_META_CACHE) {
      this.metaCache.delete(this.metaCache.keys().next().value!);
    }
    return data;
  }

  private detailFor(live: LiveSession): SessionDetail {
    const summary = liveSummary(live, this.holders, this.pendingCount(live.id), this.holderGone.has(live.id));
    const head = this.heads.get(live.id);
    if (!summary.cwd && head) summary.cwd = head.cwd;
    if (!summary.title && head) summary.title = head.title;
    return {
      ...summary,
      project: basename(summary.cwd),
      nodes: [...live.tree.nodes.values()],
      permissions: this.terminalPermissions(live.id),
    };
  }
}

// ---------------------------------------------------------------------------
// summaries
// ---------------------------------------------------------------------------

/** Completed-turn probe shared by both summary paths (cached per head key). */
const turnCache = new Map<string, boolean>();

function cwdIsDir(cwd: string): boolean {
  try {
    return statSync(cwd).isDirectory();
  } catch {
    return false;
  }
}

/** Tail of a transcript names an assistant or result message (a session that died
 *  before the first response has only user lines). Cached per head cache key. */
function fileHasTurn(key: string, file: string, size: number): boolean {
  const hit = turnCache.get(key);
  if (hit !== undefined) return hit;
  let value = false;
  try {
    value = fileHasTurnScan(file, size);
  } catch {
    value = false;
  }
  if (turnCache.size > 500) turnCache.clear();
  turnCache.set(key, value);
  return value;
}

/** In-memory equivalent for already-parsed trees: an assistant text/result landed. */
function treeHasTurn(tree: SessionTree): boolean {
  for (const node of tree.nodes.values()) {
    if (node.result) return true;
    for (const event of node.events) {
      if (event.kind === 'result' || event.kind === 'text') return true;
    }
  }
  return false;
}

/** Ended terminal states only; live (running/waiting/idle) sessions are never resumable. */
function endedStatus(status: SessionSummary['status']): boolean {
  return status === 'done' || status === 'error' || status === 'stopped';
}

/**
 * Terminal pane info for a session held by a live non-dashboard claude process,
 * undefined otherwise (page sessions and unheld terminal sessions never set it).
 */
function terminalInfo(holders: Map<string, LiveHolder>, sessionId: string): SessionSummary['terminal'] | undefined {
  const holder = holders.get(sessionId);
  if (!holder) return undefined;
  // A Remote Control session (`claude rc`) runs on the SDK entrypoint but is driven from
  // claude.ai: read-only here, with its claude.ai link. Never a pane, never a fork.
  if (holder.bridgeSessionId && /^session_[A-Za-z0-9]+$/.test(holder.bridgeSessionId)) {
    return { pane: false, busy: holder.status !== 'idle', remote: `https://claude.ai/code/${holder.bridgeSessionId}` };
  }
  if (DASHBOARD_ENTRYPOINTS.has(holder.entrypoint ?? '')) return undefined;
  // A pane the dashboard can paste into needs an interactive claude with a known pane.
  return { pane: holder.kind === 'interactive' && !!holder.tmux, busy: holder.status !== 'idle' };
}

function liveSummary(live: LiveSession, holders: Map<string, LiveHolder>, pending: number, holderGone = false): SessionSummary {
  const nodes = [...live.tree.nodes.values()];
  const root = nodes.find((n) => n.id === 'root');
  const now = Date.now();
  const status = terminalStatus(
    now,
    live.mtimeMs,
    live.id,
    pending > 0 || nodes.some((n) => n.status === 'waiting'),
    holders,
    holderGone,
  );
  const terminal = terminalInfo(holders, live.id);
  let resumable = false;
  if (endedStatus(status)) {
    try {
      resumable =
        statSync(live.path).isFile() && cwdIsDir(live.cwd) && treeHasTurn(live.tree);
    } catch {
      resumable = false;
    }
  }
  return {
    id: live.id,
    source: 'terminal',
    project: basename(live.cwd),
    cwd: live.cwd,
    title: root?.description ?? root?.prompt ?? '',
    status,
    startedAt: live.startedAt,
    updatedAt: live.mtimeMs,
    costUsd: nodes.reduce((sum, n) => sum + n.costUsd, 0),
    agent: root && root.agentType !== 'main' ? root.agentType : undefined,
    model: root?.model,
    nodeCount: nodes.length,
    pendingPermissions: pending,
    resumable,
    ...(terminal ? { terminal } : {}),
  };
}

/**
 * Terminal status: a live holder wins (running while busy, idle when idle), waiting
 * permissions still beat it, and without a holder the mtime cap decides (running
 * only while the file was written within 30 s, done afterwards). A holder that just
 * left (`holderGone`) never counts freshness as running: the process is gone.
 */
function terminalStatus(
  now: number,
  mtimeMs: number,
  sessionId: string,
  waiting: boolean,
  holders: Map<string, LiveHolder>,
  holderGone = false,
): SessionSummary['status'] {
  if (waiting) return 'waiting';
  const holder = holders.get(sessionId);
  if (holder) return holder.status === 'idle' ? 'idle' : 'running';
  if (holderGone) return 'done';
  return now - mtimeMs < FRESH_MS ? 'running' : 'done';
}

function headSummary(head: HeadEntry, holders: Map<string, LiveHolder>, pending: number, holderGone = false): SessionSummary {
  const now = Date.now();
  const id = basename(head.path, '.jsonl');
  const status = terminalStatus(now, head.mtimeMs, id, pending > 0, holders, holderGone);
  const terminal = terminalInfo(holders, id);
  let resumable = false;
  if (endedStatus(status)) {
    try {
      const st = statSync(head.path);
      resumable =
        st.isFile() &&
        cwdIsDir(head.cwd) &&
        // key on this stat, not head.key: the cached head may predate an append or rewrite
        fileHasTurn(`${head.path}:${st.mtimeMs}:${st.size}`, head.path, st.size);
    } catch {
      resumable = false;
    }
  }
  return {
    id,
    source: 'terminal',
    project: basename(head.cwd),
    cwd: head.cwd,
    title: head.title,
    status,
    startedAt: head.startedAt,
    updatedAt: head.mtimeMs,
    costUsd: 0,
    agent: head.agent,
    nodeCount: 1,
    pendingPermissions: pending,
    resumable,
    ...(terminal ? { terminal } : {}),
  };
}

// ---------------------------------------------------------------------------
// file helpers (only *.jsonl and *.meta.json are read; symlinks are ignored)
// ---------------------------------------------------------------------------

function readHeadSync(path: string, st: { mtimeMs: number; size: number }, key: string): HeadEntry {
  const head: HeadEntry = { key, path, mtimeMs: st.mtimeMs, cwd: '', title: '', startedAt: st.mtimeMs };
  const handle = openSync(path, 'r');
  try {
    const length = Math.min(HEAD_BYTES, st.size);
    const buf = Buffer.alloc(length);
    readSync(handle, buf, 0, length, 0);
    const text = buf.toString('utf8');
    const cut = text.lastIndexOf('\n'); // drop a possibly truncated last line
    const complete = cut >= 0 ? text.slice(0, cut) : '';
    let sawTs = false;
    for (const line of complete.split('\n')) {
      // One bad line must not break the head parsing.
      const m = parseObject(line.trim());
      if (Object.keys(m).length === 0) continue;
      const c = str(m.cwd);
      if (c && !head.cwd) head.cwd = c;
      const t = tsOf(m.timestamp);
      if (t && !sawTs) {
        head.startedAt = t;
        sawTs = true;
      }
      if (m.type === 'agent-setting') {
        const a = str(m.agentSetting);
        if (a) head.agent = a;
      }
      if (!head.title) {
        const message = asRaw(m.message);
        const content = message?.content;
        if (typeof content === 'string' && content.length > 0 && !content.startsWith('<')) {
          head.title = firstLine(content, 120);
        }
      }
    }
    return head;
  } finally {
    closeSync(handle);
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function tsOf(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
  }
  return 0;
}

function firstLine(text: string, max: number): string {
  const line = text.split('\n', 1)[0] ?? text;
  return line.length > max ? line.slice(0, max) : line;
}

function asRaw(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}
