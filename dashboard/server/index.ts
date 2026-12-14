// SwarmKit dashboard server: plain node:http, serves the built UI and the JSON API.
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { readFile, stat } from 'node:fs/promises';
import { accessSync, constants as fsConstants, readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import {
  allowedHosts,
  authAttemptKey,
  checkAuth,
  checkOrigin,
  cookieValueFor,
  createRateLimiter,
  crossSiteFetch,
  fleetCookie,
  forwardedHttps,
  hostAllowed,
  loadToken,
  ownerAllows,
  redirectLocation,
  securityHeaders,
  tokenFilePath,
  tokenMatches,
} from './auth.ts';
import { listAgents } from './agents.ts';
import { DirError, createDir, listDirs } from './dirs.ts';
import { gitInfo } from './git.ts';
import { listStars, setStar } from './stars.ts';
import { createPushNotifier, createPushStore } from './push.ts';
import { commandCacheFilePath } from './commandcache.ts';
import { sendPush, validatePushTarget } from './webpush.ts';
import { WorkerRegistry } from './registry.ts';
import { SdkSessions, SessionError } from './sdk/sessions.ts';
import { triageStartBody } from './triage.ts';
import { createLimitHandler } from './fallback.ts';
import { deleteSecret, listSecrets, putSecret, redactAll, redactServerEvent } from './secrets.ts';
import { validAttachmentTotals, validFiles, validImages, validMessageText, validRuntime, validRuntimeAgent, validRuntimeEffort, validRuntimeModel, validText, ValidationError, decodePathSegment, MAX_TEXT } from './validate.ts';
import { imageEtag, readImage } from './images.ts';
import {
  downloadHeaders,
  listArtifacts,
  openForDownload,
  plainStoreDir,
  resolveWritten,
  validArtifactName,
  writtenArtifacts,
} from './artifacts.ts';
import { resolveDirInHome } from './paths.ts';
import { staticPolicy } from './static.ts';
import { abortUsageProbe, getLaneLimits, getUsage } from './usage.ts';
import { opencodeOff } from './opencodeoff.ts';
import { freshTranscriptMtimeMs, holderMessage, liveHolder } from './livesessions.ts';
import { TranscriptWatcher } from './watch/transcripts.ts';
import { createRemoteControls } from './remotecontrol.ts';
import { sendTerminalMessage, TerminalInjectError } from './terminalinject.ts';
import { ClaudeHookBridge, Presence, removeClaudeHookFile, startClaudeHookServer, writeClaudeHookFile } from './claudehook.ts';
import type { HookSocketServer } from './claudehook.ts';
import { isLoopback, viaProxy } from './hookauth.ts';
import type { AgentNode, PermissionDecisionBody, PushEvents, ResumeSessionBody, RuntimesResponse, SendMessageBody, ServerEvent, SessionSummary, StartSessionBody } from '../src/shared/types.ts';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 4317;
/** Max JSON body size for POST endpoints. */
const MAX_BODY = 1024 * 1024;
/** Max JSON body for the endpoints that carry pasted images (base64 inflates ~1.37x). */
const MAX_IMAGE_BODY = 48 * 1024 * 1024;
/** SSE clients buffered more than this are dropped instead of written to. */
const MAX_STREAM_QUEUE = 4 * 1024 * 1024;
/** GET /api/usage?refresh=1 is honoured at most once per this window. */
const USAGE_REFRESH_GUARD_MS = 30_000;
/** Max concurrent SSE clients (the oldest is dropped beyond this). */
const MAX_SSE_CLIENTS = 50;
/** POST /api/auth attempts per remote address per minute. */
const AUTH_ATTEMPTS_PER_MINUTE = 10;
/** Hosts a dev server may bind to (Vite serves source files; never anywhere else). */
const DEV_HOSTS = ['127.0.0.1', 'localhost', '::1'];

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(data);
}

async function readJson(req: IncomingMessage, limit = MAX_BODY): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buf.length;
    if (size > limit) throw new HttpError(413, `request body too large (max ${limit / (1024 * 1024)} MB)`);
    chunks.push(buf);
  }
  if (size === 0) throw new HttpError(400, 'expected a JSON body');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

function requireObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(400, 'body must be a JSON object');
  }
  return body as Record<string, unknown>;
}

/** cwd must resolve to an existing directory inside (or equal to) $HOME. */
async function resolveCwd(raw: unknown): Promise<string> {
  const resolved = await resolveDirInHome(raw);
  if ('error' in resolved) throw new HttpError(400, resolved.error);
  return resolved.dir;
}

async function validateSessionBody(body: unknown): Promise<StartSessionBody> {
  const raw = requireObject(body);
  const images = validImages(raw.images);
  const files = validFiles(raw.files);
  validAttachmentTotals(images, files);
  const prompt = validMessageText(raw.prompt, images, files, 'prompt');
  const runtime = validRuntime(raw.runtime);
  const start: StartSessionBody = { prompt, cwd: await resolveCwd(raw.cwd), runtime };
  const agent = validRuntimeAgent(runtime, raw.agent);
  if (agent !== undefined) start.agent = agent;
  const model = validRuntimeModel(runtime, raw.model);
  if (model !== undefined) start.model = model;
  const effort = validRuntimeEffort(runtime, raw.effort);
  if (effort !== undefined) start.effort = effort;
  if (images) start.images = images;
  if (files) start.files = files;
  return start;
}

function commandOnPath(cmd: string): boolean {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, cmd);
    try {
      accessSync(full, fsConstants.X_OK);
      if (statSync(full).isFile()) return true;
    } catch {
      // Not here; keep looking.
    }
  }
  return false;
}

