import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyMessage, createTree, ownerOf, setStatus } from '../server/model/reducer.ts';
import { estimateCost } from '../server/model/pricing.ts';
import { pollWorkers } from '../server/model/workers.ts';
import type { AgentNode, ServerEvent } from '../src/shared/types.ts';

function fixtureUrl(name: string): URL {
  return new URL(`./fixtures/transcript/${name}`, import.meta.url);
}

async function loadFixture(name: string): Promise<Record<string, unknown>[]> {
  const raw = await readFile(fixtureUrl(name), 'utf8');
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function flatten(events: ServerEvent[][]): ServerEvent[] {
  return events.flat();
}

describe('reducer: transcript fixture', () => {
  it('builds root + subagent + worker from the main file and the subagent file', async () => {
    const main = await loadFixture('main.jsonl');
    const sub = await loadFixture('subagent-agent-1.jsonl');
    const tree = createTree('fix1', { startedAt: Date.parse('2025-01-01T10:00:00.000Z') });

    const firstPass = flatten(main.map((m) => applyMessage(tree, m)));
    const subPass = flatten(sub.map((m) => applyMessage(tree, m, { nodeId: 'toolu_sub1' })));
    expect(firstPass.length).toBeGreaterThan(0);
    expect(subPass.length).toBeGreaterThan(0);

    const root = tree.nodes.get('root')!;
    expect(root.prompt).toBe('Fix the fleet dashboard');
    expect(root.description).toBe('Fix the fleet dashboard');
    expect(root.model).toBe('claude-opus-4-5');
    // Streaming dedup: both lines share message.id msg_1, so usage counted once (+ msg_2 once).
    expect(root.tokens.input).toBe(140);
    expect(root.tokens.output).toBe(14);
    expect(root.costUsd).toBeCloseTo(
      estimateCost('claude-opus-4-5', { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }) +
        estimateCost('claude-opus-4-5', { input: 40, output: 4, cacheRead: 0, cacheWrite: 0 }),
      12,
    );
    expect(root.toolCounts).toEqual({ Agent: 1, Bash: 1 });
    expect(firstPass.filter((e) => e.type === 'node.event').map((e) => (e as { event: { kind: string } }).event.kind)).toEqual([
      'user',
      'text',
      'tool_use',
      'tool_use',
      'tool_result',
    ]);

    // Subagent node created from the Agent tool_use (id = tool_use id).
    const child = tree.nodes.get('toolu_sub1')!;
    expect(child.kind).toBe('subagent');
    expect(child.parentId).toBe('root');
    expect(child.agentType).toBe('backend-specialist');
    expect(child.description).toBe('Probe the server');
    expect(child.prompt).toBe('Check the event routes');
    expect(child.status).toBe('running'); // async_launched keeps it running
    // Alias 'sonnet' replaced by the real model id from the child's assistant message.
    expect(child.model).toBe('claude-sonnet-4-5');
    expect(child.toolCounts).toEqual({ Read: 1, Bash: 1 });
    expect(child.result).toBe('Looking at the routes.');
    expect(child.costUsd).toBeGreaterThan(0);
    expect(tree.toolOwner.get('toolu_sub1')).toBe('root');
    expect(tree.toolOwner.get('toolu_r1')).toBe('toolu_sub1');
    expect(ownerOf(tree, 'toolu_r1')).toBe('toolu_sub1');

    // Worker node created from the agy-task Bash call.
    const worker = tree.nodes.get('toolu_worker1')!;
    expect(worker.kind).toBe('worker');
    expect(worker.agentType).toBe('agy-task');
    expect(worker.worker).toEqual({ lane: 'agy', slug: 'fleet-core' });
    // The caller's own Bash description wins; the slug is the fallback.
    expect(worker.description).toBe('Start agy worker');
    expect(worker.prompt).toBe('Do worker things now');
    expect(worker.startedAt).toBe(Date.parse('2025-01-01T10:00:07.000Z'));
    expect(worker.status).toBe('running');

    // Background agent id registered.
    expect(tree.agentIds!.get('agent-1')).toBe('toolu_sub1');
  });

  it('emits no events when the same lines are applied twice', async () => {
    const main = await loadFixture('main.jsonl');
    const sub = await loadFixture('subagent-agent-1.jsonl');
    const tree = createTree('fix1', { startedAt: Date.parse('2025-01-01T10:00:00.000Z') });
    main.forEach((m) => applyMessage(tree, m));
    sub.forEach((m) => applyMessage(tree, m, { nodeId: 'toolu_sub1' }));

    const second = flatten([...main, ...sub].map((m, i) =>
      i < main.length ? applyMessage(tree, m) : applyMessage(tree, m, { nodeId: 'toolu_sub1' }),
    ));
    expect(second).toEqual([]);
    expect(tree.nodes.get('root')!.toolCounts).toEqual({ Agent: 1, Bash: 1 });
    expect(tree.nodes.get('toolu_sub1')!.toolCounts).toEqual({ Read: 1, Bash: 1 });
    expect(tree.nodes.get('root')!.tokens.input).toBe(140);
  });
});

describe('reducer: SDK sequence', () => {
  it('routes by parent_tool_use_id, finishes the child and reads total_cost_usd', () => {
    const tree = createTree('sdk1', { startedAt: 1_700_000_000_000 });
    const usage = { input_tokens: 200, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    expect(applyMessage(tree, { type: 'system', subtype: 'init', model: 'claude-opus-4-5', session_id: 'sdk1' }).length).toBeGreaterThan(0);
    expect(tree.nodes.get('root')!.model).toBe('claude-opus-4-5');

    // Assistant starts a subagent.
    const started = flatten([
      applyMessage(tree, {
        type: 'assistant',
        uuid: 'm1',
        timestamp: 1_700_000_001_000,
        message: {
          id: 'msg_1',
          model: 'claude-opus-4-5',
          content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Agent', input: { subagent_type: 'tester', description: 'Run checks' } }],
          usage,
        },
      }),
    ]);
    const child = tree.nodes.get('toolu_s1')!;
    expect(child.kind).toBe('subagent');
    expect(child.status).toBe('running');
    expect(child.agentType).toBe('tester');
    expect(started.some((e) => e.type === 'node.event' && (e as { event: { kind: string } }).event.kind === 'tool_use')).toBe(true);
    expect(ownerOf(tree, 'toolu_s1')).toBe('root');

    // Assistant message in the subagent context lands on the child node.
    applyMessage(tree, {
      type: 'assistant',
      uuid: 'm2',
      parent_tool_use_id: 'toolu_s1',
      timestamp: 1_700_000_002_000,
      message: {
        id: 'msg_2',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'Sub working.' }],
        usage,
      },
    });
    expect(child.model).toBe('claude-sonnet-4-5');
    expect(child.result).toBe('Sub working.');
    expect(child.tokens.input).toBe(200);

    // Unknown parent id creates a placeholder subagent under root.
    applyMessage(tree, {
      type: 'assistant',
      uuid: 'm3',
      parent_tool_use_id: 'toolu_ghost',
      message: { id: 'msg_3', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'hi' }], usage },
    });
    expect(tree.nodes.get('toolu_ghost')!.parentId).toBe('root');
    expect(tree.nodes.get('toolu_ghost')!.kind).toBe('subagent');

    // Tool result finishes the child.
    applyMessage(tree, {
      type: 'user',
      uuid: 'm4',
      timestamp: 1_700_000_003_000,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'Sub done', is_error: false }] },
    });
    expect(child.status).toBe('done');
    expect(child.endedAt).toBeDefined();
    expect(child.result).toBe('Sub done');

    // task_notification completed -> summary becomes the result.
    applyMessage(tree, {
      type: 'system',
      subtype: 'task_notification',
      tool_use_id: 'toolu_s1',
      status: 'completed',
      summary: 'All good',
    });
    expect(child.result).toBe('All good');

    // Final result message.
    const final = flatten([
      applyMessage(tree, {
        type: 'result',
        subtype: 'success',
        total_cost_usd: 0.42,
        duration_ms: 1000,
        is_error: false,
        result: 'Session finished',
      }),
    ]);
    const root = tree.nodes.get('root')!;
    expect(root.costUsd).toBe(0.42);
    expect(root.status).toBe('idle');
    expect(final.some((e) => e.type === 'node.event' && (e as { event: { kind: string } }).event.kind === 'result')).toBe(true);
  });

  it('ignores unknown shapes and handles setStatus', () => {
    const tree = createTree('sdk2', { startedAt: 0 });
    expect(applyMessage(tree, { type: 'attachment', data: 'x' })).toEqual([]);
    expect(applyMessage(tree, 'nonsense')).toEqual([]);
    expect(applyMessage(tree, null)).toEqual([]);

    const upsert = setStatus(tree, 'root', 'waiting');
    expect(upsert).toHaveLength(1);
    expect(tree.nodes.get('root')!.status).toBe('waiting');
    expect(setStatus(tree, 'missing', 'done')).toEqual([]);
  });

  describe('placeholder reparenting', () => {
    // A subagent line whose parent_tool_use_id has no Agent tool_use YET (streamed transcripts
    // and subagent meta.json can produce this): the node starts under 'root'.
    const ghostLine = {
      type: 'assistant' as const,
      uuid: 'g1',
      parent_tool_use_id: 'toolu_ghost2',
      timestamp: 1_700_000_005_000,
      message: { id: 'msg_g1', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Sub line first.' }] },
    };
    const agentUse = {
      type: 'assistant' as const,
      uuid: 'g2',
      timestamp: 1_700_000_001_000,
      message: {
        id: 'msg_g2',
        model: 'claude-opus-4-5',
        content: [{ type: 'tool_use', id: 'toolu_ghost2', name: 'Agent', input: { subagent_type: 'tester', description: 'Run checks', prompt: 'go check' } }],
      },
    };
    const usage = { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

    function eventsOf(node: AgentNode): string {
      return JSON.stringify(node.events.map((e) => e.id));
    }
    const fromRoot = {
      type: 'assistant' as const,
      uuid: 'g3',
      timestamp: 1_700_000_010_000,
      message: { id: 'msg_g3', model: 'claude-opus-4-5', content: [{ type: 'text', text: 'Root still alive.' }], usage },
    };

    it('reparents a placeholder when its Agent tool_use arrives later', () => {
      const tree = createTree('ph1', { startedAt: 1_700_000_000_000 });
      applyMessage(tree, ghostLine);
      const node = tree.nodes.get('toolu_ghost2')!;
      expect(node.parentId).toBe('root'); // provisional until the tool_use is known
      expect(node.agentType).toBe('general-purpose');

      const events = applyMessage(tree, agentUse);
      expect(node.parentId).toBe('root'); // reparented to the calling node (root here)
      expect(node.agentType).toBe('tester'); // backfilled from the Agent input
      expect(node.description).toBe('Run checks');
      expect(node.prompt).toBe('go check');
      expect(node.startedAt).toBe(1_700_000_001_000); // backdated to the Agent tool_use
      const upsert = events.filter((e) => e.type === 'node.upsert' && (e as { node: { id: string } }).node.id === 'toolu_ghost2');
      expect(upsert.length).toBeGreaterThan(0);
      // The caller's later lines do not touch the (already correct) node: one backfill only.
      applyMessage(tree, fromRoot);
      expect(node.parentId).toBe('root');
    });

    it('is order-independent: a second Agent tool_use for the same id changes nothing', () => {
      const tree = createTree('ph2', { startedAt: 1_700_000_000_000 });
      applyMessage(tree, agentUse);
      applyMessage(tree, ghostLine);
      const node = tree.nodes.get('toolu_ghost2')!;
      expect(node.parentId).toBe('root');
      expect(node.agentType).toBe('tester');
      expect(node.description).toBe('Run checks');
      expect(node.prompt).toBe('go check');
      // A duplicated tool_use is a no-op for the node's fields.
      const before = eventsOf(node);
      applyMessage(tree, agentUse);
      expect(eventsOf(node)).toBe(before);
    });

    it('reparents to a nested calling node, not just root', () => {
      const tree = createTree('ph3', { startedAt: 1_700_000_000_000 });
      // caller = a real subagent node under root
      applyMessage(tree, {
        type: 'assistant',
        uuid: 'c1',
        timestamp: 1_700_000_000_500,
        message: {
          id: 'msg_c1',
          model: 'claude-opus-4-5',
          content: [{ type: 'tool_use', id: 'toolu_c1', name: 'Agent', input: { subagent_type: 'planner' } }],
          usage,
        },
      });
      // The Agent tool_use arrives from within the nested caller's context.
      const use = structuredClone(agentUse) as typeof agentUse & { parent_tool_use_id?: string };
      use.parent_tool_use_id = 'toolu_c1';
      use.message = {
        id: 'msg_g2b',
        model: 'claude-opus-4-5',
        content: [{ type: 'tool_use', id: 'toolu_ghost2', name: 'Agent', input: { subagent_type: 'tester', description: 'Nested check', prompt: 'deep' } }],
      };
      applyMessage(tree, use);
      applyMessage(tree, ghostLine);
      const node = tree.nodes.get('toolu_ghost2')!;
      expect(node.parentId).toBe('toolu_c1');
      expect(node.agentType).toBe('tester');
      expect(node.description).toBe('Nested check');
      expect(node.prompt).toBe('deep');
    });
  });

  describe('queue-operation task notifications', () => {
    const notification = (id: string, status: string, summary: string, operation = 'enqueue') => ({
      type: 'queue-operation',
      operation,
      timestamp: 1_700_000_010_000,
      content:
        `<task-notification>\n<task-id>b7f813pau</task-id>\n<tool-use-id>${id}</tool-use-id>\n` +
        `<output-file>/tmp/fleet/output.txt</output-file>\n<status>${status}</status>\n` +
        `<summary>Background command ${JSON.stringify('npm test')} ${summary}</summary>\n</task-notification>`,
    });

    function treeWithWorkerAndSubagent() {
      const tree = createTree('notif1', { startedAt: 1_700_000_000_000 });
      applyMessage(tree, {
        type: 'assistant',
        uuid: 'm1',
        timestamp: 1_700_000_001_000,
        message: {
          id: 'msg_1',
          model: 'claude-opus-4-5',
          content: [
            { type: 'tool_use', id: 'toolu_w1', name: 'Bash', input: { command: "agy-task start p1 <<'EOF'\nwork\nEOF" } },
            { type: 'tool_use', id: 'toolu_s1', name: 'Agent', input: { subagent_type: 'tester', description: 'Run checks' } },
          ],
        },
      });
      return tree;
    }

    it('marks a failed worker node as error from the notification', () => {
      const tree = treeWithWorkerAndSubagent();
      const events = flatten([
        applyMessage(tree, notification('toolu_w1', 'failed', 'failed with exit code 1')),
      ]);
      const worker = tree.nodes.get('toolu_w1')!;
      expect(worker.status).toBe('error');
      expect(worker.endedAt).toBe(1_700_000_010_000);
      // The summary becomes the result when there is none yet.
      expect(worker.result).toContain('failed with exit code 1');
      expect(events.some((e) => e.type === 'node.upsert' && (e as { node: { id: string } }).node.id === 'toolu_w1')).toBe(true);
    });

    it('marks a completed subagent done and keeps an earlier result text', () => {
      const tree = treeWithWorkerAndSubagent();
      tree.nodes.get('toolu_s1')!.result = 'Checks all green.';
      applyMessage(tree, notification('toolu_s1', 'completed', 'completed'));
      const sub = tree.nodes.get('toolu_s1')!;
      expect(sub.status).toBe('done');
      expect(sub.endedAt).toBe(1_700_000_010_000);
      expect(sub.result).toBe('Checks all green.'); // result was not empty: summary does not win
      // A second notification is ignored: the node is no longer running.
      expect(applyMessage(tree, notification('toolu_s1', 'failed', 'failed now'))).toEqual([]);
      expect(sub.status).toBe('done');
    });

    it('keeps a known worker.ok verdict over the notification status', () => {
      const tree = treeWithWorkerAndSubagent();
      // The registry already read result.json (ok false) before the transcript line arrives.
      const worker = tree.nodes.get('toolu_w1')!;
      worker.worker = { lane: 'agy', slug: 'p1', ok: false };
      applyMessage(tree, notification('toolu_w1', 'completed', 'completed'));
      expect(worker.status).toBe('error'); // worker.ok false wins over the notification
    });

    it('ignores remove operations and unknown ids', () => {
      const tree = treeWithWorkerAndSubagent();
      expect(applyMessage(tree, notification('toolu_w1', 'failed', 'failed', 'remove'))).toEqual([]);
      expect(tree.nodes.get('toolu_w1')!.status).toBe('running');
      expect(applyMessage(tree, notification('toolu_ghost', 'completed', 'completed'))).toEqual([]);
      expect(applyMessage(tree, { type: 'queue-operation', operation: 'enqueue', content: 'no tags in here' })).toEqual([]);
    });
  });
});

