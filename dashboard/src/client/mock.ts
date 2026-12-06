// ?mock=1 — a fully local scripted demo, no network. Same surface as the real backend.
import type {
  ActivityEvent,
  AgentNode,
  AgentNodeHead,
  AgentsResponse,
  ArtifactsResponse,
  CommandsResponse,
  DirEntry,
  DirListing,
  GitInfo,
  ImageAttachment,
  PermissionRequest,
  ServerEvent,
  SessionDetail,
  SessionSummary,
  StartSessionBody,
  StartSessionResponse,
  TriageInfo,
  ResumeSessionBody,
  TokenUsage,
  UsageReport,
  WorkerTask,
  RemoteControl,
} from '../shared/types';
import { ApiError } from './api';
import type { FleetBackend } from './api';

const MOCK_HOME = '/home/demo';

/** Tiny fake filesystem for the folder picker: home → a few well-known folders. */
const dirTree = new Map<string, DirEntry[]>([
  [
    MOCK_HOME,
    [
      { name: 'work', path: `${MOCK_HOME}/work`, isGitRepo: false },
      { name: 'projects', path: `${MOCK_HOME}/projects`, isGitRepo: false },
      { name: 'swarmkit', path: `${MOCK_HOME}/swarmkit`, isGitRepo: true },
      { name: '.config', path: `${MOCK_HOME}/.config`, isGitRepo: false },
      { name: '.agy-tasks', path: `${MOCK_HOME}/.agy-tasks`, isGitRepo: false },
      { name: '.opencode-tasks', path: `${MOCK_HOME}/.opencode-tasks`, isGitRepo: false },
    ],
  ],
  [
    `${MOCK_HOME}/work`,
    [
      { name: 'acme-web', path: `${MOCK_HOME}/work/acme-web`, isGitRepo: true },
      { name: 'docs-site', path: `${MOCK_HOME}/work/docs-site`, isGitRepo: true },
      { name: 'scratch', path: `${MOCK_HOME}/work/scratch`, isGitRepo: false },
    ],
  ],
  [
    `${MOCK_HOME}/work/acme-web`,
    [
      { name: 'dashboard', path: `${MOCK_HOME}/work/acme-web/dashboard`, isGitRepo: false },
      { name: 'docs', path: `${MOCK_HOME}/work/acme-web/docs`, isGitRepo: false },
    ],
  ],
  [
    `${MOCK_HOME}/work/acme-web/dashboard`,
    [
      { name: 'server', path: `${MOCK_HOME}/work/acme-web/dashboard/server`, isGitRepo: false },
      { name: 'src', path: `${MOCK_HOME}/work/acme-web/dashboard/src`, isGitRepo: false },
      { name: 'test', path: `${MOCK_HOME}/work/acme-web/dashboard/test`, isGitRepo: false },
    ],
  ],
  [
    `${MOCK_HOME}/projects`,
    [
      { name: 'api-gateway', path: `${MOCK_HOME}/projects/api-gateway`, isGitRepo: true },
      { name: 'docs-site', path: `${MOCK_HOME}/projects/docs-site`, isGitRepo: true },
    ],
  ],
  [
    `${MOCK_HOME}/swarmkit`,
    [{ name: 'cli', path: `${MOCK_HOME}/swarmkit/cli`, isGitRepo: true }],
  ],
]);

const tu = (input: number, output: number, cacheRead = 0, cacheWrite = 0): TokenUsage => ({
  input,
  output,
  cacheRead,
  cacheWrite,
});
const r4 = (x: number) => Math.round(x * 10_000) / 10_000;

function toHead(n: AgentNode): AgentNodeHead {
  const { events, ...head } = n;
  return head;
}

const mockRemoteControls: RemoteControl[] = [
  { id: '2', name: 'acme-shop', cwd: '~/projects/acme-shop', target: 'claude-rc:2', activityAt: Date.now() - 40 * 60_000, sessions: 0, capacity: 32 },
  { id: '6', name: 'ops-tools', cwd: '/', target: 'claude-rc:6', activityAt: Date.now() - 4 * 60_000, sessionId: 'mock-term-1' },
];