/** GET /api/runtimes answer: caches only the PATH scan for 60 s, applies opencode-off live on every call. */
export function createRuntimesStatus(opts?: {
  onPath?: (cmd: string) => boolean;
  now?: () => number;
  isOpencodeOff?: () => boolean;
}): () => RuntimesResponse {
  let pathCache: { at: number; opencode: boolean; agy: boolean } | null = null;
  const onPath = opts?.onPath ?? commandOnPath;
  const nowFn = opts?.now ?? Date.now;
  const offFn = opts?.isOpencodeOff ?? opencodeOff;
  return () => {
    const now = nowFn();
    if (!pathCache || now - pathCache.at >= 60_000) {
      pathCache = { at: now, opencode: onPath('opencode'), agy: onPath('agy') };
    }
    const off = offFn();
    return {
      claude: true,
      opencode: pathCache.opencode && !off,
      agy: pathCache.agy,
      ...(off ? { opencodeOff: true } : {}),
    };
  };
}

/** POST /api/sessions handler: validates body, blocks opencode when off, triages Claude, and starts the session. */
export async function handleStartSession(
  req: IncomingMessage,
  res: ServerResponse,
  deps: {
    sdk: Pick<SdkSessions, 'start'>;
    triageStart?: (body: StartSessionBody, opts?: { signal?: AbortSignal }) => Promise<StartSessionBody>;
  },
): Promise<void> {
  let body = await validateSessionBody(await readJson(req, MAX_IMAGE_BODY));
  if (body.runtime === 'opencode' && opencodeOff()) {
    return sendJson(res, 409, { error: 'OpenCode is off' });
  }
  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.on('close', onClose);
  try {
    body = await (deps.triageStart ?? triageStartBody)(body, { signal: ac.signal });
  } finally {
    res.off('close', onClose);
  }
  if (ac.signal.aborted) return;
  return sendJson(res, 201, { sessionId: deps.sdk.start(body) });
}

/** POST /api/sessions/:id/resume handler: blocks opencode when off, validates, and resumes page or terminal session. */
export async function handleResumeSession(
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  deps: {
    sdk: Pick<SdkSessions, 'runtimeOf' | 'owns' | 'fileInfo' | 'resume'>;
    watcher: Pick<TranscriptWatcher, 'fileInfo' | 'get'>;
    mergedSessions: () => SessionSummary[];
  },
): Promise<void> {
  const raw = requireObject(await readJson(req, MAX_IMAGE_BODY));
  const runtime = deps.sdk.runtimeOf(id) ?? 'claude';
  if (runtime === 'opencode' && opencodeOff()) {
    return sendJson(res, 409, { error: 'OpenCode is off' });
  }
  let body: ResumeSessionBody;
  try {
    const images = validImages(raw.images);
    const files = validFiles(raw.files);
    validAttachmentTotals(images, files);
    const text = validMessageText(raw.text, images, files);
    const model = validRuntimeModel(runtime, raw.model);
    const effort = validRuntimeEffort(runtime, raw.effort);
    if (raw.fork !== undefined && typeof raw.fork !== 'boolean') {
      throw new ValidationError('fork must be a boolean');
    }
    if (raw.fork === true && (images || files)) {
      throw new ValidationError('a fork cannot carry attachments');
    }
    body = { text };
    if (raw.fork === true) body.fork = true;
    if (images) body.images = images;
    if (files) body.files = files;
    if (model !== undefined) body.model = model;
    if (effort !== undefined) body.effort = effort;
  } catch (err) {
    if (err instanceof ValidationError) return sendJson(res, 400, { error: err.message });
    throw err;
  }
  // Ended sessions the list marks as not resumable (no completed turn, transcript or folder gone) are view only.
  const listed = deps.mergedSessions().find(s => s.id === id);
  if (listed && !listed.resumable && ['done', 'error', 'stopped'].includes(listed.status)) {
    return sendJson(res, 409, { error: 'This session is view only and cannot be continued' });
  }
  let info: { cwd: string; transcriptMtimeMs?: number; nodes?: AgentNode[]; title?: string };
  if (deps.sdk.owns(id)) {
    const file = deps.sdk.fileInfo(id)!;
    info = { cwd: file.cwd };
    // Page sessions are ours, but a leftover heartbeat from a non-dashboard process
    // means the id is still held: sdk.resume() refuses that restart with the same 409.
  } else {
    const file = deps.watcher.fileInfo(id);
    if (!file) return sendJson(res, 404, { error: 'session not found' });
    // A terminal claude still holding this session id must not be forked: refuse
    // before anything else moves (the cached-mtime check below can be stale).
    // A fork (`fork: true`) continues as a copy under a new id instead: the holder
    // may stay, the source transcript is never touched.
    const holder = await liveHolder(id);
    if (holder && !body.fork) return sendJson(res, 409, { error: holderMessage(holder.pid) });
    // Rebuild the tree from the watcher's current parse so the continued session keeps
    // its nodes; unknown cwd constellations fall back to the defaults inside resume().
    const detail = await deps.watcher.get(id);
    // A fresh stat of the transcript beats the watcher's cached mtime (up to one scan
    // interval (2 s) stale, enough to miss a live terminal). Unstatable path: cached.
    const freshMtime = await freshTranscriptMtimeMs(id, file.cwd);
    info = {
      cwd: file.cwd,
      transcriptMtimeMs: freshMtime ?? file.mtimeMs,
      nodes: detail?.nodes ?? [],
      title: detail?.title,
    };
  }
  try {
    const sessionId = await deps.sdk.resume(id, body, info);
    return sendJson(res, 200, { sessionId });
  } catch (err) {
    if (err instanceof SessionError) {
      return sendJson(res, err.status, { error: err.message });
    }
    throw err;
  }
}

function validateMessageBody(body: unknown): SendMessageBody {
  const raw = requireObject(body);
  const images = validImages(raw.images);
  const files = validFiles(raw.files);
  validAttachmentTotals(images, files);
  const text = validMessageText(raw.text, images, files);
  const out: SendMessageBody = { text };
  if (images) out.images = images;
  if (files) out.files = files;
  return out;
}