describe('reducer: tool_result metadata and denials', () => {
  const bashUse = {
    type: 'assistant',
    uuid: 'a1',
    timestamp: 1_700_000_001_000,
    message: {
      id: 'msg_b1',
      model: 'claude-opus-4-5',
      content: [{ type: 'tool_use', id: 'toolu_b1', name: 'Bash', input: { command: 'npm test' } }],
    },
  };
  const result = (toolUseId: string, text: string, isError: boolean) => ({
    type: 'user',
    uuid: `u_${toolUseId}`,
    timestamp: 1_700_000_002_000,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text, is_error: isError }] },
  });
  const resultEvents = (events: ServerEvent[]) =>
    events.filter((e) => e.type === 'node.event' && (e as { event: { kind: string } }).event.kind === 'tool_result')
      .map((e) => (e as { event: { tool?: string; toolUseId?: string; summary: string; isError?: boolean } }).event);

  it('sets tool (from the tool_use map) and toolUseId on tool_result events', () => {
    const tree = createTree('tr1', { startedAt: 1_700_000_000_000 });
    flatten([applyMessage(tree, bashUse), applyMessage(tree, result('toolu_b1', 'all tests passed', false))]);
    const event = tree.nodes.get('root')!.events.find((e) => e.kind === 'tool_result')!;
    expect(event.tool).toBe('Bash');
    expect(event.toolUseId).toBe('toolu_b1');
    expect(event.summary).toBe('all tests passed');
    expect(event.isError).toBeUndefined();
  });

  it("prefixes 'Denied: ' on permission-denied error results, keeps isError, and leaves plain errors alone", () => {
    const tree = createTree('tr2', { startedAt: 1_700_000_000_000 });
    flatten([applyMessage(tree, bashUse)]);
    const denied = resultEvents(flatten([
      applyMessage(tree, result('toolu_b1', "The user doesn't want to proceed with this tool use. Permission denied.", true)),
    ]));
    expect(denied).toHaveLength(1);
    expect(denied[0].summary.startsWith("Denied: The user doesn't want to proceed")).toBe(true);
    expect(denied[0].summary.length).toBeLessThanOrEqual(200);
    expect(denied[0].isError).toBe(true);
    expect(tree.nodes.get('root')!.lastActivity!.startsWith('Denied: ')).toBe(true);

    // A non-denied error keeps its summary unprefixed.
    const tree2 = createTree('tr3', { startedAt: 1_700_000_000_000 });
    flatten([applyMessage(tree2, bashUse)]);
    const plain = resultEvents(flatten([applyMessage(tree2, result('toolu_b1', 'segmentation fault', true))]));
    expect(plain[0].summary).toBe('segmentation fault');
    expect(plain[0].isError).toBe(true);
  });
});

