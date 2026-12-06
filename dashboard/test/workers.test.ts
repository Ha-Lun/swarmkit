import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTree, applyMessage } from '../server/model/reducer.ts';
import type { AgentNode } from '../src/shared/types.ts';
import { parseWorkerCommand, parseWorkerResumeCommand, pollWorkers, repoKeyOf } from '../server/model/workers.ts';

function opencodeWorkerNode(id: string, slug: string): AgentNode {
  return {
    id,
    sessionId: 'wtest',
    parentId: 'root',
    kind: 'worker',
    agentType: 'opencode-task',
    status: 'running',
    startedAt: Date.now(),
    costUsd: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    toolCounts: {},
    events: [],
    worker: { lane: 'opencode', slug },
  };
}

function agyWorkerNode(id: string, slug: string): AgentNode {
  return {
    id,
    sessionId: 'wtest',
    parentId: 'root',
    kind: 'worker',
    agentType: 'agy-task',
    status: 'running',
    startedAt: Date.now(),
    costUsd: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    toolCounts: {},
    events: [],
    worker: { lane: 'agy', slug },
  };
}

describe('parseWorkerCommand', () => {
  it('parses an opencode-task command with agent and model flags', () => {
    const parsed = parseWorkerCommand('opencode-task start fleet-ui --agent frontend-specialist --model opencode-go/glm-5.3-flash -');
    expect(parsed).toBeDefined();
    expect(parsed!.lane).toBe('opencode');
    expect(parsed!.slug).toBe('fleet-ui');
    expect(parsed!.agent).toBe('frontend-specialist');
    expect(parsed!.model).toBe('opencode-go/glm-5.3-flash');
    // The trailing '-' means "read the prompt from stdin": no inline prompt.
    expect(parsed!.prompt).toBeUndefined();
  });

  // Only the command line BEFORE the prompt is parsed: the heredoc/quoted prompt text is
  // not a flag source, and a quoted --setup value cannot leak e.g. --model into the parse.
  const SETUP_HEREDOC =
    'cd /home/ha-lun/opencode-config && opencode-task start fleet-model ' +
    '--agent backend-specialist --timeout 45m --setup "npm ci --prefix dashboard --no-audit --no-fund" ' +
    "--wait - <<'EOF'\n--model opencode-go/mimo-v2.6-pro  (this is the PROMPT, not a flag)\nEOF";

  it('parses the setup+heredoc command from the command line only', () => {
    const parsed = parseWorkerCommand(SETUP_HEREDOC);
    expect(parsed).toEqual({
      lane: 'opencode',
      slug: 'fleet-model',
      agent: 'backend-specialist',
      prompt: '--model opencode-go/mimo-v2.6-pro  (this is the PROMPT, not a flag)',
    });
  });

  it('takes --model before a quoted prompt and keeps the quoted prompt intact', () => {
    const parsed = parseWorkerCommand('agy-task start p1 --model gemini-3.8-flash "do X --model y"');
    expect(parsed).toBeDefined();
    expect(parsed!.lane).toBe('agy');
    expect(parsed!.slug).toBe('p1');
    expect(parsed!.model).toBe('gemini-3.8-flash');
    expect(parsed!.agent).toBeUndefined();
    expect(parsed!.prompt).toBe('do X --model y');
  });

  it('never matches a resume command: only start creates a worker node', () => {
    expect(parseWorkerCommand('opencode-task resume fleet-server --wait keep going')).toBeUndefined();
    expect(parseWorkerCommand("agy-task resume fleet-core <<'EOF'\nprompt\nEOF")).toBeUndefined();
  });

  it('parses an agy-task command with a heredoc prompt', () => {
    const command = "agy-task start fleet-core <<'EOF'\nDo worker things now\nEOF";
    const parsed = parseWorkerCommand(command);
    expect(parsed).toBeDefined();
    expect(parsed!.lane).toBe('agy');
    expect(parsed!.slug).toBe('fleet-core');
    expect(parsed!.prompt).toBe('Do worker things now');
    expect(parsed!.model).toBeUndefined();
    expect(parsed!.agent).toBeUndefined();
  });

  it('returns undefined for unrelated commands', () => {
    expect(parseWorkerCommand('echo hi && npm test')).toBeUndefined();
    expect(parseWorkerCommand('')).toBeUndefined();
  });
});