function validateDecisionBody(body: unknown): PermissionDecisionBody {
  const raw = requireObject(body);
  if (typeof raw.allow !== 'boolean') throw new HttpError(400, 'allow must be a boolean');
  const out: PermissionDecisionBody = { allow: raw.allow };
  if (raw.mode !== undefined) {
    if (raw.mode !== 'auto' && raw.mode !== 'acceptEdits') throw new HttpError(400, "mode must be 'auto' or 'acceptEdits'");
    out.mode = raw.mode;
  }
  if (raw.terminal !== undefined) {
    if (raw.terminal !== true) throw new HttpError(400, 'terminal must be true');
    out.terminal = true;
  }
  if (raw.message !== undefined) {
    if (typeof raw.message !== 'string') throw new HttpError(400, 'message must be a string');
    if (raw.message.length > MAX_TEXT) throw new HttpError(400, `message must be at most ${MAX_TEXT} characters`);
    out.message = raw.message;
  }
  if (raw.answers !== undefined) {
    if (typeof raw.answers !== 'object' || raw.answers === null || Array.isArray(raw.answers)) {
      throw new HttpError(400, 'answers must be an object');
    }
    const entries = Object.entries(raw.answers as Record<string, unknown>);
    if (entries.length > 4) throw new HttpError(400, 'answers must have at most 4 entries');
    if (entries.length === 0) throw new HttpError(400, 'answers must not be empty');
    // Object.fromEntries keeps "__proto__" an own property instead of hitting
    // the prototype setter (assignment would silently drop/shadow it).
    const clean: Record<string, string> = Object.fromEntries(
      entries.map(([k, v]) => {
        if (k.length === 0) throw new HttpError(400, 'answers keys must not be empty');
        if (typeof v !== 'string') throw new HttpError(400, 'answers values must be strings');
        if (k.length > 4000 || v.length > 4000) throw new HttpError(400, 'answers keys and values must be at most 4000 characters');
        return [k, v] as const;
      }),
    );
    out.answers = clean;
  }
  return out;
}