describe('reducer: hand-back unwrapping', () => {
  const report = 'All routes fixed.\nEvery request now returns 200.\n\nDetails:\n  The handler was stale.';
  /**
   * This is the exact text Claude Code puts into the parent transcript: framing lines up to
   * 'The report follows:', then the report with every line indented by two spaces.
   */
  const handback =
    '[Subagent hand-back] The text below is the final report of a subagent that the parent agent can no longer reach.\n' +
    'It reports as follows.\n\nThe report follows:\n' +
    report.split('\n').map((line) => `  ${line}`).join('\n');

  it('strips the [Subagent hand-back] wrapper from text, result, lastActivity and detail', () => {
    const tree = createTree('hb1', { startedAt: 1_700_000_000_000 });
    applyMessage(tree, {
      type: 'assistant',
      uuid: 'a1',
      timestamp: 1_700_000_001_000,
      message: {
        id: 'msg_h1',
        model: 'claude-opus-4-5',
        content: [{ type: 'text', text: handback }],
      },
    });
    const root = tree.nodes.get('root')!;
    expect(root.result).toBe(report);
    expect(root.lastActivity).toBe('All routes fixed.');
    const textEvent = root.events.find((e) => e.kind === 'text')!;
    expect(textEvent.summary).toBe('All routes fixed.');
    expect(textEvent.detail).toBe(report);
  });

  it('strips <agent-message> wrappers, stacked and alone, and leaves other text untouched', () => {
    const tree = createTree('hb2', { startedAt: 1_700_000_000_000 });
    applyMessage(tree, {
      type: 'assistant',
      uuid: 'a1',
      timestamp: 1_700_000_001_000,
      message: {
        id: 'msg_h2',
        model: 'claude-opus-4-5',
        content: [{ type: 'text', text: `<agent-message from="agy-test-runner">\n  ${report.split('\n').join('\n  ')}\n</agent-message>` }],
      },
    });
    // agent-message body keeps its own indentation: only the tags are removed.
    let textEvent = tree.nodes.get('root')!.events[0];
    expect(textEvent.detail).toBe(report.split('\n').map((line) => `  ${line}`).join('\n'));

    // agent-message wrapping the whole hand-back text: both layers are removed.
    const tree2 = createTree('hb3', { startedAt: 1_700_000_000_000 });
    applyMessage(tree2, {
      type: 'assistant',
      uuid: 'a2',
      message: { id: 'msg_h3', model: 'claude-opus-4-5', content: [{ type: 'text', text: `<agent-message from="opencode-task">\n${handback}\n</agent-message>` }] },
    });
    textEvent = tree2.nodes.get('root')!.events[0];
    expect(textEvent.detail).toBe(report);

    // Plain text is untouched.
    const tree3 = createTree('hb4', { startedAt: 1_700_000_000_000 });
    applyMessage(tree3, {
      type: 'assistant',
      uuid: 'a3',
      message: { id: 'msg_h4', model: 'claude-opus-4-5', content: [{ type: 'text', text: '  two leading spaces stay' }] },
    });
    expect(tree3.nodes.get('root')!.result).toBe('  two leading spaces stay');
  });
});