/** Mirrors the server's reserved env names so the demo rejects the same ones. */
const MOCK_RESERVED = new Set(['PATH', 'HOME', 'PWD', 'SHELL', 'USER', 'ENV', 'BASH_ENV', 'IFS', 'TMPDIR', 'NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'PYTHONSTARTUP']);
const MOCK_RESERVED_PREFIXES = ['LD_', 'DYLD_', 'SWARMKIT_', 'CLAUDE_', 'ANTHROPIC_', 'FLEET_', 'XDG_', 'OPENCODE_', 'AGY_', 'GIT_'];
function isReservedSecretName(name: string): boolean {
  return MOCK_RESERVED.has(name) || MOCK_RESERVED_PREFIXES.some((p) => name.startsWith(p));
}

export function createMockBackend(): FleetBackend {
  // cwd -> secret name -> updatedAt. Values are deliberately never kept.
  const mockSecrets = new Map<string, Map<string, number>>();
  let emit: ((ev: ServerEvent) => void) | null = null;
  const timers = new Set<number>();
  const at = (ms: number, fn: () => void) => {
    const id = window.setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
  };
  const clearAll = () => {
    for (const id of timers) window.clearTimeout(id);
    timers.clear();
  };

  let seq = 0;
  const uid = (p: string) => `${p}-${++seq}`;
  const base = Date.now();

  const sessions = new Map<string, SessionSummary>();
  const nodeMaps = new Map<string, Map<string, AgentNode>>();
  const permLists = new Map<string, PermissionRequest[]>();
  let pendingPerm: { id: string; auto: number } | null = null;

  const s1: SessionSummary = {
    id: 'mock-page-1',
    source: 'page',
    project: 'acme-web',
    cwd: '/home/demo/work/acme-web',
    title: 'Launch the new pricing page by Friday',
    status: 'running',
    startedAt: base - 1000,
    updatedAt: base,
    costUsd: 0.02,
    agent: 'lead-dev-hybrid',
    model: 'claude-opus-5-5',
    nodeCount: 1,
    pendingPermissions: 0,
    resumable: false,
  };
  const t1: SessionSummary = {
    id: 'mock-term-1',
    source: 'terminal',
    project: 'acme-web',
    cwd: '/home/demo/work/acme-web',
    title: 'claude "explain the SSE reducer"',
    status: 'done',
    startedAt: base - 3_600_000,
    updatedAt: base - 3_500_000,
    costUsd: 0.05,
    nodeCount: 1,
    pendingPermissions: 0,
    resumable: true,
    terminal: { pane: true, busy: false },
  };
  const t2: SessionSummary = {
    id: 'mock-term-2',
    source: 'terminal',
    project: 'docs-site',
    cwd: '/home/demo/work/docs-site',
    title: 'claude --resume "refactor the blog index"',
    status: 'stopped',
    startedAt: base - 86_400_000,
    updatedAt: base - 82_000_000,
    costUsd: 0.31,
    nodeCount: 2,
    pendingPermissions: 0,
    resumable: true,
    terminal: { pane: true, busy: false },
  };
  const t3: SessionSummary = {
    id: 'mock-term-3',
    source: 'terminal',
    project: 'acme-web',
    cwd: '/home/demo/work/acme-web',
    title: 'claude "draft the migration notes"',
    status: 'done',
    startedAt: base - 50_000_000,
    updatedAt: base - 49_000_000,
    costUsd: 0.12,
    agent: 'lead-dev-hybrid',
    model: 'claude-sonnet-5-5',
    triage: { level: 'trivial', reason: 'single-file doc draft', source: 'model' },
    nodeCount: 1,
    pendingPermissions: 0,
    resumable: true,
  };
  const t4: SessionSummary = {
    id: 'mock-term-4',
    source: 'terminal',
    project: 'scratch',
    cwd: '/home/demo/work/scratch',
    title: 'claude "aborted before the first reply"',
    status: 'error',
    startedAt: base - 20_000_000,
    updatedAt: base - 19_900_000,
    costUsd: 0.0,
    nodeCount: 1,
    pendingPermissions: 0,
    resumable: false,
  };
  for (const s of [s1, t1, t2, t3, t4]) {
    sessions.set(s.id, s);
    nodeMaps.set(s.id, new Map());
    permLists.set(s.id, []);
  }

  // --- mock workers (live via workers.update, linked to the tree's worker node) ---
  const workerTasks: WorkerTask[] = [
    {
      lane: 'opencode',
      repo: 'swarmkit',
      slug: 'acme-web',
      state: 'running',
      model: 'opencode-go/glm-5.3-flash',
      agent: 'frontend-specialist',
      startedAt: base - 420_000,
      elapsedS: 420,
      denied: 2,
      changes: 'dashboard/src/client +12 -4',
      lastTool: 'edit dashboard/src/client/Workers.tsx',
      toolCounts: { edit: 14, bash: 3, read: 9 },
      sessionId: s1.id,
      nodeId: 'task-worker',
    },
    {
      lane: 'agy',
      repo: 'swarmkit',
      slug: 'docs-refresh',
      state: 'ok',
      model: 'gemini-3.8-flash-high',
      agent: 'release-tester',
      startedAt: base - 1_500_000,
      endedAt: base - 688_000,
      elapsedS: 812,
      denied: 0,
      changes: 'README.md +3 -1',
      toolCounts: { read: 6 },
      response: 'Docs refreshed against the current build; no regressions found.',
    },
    {
      lane: 'agy',
      repo: 'api-gateway',
      slug: 'flaky-migrate',
      state: 'not-ok',
      model: 'gemini-3.8-flash',
      startedAt: base - 7_200_000,
      endedAt: base - 6_900_000,
      elapsedS: 300,
      denied: 5,
      stoppedBy: 'denied-tools',
      warnings: ['5 tool calls were denied by the user'],
      toolCounts: { bash: 8 },
      response: 'Migration aborted: the user denied a run of shell commands.',
    },
    {
      lane: 'opencode',
      repo: 'swarmkit',
      slug: 'lint-sweep',
      state: 'unfinished',
      model: 'opencode-go/muse-spark-1.3-contributor',
      startedAt: base - 86_400_000,
      elapsedS: 3600,
      denied: 0,
      toolCounts: {},
    },
  ];

  const workerLogLines = (t: WorkerTask): string[] => {
    const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour12: false });
    const head = `[${clock(t.startedAt)}] ${t.lane}-task: starting ${t.repo} · ${t.slug}`;
    if (t.state === 'running') {
      return [
        head,
        `[${clock(t.startedAt + 4000)}] worktree ready`,
        `[${clock(t.startedAt + 9000)}] edit dashboard/src/client/Workers.tsx`,
        `[${clock(t.startedAt + 15_000)}] edit dashboard/src/client/WorkerDrawer.tsx`,
        `[${clock(t.startedAt + 21_000)}] bash npm run typecheck --prefix dashboard`,
        `[${clock(t.startedAt + 27_000)}] edit dashboard/src/client/styles.css`,
      ];
    }
    if (t.state === 'not-ok') {
      return [head, `[${clock(t.startedAt + 8000)}] bash npx drizzle-kit push`, `[${clock(t.endedAt ?? base)}] stopped: denied tools`];
    }
    if (t.state === 'ok') {
      return [head, `[${clock(t.startedAt + 7000)}] read README.md`, `[${clock(t.endedAt ?? base)}] done in ${t.elapsedS}s`];
    }
    return [head, '[…] no result.json yet'];
  };

  // --- static terminal sessions ---
  const t1root: AgentNode = {
    id: 'root',
    sessionId: t1.id,
    parentId: null,
    kind: 'main',
    agentType: 'main',
    model: 'claude-sonnet-5-5',
    description: 'Explain the SSE reducer',
    prompt: 'Explain how the SSE reducer merges node events.',
    status: 'done',
    startedAt: t1.startedAt,
    endedAt: t1.updatedAt,
    costUsd: 0.05,
    tokens: tu(1200, 3400),
    toolCounts: { Read: 2 },
    lastActivity: 'Explained the reducer merge rules.',
    result: 'Server events merge by session id, then node id; node.event appends to the cached detail.',
    events: [
      { id: 't1-e1', ts: t1.startedAt, kind: 'user', summary: 'Explain how the SSE reducer merges node events.' },
      {
        id: 't1-e2',
        ts: t1.startedAt + 800,
        kind: 'tool_use',
        tool: 'Read',
        summary: 'dashboard/src/client/state.ts',
        detail: '{\n  "file_path": "/home/demo/work/acme-web/dashboard/src/client/state.ts"\n}',
      },
      { id: 't1-e3', ts: t1.startedAt + 1300, kind: 'tool_result', tool: 'Read', summary: 'Read 96 lines' },
      {
        id: 't1-e4',
        ts: t1.startedAt + 2600,
        kind: 'text',
        summary: 'Details are cached per session; node.event appends to the node inside that cache.',
      },
      { id: 't1-e5', ts: t1.updatedAt, kind: 'result', summary: 'Explained in 42s.' },
    ],
  };
  const t2root: AgentNode = {
    id: 'root',
    sessionId: t2.id,
    parentId: null,
    kind: 'main',
    agentType: 'main',
    description: 'Refactor the blog index',
    prompt: 'Refactor the blog index template into components.',
    status: 'stopped',
    startedAt: t2.startedAt,
    endedAt: t2.updatedAt,
    costUsd: 0.31,
    tokens: tu(18_400, 22_100, 61_000),
    toolCounts: { Read: 6, Edit: 3, Bash: 2 },
    lastActivity: 'Stopped by the user.',
    result: 'Stopped before finishing the third component.',
    events: [
      { id: 't2-e1', ts: t2.startedAt, kind: 'user', summary: 'Refactor the blog index template into components.' },
      { id: 't2-e2', ts: t2.startedAt + 1200, kind: 'tool_use', tool: 'Read', summary: 'blog/index.html' },
      { id: 't2-e3', ts: t2.startedAt + 1900, kind: 'tool_result', tool: 'Read', summary: 'Read 214 lines' },
      { id: 't2-e4', ts: t2.updatedAt - 1000, kind: 'system', summary: 'Stopped by the user from the CLI.' },
    ],
  };
  nodeMaps.get(t1.id)!.set('root', t1root);
  nodeMaps.get(t2.id)!.set('root', t2root);
  nodeMaps.get(t3.id)!.set('root', {
    id: 'root',
    sessionId: t3.id,
    parentId: null,
    kind: 'main',
    agentType: 'main',
    model: 'claude-sonnet-5-5',
    description: 'Draft the migration notes',
    prompt: 'Draft the migration notes for the pricing tables.',
    status: 'done',
    startedAt: t3.startedAt,
    endedAt: t3.updatedAt,
    costUsd: 0.12,
    tokens: tu(6400, 2100),
    toolCounts: { Read: 3 },
    lastActivity: 'Drafted the migration notes.',
    result: 'Migration notes drafted: three tables, two backfills, one flag flip.',
    events: [
      { id: 't3-e1', ts: t3.startedAt, kind: 'user', summary: 'Draft the migration notes for the pricing tables.' },
      { id: 't3-e2', ts: t3.startedAt + 900, kind: 'text', summary: 'Here are the migration notes.' },
      { id: 't3-e3', ts: t3.updatedAt, kind: 'result', summary: 'Drafted in 3m.' },
    ],
  });
  // t4 died before the first assistant response: no result, not resumable, hidden everywhere.
  nodeMaps.get(t4.id)!.set('root', {
    id: 'root',
    sessionId: t4.id,
    parentId: null,
    kind: 'main',
    agentType: 'main',
    description: 'Aborted before the first reply',
    prompt: 'Aborted before the first reply.',
    status: 'error',
    startedAt: t4.startedAt,
    endedAt: t4.updatedAt,
    costUsd: 0,
    tokens: tu(0, 0, 0, 0),
    toolCounts: {},
    lastActivity: 'Exited before responding.',
    events: [
      { id: 't4-e1', ts: t4.startedAt, kind: 'user', summary: 'Aborted before the first reply.' },
    ],
  });

  // t5: a terminal session blocked on a plan and a text-only question relayed through the hook.
  const t5: SessionSummary = {
    id: 'mock-term-5',
    source: 'terminal',
    project: 'docs-site',
    cwd: '/home/demo/work/docs-site',
    title: 'claude "plan the changelog redesign"',
    status: 'waiting',
    startedAt: base - 600_000,
    updatedAt: base - 5_000,
    costUsd: 0.09,
    nodeCount: 1,
    pendingPermissions: 2,
    resumable: false,
    terminal: { pane: true, busy: true },
  };
  sessions.set(t5.id, t5);
  nodeMaps.set(t5.id, new Map());
  nodeMaps.get(t5.id)!.set('root', {
    id: 'root',
    sessionId: t5.id,
    parentId: null,
    kind: 'main',
    agentType: 'main',
    description: 'Plan the changelog redesign',
    prompt: 'Plan the changelog redesign.',
    status: 'waiting',
    startedAt: t5.startedAt,
    costUsd: t5.costUsd,
    tokens: tu(6200, 1800),
    toolCounts: {},
    lastActivity: 'Waiting for your decision.',
    events: [{ id: 't5-e1', ts: t5.startedAt, kind: 'user', summary: 'Plan the changelog redesign.' }],
  });
  permLists.set(t5.id, [
    {
      id: uid('perm'),
      sessionId: t5.id,
      nodeId: 'root',
      tool: 'ExitPlanMode',
      kind: 'plan',
      terminal: true,
      input: { plan: '## Plan: changelog redesign\n\n1. Group entries by release\n2. Add a filter for breaking changes\n3. Cover the new layout with screenshots' },
      title: 'Claude wants to exit plan mode',
      createdAt: base - 20_000,
    },
    {
      id: uid('perm'),
      sessionId: t5.id,
      nodeId: 'root',
      tool: 'AskUserQuestion',
      kind: 'question',
      terminal: true,
      input: { questions: [{ question: 'What should the changelog page be called?', header: 'Name', multiSelect: false, options: [] }] },
      title: 'Claude wants to ask a question',
      createdAt: base - 10_000,
    },
  ]);

  // m1: an opencode page session whose second message is queued behind the running turn.
  const m1: SessionSummary = {
    id: 'mock-oc-1',
    source: 'page',
    project: 'swarmkit',
    cwd: '/home/demo/work/swarmkit',
    title: 'Rename the worker lanes',
    status: 'running',
    startedAt: base - 90_000,
    updatedAt: base - 2_000,
    costUsd: 0.01,
    agent: 'lead-dev-hybrid',
    model: 'opencode-go/deepseek-v4.1-flash',
    nodeCount: 1,
    pendingPermissions: 0,
    resumable: false,
    runtime: 'opencode',
  };
  sessions.set(m1.id, m1);
  permLists.set(m1.id, []);
  nodeMaps.set(m1.id, new Map());
  nodeMaps.get(m1.id)!.set('root', {
    id: 'root',
    sessionId: m1.id,
    parentId: null,
    kind: 'main',
    agentType: 'lead-dev-hybrid',
    model: m1.model,
    description: m1.title,
    prompt: 'Rename the worker lanes to match the new names.',
    status: 'running',
    startedAt: m1.startedAt,
    costUsd: m1.costUsd,
    tokens: tu(4200, 900),
    toolCounts: {},
    lastActivity: 'Renaming lane identifiers.',
    events: [
      { id: 'm1-e1', ts: base - 90_000, kind: 'user', summary: 'Rename the worker lanes to match the new names.' },
      { id: 'm1-e2', ts: base - 60_000, kind: 'text', summary: 'Renaming lane identifiers across the dashboard server and client.' },
      {
        id: 'm1-e3',
        ts: base - 20_000,
        kind: 'user',
        summary: 'Also update the docs once that is done.',
        queued: true,
      },
    ],
  });

  // l1 + f1: a Claude page session that hit its plan limit, and the agy session that took over.
  const mockLane = (
    sess: SessionSummary,
    prompt: string,
    events: { id: string; ago: number; kind: ActivityEvent['kind']; summary: string; tool?: string }[],
  ) => {
    sessions.set(sess.id, sess);
    permLists.set(sess.id, []);
    nodeMaps.set(sess.id, new Map());
    nodeMaps.get(sess.id)!.set('root', {
      id: 'root',
      sessionId: sess.id,
      parentId: null,
      kind: 'main',
      agentType: sess.agent ?? 'main',
      model: sess.model,
      description: sess.title,
      prompt,
      status: sess.status,
      startedAt: sess.startedAt,
      costUsd: sess.costUsd,
      tokens: tu(5200, 1100),
      toolCounts: {},
      lastActivity: events[events.length - 1].summary,
      events: events.map((e) => ({ id: e.id, ts: base - e.ago, kind: e.kind, summary: e.summary, ...(e.tool ? { tool: e.tool } : {}) })),
    });
  };
  const l1: SessionSummary = {
    id: 'mock-limit-1',
    source: 'page',
    project: 'acme-web',
    cwd: '/home/demo/work/acme-web',
    title: 'Migrate the billing webhooks',
    status: 'idle',
    startedAt: base - 3_600_000,
    updatedAt: base - 300_000,
    costUsd: 1.42,
    agent: 'lead-dev-hybrid',
    model: 'claude-opus-5-5',
    nodeCount: 1,
    pendingPermissions: 0,
    resumable: true,
    limitReached: {
      window: 'five_hour',
      resetsAt: new Date(base + 2 * 3_600_000).toISOString(),
      fallback: { sessionId: 'mock-agy-1', runtime: 'agy' },
    },
  };
  const f1: SessionSummary = {
    id: 'mock-agy-1',
    source: 'page',
    project: 'acme-web',
    cwd: '/home/demo/work/acme-web',
    title: 'Migrate the billing webhooks',
    status: 'running',
    startedAt: base - 280_000,
    updatedAt: base - 20_000,
    costUsd: 0.03,
    agent: 'lead-dev-hybrid',
    model: 'gemini-4-hydrogen-high',
    nodeCount: 1,
    pendingPermissions: 0,
    resumable: false,
    runtime: 'agy',
    fallbackOf: { sessionId: l1.id, title: l1.title },
  };
  mockLane(l1, 'Migrate the billing webhooks to the new signing scheme.', [
    { id: 'l1-e1', ago: 3_600_000, kind: 'user', summary: 'Migrate the billing webhooks to the new signing scheme.' },
    { id: 'l1-e1a', ago: 3_400_000, kind: 'tool_use', tool: 'Write', summary: '/home/demo/work/acme-web/docs/webhook-migration.md' },
    { id: 'l1-e1b', ago: 3_300_000, kind: 'tool_use', tool: 'Write', summary: '/home/demo/work/acme-web/scripts/backfill-signatures.sql' },
    { id: 'l1-e2', ago: 3_000_000, kind: 'text', summary: 'Moved the signature check into one verifier and updated the three handlers. The migration notes and the report are ready to download; tests for the retry path are next.' },
    { id: 'l1-e3', ago: 2_990_000, kind: 'result', summary: 'Moved the signature check into one verifier.' },
  ]);

  // Mock artifacts for the downloads UI: two published files from the first turn and two files the session wrote.
  const artifactsFor = new Map<string, ArtifactsResponse>([
    [
      l1.id,
      {
        published: [
          { name: 'webhook-migration-report.pdf', size: 1_258_291, mtime: base - 3_100_000, url: `/api/sessions/${l1.id}/artifacts/webhook-migration-report.pdf` },
          { name: 'handler-diffs.zip', size: 348_160, mtime: base - 3_050_000, url: `/api/sessions/${l1.id}/artifacts/handler-diffs.zip` },
        ],
        written: [
          { path: '/home/demo/work/acme-web/docs/webhook-migration.md', rel: 'docs/webhook-migration.md', size: 4_812, mtime: base - 3_400_000, url: `/api/sessions/${l1.id}/written?path=${encodeURIComponent('/home/demo/work/acme-web/docs/webhook-migration.md')}` },
          { path: '/home/demo/work/acme-web/scripts/backfill-signatures.sql', rel: 'scripts/backfill-signatures.sql', size: 912, mtime: base - 3_300_000, url: `/api/sessions/${l1.id}/written?path=${encodeURIComponent('/home/demo/work/acme-web/scripts/backfill-signatures.sql')}` },
        ],
      },
    ],
  ]);
  mockLane(f1, 'Continue the billing webhook migration: the retry-path tests are left.', [
    { id: 'f1-e1', ago: 280_000, kind: 'user', summary: 'Continue the billing webhook migration: the retry-path tests are left.' },
    { id: 'f1-e2', ago: 20_000, kind: 'text', summary: 'Picking up from the verifier change; writing the retry-path tests now.' },
  ]);

  // Mock git state for the composer footer and the topbar chip: dirty and ahead, clean in a worktree, none.
  const gitInfo = new Map<string, GitInfo>([
    [s1.id, { branch: 'feat/pricing-page', detached: false, dirty: 3, ahead: 2, behind: 0 }],
    [m1.id, { branch: 'rename-lanes', detached: false, dirty: 0, ahead: 0, behind: 0, worktreeOf: '/home/demo/work/swarmkit' }],
    [t1.id, { branch: 'main', detached: false, dirty: 0, ahead: 0, behind: 0 }],
  ]);

  // --- the scripted page session ---
  const root: AgentNode = {
    id: 'root',
    sessionId: s1.id,
    parentId: null,
    kind: 'main',
    agentType: 'lead-dev-hybrid',
    model: 'claude-opus-5-5',
    description: 'Launch the new pricing page by Friday',
    prompt:
      'You are leading the fleet. Launch the new pricing page by Friday: plan first, then dispatch subagents for research and UI, and an opencode worker for the mechanical edits. Keep the build green.',
    status: 'running',
    startedAt: base - 1000,
    costUsd: 0.02,
    tokens: tu(9800, 1400, 32_000),
    toolCounts: {},
    events: [
      {
        id: 'r-e1',
        ts: base - 1000,
        kind: 'user',
        summary: 'Launch the new pricing page by Friday',
        detail:
          'Launch the new pricing page by Friday: plan first, then dispatch subagents for research and UI, and an opencode worker for the mechanical edits. Keep the build green.',
      },
    ],
  };
  nodeMaps.get(s1.id)!.set('root', root);

  const pushEvent = (
    n: AgentNode,
    kind: ActivityEvent['kind'],
    summary: string,
    extra: Partial<ActivityEvent> = {},
  ) => {
    const ev: ActivityEvent = { id: uid('ev'), ts: Date.now(), kind, summary, ...extra };
    n.events.push(ev);
    n.lastActivity = summary;
    emit?.({ type: 'node.event', sessionId: n.sessionId, nodeId: n.id, event: ev });
    return ev;
  };

  const bumpSession = (id: string) => {
    const s = sessions.get(id);
    if (!s) return;
    s.updatedAt = Date.now();
    emit?.({ type: 'session.upsert', session: { ...s } });
  };

  /** The demo has no image store: events carry the bytes back as data: URLs. */
  const toDataUrls = (images?: ImageAttachment[]): string[] | undefined =>
    images?.length ? images.map((i) => `data:${i.mediaType};base64,${i.data}`) : undefined;

  const upsertHead = (n: AgentNode) => emit?.({ type: 'node.upsert', node: toHead(n) });

  const toolCall = (n: AgentNode, tool: string, summary: string, detail?: string, toolUseId?: string) => {
    pushEvent(n, 'tool_use', summary, { tool, detail, ...(toolUseId ? { toolUseId } : {}) });
    n.toolCounts[tool] = (n.toolCounts[tool] ?? 0) + 1;
    n.costUsd = r4(n.costUsd + 0.002);
    bumpSession(n.sessionId);
    upsertHead(n);
  };
  const toolBack = (n: AgentNode, tool: string, summary: string, detail?: string, isError = false) =>
    pushEvent(n, 'tool_result', summary, { tool, detail, isError });

  const spawn = (
    parent: AgentNode,
    id: string,
    kind: AgentNode['kind'],
    agentType: string,
    model: string | undefined,
    description: string,
    prompt: string,
    extra?: Partial<AgentNode>,
  ): AgentNode => {
    const n: AgentNode = {
      id,
      sessionId: parent.sessionId,
      parentId: parent.id,
      kind,
      agentType,
      model,
      description,
      prompt,
      status: 'running',
      startedAt: Date.now(),
      costUsd: 0,
      tokens: tu(0, 0, 0, 0),
      toolCounts: {},
      events: [],
      ...extra,
    };
    nodeMaps.get(parent.sessionId)!.set(id, n);
    const s = sessions.get(parent.sessionId);
    if (s) s.nodeCount += 1;
    upsertHead(n);
    toolCall(parent, 'Task', `${agentType} — ${description}`, JSON.stringify({ subagent_type: agentType, description, prompt }, null, 2).slice(0, 2000), id);
    bumpSession(parent.sessionId);
    return n;
  };

  const finishNode = (n: AgentNode, result: string, cost: number, tokens?: TokenUsage) => {
    n.status = 'done';
    n.endedAt = Date.now();
    n.result = result;
    n.costUsd = cost;
    if (tokens) n.tokens = tokens;
    pushEvent(n, 'result', result);
    upsertHead(n);
    const s = sessions.get(n.sessionId);
    if (s) {
      if (n.kind === 'main') {
        s.status = 'done';
        s.resumable = true;
      }
      s.costUsd = Math.max(s.costUsd, cost);
      bumpSession(n.sessionId);
    }
  };

  // ---- script ----

  const scheduleCompletion = (denied: boolean) => {
    at(1000, () => {
      if (!fs) return;
      pushEvent(fs, 'text', denied
        ? 'The shell step was denied — verifying via file reads instead.'
        : 'Build is green. Finishing the remaining card polish.');
    });
    at(2500, () => {
      if (!fs) return;
      toolCall(fs, 'Edit', 'dashboard/src/client/NodeCard.tsx');
    });
    at(3000, () => {
      if (!fs) return;
      toolBack(fs, 'Edit', 'Applied 1 hunk');
    });
    at(4500, () => {
      if (!fs) return;
      finishNode(fs, 'Tree UI, drawer, composer and new-session dialog shipped. Build and typecheck pass.', 0.031, tu(21_000, 9800, 84_000));
    });
    at(6000, () => {
      pushEvent(root, 'text', '## Fleet complete\n\n- Research landed (`explore` mapped the SSE merge rules)\n- Tree UI shipped by `frontend-specialist`\n- Worker renames applied, `npm run build` green\n\nSummary: pricing page launched — research, UI and worker tracks all landed.');
    });
    at(7000, () => {
      finishNode(root, 'Pricing page launched. Explore mapped the repo, frontend-specialist shipped the tree UI, the opencode worker landed the renames. Build + typecheck green.', 0.142, tu(48_000, 16_400, 122_000));
    });
  };

  const resolvePermission = (allow: boolean, message?: string, answers?: Record<string, string>) => {
    const p = pendingPerm;
    if (!p) return;
    pendingPerm = null;
    window.clearTimeout(p.auto);
    timers.delete(p.auto);
    const list = permLists.get(s1.id)!;
    const req = list.find((r) => r.id === p.id) ?? null;
    const idx = list.findIndex((r) => r.id === p.id);
    if (idx >= 0) list.splice(idx, 1);
    emit?.({ type: 'permission.resolved', sessionId: s1.id, id: p.id, allow });
    s1.status = list.length > 0 ? 'waiting' : 'running';
    s1.pendingPermissions = list.length;
    bumpSession(s1.id);
    const nodeMap = nodeMaps.get(s1.id)!;
    const target = req ? (nodeMap.get(req.nodeId) ?? fs) : fs;
    if (req && target) {
      const answerText = answers && Object.keys(answers).length > 0
        ? `: ${Object.entries(answers).map(([k, v]) => `${k} → ${v}`).join('; ')}`
        : message ? `: “${message}”` : '';
      pushEvent(target, 'permission', `${req.tool} ${allow ? 'allowed' : 'denied'}${answerText}`);
      if (!allow) toolBack(target, req.tool, 'Permission denied by the user', undefined, true);
    }
    if (!askPerm) scheduleCompletion(!allow);
  };

  let planPerm: { id: string } | null = null;
  const resolvePlan = (allow: boolean, message?: string) => {
    if (!planPerm) return;
    const id = planPerm.id;
    planPerm = null;
    const list = permLists.get(s1.id)!;
    const idx = list.findIndex((r) => r.id === id);
    const req = idx >= 0 ? list[idx]! : null;
    if (idx >= 0) list.splice(idx, 1);
    emit?.({ type: 'permission.resolved', sessionId: s1.id, id, allow });
    s1.status = list.length > 0 ? 'waiting' : 'running';
    s1.pendingPermissions = list.length;
    bumpSession(s1.id);
    const target = req ? (nodeMaps.get(s1.id)!.get(req.nodeId) ?? root) : root;
    pushEvent(target, 'permission', `ExitPlanMode ${allow ? 'approved' : 'rejected'}${message ? `: “${message}”` : ''}`);
  };

  let askPerm: { id: string } | null = null;
  const resolveAsk = (allow: boolean, message?: string, answers?: Record<string, string>) => {
    if (!askPerm) return;
    const id = askPerm.id;
    askPerm = null;
    const list = permLists.get(s1.id)!;
    const req = list.find((r) => r.id === id) ?? null;
    const idx = list.findIndex((r) => r.id === id);
    if (idx >= 0) list.splice(idx, 1);
    emit?.({ type: 'permission.resolved', sessionId: s1.id, id, allow });
    s1.status = list.length > 0 ? 'waiting' : 'running';
    s1.pendingPermissions = list.length;
    bumpSession(s1.id);
    const nodeMap = nodeMaps.get(s1.id)!;
    const target = req ? (nodeMap.get(req.nodeId) ?? root) : root;
    if (req && target) {
      if (allow && answers && Object.keys(answers).length > 0) {
        pushEvent(target, 'permission', `AskUserQuestion answered: ${Object.entries(answers).map(([k, v]) => `${k} → ${v}`).join('; ')}`);
      } else {
        pushEvent(target, 'permission', `AskUserQuestion ${allow ? 'allowed' : 'denied'}${message ? `: “${message}”` : ''}`);
        if (!allow) toolBack(target, req.tool, 'Permission denied by the user', undefined, true);
      }
    }
  };

  let explore: AgentNode | undefined;
  let fs: AgentNode | undefined;
  let worker: AgentNode | undefined;

  at(300, () => pushEvent(root, 'text', 'Planning the pricing page: research the current repo, then fan out UI and worker tracks.'));
  at(700, () =>
    pushEvent(
      root,
      'text',
      '## Pricing page plan\n\nThe fan-out is live — two subagents plus one worker in parallel:\n\n- `explore` maps the data flow (`ServerEvent` → reducer → tree)\n- `frontend-specialist` builds the tree UI in `dashboard/src/client`\n- the opencode worker does the mechanical renames\n\n```sh\nnpm run build --prefix dashboard\n```\n\nTrack the launch list at https://example.com/pricing-launch — build stays green before the drawer work lands.',
    ),
  );
  at(850, () => pushEvent(root, 'text', `## Rendering showcase

A paragraph with **bold**, _italic_, ~~strike~~, \`inline code\` and a [link](https://example.com/docs).

| Track | Owner | Status | Cost |
| --- | --- | --- | --- |
| Research | \`explore\` | done | $0.04 |
| Tree UI | \`frontend-specialist\` | running | $0.31 |
| Renames | opencode worker | queued | $0.00 |

- [x] Plan the fan-out
- [ ] Land the drawer work
  - nested item one
  - nested item two
    1. deep ordered step

> Keep the build green before merging.

Inline math $e^{i\\pi}+1=0$ and \\(a^2+b^2=c^2\\), then display forms:

$$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$

\\[\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}\\]

\`\`\`ts
export function total(items: { price: number }[]): number {
  // sum the plan prices
  return items.reduce((acc, i) => acc + i.price, 0);
}
\`\`\`

\`\`\`bash
npm run build --prefix dashboard && echo "green"
\`\`\`

\`\`\`mermaid
flowchart LR
  A[Plan] --> B{Fan out}
  B --> C[explore]
  B --> D[frontend]
  C --> E[Merge]
  D --> E
\`\`\`

A claim with a footnote.[^1]

[^1]: The footnote text lives at the bottom.`));
  at(820, () =>
    pushEvent(root, 'user', 'Here is the mockup I mean', {
      detail: 'Here is the mockup I mean',
      images: ['data:image/png;base64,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'],
    }),
  );
  at(600, () =>
    pushEvent(root, 'thinking', 'Thinking through the fan-out', {
      detail: 'Plan: 1) explore maps the data flow, 2) frontend-specialist builds the tree UI, 3) an opencode worker does the mechanical renames. Gate everything on npm run build.',
    }),
  );
  at(900, () => toolCall(root, 'Read', 'dashboard/src/shared/types.ts', '{\n  "file_path": "/home/demo/work/acme-web/dashboard/src/shared/types.ts"\n}'));
  at(1300, () => toolBack(root, 'Read', 'Read 163 lines', 'export type SessionSource = "page" | "terminal";\n… (truncated)'));
  at(1700, () => toolCall(root, 'Read', 'dashboard/package.json'));
  at(2100, () => toolBack(root, 'Read', 'Read 30 lines'));

  // A finished pack install — triggers the amber restart banner above the composer.
  at(2400, () => {
    pushEvent(root, 'tool_use', 'bash install.sh --pack fleet-agents', {
      tool: 'Bash',
      toolUseId: 'mock-pack-1',
      detail: 'bash ~/.fleet/install.sh --pack fleet-agents   # installs planner, reviewer, tester',
    });
    root.toolCounts.Bash = (root.toolCounts.Bash ?? 0) + 1;
    root.costUsd = r4(root.costUsd + 0.002);
    bumpSession(root.sessionId);
    upsertHead(root);
  });
  at(2800, () => {
    pushEvent(root, 'tool_result', 'Installed 3 agents from the pack', { tool: 'Bash', toolUseId: 'mock-pack-1' });
  });

  at(2600, () => {
    explore = spawn(root, 'task-explore', 'subagent', 'explore', 'claude-haiku-4-5-20251001', 'Map the dashboard data flow', 'Trace how ServerEvent reaches the client reducer. List the files involved and the merge rules.');
  });
  at(3000, () => {
    fs = spawn(root, 'task-fs', 'subagent', 'frontend-specialist', 'claude-sonnet-5-5', 'Build the agent tree UI', 'Implement the tree canvas, cards, drawer, composer and new-session dialog. Dark SwarmKit theme, Space Grotesk, hairline borders.');
  });
  at(3400, () => {
    worker = spawn(root, 'task-worker', 'worker', 'agy-task', 'opencode-go/glm-5.3-flash', 'Rename session summary fields', 'Mechanical rename across the server model files; keep the build green.', {
      worker: { lane: 'opencode', slug: 'acme-web' },
    });
  });

  // explore ticks
  at(3800, () => { if (explore) toolCall(explore, 'Grep', 'ServerEvent in src/client'); });
  at(4300, () => { if (explore) toolBack(explore, 'Grep', '9 matches in 4 files'); });
  at(4700, () => { if (explore) toolCall(explore, 'Glob', 'server/**/*.ts'); });
  at(5200, () => { if (explore) toolBack(explore, 'Glob', '14 files'); });
  at(5600, () => { if (explore) toolCall(explore, 'Read', 'src/client/state.ts'); });
  at(6000, () => { if (explore) toolBack(explore, 'Read', 'Read 120 lines'); });
  at(6600, () => {
    if (!explore) return;
    pushEvent(explore, 'text', 'Events flow through EventSource into a reducer keyed by session id, then node id; details are cached per session.');
  });
  at(9800, () => {
    if (!explore) return;
    finishNode(explore, 'Events flow: server emits ServerEvent over SSE; the client reducer merges by session id then node id. Key files: server/index.ts, src/client/state.ts.', 0.004, tu(6800, 900));
  });

  // frontend ticks
  at(4200, () => { if (fs) toolCall(fs, 'Read', 'dashboard/src/client/main.tsx'); });
  at(4700, () => { if (fs) toolBack(fs, 'Read', 'Read 3 lines'); });
  at(5200, () => { if (fs) toolCall(fs, 'Write', 'dashboard/src/client/styles.css'); });
  at(5800, () => { if (fs) toolBack(fs, 'Write', 'Wrote 420 lines'); });
  at(6400, () => { if (fs) toolCall(fs, 'Edit', 'dashboard/src/client/Tree.tsx'); });
  at(7000, () => { if (fs) toolBack(fs, 'Edit', 'Applied 2 hunks'); });
  at(8300, () => {
    if (!fs) return;
    pushEvent(fs, 'thinking', 'Checking the build before the last edits', {
      detail: 'Cards and connectors render; run the build once before the drawer work so regressions surface early.',
    });
  });

  // worker ticks
  at(5200, () => { if (worker) pushEvent(worker, 'system', 'Worktree ready at ../acme-web-worker'); });
  at(6800, () => { if (worker) toolCall(worker, 'Bash', 'git status --short'); });
  at(7200, () => { if (worker) toolBack(worker, 'Bash', 'M 3 files'); });
  at(10_500, () => { if (worker) pushEvent(worker, 'system', 'Applied renames in server/model/*.ts'); });
  at(12_500, () => {
    if (worker) {
      worker.worker = { lane: 'opencode', slug: 'acme-web', ok: true };
      finishNode(worker, 'Renamed 3 files across server/model; build passes.', 0.009, tu(3100, 640));
    }
  });

  // pending permission on the frontend-specialist
  at(8000, () => {
    if (!fs) return;
    const req: PermissionRequest = {
      id: uid('perm'),
      sessionId: s1.id,
      nodeId: fs.id,
      tool: 'Bash',
      input: { command: 'npm run build --prefix dashboard' },
      title: 'Claude wants to run npm run build --prefix dashboard',
      createdAt: Date.now(),
    };
    permLists.get(s1.id)!.push(req);
    emit?.({ type: 'permission.request', request: req });
    s1.status = 'waiting';
    s1.pendingPermissions = 1;
    bumpSession(s1.id);
    const auto = window.setTimeout(() => resolvePermission(true), 6000);
    timers.add(auto);
    pendingPerm = { id: req.id, auto };
  });

  // scripted AskUserQuestion on the main session node (stays open for the user to answer)
  at(18000, () => {
    const req: PermissionRequest = {
      id: uid('perm'),
      sessionId: s1.id,
      nodeId: root.id,
      tool: 'AskUserQuestion',
      input: {
        questions: [
          {
            question: 'Which pricing layout should we ship first?',
            header: 'Layout',
            multiSelect: false,
            options: [
              {
                label: 'Three tiers',
                description: 'Classic three-column pricing with a highlighted middle plan.',
                preview: '<PricingGrid tiers={3} highlight="middle" />\n// monthly $19 / $49 / $99\n// annual saves 20%',
              },
              {
                label: 'Two tiers',
                description: 'Simpler starter/pro split for a faster launch.',
              },
              {
                label: 'Usage-based',
                description: 'Pay per seat with metered overages.',
              },
            ],
          },
          {
            question: 'Which extras should the launch include?',
            header: 'Extras',
            multiSelect: true,
            options: [
              { label: 'FAQ section', description: 'Accordion with the top five questions.' },
              { label: 'Annual toggle', description: 'Monthly/annual switch with savings callout.' },
              { label: 'Testimonials', description: 'Two customer quotes under the grid.' },
            ],
          },
        ],
      },
      title: 'Claude wants to ask a question',
      createdAt: Date.now(),
    };
    permLists.get(s1.id)!.push(req);
    emit?.({ type: 'permission.request', request: req });
    s1.status = 'waiting';
    s1.pendingPermissions = permLists.get(s1.id)!.length;
    bumpSession(s1.id);
    askPerm = { id: req.id };
    const autoAsk = window.setTimeout(() => {
      if (askPerm?.id === req.id) {
        resolveAsk(true, undefined, {
          'Which pricing layout should we ship first?': 'Three tiers',
          'Which extras should the launch include?': 'FAQ section, Annual toggle',
        });
      }
    }, 30000);
    timers.add(autoAsk);
  });

  // scripted ExitPlanMode on the main session node (stays open for the user to decide)
  at(20000, () => {
    const req: PermissionRequest = {
      id: uid('perm'),
      sessionId: s1.id,
      nodeId: root.id,
      tool: 'ExitPlanMode',
      kind: 'plan',
      input: {
        plan: '## Plan: pricing page\n\n1. Add a `PricingGrid` component with three tiers\n2. Wire the annual toggle to `usePricing()`\n3. Cover tier switching with tests\n\n| Step | Owner |\n| --- | --- |\n| Grid | frontend-specialist |\n| Tests | test-writer |\n\nSee [the spec](https://example.com/spec).',
      },
      title: 'Claude wants to exit plan mode',
      createdAt: Date.now(),
    };
    permLists.get(s1.id)!.push(req);
    emit?.({ type: 'permission.request', request: req });
    s1.status = 'waiting';
    s1.pendingPermissions = permLists.get(s1.id)!.length;
    bumpSession(s1.id);
    planPerm = { id: req.id };
  });

  // ---- crowded demo tree: leaf pills, one wrapped audit group, one nested backend ----
  // The lead's direct leaves exercise the compact pill; the audit node (7 leaf-only
  // children) exercises the wrapped grid + group box; backend-specialist under the
  // frontend-specialist keeps a nested (non-leaf) branch in the demo.
  const leafSpecs: Array<[string, string, string, string, string]> = [
    ['task-sc-routes', 'explore', 'claude-haiku-4-5-20251001', 'Survey pricing page routes', 'List the routes and loaders behind /pricing.'],
    ['task-sc-copy', 'explore', 'claude-haiku-4-5-20251001', 'Audit checkout copy', 'Collect every checkout string that mentions price or trial.'],
    ['task-sc-analytics', 'explore', 'claude-haiku-4-5-20251001', 'Map analytics events', 'Find where pricing events are tracked and their payloads.'],
    ['task-sc-tests', 'test-writer', 'claude-sonnet-5-5', 'Cover the new price tiers', 'Add tests for monthly/annual tier switching.'],
    ['task-sc-proof', 'code-proofreader', 'claude-sonnet-5-5', 'Proofread the plan disclosures', 'Review the fine print under each plan card.'],
    ['task-sc-seo', 'seo-worker', 'claude-haiku-4-5-20251001', 'Draft pricing page metadata', 'Write title, description and OG tags for /pricing.'],
    ['task-sc-faq', 'junior-dev', 'claude-haiku-4-5-20251001', 'Scaffold the FAQ section', 'Stub the FAQ accordion with placeholder copy.'],
  ];
  leafSpecs.forEach(([id, agentType, model, desc, prompt], i) => {
    const t0 = 3600 + i * 1400;
    at(t0, () => {
      const n = spawn(root, id, 'subagent', agentType, model, desc, prompt);
      if (agentType === 'test-writer') {
        // One leaf with a denied tool result exercises the amber "N" badge.
        at(500, () => toolCall(n, 'Bash', 'npm run coverage -- --tier'));
        at(900, () => toolBack(n, 'Bash', 'Bash denied by the user', undefined, true));
        at(1600, () => {
          pushEvent(n, 'text', 'Coverage run was denied — asserting from existing fixtures instead.');
        });
        at(2600, () => finishNode(n, 'Tier tests added against fixtures; coverage run denied.', 0.006, tu(4200, 1100)));
      } else if (i >= leafSpecs.length - 2) {
        // Keep the last two leaves running so live pills stay visible.
        at(600, () => toolCall(n, 'Read', `pricing/${agentType === 'seo-worker' ? 'meta.ts' : 'faq.tsx'}`));
        at(1200, () => toolBack(n, 'Read', 'Read 48 lines'));
        at(2000, () => pushEvent(n, 'text', 'Working through the draft.'));
      } else {
        at(500, () => toolCall(n, 'Grep', `${desc} in dashboard/src`));
        at(1000, () => toolBack(n, 'Grep', '4 matches in 2 files'));
        at(2200, () => finishNode(n, `${desc} — done.`, 0.003, tu(3100, 700)));
      }
    });
  });

  // Nested specialist under the frontend-specialist, with two children of its own.
  at(5200, () => {
    if (!fs) return;
    const be = spawn(fs, 'task-backend', 'subagent', 'backend-specialist', 'claude-sonnet-5-5', 'Shape the pricing API', 'Define the plan/tier endpoints the pricing page reads.');
    at(800, () => {
      const m = spawn(be, 'task-be-migrate', 'subagent', 'explore', 'claude-haiku-4-5-20251001', 'Check the plans table', 'Confirm the plans table has the new tier columns.');
      at(800, () => toolCall(m, 'Read', 'server/model/plans.ts'));
      at(1400, () => toolBack(m, 'Read', 'Read 88 lines'));
      at(2600, () => finishNode(m, 'Plans table already carries the tier columns.', 0.002, tu(2400, 500)));
    });
    at(1700, () => {
      const e = spawn(be, 'task-be-endpoint', 'subagent', 'junior-dev', 'claude-haiku-4-5-20251001', 'Stub the tiers endpoint', 'Add GET /api/plans/tiers returning the static tier list.');
      at(800, () => toolCall(e, 'Write', 'server/routes/tiers.ts'));
      at(1400, () => toolBack(e, 'Write', 'Wrote 64 lines'));
    });
  });

  // Audit branch: 7 leaf-only children so the wrapped grid + group box renders.
  at(4200, () => {
    const audit = spawn(root, 'task-audit', 'subagent', 'release-tester', 'claude-sonnet-5-5', 'Audit the release checklist', 'Verify the pricing release against the launch checklist; fan out one checker per item.');
    const checks: Array<[string, string, string]> = [
      ['task-au-links', 'Check every pricing link', 'Click through each plan CTA and confirm the target.'],
      ['task-au-a11y', 'Axe the pricing cards', 'Run axe on the plan cards and record violations.'],
      ['task-au-perf', 'Weigh the pricing bundle', 'Measure the JS added by the pricing route.'],
      ['task-au-copy', 'Spellcheck the plan copy', 'Proof every headline, price and footnote.'],
      ['task-au-i18n', 'Check locale formatting', 'Verify currency formatting in three locales.'],
      ['task-au-dark', 'Screenshot dark mode', 'Capture the pricing page in dark mode.'],
      ['task-au-flags', 'Verify the launch flag', 'Confirm the flag defaults and kill-switch.'],
    ];
    checks.forEach(([id, desc, prompt], i) => {
      const t0 = 4800 + i * 900;
      at(t0, () => {
        const n = spawn(audit, id, 'subagent', 'explore', 'claude-haiku-4-5-20251001', desc, prompt);
        at(500, () => toolCall(n, 'Read', `pricing/checks/${i + 1}.md`));
        at(1000, () => toolBack(n, 'Read', 'Read 32 lines'));
        if (i < checks.length - 1) {
          at(2100, () => finishNode(n, `${desc} — pass.`, 0.002, tu(2200, 400)));
        } else {
          at(1800, () => pushEvent(n, 'text', 'Flag defaults look right; confirming the kill-switch.'));
        }
      });
    });
  });

  // Workers on both lanes plus a failed and a stopped subagent, so the map shows every section.
  // The worker nodes link to the mock worker tasks above by lane + slug.
  const endNode = (n: AgentNode, status: 'error' | 'stopped', text: string) => {
    n.status = status;
    n.endedAt = Date.now();
    n.result = text;
    pushEvent(n, 'system', text);
    upsertHead(n);
  };
  at(6200, () => {
    const w = spawn(root, 'task-w-docs', 'worker', 'agy-task', 'gemini-3.8-flash-high', 'agy worker docs-refresh (gemini-3.8-flash-high)', 'Refresh the README against the current build.\nKeep the diff small.', {
      worker: { lane: 'agy', slug: 'docs-refresh' },
    });
    at(1500, () => finishNode(w, 'Docs refreshed; no regressions found.', 0.004, tu(2600, 520)));
  });
  at(6600, () => {
    const w = spawn(root, 'task-w-migrate', 'worker', 'agy-task', 'gemini-3.8-flash', 'agy worker flaky-migrate (gemini-3.8-flash)', '', {
      worker: { lane: 'agy', slug: 'flaky-migrate' },
    });
    at(1600, () => endNode(w, 'error', 'Migration aborted: the user denied a run of shell commands.'));
  });
  at(7000, () => {
    const w = spawn(root, 'task-w-lint', 'worker', 'opencode-task', 'opencode-go/muse-spark-1.3-contributor', 'opencode worker lint-sweep (opencode-go/muse-spark-1.3-contributor)', 'Sweep the client for unused exports and fix lint warnings.', {
      worker: { lane: 'opencode', slug: 'lint-sweep' },
    });
    at(1200, () => finishNode(w, 'Removed 6 unused exports.', 0.003, tu(1800, 400)));
  });
  at(7400, () => {
    const w = spawn(root, 'task-w-probe', 'worker', 'agy-task', 'gemini-3.8-flash-high', 'agy worker probe-agent (gemini-3.8-flash-high)', 'Probe the agent gate: ask for a file outside the repo and report how it answers.', {
      worker: { lane: 'agy', slug: 'probe-agent' },
    });
    at(900, () => toolCall(w, 'Read', 'gate/schema.json'));
  });
  at(7800, () => {
    const a = spawn(root, 'task-sc-secaudit', 'subagent', 'security-auditor', 'claude-opus-5-5', 'Audit the pricing webhook handler', 'Review signature checks and replay protection on the billing webhook.');
    at(900, () => toolCall(a, 'Read', 'server/routes/billing-webhook.ts'));
    at(1700, () => endNode(a, 'error', 'Review failed: the webhook secret is not configured in this environment.'));
  });
  at(8200, () => {
    const t = spawn(root, 'task-sc-i18n', 'subagent', 'general-purpose', 'claude-haiku-4-5-20251001', 'Translate the plan copy to Swedish', 'Translate every plan headline and footnote to Swedish.');
    at(900, () => toolCall(t, 'Edit', 'pricing/copy.sv.json'));
    at(1600, () => endNode(t, 'stopped', 'Stopped by the user.'));
  });

  // ---- demo keep-alive: the landing page's "Running now" must never go empty ----
  // The script above finishes s1 (~7s) and the worker node (~12.5s). This chained
  // heartbeat restores s1/root to running when the script ends and keeps the first
  // opencode worker running with a ticking elapsedS, so the static demo always feels
  // alive. Everything goes through at()/clearAll(), so a user stop() still halts it,
  // and nothing here touches the network.
  const keepAlive = () => {
    at(9000, () => {
      const r = nodeMaps.get(s1.id)?.get('root');
      if (s1.status === 'done' || s1.status === 'stopped' || (r && (r.status === 'done' || r.status === 'stopped'))) {
        s1.status = 'running';
        s1.pendingPermissions = 0;
        s1.resumable = false;
        if (r) {
          r.status = 'running';
          r.endedAt = undefined;
          r.result = undefined;
          pushEvent(r, 'text', 'Demo loop: replaying the scripted run — nothing actually executes.');
          upsertHead(r);
        }
        bumpSession(s1.id);
      } else if (r && (r.status === 'running' || r.status === 'waiting')) {
        pushEvent(r, 'text', 'Demo heartbeat: scripted activity continues.');
        bumpSession(s1.id);
      }
      const w = workerTasks[0];
      if (w.lane === 'opencode') {
        if (w.state !== 'running') {
          w.state = 'running';
          delete w.endedAt;
        }
        w.elapsedS += 9;
        emit?.({ type: 'workers.update', workers: workerTasks.map((t) => ({ ...t, toolCounts: { ...t.toolCounts } })) });
      }
      keepAlive();
    });
  };
  keepAlive();

  // ---- backend surface ----

  const mockUsage: UsageReport = {
    claude: {
      available: true,
      asOf: new Date(base).toISOString(),
      subscription: 'max',
      source: 'probe',
      fiveHour: { utilization: 42, resetsAt: new Date(base + 1_800_000).toISOString() },
      sevenDay: { utilization: 18, resetsAt: new Date(base + 40_000_000).toISOString() },
      sevenDayOpus: { utilization: 11, resetsAt: new Date(base + 40_000_000).toISOString() },
    },
    opencode: {
      available: true,
      asOf: new Date(base).toISOString(),
      windows: [
        { days: 1, tokens: 184_000, costUsd: 0.34 },
        { days: 7, tokens: 1_120_000, costUsd: 2.11 },
        { days: 30, tokens: 3_450_000, costUsd: 6.4 },
      ],
      limits: [
        { window: 'rolling', utilization: 34, resetsAt: new Date(base + 2 * 3_600_000).toISOString(), limited: false },
        { window: 'weekly', utilization: 61, resetsAt: new Date(base + 3 * 86_400_000).toISOString(), limited: false },
        { window: 'monthly', utilization: 12, resetsAt: new Date(base + 20 * 86_400_000).toISOString(), limited: false },
      ],
    },
    agy: {
      available: true,
      asOf: new Date(base).toISOString(),
      windows: [
        { days: 1, tokens: 96_000, runs: 5, stopped: 1 },
        { days: 7, tokens: 640_000, runs: 23, stopped: 4 },
      ],
      limits: [
        { group: 'Gemini', window: '5h', utilization: 12, resetsAt: new Date(base + 4 * 3_600_000).toISOString() },
        { group: 'Gemini', window: 'weekly', utilization: 31, resetsAt: new Date(base + 3 * 86_400_000).toISOString() },
        { group: 'Claude/GPT', window: '5h', utilization: 0, resetsAt: new Date(base + 5 * 3_600_000).toISOString() },
        { group: 'Claude/GPT', window: 'weekly', utilization: 8, resetsAt: new Date(base + 4 * 86_400_000).toISOString() },
      ],
    },
  };

  const detail = (id: string): SessionDetail => {
    const s = sessions.get(id);
    const map = nodeMaps.get(id);
    if (!s || !map) throw new Error(`mock: unknown session ${id}`);
    return {
      ...s,
      nodes: Array.from(map.values()).map((n) => ({
        ...n,
        events: n.events.slice(-500).map((e) => ({ ...e })),
        tokens: { ...n.tokens },
        toolCounts: { ...n.toolCounts },
        worker: n.worker ? { ...n.worker } : undefined,
      })),
      permissions: (permLists.get(id) ?? []).map((p) => ({ ...p, input: { ...p.input } })),
    };
  };

  let mockStars = ['/home/demo/work/acme-web'];

  const backend: FleetBackend = {
    sessions: () => Promise.resolve(Array.from(sessions.values()).map((s) => ({ ...s })).sort((a, b) => b.updatedAt - a.updatedAt)),
    detail: (id) => Promise.resolve(detail(id)),
    git: (id) => {
      const git = gitInfo.get(id);
      return Promise.resolve(git ? { git: { ...git } } : {});
    },
    artifacts: (id) => {
      const a = artifactsFor.get(id);
      return Promise.resolve(a ? { published: a.published.map((f) => ({ ...f })), written: a.written.map((f) => ({ ...f })) } : { published: [], written: [] });
    },
    start: (body: StartSessionBody) => {
      const now = Date.now();
      const id = uid('page');
      const title = body.prompt.split('\n')[0].slice(0, 120) || 'New session';
      const runtime = body.runtime ?? 'claude';
      // Claude without a model: the server's triage picks it (here by keyword, after a short wait).
      const triaged = runtime === 'claude' && !body.model;
      const triage: TriageInfo | undefined = triaged
        ? /typo|rename|pdf/i.test(body.prompt)
          ? { level: 'trivial', reason: 'small mechanical edit', source: 'model' }
          : { level: 'hard', reason: 'multi-step change across files', source: 'model' }
        : undefined;
      const model = triage ? (triage.level === 'hard' ? 'claude-opus-5-5' : 'claude-sonnet-5-5') : body.model;
      const s: SessionSummary = {
        id,
        source: 'page',
        project: body.cwd.split('/').filter(Boolean).pop() ?? body.cwd,
        cwd: body.cwd,
        title,
        status: 'running',
        startedAt: now,
        updatedAt: now,
        costUsd: 0,
        agent: body.agent,
        model,
        ...(triage ? { triage } : {}),
        nodeCount: 1,
        pendingPermissions: 0,
        resumable: false,
        runtime,
      };
      sessions.set(id, s);
      nodeMaps.set(id, new Map());
      permLists.set(id, []);
      const n: AgentNode = {
        id: 'root',
        sessionId: id,
        parentId: null,
        kind: 'main',
        agentType: runtime === 'claude' ? (body.agent ?? 'main') : 'lead-dev-hybrid',
        model,
        description: title,
        prompt: body.prompt,
        status: 'running',
        startedAt: now,
        costUsd: 0,
        tokens: tu(0, 0, 0, 0),
        toolCounts: {},
        events: [
          {
            id: uid('ev'),
            ts: now,
            kind: 'user',
            summary: body.prompt.split('\n')[0],
            detail: body.prompt,
            ...(toDataUrls(body.images) ? { images: toDataUrls(body.images)! } : {}),
          },
        ],
        lastActivity: body.prompt.split('\n')[0],
      };
      nodeMaps.get(id)!.set('root', n);
      emit?.({ type: 'session.upsert', session: { ...s } });
      upsertHead(n);
      at(2000, () => {
        if (n.status === 'running') pushEvent(n, 'text', 'Mock session started — this is a scripted demo reply.');
      });
      at(4500, () => {
        if (n.status === 'running') finishNode(n, 'Scripted demo session complete.', 0.003, tu(900, 210));
      });
      return Promise.resolve({ sessionId: id } satisfies StartSessionResponse);
    },
    send: (sessionId, text, images, files) => {
      const map = nodeMaps.get(sessionId);
      const s = sessions.get(sessionId);
      if (!map || !s) return Promise.reject(new Error('mock: unknown session'));
      if (s.source !== 'page') return Promise.reject(new Error('Terminal sessions are read-only'));
      const n = map.get('root');
      if (!n) return Promise.reject(new Error('mock: no root'));
      // opencode/agy leads read a mid-turn message only after the turn ends: show it queued, then release it.
      const queued = s.runtime !== undefined && s.runtime !== 'claude' && n.status === 'running';
      const sent = pushEvent(n, 'user', text.split('\n')[0], {
        detail: text,
        ...(queued ? { queued: true } : {}),
        ...(toDataUrls(images) ? { images: toDataUrls(images)! } : {}),
        ...(files?.length ? { files: files.map((f) => f.name) } : {}),
      });
      if (queued) {
        at(4000, () => {
          delete sent.queued;
          emit?.({ type: 'node.event', sessionId, nodeId: n.id, event: { ...sent } });
        });
      }
      n.status = 'running';
      n.endedAt = undefined;
      n.result = undefined;
      upsertHead(n);
      s.status = 'running';
      s.resumable = false;
      bumpSession(sessionId);
      at(1400, () => {
        if (n.status === 'running') pushEvent(n, 'text', 'On it — scripted reply from the mock fleet.');
      });
      at(3000, () => {
        if (n.status === 'running') {
          n.status = 'done';
          n.endedAt = Date.now();
          n.result = 'Scripted reply recorded.';
          pushEvent(n, 'result', 'Scripted reply recorded.');
          upsertHead(n);
          s.status = 'done';
          s.resumable = true;
          bumpSession(sessionId);
        }
      });
      return Promise.resolve({ ok: true });
    },
    interrupt: (sessionId) => {
      const map = nodeMaps.get(sessionId);
      const s = sessions.get(sessionId);
      if (!map || !s) return Promise.reject(new Error('mock: unknown session'));
      const n = map.get('root');
      if (n && (n.status === 'running' || n.status === 'waiting')) {
        n.status = 'idle';
        upsertHead(n);
      }
      s.status = 'idle';
      bumpSession(sessionId);
      return Promise.resolve({ ok: true });
    },
    terminalMessage: (sessionId, text) => {
      const map = nodeMaps.get(sessionId);
      const s = sessions.get(sessionId);
      if (!map || !s || s.source !== 'terminal') {
        return Promise.reject(new Error('mock: no terminal session'));
      }
      if (s.terminal?.busy) return Promise.reject(new ApiError(409, 'busy in terminal'));
      const n = map.get('root');
      if (n) {
        pushEvent(n, 'user', text.split('\n')[0], { detail: text });
        at(1600, () => {
          if (n.status !== 'running') pushEvent(n, 'text', 'Pasted into the terminal pane (mock).');
        });
      }
      bumpSession(sessionId);
      return Promise.resolve({ ok: true });
    },
    stop: (sessionId) => {
      const map = nodeMaps.get(sessionId);
      const s = sessions.get(sessionId);
      if (!map || !s) return Promise.reject(new Error('mock: unknown session'));
      clearAll();
      const now = Date.now();
      for (const n of map.values()) {
        if (n.status === 'running' || n.status === 'waiting' || n.status === 'idle') {
          n.status = 'stopped';
          n.endedAt = now;
          pushEvent(n, 'system', 'Session stopped by the user.');
          upsertHead(n);
        }
      }
      s.status = 'stopped';
      s.pendingPermissions = 0;
      s.resumable = true;
      pendingPerm = null;
      askPerm = null;
      planPerm = null;
      permLists.get(sessionId)?.splice(0);
      bumpSession(sessionId);
      return Promise.resolve({ ok: true });
    },
    decide: (permissionId, allow, message, answers) => {
      const termList = permLists.get(t5.id)!;
      const termIdx = termList.findIndex((r) => r.id === permissionId);
      if (termIdx >= 0) {
        termList.splice(termIdx, 1);
        emit?.({ type: 'permission.resolved', sessionId: t5.id, id: permissionId, allow });
        t5.pendingPermissions = termList.length;
        t5.status = termList.length > 0 ? 'waiting' : 'running';
        bumpSession(t5.id);
        return Promise.resolve({ ok: true });
      }
      if (pendingPerm?.id === permissionId) resolvePermission(allow, message, answers);
      else if (askPerm?.id === permissionId) resolveAsk(allow, message, answers);
      else if (planPerm?.id === permissionId) resolvePlan(allow, message);
      return Promise.resolve({ ok: true });
    },
    agents: (_cwd) =>
      Promise.resolve({
        agents: [
          { name: 'lead-dev-hybrid', description: 'Plans and fans work out to a swarm', scope: 'user' },
          { name: 'explore', description: 'Fast read-only codebase scout', scope: 'user' },
          { name: 'frontend-specialist', description: 'UI implementation specialist', scope: 'project' },
        ],
      } satisfies AgentsResponse),
    cwds: () =>
      Promise.resolve([
        '/home/demo/work/acme-web',
        '/home/demo/work/docs-site',
        '/home/demo/swarmkit/cli',
      ]),
    dirs: (rawPath, hidden) => {
      const path = rawPath && rawPath.trim() ? rawPath.trim() : MOCK_HOME;
      const entries = dirTree.get(path) ?? [];
      const parent = path === MOCK_HOME ? undefined : path.slice(0, path.lastIndexOf('/')) || undefined;
      const listing: DirListing = {
        path,
        parent,
        entries: entries
          .filter((e) => hidden || !e.name.startsWith('.'))
          .map((e) => ({ ...e })),
      };
      return Promise.resolve(listing);
    },
    mkdir: (parent, rawName) => {
      const name = rawName.trim();
      if (!name || name.startsWith('.') || /[/\\]/.test(name)) return Promise.reject(new Error('invalid folder name'));
      const siblings = dirTree.get(parent) ?? [];
      if (siblings.some((e) => e.name === name)) return Promise.reject(new Error('a folder with that name already exists'));
      const path = `${parent}/${name}`;
      dirTree.set(parent, [...siblings, { name, path, isGitRepo: false }].sort((a, b) => a.name.localeCompare(b.name)));
      dirTree.set(path, []);
      return Promise.resolve({ path });
    },
    stars: () => Promise.resolve([...mockStars]),
    setStar: (path, starred) => {
      const clean = path.trim();
      mockStars = starred
        ? (mockStars.includes(clean) ? mockStars : [...mockStars, clean])
        : mockStars.filter((s) => s !== clean);
      return Promise.resolve([...mockStars]);
    },
    secrets: (cwd) =>
      Promise.resolve({
        project: cwd,
        names: [...(mockSecrets.get(cwd) ?? new Map<string, number>())]
          .map(([name, updatedAt]) => ({ name, updatedAt }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      }),
    putSecret: ({ cwd, name, value }) => {
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) {
        return Promise.reject(new ApiError(400, 'name must be 1-64 characters: A-Z, 0-9 and _, starting with a letter'));
      }
      if (isReservedSecretName(name)) return Promise.reject(new ApiError(400, 'that name is reserved for the environment'));
      if (value.length === 0) return Promise.reject(new ApiError(400, 'value must be a non-empty string'));
      if (new TextEncoder().encode(value).length > 8 * 1024) {
        return Promise.reject(new ApiError(400, 'value is too large (max 8 KB)'));
      }
      // Only the name and time are kept; the demo never holds the value.
      const names = mockSecrets.get(cwd) ?? new Map<string, number>();
      names.set(name, Date.now());
      mockSecrets.set(cwd, names);
      return Promise.resolve(undefined);
    },
    deleteSecret: ({ cwd, name }) => {
      mockSecrets.get(cwd)?.delete(name);
      return Promise.resolve(undefined);
    },
    workers: () =>
      Promise.resolve(workerTasks.map((t) => ({ ...t, toolCounts: { ...t.toolCounts } }))),
    workerLog: (lane, repo, slug) => {
      const t = workerTasks.find((w) => w.lane === lane && w.repo === repo && w.slug === slug);
      if (!t) return Promise.reject(new ApiError(404, 'worker log not found'));
      return Promise.resolve({ lines: workerLogLines(t) });
    },
    usage: () => Promise.resolve<UsageReport>(mockUsage),
    runtimes: () => Promise.resolve({ claude: true, opencode: true, agy: true }),
    remoteControls: () => Promise.resolve(mockRemoteControls.map((r) => ({ ...r }))),
    presence: () => Promise.resolve({ ok: true }),
    // Push is hidden in mock/demo mode; these only keep the FleetBackend surface complete.
    pushKey: () => Promise.resolve({ publicKey: '' }),
    pushStatus: () => Promise.resolve({ subscribed: false }),
    pushSubscribe: () => Promise.resolve({ ok: true }),
    pushUnsubscribe: () => Promise.resolve({ ok: true }),
    pushTest: () => Promise.resolve({ ok: true, result: 'ok' }),
    commands: () =>
      Promise.resolve<CommandsResponse>({
        commands: [
          { name: 'compact', description: 'Compact the conversation history to free context.' },
          { name: 'review', argumentHint: '<path>', description: 'Review the given file or directory.' },
          { name: 'delegate-implementation', description: 'Hand a plan to a worker for implementation.' },
          { name: 'frontend-quality', description: 'Check frontend code against quality guidelines.' },
        ],
      }),
    resume: (sessionId, body: ResumeSessionBody) => {
      const s = sessions.get(sessionId);
      const map = nodeMaps.get(sessionId);
      if (!s || !map) return Promise.reject(new ApiError(404, 'session not found'));
      if (body.fork) {
        // Continue as a copy: a new page session; the terminal source is untouched.
        const id = uid('page');
        const now = Date.now();
        const copy: SessionSummary = {
          ...s,
          id,
          source: 'page',
          status: 'running',
          startedAt: now,
          updatedAt: now,
          costUsd: 0,
          nodeCount: 1,
          pendingPermissions: 0,
          resumable: false,
          terminal: undefined,
        };
        sessions.set(id, copy);
        permLists.set(id, []);
        nodeMaps.set(id, new Map());
        const n: AgentNode = {
          id: 'root',
          sessionId: id,
          parentId: null,
          kind: 'main',
          agentType: s.agent ?? 'main',
          model: body.model ?? s.model,
          description: s.title,
          prompt: body.text,
          status: 'running',
          startedAt: now,
          costUsd: 0,
          tokens: tu(0, 0, 0, 0),
          toolCounts: {},
          events: [{ id: uid('ev'), ts: now, kind: 'user', summary: body.text.split('\n')[0], detail: body.text }],
          lastActivity: body.text.split('\n')[0],
        };
        nodeMaps.get(id)!.set('root', n);
        emit?.({ type: 'session.upsert', session: { ...copy } });
        upsertHead(n);
        at(1800, () => {
          if (n.status === 'running') pushEvent(n, 'text', 'Continuing the copy — scripted mock reply.');
        });
        at(3600, () => {
          if (n.status === 'running') finishNode(n, 'Copy continued and finished (mock).', 0.012, tu(2400, 700));
        });
        return Promise.resolve({ sessionId: id } satisfies StartSessionResponse);
      }
      const root = map.get('root');
      if (s.status === 'running' || s.status === 'waiting') {
        return Promise.reject(new ApiError(409, 'This session is still active in a terminal'));
      }
      // Terminal resume becomes page-owned; the same session id keeps its transcript.
      s.source = 'page';
      s.status = 'running';
      s.resumable = false;
      if (body.model) {
        s.model = body.model;
        if (root) root.model = body.model;
      }
      if (root) {
        root.status = 'running';
        root.endedAt = undefined;
        root.result = undefined;
        pushEvent(root, 'user', body.text.split('\n')[0], {
          detail: body.text,
          ...(toDataUrls(body.images) ? { images: toDataUrls(body.images)! } : {}),
        });
        upsertHead(root);
        at(1800, () => {
          if (root.status === 'running') pushEvent(root, 'text', 'Continuing — scripted mock reply.');
        });
        at(3600, () => {
          if (root.status === 'running') finishNode(root, 'Continued and finished (mock).', 0.012, tu(2400, 700));
        });
      }
      bumpSession(sessionId);
      return Promise.resolve({ sessionId } satisfies StartSessionResponse);
    },
    restart: (sessionId, text) => {
      const s = sessions.get(sessionId);
      const map = nodeMaps.get(sessionId);
      if (!s || !map) return Promise.reject(new ApiError(404, 'session not found'));
      if (s.source !== 'page') return Promise.reject(new ApiError(400, 'Only page-owned sessions can be restarted'));
      const root = map.get('root');
      s.status = text ? 'running' : 'idle';
      s.resumable = false;
      if (root) {
        root.status = text ? 'running' : 'idle';
        root.endedAt = undefined;
        root.result = undefined;
        if (text) {
          pushEvent(root, 'user', text.split('\n')[0], { detail: text });
          at(2400, () => {
            if (root.status === 'running') finishNode(root, 'Restarted and finished (mock).', 0.012, tu(2400, 700));
          });
        }
        upsertHead(root);
      }
      bumpSession(sessionId);
      return Promise.resolve({ sessionId });
    },
    connect(onEvent, onStatus) {
      emit = onEvent;
      onStatus(true);
      emit({ type: 'hello', sessions: Array.from(sessions.values()).map((s) => ({ ...s })) });
      emit({ type: 'workers.update', workers: workerTasks.map((t) => ({ ...t, toolCounts: { ...t.toolCounts } })) });
      upsertHead(root);
      return () => clearAll();
    },
  };

  // The real server waits on the model triage (5-15 s) before a Claude session without a model starts.
  // ?startDelay=<ms> stretches the wait (to look at the pending chat); ?startFail makes it fail.
  const query = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
  const startDelay = Number(query.get('startDelay')) || 1500;
  const startNow = backend.start;
  backend.start = (body) =>
    (body.runtime ?? 'claude') === 'claude' && !body.model
      ? new Promise((resolve, reject) =>
          at(startDelay, () => (query.has('startFail') ? reject(new Error('mock: triage failed')) : startNow(body).then(resolve, reject))),
        )
      : startNow(body);
  return backend;
}