async function main(): Promise<void> {
  const development = process.env.NODE_ENV === 'development';
  if (development && !DEV_HOSTS.includes(HOST)) {
    // Development serves source files; never bind it to an exposed interface.
    console.error(
      `SwarmKit refuses NODE_ENV=development on HOST=${HOST}. ` +
      `Use 127.0.0.1, localhost or ::1, or run without NODE_ENV=development.`,
    );
    process.exit(1);
  }
  const dashboardDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const distDir = path.resolve(dashboardDir, 'dist');
  /** Hash of the built index.html (it names the hashed bundles); open pages compare it to spot a redeploy. */
  let buildId: string | undefined;
  try {
    buildId = createHash('sha256').update(readFileSync(path.join(distDir, 'index.html'))).digest('hex').slice(0, 12);
  } catch {
    // No build (dev server): no update check.
  }
  const load = loadToken(dashboardDir);
  const token = load.token;
  const tokenFile = load.file || tokenFilePath();
  const hosts = allowedHosts(PORT);
  const fleetOwner = process.env.FLEET_OWNER;
  const allowAuthAttempt = createRateLimiter(AUTH_ATTEMPTS_PER_MINUTE, 60_000);

  const clients = new Set<ServerResponse>();
  let vite: ViteDevServer | undefined;

  /** Writeable-by-us-now: not ended, not destroyed, not already flooding. */
  const clientWritable = (client: ServerResponse): boolean =>
    !client.destroyed && !client.writableEnded && client.writableLength <= MAX_STREAM_QUEUE;

  const dropClient = (client: ServerResponse): void => {
    clients.delete(client);
    client.destroy();
  };

  // Web Push: every broadcast event also goes to the notifier (server/push.ts); it sends in the background.
  const pushStore = createPushStore();
  let sessionLookup: (id: string) => SessionSummary | undefined = () => undefined;
  let sessionTextLookup: (id: string) => { lastText?: string; error?: string } | undefined = () => undefined;
  const notifier = createPushNotifier({
    store: pushStore,
    send: sendPush,
    subject: process.env.PUSH_SUBJECT?.trim() || 'mailto:swarmkit@example.com',
    sessionInfo: id => sessionLookup(id),
    sessionText: id => sessionTextLookup(id),
    redact: text => redactAll(text),
  });

  function broadcast(rawEvent: ServerEvent): void {
    // Scrub every known secret value first (all projects, plus anything injected since start): the notifier and every client only see the redacted event.
    const event = redactServerEvent(rawEvent);
    notifier.observe(event);
    // Serialise each event once, no matter how many clients receive it.
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of [...clients]) {
      if (!clientWritable(client)) {
        dropClient(client);
        continue;
      }
      try {
        client.write(data);
      } catch {
        dropClient(client);
      }
    }
  }

  // The agy plugin calls back per tool use: the hook URL must stay reachable from
  // loopback even when HOST binds all interfaces (bracket bare IPv6 hosts).
  const hookHost = HOST === '0.0.0.0' || HOST === '::' || HOST === '' ? '127.0.0.1' : HOST.includes(':') ? `[${HOST}]` : HOST;
  const sdk = new SdkSessions(broadcast, undefined, {
    hookBase: () => `http://${hookHost}:${PORT}`,
    commandCacheFile: commandCacheFilePath(),
  });
  /** GET /api/runtimes answer: PATH scan cached 60 s, opencode-off switch live on every call. */
  const runtimesStatus = createRuntimesStatus();

  // A Claude page session refused by the plan limit falls back to a free lane
  // (agy or opencode) with a handoff prompt; the notifier sends the one push.
  sdk.setOnLimit(
    createLimitHandler({
      sdk,
      getLaneLimits,
      runtimesStatus,
      opencodeOff,
      notifyLimit: args => notifier.notifyLimit({ ...args, title: redactAll(args.title) }),
    }),
  );
  // A fresh install or a lost cache: fetch the Claude command list once so the `/` menu works.
  void sdk.primeCommands(os.homedir()).catch(() => {});
  const watcher = new TranscriptWatcher({ emit: broadcast, skip: id => sdk.owns(id) });
  watcher.start();
  // An evicted page session whose transcript exists is re-listed by the watcher at once,
  // so it stays in the list instead of vanishing until the next reload.
  sdk.setOnEvict(id => watcher.adopt(id));

  // Terminal Claude Code sessions relay AskUserQuestion / ExitPlanMode here through their
  // PermissionRequest hook; the secret is new on every start and lives only in the hook file.
  const claudeHookSecret = randomBytes(32).toString('hex');
  const presence = new Presence();
  const claudeHook = new ClaudeHookBridge({
    watcher,
    owns: id => sdk.owns(id),
    // Held only while a tab reported itself visible recently (POST /api/presence).
    dashboardOpen: () => presence.anyVisible(),
  });

  const remoteControls = createRemoteControls();
  const registry = new WorkerRegistry({
    emit: broadcast,
    link: (lane, slug) => sdk.findWorkerNode(lane, slug) ?? watcher.findWorkerNode(lane, slug),
  });
  registry.start();

  /** Last time ?refresh=1 actually bypassed the usage caches (the 30 s guard). */
  let lastUsageBypassMs = 0;

  /** POST /api/sessions/:id/resume: continue a page-owned or terminal session with a new message. */
  async function resumeSession(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    return handleResumeSession(req, res, id, { sdk, watcher, mergedSessions });
  }

  /** POST /api/sessions/:id/terminal-message: paste a message into the session's tmux pane. */
  async function terminalMessage(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const raw = requireObject(await readJson(req));
    try {
      if (raw.images !== undefined || raw.files !== undefined) {
        throw new ValidationError('terminal messages cannot carry attachments');
      }
      const text = validText(raw.text);
      const holder = await liveHolder(id);
      if (!holder) return sendJson(res, 404, { error: 'session not found' });
      try {
        await sendTerminalMessage(id, holder, text);
      } catch (err) {
        if (err instanceof TerminalInjectError) return sendJson(res, 409, { error: err.message });
        throw err;
      }
      return sendJson(res, 202, { ok: true });
    } catch (err) {
      if (err instanceof ValidationError) return sendJson(res, 400, { error: err.message });
      throw err;
    }
  }

  /** POST /api/sessions/:id/restart: restart a page-owned Claude session's process on the same id. */
  async function restartSession(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const raw = requireObject(await readJson(req));
    try {
      const sessionId = await sdk.restart(id, { text: raw.text as string | undefined });
      return sendJson(res, 200, { sessionId });
    } catch (err) {
      if (err instanceof SessionError) {
        return sendJson(res, err.status, { error: err.message });
      }
      throw err;
    }
  }

  /** GET /api/sessions/:id/images/:name: a stored pasted image of a known session. */
  async function serveImage(req: IncomingMessage, res: ServerResponse, id: string, name: string): Promise<void> {
    const sessionId = id;
    const imageName = name;
    const image = sdk.owns(sessionId) || watcher.fileInfo(sessionId) ? await readImage(sessionId, imageName) : undefined;
    if (!image) return sendJson(res, 404, { error: 'image not found' });
    // Numbering restarts after eviction, so revalidate every time instead of caching by URL.
    const etag = imageEtag(image.data);
    const cacheHeaders = { ETag: etag, 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff' };
    const inm = req.headers['if-none-match'];
    if (typeof inm === 'string' && inm.split(',').some(t => t.trim().replace(/^W\//, '') === etag)) {
      res.writeHead(304, cacheHeaders);
      return void res.end();
    }
    res.writeHead(200, {
      'Content-Type': image.contentType,
      'Content-Length': image.data.length,
      ETag: etag,
      'Cache-Control': 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
    });
    res.end(req.method === 'HEAD' ? undefined : image.data);
  }

  /** Page session (sdk) or terminal session (watcher) behind an artifacts route; unknown -> undefined. */
  async function artifactSession(id: string): Promise<{ id: string; cwd: string; paths: string[] } | undefined> {
    const sessionId = id;
    if (sdk.owns(sessionId)) {
      const file = sdk.fileInfo(sessionId)!;
      return { id: sessionId, cwd: file.cwd, paths: sdk.writtenPaths(sessionId) ?? [] };
    }
    const file = watcher.fileInfo(sessionId);
    if (!file) return undefined;
    return { id: sessionId, cwd: file.cwd, paths: (await watcher.writtenPaths(sessionId)) ?? [] };
  }

  /** Streams an opened download: headers for GET and HEAD, bytes only for GET, handle always closed. */
  async function serveDownload(
    req: IncomingMessage,
    res: ServerResponse,
    filename: string,
    opened: Awaited<ReturnType<typeof openForDownload>>,
  ): Promise<void> {
    if (!opened) return sendJson(res, 404, { error: 'file not found' });
    const { handle, size } = opened;
    try {
      // Inside the try: a header that writeHead rejects must still close the handle.
      res.writeHead(200, downloadHeaders(filename, size));
      if (req.method === 'HEAD') return void res.end();
      await pipeline(handle.createReadStream(), res);
    } catch (err) {
      console.error('Artifact download failed:', err instanceof Error ? err.message : 'unknown error');
      try {
        res.destroy();
      } catch {
        // Best effort.
      }
    } finally {
      try {
        await handle.close();
      } catch {
        // Best effort: no fd leaks when the client disconnects.
      }
    }
  }

  /** GET /api/sessions/:id/artifacts: published files plus files the session wrote in its cwd. */
  async function serveArtifacts(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    void req;
    const session = await artifactSession(id);
    if (!session) return sendJson(res, 404, { error: 'session not found' });
    const written = await writtenArtifacts(session.id, session.cwd, session.paths);
    return sendJson(res, 200, { published: await listArtifacts(session.id), written });
  }

  /** GET|HEAD /api/sessions/:id/artifacts/:name: one published file (attachment). */
  async function servePublished(req: IncomingMessage, res: ServerResponse, id: string, name: string): Promise<void> {
    const session = await artifactSession(id);
    const fileName = name;
    if (!session || !validArtifactName(fileName)) return sendJson(res, 404, { error: 'file not found' });
    const dir = await plainStoreDir(session.id);
    if (!dir) return sendJson(res, 404, { error: 'file not found' });
    return serveDownload(req, res, fileName, await openForDownload(path.join(dir, fileName)));
  }

  /** GET|HEAD /api/sessions/:id/written?path=: one file the session wrote in its cwd (attachment). */
  async function serveWritten(req: IncomingMessage, res: ServerResponse, id: string, requested: string | null): Promise<void> {
    const session = await artifactSession(id);
    if (!session || !requested) return sendJson(res, 404, { error: 'file not found' });
    const opened = await resolveWritten(session.cwd, session.paths, requested);
    if (!opened) return sendJson(res, 404, { error: 'file not found' });
    return serveDownload(req, res, path.basename(opened.real), opened);
  }

  sessionLookup = id => {
    const found = mergedSessions().find(s => s.id === id);
    return found && redactAll(found);
  };
  // Sync in-memory detail only (never a blocking read): a terminal/watched
  // session without a live SDK tree simply has no text, and the fallback applies.
  // Only the current turn's final result counts: an older failed tool call or
  // mid-turn prose is not the session's error. Redacted here, before push.ts
  // slices or reflows the text (a cut secret no longer matches).
  sessionTextLookup = id => {
    const root = sdk.get(id)?.nodes.find(n => n.id === 'root');
    if (!root) return undefined;
    let result: (typeof root.events)[number] | undefined;
    for (let i = root.events.length - 1; i >= 0; i--) {
      const e = root.events[i]!;
      if (e.kind === 'user') break;
      if (e.kind === 'result') { result = e; break; }
    }
    if (result?.isError) return { error: result.detail ? redactAll(result.detail) : undefined };
    const text = result?.detail || (typeof root.result === 'string' ? root.result : undefined);
    return { lastText: text?.trim() ? redactAll(text) : undefined };
  };
  const mergedSessions = (): SessionSummary[] =>
    [...sdk.list(), ...watcher.list()].sort((a, b) => b.updatedAt - a.updatedAt);

  /** Max agy hook body: the plugin posts one tool call, never a transcript. */
  const HOOK_BODY_MAX = 64 * 1024;

  /** POST /api/agy-hook/:sessionId: no fleet token; loopback + shared secret instead. */
  async function handleAgyHookRoute(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const secret = req.headers['x-swarmkit-hook'];
    if (typeof secret !== 'string' || secret.length === 0) {
      return sendJson(res, 403, { error: 'missing hook secret' });
    }
    if (!isLoopback(req.socket.remoteAddress, HOST) || viaProxy(req)) {
      return sendJson(res, 403, { error: 'forbidden' });
    }
    const contentType = req.headers['content-type'];
    if (typeof contentType !== 'string' || !contentType.includes('application/json')) {
      return sendJson(res, 400, { error: 'expected a JSON body' });
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      size += buf.length;
      if (size > HOOK_BODY_MAX) throw new HttpError(413, 'hook body too large (max 64 KB)');
      chunks.push(buf);
    }
    if (size === 0) throw new HttpError(400, 'expected a JSON body');
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new HttpError(400, 'invalid JSON body');
    }
    // If the hook caller goes away first (plugin timeout, killed agy), withdraw the
    // pending dashboard permission instead of leaving it stale.
    const closer = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) closer.abort();
    });
    const out = await sdk.handleAgyHook(decodePathSegment(id), secret, parsed, closer.signal);
    return sendJson(res, out.status, out.json);
  }

  const pingTimer = setInterval(() => {
    for (const client of [...clients]) {
      if (!clientWritable(client)) {
        dropClient(client);
        continue;
      }
      try {
        client.write(': ping\n\n');
      } catch {
        dropClient(client);
      }
    }
  }, 15_000);
  pingTimer.unref();

  function serveEvents(res: ServerResponse): void {
    // Cap the SSE fan-out: drop the oldest clients beyond the limit.
    while (clients.size >= MAX_SSE_CLIENTS) {
      const oldest = clients.values().next().value;
      if (!oldest) break;
      dropClient(oldest);
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    clients.add(res);
    res.write(`data: ${JSON.stringify({ type: 'hello', sessions: redactAll(mergedSessions()), build: development ? undefined : buildId })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'workers.update', workers: redactAll(registry.list()) })}\n\n`);
    res.on('close', () => clients.delete(res));
    res.on('error', () => clients.delete(res));
  }

  /** Static files (production). SPA fallback to index.html, no token needed. */
  async function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method not allowed' });
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return sendJson(res, 400, { error: 'bad path' });
    }
    if (pathname === '/') pathname = '/index.html';
    const resolved = path.resolve(distDir, '.' + pathname);
    if (resolved !== distDir && !resolved.startsWith(distDir + path.sep)) {
      return sendJson(res, 403, { error: 'forbidden' });
    }
    let exists = false;
    try {
      const stats = await stat(resolved);
      exists = stats.isFile();
    } catch {
      exists = false;
    }
    const policy = staticPolicy(pathname, exists);
    if (policy.status === 404) {
      return sendJson(res, 404, { error: 'not found' });
    }
    const file = policy.file === 'index' ? path.join(distDir, 'index.html') : resolved;
    try {
      const data = await readFile(file);
      const headers: Record<string, string | number> = {
        'Content-Type': CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': data.length,
      };
      if (policy.cacheControl) headers['Cache-Control'] = policy.cacheControl;
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch {
      sendJson(res, 404, { error: 'not found — run `npm run build` to create dist/' });
    }
  }

  /**
   * POST /api/auth: exchange the raw token for the derived cookie. Needs no auth,
   * but the Origin must match; rate-limited to 10 attempts per minute per address.
   */
  async function handleAuthPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Origin first: a cross-site form post must not use up the owner's attempts.
    if (!checkOrigin(req, 'header')) {
      return sendJson(res, 403, { error: 'cross-origin request rejected' });
    }
    if (!allowAuthAttempt(authAttemptKey(req))) {
      return sendJson(res, 429, { error: 'too many attempts; try again in a minute' });
    }
    if (!ownerAllows(req, fleetOwner)) {
      return sendJson(res, 403, { error: 'wrong tailscale user' });
    }
    const body = requireObject(await readJson(req));
    const provided = body.token;
    if (typeof provided !== 'string' || !tokenMatches(provided, token)) {
      return sendJson(res, 401, { error: 'invalid token' });
    }
    // Behind an HTTPS proxy (e.g. tailscale serve) the cookie must be marked Secure.
    const secure = forwardedHttps(req);
    res.setHeader('Set-Cookie', fleetCookie(cookieValueFor(token), secure));
    return sendJson(res, 200, { ok: true });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // Security headers on every response (writeHead merges them).
    for (const [header, value] of Object.entries(securityHeaders(development))) res.setHeader(header, value);

    // The agy plugin hook authenticates by loopback/bound-address + shared secret,
    // never the fleet token — and before the Host allowlist, which only guards
    // browsers against DNS rebinding (a Tailscale HOST is not in FLEET_HOSTS).
    const agyHook = /^\/api\/agy-hook\/([^/]+)$/.exec(url.pathname);
    if (agyHook) {
      if ((req.method ?? 'GET') !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
      return handleAgyHookRoute(req, res, agyHook[1] ?? '');
    }

    if (!hostAllowed(req.headers.host, hosts)) {
      return sendJson(res, 421, { error: 'unknown host; use one of ' + hosts.join(', ') });
    }

    if (url.pathname === '/api/auth' && (req.method ?? 'GET') === 'POST') {
      return handleAuthPost(req, res);
    }

    const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/') || url.pathname === '/events';
    if (isApi) {
      const via = checkAuth(req, token);
      if (!via) return sendJson(res, 401, { error: 'unauthorized' });
      if (!ownerAllows(req, fleetOwner)) {
        return sendJson(res, 403, { error: 'wrong tailscale user' });
      }
      const method = req.method ?? 'GET';
      if ((method === 'POST' || method === 'DELETE' || method === 'PUT' || method === 'PATCH') && !checkOrigin(req, via)) {
        return sendJson(res, 403, { error: 'cross-origin request rejected' });
      }
      res.setHeader('Cache-Control', 'no-store');
      if (url.pathname === '/events') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
        return serveEvents(res);
      }
      return handleApi(req, res, url);
    }

    // First visit with ?token=<valid>: hand out the derived cookie and drop the token from the URL.
    if (req.method === 'GET' && url.searchParams.has('token')) {
      // Every ?token= request counts against the same limiter as POST /api/auth, before the
      // check, so a correct guess past the limit is not told apart from a wrong one.
      if (crossSiteFetch(req)) {
        return sendJson(res, 403, { error: 'open the ?token= link directly, not from another site' });
      }
      if (!allowAuthAttempt(authAttemptKey(req))) {
        return sendJson(res, 429, { error: 'too many attempts; try again in a minute' });
      }
      const provided = url.searchParams.get('token') ?? '';
      if (tokenMatches(provided, token) && ownerAllows(req, fleetOwner)) {
        const rest = new URLSearchParams(url.searchParams);
        rest.delete('token');
        const location = redirectLocation(url.pathname, rest.toString());
        const secure = forwardedHttps(req);
        res.writeHead(302, {
          'Set-Cookie': fleetCookie(cookieValueFor(token), secure),
          Location: location,
        });
        res.end();
        return;
      }
      // Invalid ?token: serve the app normally; the UI shows its token screen on 401.
    }

    if (development) {
      vite?.middlewares(req, res, () => sendJson(res, 404, { error: 'not found' }));
      return;
    }
    await serveStatic(req, res, url);
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    // ['api', resource, ...], each segment percent-decoded once (malformed -> 400).
    const parts = url.pathname.split('/').filter(Boolean).map(decodePathSegment);
    const method = req.method ?? 'GET';

    if (url.pathname === '/api/runtimes') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
      return sendJson(res, 200, runtimesStatus());
    }

    if (url.pathname === '/api/sessions') {
      if (method === 'GET') return sendJson(res, 200, redactAll(mergedSessions()));
      if (method === 'POST') return handleStartSession(req, res, { sdk });
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    if (parts[1] === 'sessions' && parts.length >= 3) {
      const id = parts[2] ?? '';
      if (parts.length === 3 && method === 'GET') {
        const detail = sdk.get(id) ?? (await watcher.get(id));
        if (detail) return sendJson(res, 200, redactAll(detail));
        return sendJson(res, 404, { error: 'session not found' });
      }
      if (parts.length === 4 && parts[3] === 'git' && method === 'GET') {
        // Separate from the detail so a slow git never delays it; the client polls this while a session is open.
        const cwd = mergedSessions().find(s => s.id === id)?.cwd;
        if (!cwd) return sendJson(res, 404, { error: 'session not found' });
        const git = await gitInfo(cwd);
        return sendJson(res, 200, git ? { git } : {});
      }
      if (parts.length === 4 && (parts[3] === 'message' || parts[3] === 'interrupt') && method === 'POST') {
        if (!sdk.owns(id)) return sendJson(res, 404, { error: 'session not found' });
        if (parts[3] === 'message') {
          const message = validateMessageBody(await readJson(req, MAX_IMAGE_BODY));
          if (!sdk.send(id, message.text, message.images, message.files)) return sendJson(res, 404, { error: 'session not found' });
        } else if (!sdk.interrupt(id)) {
          return sendJson(res, 404, { error: 'session not found' });
        }
        return sendJson(res, 200, { ok: true });
      }
      if (parts.length === 5 && parts[3] === 'images') {
        if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
        return serveImage(req, res, id, parts[4] ?? '');
      }
      if (parts.length === 4 && parts[3] === 'artifacts') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
        return serveArtifacts(req, res, id);
      }
      if (parts.length === 5 && parts[3] === 'artifacts') {
        if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
        return servePublished(req, res, id, parts[4] ?? '');
      }
      if (parts.length === 4 && parts[3] === 'written') {
        if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
        return serveWritten(req, res, id, url.searchParams.get('path'));
      }
      if (parts.length === 3 && method === 'DELETE') {
        return sdk.stop(id)
          ? sendJson(res, 200, { ok: true })
          : sendJson(res, 404, { error: 'session not found' });
      }
      if (parts.length === 4 && parts[3] === 'resume' && method === 'POST') {
        return resumeSession(req, res, id);
      }
      if (parts.length === 4 && parts[3] === 'terminal-message' && method === 'POST') {
        return terminalMessage(req, res, id);
      }
      if (parts.length === 4 && parts[3] === 'restart' && method === 'POST') {
        return restartSession(req, res, id);
      }
      if (parts.length === 4 && parts[3] === 'commands') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
        // Terminal sessions are Claude: they get the last list seen in their cwd.
        const terminalCwd = sdk.owns(id) ? undefined : watcher.fileInfo(id)?.cwd;
        const commands = terminalCwd ? sdk.cachedCommands('claude', terminalCwd) : await sdk.commands(id);
        if (commands === undefined) return sendJson(res, 404, { error: 'session not found' });
        return sendJson(res, 200, { commands });
      }
      return sendJson(res, 404, { error: 'not found' });
    }

    if (url.pathname === '/api/presence') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
      const body = requireObject(await readJson(req, 1024));
      const { id } = body;
      if (typeof body.visible !== 'boolean') throw new HttpError(400, 'visible must be a boolean');
      if (typeof id !== 'string' || id.length === 0 || id.length > 64) throw new HttpError(400, 'id must be a short string');
      presence.set(id, body.visible);
      return sendJson(res, 200, { ok: true });
    }

    if (parts[1] === 'permissions') {
      const permId = parts[2] ?? '';
      if (method !== 'POST' || parts.length !== 3) {
        return sendJson(res, 404, { error: 'not found' });
      }
      const decision = validateDecisionBody(await readJson(req));
      return sdk.decide(permId, decision) || claudeHook.decide(permId, decision)
        ? sendJson(res, 200, { ok: true })
        : sendJson(res, 404, { error: 'permission not found' });
    }

    if (url.pathname === '/api/agents') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
      const cwd = url.searchParams.get('cwd') ?? undefined;
      return sendJson(res, 200, { agents: await listAgents(cwd) });
    }

    if (url.pathname === '/api/cwds') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
      const cwds = [...new Set([...sdk.cwds(), ...watcher.recentCwds()])];
      return sendJson(res, 200, cwds);
    }

    if (url.pathname === '/api/workers') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
      return sendJson(res, 200, redactAll(registry.list()));
    }

    if (url.pathname === '/api/usage') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
      const now = Date.now();
      // Refresh bypasses the collector caches, but at most once per the guard window.
      let refresh = url.searchParams.get('refresh') === '1';
      if (refresh && now - lastUsageBypassMs < USAGE_REFRESH_GUARD_MS) refresh = false;
      // Stamp before awaiting, so concurrent refreshes during a slow probe cannot bypass again.
      if (refresh) lastUsageBypassMs = now;
      const report = await getUsage({ refresh });
      res.setHeader('X-Usage-Refreshed', refresh ? '1' : '0');
      return sendJson(res, 200, report);
    }

    if (parts[1] === 'workers' && parts.length === 6 && parts[5] === 'log') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
      const lines = await registry.log(parts[2] ?? '', parts[3] ?? '', parts[4] ?? '');
      if (!lines) return sendJson(res, 404, { error: 'worker log not found' });
      return sendJson(res, 200, redactAll({ lines }));
    }

    if (url.pathname === '/api/remote-control') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
      return sendJson(res, 200, await remoteControls.list());
    }

    if (url.pathname === '/api/dirs') {
      if (method === 'GET') {
        const target = url.searchParams.get('path') ?? undefined;
        const hidden = url.searchParams.get('hidden') === '1';
        return sendJson(res, 200, await listDirs(target, hidden));
      }
      if (method === 'POST') {
        const body = requireObject(await readJson(req, 4 * 1024));
        return sendJson(res, 201, await createDir(body.parent, body.name));
      }
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    if (parts[1] === 'push') return handlePush(req, res, parts, method);

    if (url.pathname === '/api/secrets') {
      // Bodies carry values: never log them, and ValidationErrors never echo them.
      if (method === 'GET') return sendJson(res, 200, listSecrets(url.searchParams.get('cwd')));
      if (method === 'PUT') {
        const body = requireObject(await readJson(req, 16 * 1024));
        putSecret(body.cwd, body.name, body.value);
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === 'DELETE') {
        const body = requireObject(await readJson(req, 1024));
        deleteSecret(body.cwd, body.name);
        res.writeHead(204);
        res.end();
        return;
      }
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    if (url.pathname === '/api/stars') {
      if (method === 'GET') return sendJson(res, 200, await listStars());
      if (method === 'POST') {
        const body = requireObject(await readJson(req));
        if (typeof body.starred !== 'boolean') throw new HttpError(400, 'starred must be a boolean');
        return sendJson(res, 200, await setStar(body.path, body.starred));
      }
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    return sendJson(res, 404, { error: 'not found' });
  }

  /** /api/push[/status|subscribe|unsubscribe|test]: Web Push subscriptions for this browser. */
  async function handlePush(req: IncomingMessage, res: ServerResponse, parts: string[], method: string): Promise<void> {
    const action = parts[2];
    if (parts.length > 3) return sendJson(res, 404, { error: 'not found' });
    if (action === undefined) {
      if (method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
      return sendJson(res, 200, { publicKey: (await pushStore.keys()).publicKey });
    }
    if (!['status', 'subscribe', 'unsubscribe', 'test'].includes(action)) return sendJson(res, 404, { error: 'not found' });
    if (method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    const body = requireObject(await readJson(req, 8192));
    if (action === 'subscribe') {
      let target;
      try {
        target = validatePushTarget(body.subscription);
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : 'invalid subscription');
      }
      const raw = body.events;
      const keys = ['waiting', 'finished', 'error', 'workers'] as const;
      if (typeof raw !== 'object' || raw === null || keys.some(k => typeof (raw as Record<string, unknown>)[k] !== 'boolean')) {
        throw new HttpError(400, 'events must have boolean waiting, finished, error and workers');
      }
      const events = Object.fromEntries(keys.map(k => [k, (raw as Record<string, boolean>)[k]])) as unknown as PushEvents;
      const label = typeof body.label === 'string' ? body.label.replace(/[^\w .,()/-]/g, '').slice(0, 60) : '';
      await pushStore.upsert({ ...target, events, label, createdAt: Date.now() });
      return sendJson(res, 200, { ok: true });
    }
    const endpoint = body.endpoint;
    if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) {
      throw new HttpError(400, 'endpoint must be a string');
    }
    if (action === 'status') {
      const sub = await pushStore.get(endpoint);
      return sendJson(res, 200, sub ? { subscribed: true, events: sub.events } : { subscribed: false });
    }
    if (action === 'unsubscribe') {
      await pushStore.remove(endpoint);
      return sendJson(res, 200, { ok: true });
    }
    const result = await notifier.sendTest(endpoint);
    return sendJson(res, 200, { ok: result === 'ok', result });
  }

  let viteReady: Promise<void> | undefined;
  if (development) {
    viteReady = (async () => {
      const { createServer } = await import('vite');
      vite = await createServer({
        root: dashboardDir,
        server: { middlewareMode: true },
        appType: 'spa',
      });
    })();
  }

  const server = http.createServer((req, res) => {
    void handle(req, res).catch(err => {
      // SessionError / DirError carry their own status; everything else stays hidden as a 500.
      const status = err instanceof HttpError || err instanceof SessionError || err instanceof DirError || err instanceof ValidationError
        ? err.status
        : 500;
      if (status === 500) console.error('Request failed:', err);
      if (!res.headersSent) {
        sendJson(res, status, { error: status === 500 ? 'internal error' : err.message });
      } else {
        res.destroy();
      }
    });
  });

  let hookSocket: HookSocketServer | undefined;
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('Shutting down SwarmKit…');
    // stopAll also stops fork placeholders, which list() leaves out.
    sdk.stopAll();
    claudeHook.releaseAll();
    removeClaudeHookFile(claudeHookSecret);
    void hookSocket?.close();
    watcher.stop();
    registry.stop();
    abortUsageProbe();
    clearInterval(pingTimer);
    const exit = (): void => {
      server.close(() => process.exit(0));
      // SSE clients keep sockets open; force the exit.
      setTimeout(() => process.exit(0), 1500).unref();
    };
    if (viteReady) {
      void viteReady
        .then(() => vite?.close())
        .catch(() => {})
        .finally(exit);
    } else {
      exit();
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await viteReady;
  // The first list() answers with the live-registry holders: populate them before serving.
  await watcher.ready();

  server.once('error', err => {
    console.error(`SwarmKit: cannot listen on ${HOST}:${PORT}: ${err.message}`);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
    console.log(`SwarmKit: http://${shown}:${PORT}`);
    console.log(`SwarmKit: token: ${tokenFile}`);
    // The terminal-Claude hook listens on a private Unix socket, not on this port.
    startClaudeHookServer({ bridge: claudeHook, secret: claudeHookSecret })
      .then(started => {
        hookSocket = started;
        if (shuttingDown) return started.close();
        writeClaudeHookFile(started.socketPath, claudeHookSecret);
      })
      .catch(err => {
        console.error('Could not start the Claude hook socket:', err instanceof Error ? err.message : 'unknown error');
      });
    // The token-in-URL link leaks through logs; print it only on an interactive terminal.
    if (process.stdout.isTTY) {
      console.log(`SwarmKit: http://${shown}:${PORT}/?token=${token}`);
    }
    // Behind 0.0.0.0 (the LAN case), also print the LAN addresses worth reaching.
    if (HOST === '0.0.0.0') {
      for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
        if (/^(br-|docker|veth|lo)/.test(name)) continue; // bridges, containers, loopback noise
        for (const address of addresses ?? []) {
          if (address.family === 'IPv4' && !address.internal) {
            console.log(`SwarmKit: http://${address.address}:${PORT}`);
          }
        }
      }
    }
  });
}

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch(err => {
    console.error('SwarmKit failed to start:', err);
    process.exit(1);
  });
}