describe('reducer: hand-back JSON tool_results', () => {
  const handbackUse = {
    type: 'assistant',
    uuid: 'a1',
    timestamp: 1_700_000_001_000,
    message: {
      id: 'msg_sub1',
      model: 'claude-opus-4-5',
      content: [{ type: 'tool_use', id: 'toolu_hb', name: 'SubagentHandback', input: { report: 'nothing' } }],
    },
  };
  const bashUse = {
    type: 'assistant',
    uuid: 'b1',
    timestamp: 1_700_000_002_000,
    message: {
      id: 'msg_sub2',
      model: 'claude-opus-4-5',
      content: [{ type: 'tool_use', id: 'toolu_plain', name: 'Bash', input: { command: 'npm test' } }],
    },
  };
  const userResult = (toolUseId: string, text: string) => ({
    type: 'user',
    uuid: `u_${toolUseId}`,
    timestamp: 1_700_000_003_000,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text, is_error: false }] },
  });

  it('keeps the previous lastActivity/result for SubagentHandback JSON results', () => {
    const tree = createTree('hb5', { startedAt: 1_700_000_000_000 });
    flatten([
      applyMessage(tree, {
        type: 'user',
        uuid: 'u_first',
        message: { role: 'user', content: 'Fix the fleet thing' },
      }),
      applyMessage(tree, {
        type: 'assistant',
        uuid: 'a0',
        message: { id: 'msg_0', model: 'claude-opus-4-5', content: [{ type: 'text', text: 'Report written and verified.' }] },
      }),
      applyMessage(tree, handbackUse),
      applyMessage(tree, userResult('toolu_hb', '{"success":true,"message":"Report delivered"}')),
    ]);
    const root = tree.nodes.get('root')!;
    // The hand-back envelope was ignored: the honest text stands.
    expect(root.lastActivity).toBe('Report written and verified.');
    expect(root.result).toBe('Report written and verified.');
    // The tool_result event itself was still recorded.
    expect(root.events.filter((e) => e.kind === 'tool_result')).toHaveLength(1);

    // A tool_result whose text merely mentions such JSON is no hand-back at all,
    // and ordinary tool results still update the activity.
    const tree2 = createTree('hb5b', { startedAt: 1_700_000_000_000 });
    flatten([
      applyMessage(tree2, bashUse),
      applyMessage(tree2, userResult('toolu_plain', 'Usage note: {"success":true,"message":"x"} is ignored')),
      applyMessage(tree2, handbackUse),
    ]);
    const root2 = tree2.nodes.get('root')!;
    expect(root2.lastActivity).toBe('Usage note: {"success":true,"message":"x"} is ignored');
    // The invisible hand-back tool use did not clobber the honest activity either.
    expect(root2.lastActivity).toBe('Usage note: {"success":true,"message":"x"} is ignored');
  });

  it('finishes a subagent as done on a hand-back result but keeps its real report', () => {
    const tree = createTree('hb6', { startedAt: 1_700_000_000_000 });
    flatten([
      applyMessage(tree, {
        type: 'assistant',
        uuid: 'a1',
        timestamp: 1_700_000_001_000,
        message: { id: 'msg_1', model: 'claude-opus-4-5', content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Agent', input: { subagent_type: 'tester' } }] },
      }),
      applyMessage(tree, {
        type: 'assistant',
        uuid: 'a2',
        parent_tool_use_id: 'toolu_s1',
        timestamp: 1_700_000_002_000,
        message: { id: 'msg_2', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'All checks green.' }] },
      }),
      applyMessage(tree, userResult('toolu_s1', ' {"success":true,"message":"Report delivered to the parent"} ')),
    ]);
    const sub = tree.nodes.get('toolu_s1')!;
    expect(sub.status).toBe('done'); // the tool_result still finishes the subagent
    expect(sub.endedAt).toBeDefined();
    expect(sub.result).toBe('All checks green.'); // the envelope did not become the report
  });

  it('only ignores JSON objects with a boolean success and a message key', () => {
    const tree = createTree('hb7', { startedAt: 1_700_000_000_000 });
    flatten([
      applyMessage(tree, {
        type: 'user',
        uuid: 'u_first',
        message: { role: 'user', content: 'Kick off' },
      }),
      applyMessage(tree, bashUse),
      // {"ok":...} is not a hand-back envelope: it is ordinary activity.
      applyMessage(tree, userResult('toolu_plain', '{"ok":true,"message":"done"}')),
    ]);
    const root = tree.nodes.get('root')!;
    expect(root.lastActivity).toBe('{"ok":true,"message":"done"}');
    // Text that merely contains such JSON (not only it) still counts as activity.
    const tree2 = createTree('hb8', { startedAt: 1_700_000_000_000 });
    flatten([
      applyMessage(tree2, bashUse),
      applyMessage(tree2, userResult('toolu_plain', 'Result: {"success":true,"message":"x"} was stored')),
    ]);
    expect(tree2.nodes.get('root')!.lastActivity).toBe('Result: {"success":true,"message":"x"} was stored');
  });
});