describe('parseWorkerResumeCommand', () => {
  it('parses resume commands for both lanes', () => {
    expect(parseWorkerResumeCommand('opencode-task resume fleet-server --wait keep going')).toEqual({
      lane: 'opencode',
      slug: 'fleet-server',
    });
    expect(parseWorkerResumeCommand("agy-task resume fleet-core <<'EOF'\nprompt\nEOF")).toEqual({
      lane: 'agy',
      slug: 'fleet-core',
    });
    // Same shape as start: prefixed/compound command lines work too.
    expect(parseWorkerResumeCommand('cd /repo && agy-task resume fleet-core')).toEqual({ lane: 'agy', slug: 'fleet-core' });
  });

  it('returns undefined for start commands and unrelated text', () => {
    expect(parseWorkerResumeCommand('agy-task start fleet-core')).toBeUndefined();
    expect(parseWorkerResumeCommand("opencode-task start fleet-core <<'EOF'\nwork\nEOF")).toBeUndefined();
    expect(parseWorkerResumeCommand('echo resume nothing here')).toBeUndefined();
    expect(parseWorkerResumeCommand('')).toBeUndefined();
  });
});

describe('pollWorkers', () => {
  let dir: string;
  let oldAgy: string | undefined;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fleet-workers-'));
    oldAgy = process.env.AGY_TASK_DIR;
    process.env.AGY_TASK_DIR = dir;
    await mkdir(join(dir, 'repo-x', 'fleet-core'), { recursive: true });
    await mkdir(join(dir, 'repo-x', 'fleet-ui'), { recursive: true });
    await writeFile(join(dir, 'repo-x', 'fleet-core', 'result.json'), JSON.stringify({ ok: true, response: 'worker finished the job' }));
    await writeFile(join(dir, 'repo-x', 'fleet-ui', 'result.json'), JSON.stringify({ ok: false, stopped_by: 'timeout' }));
  });

  afterAll(async () => {
    if (oldAgy === undefined) delete process.env.AGY_TASK_DIR;
    else process.env.AGY_TASK_DIR = oldAgy;
    await rm(dir, { recursive: true, force: true });
  });

  it('marks a successful worker done with its response as result', async () => {
    const tree = createTree('wtest', { startedAt: Date.now() });
    tree.nodes.set('w1', agyWorkerNode('w1', 'fleet-core'));
    const events = await pollWorkers(tree);
    const node = tree.nodes.get('w1')!;
    expect(node.status).toBe('done');
    expect(node.endedAt).toBeDefined();
    expect(node.worker!.ok).toBe(true);
    expect(node.result).toBe('worker finished the job');
    expect(events.some((e) => e.type === 'node.upsert' && (e as { node: { id: string } }).node.id === 'w1')).toBe(true);

    // Polling again changes nothing: the node is no longer running.
    expect(await pollWorkers(tree)).toEqual([]);
  });

  it('marks a failed worker as error and keeps stopped_by', async () => {
    const tree = createTree('wtest', { startedAt: Date.now() });
    tree.nodes.set('w2', agyWorkerNode('w2', 'fleet-ui'));
    const events = await pollWorkers(tree);
    const node = tree.nodes.get('w2')!;
    expect(node.status).toBe('error');
    expect(node.worker!.ok).toBe(false);
    expect(node.worker!.stoppedBy).toBe('timeout');
    expect(events.length).toBeGreaterThan(0);
  });

  it('ignores workers whose lane dir does not exist yet', async () => {
    const tree = createTree('wtest', { startedAt: Date.now() });
    tree.nodes.set('w3', agyWorkerNode('w3', 'no-such-slug'));
    expect(await pollWorkers(tree)).toEqual([]);
    expect(tree.nodes.get('w3')!.status).toBe('running');
  });

  it('polls opencode workers from OPENCODE_TASK_DIR', async () => {
    const dir2 = await mkdtemp(join(tmpdir(), 'fleet-opencode-'));
    const old = process.env.OPENCODE_TASK_DIR;
    process.env.OPENCODE_TASK_DIR = dir2;
    try {
      await mkdir(join(dir2, 'repo-y', 'fleet-oc'), { recursive: true });
      await writeFile(join(dir2, 'repo-y', 'fleet-oc', 'result.json'), JSON.stringify({ ok: true, changes: 'edited two files' }));
      const tree = createTree('wtest', { startedAt: Date.now() });
      tree.nodes.set('w4', opencodeWorkerNode('w4', 'fleet-oc'));
      await pollWorkers(tree);
      const node = tree.nodes.get('w4')!;
      expect(node.status).toBe('done');
      expect(node.result).toBe('edited two files');
    } finally {
      if (old === undefined) delete process.env.OPENCODE_TASK_DIR;
      else process.env.OPENCODE_TASK_DIR = old;
      await rm(dir2, { recursive: true, force: true });
    }
  });

  it('fills model/agent from opts.json of the newest matching task dir', async () => {
    const dir2 = await mkdtemp(join(tmpdir(), 'fleet-opts-'));
    const old = process.env.OPENCODE_TASK_DIR;
    process.env.OPENCODE_TASK_DIR = dir2;
    try {
      await mkdir(join(dir2, 'repo-z', 'fleet-opts'), { recursive: true });
      await writeFile(join(dir2, 'repo-z', 'fleet-opts', 'result.json'), JSON.stringify({ ok: true, response: 'patched the routes' }));
      await writeFile(join(dir2, 'repo-z', 'fleet-opts', 'opts.json'), JSON.stringify({ model: 'opencode-go/mimo-v2.6-flash', effort: 'high', agent: 'backend-specialist' }));
      const tree = createTree('wtest', { startedAt: Date.now() });
      const node = opencodeWorkerNode('w5', 'fleet-opts'); // no --model in the command line
      tree.nodes.set('w5', node);
      await pollWorkers(tree);
      expect(node.status).toBe('done');
      expect(node.model).toBe('opencode-go/mimo-v2.6-flash');
      expect(node.worker!.model).toBe('opencode-go/mimo-v2.6-flash');
      expect(node.worker!.agent).toBe('backend-specialist');
    } finally {
      if (old === undefined) delete process.env.OPENCODE_TASK_DIR;
      else process.env.OPENCODE_TASK_DIR = old;
      await rm(dir2, { recursive: true, force: true });
    }
  });

  // --- findings -----------------------------------------------------------

  it('matches the worker repo by git root: the same slug in two repos resolves to the right one', async () => {
    const dir2 = await mkdtemp(join(tmpdir(), 'fleet-repos-'));
    const home = join(dir2, 'home');
    // Two independent git roots with distinct repo keys. projectB was touched later,
    // so a repo-agnostic scan would pick ITS result for the shared slug.
    const rootA = join(home, 'alpha');
    const rootB = join(home, 'beta');
    await mkdir(join(rootA, '.git'), { recursive: true });
    await mkdir(join(rootB, '.git'), { recursive: true });
    await mkdir(join(rootA, 'deep', 'nested'), { recursive: true }); // the session cwd
    const keyA = repoKeyOf(rootA);
    const keyB = repoKeyOf(rootB);
    expect(keyA).not.toBe(keyB);

    const old = process.env.AGY_TASK_DIR;
    process.env.AGY_TASK_DIR = dir2;
    try {
      await mkdir(join(dir2, keyA, 'shared-slug'), { recursive: true });
      await mkdir(join(dir2, keyB, 'shared-slug'), { recursive: true });
      await writeFile(join(dir2, keyA, 'shared-slug', 'result.json'), JSON.stringify({ ok: true, response: 'from repo alpha' }));
      await writeFile(join(dir2, keyB, 'shared-slug', 'result.json'), JSON.stringify({ ok: false, stopped_by: 'wrong repo' }));
      const tree = createTree('wtest', { startedAt: Date.now() });
      tree.cwd = join(rootA, 'deep', 'nested'); // walk-up finds rootA/.git
      tree.nodes.set('wA', agyWorkerNode('wA', 'shared-slug'));
      await pollWorkers(tree);
      const node = tree.nodes.get('wA')!;
      expect(node.status).toBe('done'); // the alpha result: the beta result is never consulted
      expect(node.worker!.ok).toBe(true);
      expect(node.result).toBe('from repo alpha');

      // A `cd <dir> &&` prefix in the command works without a session cwd too.
      const tree2 = createTree('wtest', { startedAt: Date.now() });
      tree2.nodes.set('wB', agyWorkerNode('wB', 'shared-slug'));
      (tree2 as unknown as { workerCommands: Map<string, string> }).workerCommands.set(
        'wB',
        `cd ${rootB} && agy-task start shared-slug <<'EOF'\nwork\nEOF`,
      );
      await pollWorkers(tree2);
      const nodeB = tree2.nodes.get('wB')!;
      expect(nodeB.status).toBe('error');
      expect(nodeB.worker!.ok ?? false).toBe(false);
    } finally {
      if (old === undefined) delete process.env.AGY_TASK_DIR;
      else process.env.AGY_TASK_DIR = old;
      await rm(dir2, { recursive: true, force: true });
    }
  });

  it('a result.json read after a failed notification overrides it (ok=true settles the node)', async () => {
    const dir2 = await mkdtemp(join(tmpdir(), 'fleet-override-'));
    const old = process.env.AGY_TASK_DIR;
    process.env.AGY_TASK_DIR = dir2;
    try {
      await mkdir(join(dir2, 'repo-q', 'fleet-override'), { recursive: true });
      const tree = createTree('wtest', { startedAt: Date.now() });
      tree.nodes.set('w6', agyWorkerNode('w6', 'fleet-override'));
      // The start failed according to the transcript: node error, result.json unknown.
      applyMessage(tree, {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: Date.now(),
        content:
          '<task-notification>\n<tool-use-id>w6</tool-use-id>\n<status>failed</status>\n' +
          '<summary>failed with exit code 2</summary>\n</task-notification>',
      });
      const failed = tree.nodes.get('w6')!;
      expect(failed.status).toBe('error');
      expect(failed.worker!.ok).toBeUndefined();

      // The task actually finished fine: result.json appears and settles the verdict.
      await writeFile(join(dir2, 'repo-q', 'fleet-override', 'result.json'), JSON.stringify({ ok: true, response: 'finished fine' }));
      const events = await pollWorkers(tree);
      expect(failed.status).toBe('done');
      expect(failed.worker!.ok).toBe(true);
      expect(failed.result).toBe('finished fine');
      expect(events.some((e) => e.type === 'node.upsert' && (e as { node: { id: string } }).node.id === 'w6')).toBe(true);

      // Settled: polling again changes nothing.
      expect(await pollWorkers(tree)).toEqual([]);
    } finally {
      if (old === undefined) delete process.env.AGY_TASK_DIR;
      else process.env.AGY_TASK_DIR = old;
      await rm(dir2, { recursive: true, force: true });
    }
  });

  it('marks an unfinished task (dead pid, no result.json) as error instead of running', async () => {
    const dir2 = await mkdtemp(join(tmpdir(), 'fleet-dead-'));
    const home = join(dir2, 'home');
    const rootA = join(home, 'alpha');
    await mkdir(join(rootA, '.git'), { recursive: true });
    const keyA = repoKeyOf(rootA);
    // Dead pid: the first candidate the kernel reports as nonexistent (ESRCH) in a high, unused range.
    let dead = -1;
    for (let cand = 4_100_000; cand < 4_110_000 && dead < 0; cand++) {
      try {
        process.kill(cand, 0);
      } catch (err) {
        if ((err as { code?: string }).code === 'ESRCH') dead = cand;
      }
    }
    expect(dead).toBeGreaterThan(0); // the test environment must have an unused high pid
    const old = process.env.AGY_TASK_DIR;
    process.env.AGY_TASK_DIR = dir2;
    try {
      await mkdir(join(dir2, keyA, 'died'), { recursive: true });
      await writeFile(join(dir2, keyA, 'died', 'pid'), String(dead));
      const tree = createTree('wtest', { startedAt: Date.now() });
      tree.cwd = rootA;
      tree.nodes.set('w9', agyWorkerNode('w9', 'died'));
      const events = await pollWorkers(tree);
      const node = tree.nodes.get('w9')!;
      expect(node.status).toBe('error');
      expect(node.endedAt).toBeDefined();
      expect(events.some((e) => e.type === 'node.upsert' && (e as { node: { id: string } }).node.id === 'w9')).toBe(true);
    } finally {
      if (old === undefined) delete process.env.AGY_TASK_DIR;
      else process.env.AGY_TASK_DIR = old;
      await rm(dir2, { recursive: true, force: true });
    }
  });

  it('marks a recycled pid (live process, wrong cmdline) as error instead of running', async () => {
    const { spawn } = await import('node:child_process');
    const dir2 = await mkdtemp(join(tmpdir(), 'fleet-recycled-'));
    const home = join(dir2, 'home');
    const rootA = join(home, 'alpha');
    await mkdir(join(rootA, '.git'), { recursive: true });
    const keyA = repoKeyOf(rootA);
    // A live process that is not a task CLI: kill(pid, 0) succeeds but the
    // /proc cmdline has no 'agy-task', so pidAlive (and taskDied) count it as dead.
    const child = spawn('sleep', ['30']);
    expect(child.pid).toBeDefined();
    const old = process.env.AGY_TASK_DIR;
    process.env.AGY_TASK_DIR = dir2;
    try {
      await mkdir(join(dir2, keyA, 'recycled'), { recursive: true });
      await writeFile(join(dir2, keyA, 'recycled', 'pid'), String(child.pid));
      const tree = createTree('wtest', { startedAt: Date.now() });
      tree.cwd = rootA;
      tree.nodes.set('w10', agyWorkerNode('w10', 'recycled'));
      const events = await pollWorkers(tree);
      const node = tree.nodes.get('w10')!;
      expect(node.status).toBe('error');
      expect(node.endedAt).toBeDefined();
      expect(events.some((e) => e.type === 'node.upsert' && (e as { node: { id: string } }).node.id === 'w10')).toBe(true);
    } finally {
      child.kill('SIGKILL');
      if (old === undefined) delete process.env.AGY_TASK_DIR;
      else process.env.AGY_TASK_DIR = old;
      await rm(dir2, { recursive: true, force: true });
    }
  });
});