describe('reducer: worker resume', () => {
  const notification = (id: string, status: string, summary: string) => ({
    type: 'queue-operation',
    operation: 'enqueue',
    timestamp: 1_700_000_020_000,
    content:
      `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n<status>${status}</status>\n` +
      `<summary>${summary}</summary>\n</task-notification>`,
  });

  function treeWithStartedWorker() {
    const tree = createTree('res1', { startedAt: 1_700_000_000_000 });
    applyMessage(tree, {
      type: 'assistant',
      uuid: 'a1',
      timestamp: 1_700_000_001_000,
      message: {
        id: 'msg_start',
        model: 'claude-opus-4-5',
        content: [{
          type: 'tool_use',
          id: 'toolu_w1',
          name: 'Bash',
          input: { command: "agy-task start fleet-core <<'EOF'\nwork\nEOF", description: 'Start worker' },
        }],
      },
    });
    return tree;
  }

  it('start fails (notification) then resume completes the same node', () => {
    const tree = treeWithStartedWorker();
    const worker = tree.nodes.get('toolu_w1')!;
    expect(worker.status).toBe('running');
    applyMessage(tree, notification('toolu_w1', 'failed', 'failed with exit code 1'));
    expect(worker.status).toBe('error');

    const events = flatten([
      applyMessage(tree, {
        type: 'assistant',
        uuid: 'a2',
        timestamp: 1_700_000_030_000,
        message: {
          id: 'msg_resume',
          model: 'claude-opus-4-5',
          content: [{
            type: 'tool_use',
            id: 'toolu_r1',
            name: 'Bash',
            input: { command: 'agy-task resume fleet-core', description: 'Resume worker' },
          }],
        },
      }),
    ]);
    // No new node: the resume reattaches to the started one.
    expect(tree.nodes.get('toolu_r1')).toBeUndefined();
    expect(tree.nodes.size).toBe(2);
    expect(worker.status).toBe('running');
    expect(worker.endedAt).toBeUndefined();
    // The resume tool_use id is an alias of the worker node.
    expect(tree.toolOwner.get('toolu_r1')).toBe('toolu_w1');
    const resumed = events.find(
      (e) => e.type === 'node.event' && (e as { nodeId: string }).nodeId === 'toolu_w1' &&
        (e as { event: { kind: string } }).event.kind === 'system',
    ) as { event: { tool?: string; toolUseId?: string; summary: string } };
    expect(resumed.event.summary).toBe('resumed');
    expect(resumed.event.tool).toBe('Bash');
    expect(resumed.event.toolUseId).toBe('toolu_r1');

    // The resume's tool_result and its task-notification (by tool-use-id) update the same node.
    flatten([
      applyMessage(tree, {
        type: 'user',
        uuid: 'u1',
        timestamp: 1_700_000_031_000,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_r1', content: 'resumed the task', is_error: false }] },
      }),
    ]);
    const resultEvent = worker.events.find((e) => e.kind === 'tool_result')!;
    expect(resultEvent.tool).toBe('Bash');
    expect(resultEvent.toolUseId).toBe('toolu_r1');
    expect(resultEvent.summary).toBe('resumed the task');

    applyMessage(tree, notification('toolu_r1', 'completed', 'completed'));
    expect(worker.status).toBe('done');
    expect(worker.endedAt).toBe(1_700_000_020_000);
  });

  it('a resume of an unknown slug creates nothing', () => {
    const tree = treeWithStartedWorker();
    const events = flatten([
      applyMessage(tree, {
        type: 'assistant',
        uuid: 'a2',
        timestamp: 1_700_000_030_000,
        message: {
          id: 'msg_resume2',
          model: 'claude-opus-4-5',
          content: [{ type: 'tool_use', id: 'toolu_r2', name: 'Bash', input: { command: 'opencode-task resume ghost-slug' } }],
        },
      }),
    ]);
    expect(tree.nodes.get('toolu_r2')).toBeUndefined();
    expect(tree.nodes.size).toBe(2);
    // Only the plain Bash tool_use event happened; no worker was touched.
    expect(events.filter((e) => e.type === 'node.upsert' && (e as { node: { id: string } }).node.id === 'toolu_w1')).toEqual([]);
    expect(tree.nodes.get('toolu_w1')!.status).toBe('running');
  });

  it('resets startedAt and clears worker.ok/stoppedBy so an old result.json does not settle the resumed run', async () => {
    const t0 = Date.now() - 60_000;
    const oldMtime = new Date(t0 + 1_000);
    const tree = createTree('res-stale', { startedAt: t0 - 1_000 });
    applyMessage(tree, {
      type: 'assistant',
      uuid: 'a1',
      timestamp: t0,
      message: {
        id: 'msg_start',
        model: 'claude-opus-4-5',
        content: [{
          type: 'tool_use',
          id: 'toolu_w1',
          name: 'Bash',
          input: { command: "agy-task start fleet-core <<'EOF'\nwork\nEOF", description: 'Start worker' },
        }],
      },
    });
    const worker = tree.nodes.get('toolu_w1')!;
    const dir = await mkdtemp(join(tmpdir(), 'fleet-resume-stale-'));
    const oldAgy = process.env.AGY_TASK_DIR;
    process.env.AGY_TASK_DIR = dir;
    try {
      const resultFile = join(dir, 'repo-x', 'fleet-core', 'result.json');
      await mkdir(join(dir, 'repo-x', 'fleet-core'), { recursive: true });
      await writeFile(resultFile, JSON.stringify({ ok: false, stopped_by: 'timeout', response: 'stale result' }));
      await utimes(resultFile, oldMtime, oldMtime);

      await pollWorkers(tree);
      expect(worker.status).toBe('error');
      expect(worker.worker!.ok).toBe(false);
      expect(worker.worker!.stoppedBy).toBe('timeout');

      const resumedAt = Date.now();
      applyMessage(tree, {
        type: 'assistant',
        uuid: 'a2',
        timestamp: resumedAt,
        message: {
          id: 'msg_resume',
          model: 'claude-opus-4-5',
          content: [{
            type: 'tool_use',
            id: 'toolu_r1',
            name: 'Bash',
            input: { command: 'agy-task resume fleet-core', description: 'Resume worker' },
          }],
        },
      });
      expect(worker.status).toBe('running');
      expect(worker.endedAt).toBeUndefined();
      expect(worker.startedAt).toBe(resumedAt);
      expect(worker.worker!.ok).toBeUndefined();
      expect(worker.worker!.stoppedBy).toBeUndefined();

      expect(await pollWorkers(tree)).toEqual([]);
      expect(worker.status).toBe('running');
    } finally {
      if (oldAgy === undefined) delete process.env.AGY_TASK_DIR;
      else process.env.AGY_TASK_DIR = oldAgy;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('reducer: array user content', () => {
  const userEvents = (events: ServerEvent[]) =>
    events.filter((e) => e.type === 'node.event' && e.event.kind === 'user').map((e) => (e as { event: { summary: string; detail?: string } }).event);

  it('shows array text-only content as one user event', () => {
    const tree = createTree('arr1', { startedAt: 1_700_000_000_000 });
    const events = applyMessage(tree, {
      type: 'user',
      uuid: 'arr-text',
      message: { role: 'user', content: [{ type: 'text', text: 'hello world' }] },
    });
    const users = userEvents(events);
    expect(users).toHaveLength(1);
    expect(users[0]!.summary).toBe('hello world');
    expect(users[0]!.detail).toBe('hello world');
  });

  it('drops array content with only a system injection', () => {
    const tree = createTree('arr2', { startedAt: 1_700_000_000_000 });
    const events = applyMessage(tree, {
      type: 'user',
      uuid: 'arr-inject',
      message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>do this</system-reminder>' }] },
    });
    expect(events.filter((e) => e.type === 'node.event')).toHaveLength(0);
  });

  it('emits no user event for array content with a tool_result (tool result still recorded)', () => {
    const tree = createTree('arr3', { startedAt: 1_700_000_000_000 });
    const events = applyMessage(tree, {
      type: 'user',
      uuid: 'arr-tool',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'tool_result', tool_use_id: 'toolu_x', content: 'out' },
        ],
      },
    });
    expect(userEvents(events)).toHaveLength(0);
    expect(events.some((e) => e.type === 'node.event' && (e as { event: { kind: string } }).event.kind === 'tool_result')).toBe(true);
  });

  it('shows array text plus an image marker', () => {
    const tree = createTree('arr4', { startedAt: 1_700_000_000_000 });
    const events = applyMessage(tree, {
      type: 'user',
      uuid: 'arr-mixed',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ],
      },
    });
    const users = userEvents(events);
    expect(users).toHaveLength(1);
    expect(users[0]!.summary).toBe('look');
    expect(users[0]!.detail).toBe('look\n🖼 image');
  });

  it('skips array content when isMeta is true', () => {
    const tree = createTree('arr5', { startedAt: 1_700_000_000_000 });
    const events = applyMessage(tree, {
      type: 'user',
      uuid: 'arr-meta',
      isMeta: true,
      message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    });
    expect(events.filter((e) => e.type === 'node.event')).toHaveLength(0);
  });
});

describe('reducer: background task-notifications in user text', () => {
  const workerUse = {
    type: 'assistant' as const,
    uuid: 'w-use',
    timestamp: 1_700_000_001_000,
    message: {
      id: 'msg_w',
      model: 'claude-opus-4-5',
      content: [{
        type: 'tool_use',
        id: 'toolu_w1',
        name: 'Bash',
        input: {
          command: "agy-task start swarm-routing <<'EOF'\nwork\nEOF",
          description: 'agy worker swarm-routing',
          run_in_background: true,
        },
      }],
    },
  };
  const bgResult = (taskId: string) => ({
    type: 'user' as const,
    uuid: `u_bg_${taskId}`,
    timestamp: 1_700_000_002_000,
    message: {
      role: 'user' as const,
      content: [{
        type: 'tool_result',
        tool_use_id: 'toolu_w1',
        content: `Command running in background with ID: ${taskId}. Output is being written to: /tmp/out.txt`,
        is_error: false,
      }],
    },
  });
  const userNotif = (inner: string, uuid: string) => ({
    type: 'user' as const,
    uuid,
    timestamp: 1_700_000_003_000,
    message: { role: 'user' as const, content: inner },
  });
  const notifBody = (o: { toolUseId?: string; taskId: string; status: string; summary: string }) =>
    `<task-notification>\n<task-id>${o.taskId}</task-id>\n` +
    (o.toolUseId ? `<tool-use-id>${o.toolUseId}</tool-use-id>\n` : '') +
    `<output-file>/tmp/out.txt</output-file>\n<status>${o.status}</status>\n<summary>${o.summary}</summary>\n</task-notification>`;

  function treeWithBackgroundWorker(taskId = 'bbhfxtghm') {
    const tree = createTree('bg1', { startedAt: 1_700_000_000_000 });
    applyMessage(tree, workerUse);
    applyMessage(tree, bgResult(taskId));
    expect(tree.nodes.get('toolu_w1')!.status).toBe('running');
    return tree;
  }

  it('marks the worker error from a user-text notification carrying its own tool-use-id', () => {
    const tree = treeWithBackgroundWorker();
    applyMessage(tree, userNotif(
      notifBody({
        toolUseId: 'toolu_w1',
        taskId: 'bbhfxtghm',
        status: 'failed',
        summary: 'Background command "agy worker swarm-routing" failed with exit code 2',
      }),
      'u_notif2',
    ));
    const worker = tree.nodes.get('toolu_w1')!;
    expect(worker.status).toBe('error');
    expect(worker.endedAt).toBe(1_700_000_003_000);
    expect(worker.result).toContain('failed with exit code 2');
  });

  it('marks the worker error from a system-reminder-wrapped notification', () => {
    const tree = treeWithBackgroundWorker();
    applyMessage(tree, userNotif(
      `<system-reminder>\n${notifBody({
        toolUseId: 'toolu_w1',
        taskId: 'bbhfxtghm',
        status: 'failed',
        summary: 'Background command "agy worker swarm-routing" failed with exit code 2',
      })}\n</system-reminder>`,
      'u_notif3',
    ));
    expect(tree.nodes.get('toolu_w1')!.status).toBe('error');
  });

  it('falls back to task-id when tool-use-id is absent', () => {
    const tree = treeWithBackgroundWorker('mytask123');
    applyMessage(tree, userNotif(
      notifBody({
        taskId: 'mytask123',
        status: 'completed',
        summary: 'Background command completed',
      }),
      'u_notif4',
    ));
    const worker = tree.nodes.get('toolu_w1')!;
    expect(worker.status).toBe('done');
    expect(worker.endedAt).toBe(1_700_000_003_000);
  });

  it('keeps a background subagent running on async-launch text and stops it via task-id', () => {
    const tree = createTree('bg-agent', { startedAt: 1_700_000_000_000 });
    applyMessage(tree, {
      type: 'assistant',
      uuid: 'a-agent',
      timestamp: 1_700_000_001_000,
      message: {
        id: 'msg_a',
        model: 'claude-opus-4-5',
        content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Agent', input: { subagent_type: 'tester', description: 'bg check' } }],
      },
    });
    // Background launch: no toolUseResult, just the async-launched text.
    applyMessage(tree, {
      type: 'user',
      uuid: 'u-agent-bg',
      timestamp: 1_700_000_002_000,
      toolUseResult: { status: 'async_launched', agentId: 'agent-bg-1' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'Async agent launched successfully', is_error: false }] },
    });
    expect(tree.nodes.get('toolu_s1')!.status).toBe('running');
    expect(tree.agentIds!.get('agent-bg-1')).toBe('toolu_s1');
    // End arrives as user text with only the agent id, stopped after a session restart.
    applyMessage(tree, userNotif(
      notifBody({
        taskId: 'agent-bg-1',
        status: 'stopped',
        summary: "Agent didn't finish before the previous session ended",
      }),
      'u_notif5',
    ));
    const sub = tree.nodes.get('toolu_s1')!;
    expect(sub.status).toBe('stopped');
    expect(sub.endedAt).toBe(1_700_000_003_000);
  });
});

describe('reducer: lastTool', () => {
  const bashUse = {
    type: 'assistant' as const,
    uuid: 'a-use',
    timestamp: 1_700_000_001_000,
    message: {
      id: 'msg_b1',
      model: 'claude-opus-4-5',
      content: [{ type: 'tool_use', id: 'toolu_b1', name: 'Bash', input: { command: 'npm test' } }],
    },
  };
  const text = (uuid: string, body: string) => ({
    type: 'assistant' as const,
    uuid,
    timestamp: 1_700_000_002_000,
    message: { id: `msg_${uuid}`, model: 'claude-opus-4-5', content: [{ type: 'text', text: body }] },
  });
  const userTurn = (uuid: string, body: string) => ({
    type: 'user' as const,
    uuid,
    timestamp: 1_700_000_003_000,
    message: { role: 'user' as const, content: body },
  });
  const result = (body: string) => ({
    type: 'result' as const,
    subtype: 'success',
    timestamp: 1_700_000_004_000,
    is_error: false,
    result: body,
  });

  it('is set to the tool summary by a tool_use', () => {
    const tree = createTree('lt1', { startedAt: 1_700_000_000_000 });
    applyMessage(tree, bashUse);
    const root = tree.nodes.get('root')!;
    expect(root.lastTool).toBe('npm test');
    expect(root.lastActivity).toBe('npm test');
  });

  it('is cleared by assistant text, a user turn and the result', () => {
    const tree = createTree('lt2', { startedAt: 1_700_000_000_000 });
    applyMessage(tree, bashUse);
    applyMessage(tree, text('a-text', 'Running the suite now.'));
    expect(tree.nodes.get('root')!.lastTool).toBeUndefined();
    expect(tree.nodes.get('root')!.lastActivity).toBe('Running the suite now.');

    applyMessage(tree, bashUse);
    applyMessage(tree, userTurn('u1', 'Go again'));
    expect(tree.nodes.get('root')!.lastTool).toBeUndefined();
    expect(tree.nodes.get('root')!.lastActivity).toBe('Go again');

    applyMessage(tree, bashUse);
    applyMessage(tree, result('All finished.'));
    expect(tree.nodes.get('root')!.lastTool).toBeUndefined();
    expect(tree.nodes.get('root')!.lastActivity).toBe('All finished.');
  });
});

describe('reducer: result usage fallback and bounded toolOwner', () => {
  it('records usage from result when no assistant message recorded it, without double-counting', () => {
    const tree = createTree('ru1', { startedAt: 1_700_000_000_000 });
    applyMessage(tree, { type: 'system', subtype: 'init', model: 'claude-sonnet-4-5', session_id: 'ru1' });

    applyMessage(tree, {
      type: 'assistant',
      uuid: 'a1',
      message: { id: 'msg_1', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'hi' }] },
    });
    applyMessage(tree, {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'hi',
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 },
    });
    const root = tree.nodes.get('root')!;
    expect(root.tokens).toEqual({ input: 100, output: 20, cacheRead: 10, cacheWrite: 5 });
    expect(root.costUsd).toBeGreaterThan(0);

    applyMessage(tree, {
      type: 'assistant',
      uuid: 'a2',
      message: {
        id: 'msg_2',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'again' }],
        usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    applyMessage(tree, {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'again',
      usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
    expect(root.tokens).toEqual({ input: 150, output: 30, cacheRead: 10, cacheWrite: 5 });

    applyMessage(tree, {
      type: 'assistant',
      uuid: 'a3',
      message: { id: 'msg_3', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'third' }] },
    });
    applyMessage(tree, {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'third',
      total_cost_usd: 1.25,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
    expect(root.tokens).toEqual({ input: 160, output: 35, cacheRead: 10, cacheWrite: 5 });
    expect(root.costUsd).toBe(1.25);
  });

  it('bounds toolOwner to MAX_DEDUPE (5000) entries', () => {
    const tree = createTree('cap1', { startedAt: 1_700_000_000_000 });
    for (let i = 0; i < 5005; i++) {
      applyMessage(tree, {
        type: 'assistant',
        uuid: `a_${i}`,
        message: {
          id: `msg_${i}`,
          model: 'claude-opus-4-5',
          content: [{ type: 'tool_use', id: `toolu_${i}`, name: 'Read', input: { file_path: `/f/${i}` } }],
        },
      });
    }
    expect(tree.toolOwner.size).toBe(5000);
    expect(tree.toolOwner.has('toolu_0')).toBe(false);
    expect(tree.toolOwner.has('toolu_5004')).toBe(true);
  });
});
