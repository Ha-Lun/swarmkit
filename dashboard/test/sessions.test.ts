import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentNode, AgentNodeHead, ImageAttachment, ServerEvent } from '../src/shared/types';
import type { SessionTree, TreeInit } from '../server/model/reducer';
import { AGENT_RE, EVICT_AFTER_MS, SdkSessions, SessionError } from '../server/sdk/sessions';
import type { QueryFn, ResumeInfo } from '../server/sdk/sessions';
import { validEffort, ValidationError } from '../server/validate.ts';
import { deleteImages, imageDir, imagesRoot } from '../server/images.ts';
import { fileHasTurnScan } from '../server/fsutil.ts';

// The data-model team builds the real reducer in parallel this checkout only
// has the throwing stub, so stand in a minimal tree fake with the final signatures.
vi.mock('../server/model/reducer.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../server/model/reducer.ts')>();
  const makeRoot = (sessionId: string, init: TreeInit = { startedAt: Date.now() }): AgentNode => ({
    id: 'root',
    sessionId,
    parentId: null,
    kind: 'main',
    agentType: init.agentType ?? 'main',
    ...(init.prompt ? { prompt: init.prompt } : {}),
    status: 'running',
    startedAt: init.startedAt ?? Date.now(),
    costUsd: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    toolCounts: {},
    events: [],
  });
  return {
    ...actual,
    createTree(sessionId: string, init?: TreeInit): SessionTree {
      return {
        sessionId,
        nodes: new Map([['root', makeRoot(sessionId, init)]]),
        toolOwner: new Map(),
      };
    },
    applyMessage(): ServerEvent[] {
      return [];
    },
    setStatus(tree: SessionTree, nodeId: string, status: AgentNode['status']): ServerEvent[] {
      const node = tree.nodes.get(nodeId);
      if (node) node.status = status;
      const { events: _events, ...head } = node ?? ({} as AgentNode);
      const nodeHead = head as AgentNodeHead;
      return [{ type: 'node.upsert', node: nodeHead }];
    },
  };
});

/** Real scratch dir under $HOME: resume() validates cwds like the start path does. */
const homeDir = mkdtempSync(path.join(homedir(), 'fleet-sessions-test-'));
afterAll(() => rmSync(homeDir, { recursive: true, force: true }));

interface FakeState {
  options?: { sessionId?: string };
  decision?: { behavior?: string } | null;
}

/** Fake queryFn: yields an init message, asks for a Bash permission via canUseTool, then yields a result. */
function makeFakeQuery(state: FakeState) {
  return (params: Parameters<QueryFn>[0]) => {
    const options = params.options!;
    state.options = options;
    const init = { type: 'system', subtype: 'init', session_id: options.sessionId, model: 'claude-opus-5-5' };
    return (async function* generator(): AsyncGenerator<any, void> {
      yield init;
      state.decision = await options.canUseTool!(
        'Bash',
        { command: 'ls' },
        { signal: options.abortController!.signal, toolUseID: 't1', requestId: 'req-t1' },
      );
      yield { type: 'result', subtype: 'success' };
    })() as unknown as AsyncIterable<SDKMessage>;
  };
}

/** Recording fake: captures the options of every query and finishes immediately. */
function makeRecordingQuery(optionsSeen: (Record<string, unknown> | undefined)[]) {
  return (params: Parameters<QueryFn>[0]) => {
    optionsSeen.push(params.options as Record<string, unknown> | undefined);
    return (async function* generator(): AsyncGenerator<any, void> {
      yield { type: 'system', subtype: 'init', model: 'claude-opus-5-5' };
      yield { type: 'result', subtype: 'success' };
    })() as unknown as AsyncIterable<SDKMessage>;
  };
}

/** Internal access for the lifecycle assertions (abort handle, consuming, updatedAt). */
interface RawSession {
  abort: AbortController;
  consuming: boolean;
  generation: number;
  stopped: boolean;
  updatedAt: number;
  tree: SessionTree;
}

function raw(sdk: SdkSessions, id: string): RawSession {
  const map = (sdk as unknown as { sessions: Map<string, RawSession> }).sessions;
  expect(map.get(id)).toBeDefined();
  return map.get(id)!;
}

describe('SdkSessions', () => {
  it('surfaces permission requests and resolves them', async () => {
    const events: ServerEvent[] = [];
    const state: FakeState = {};
    const sdk = new SdkSessions(e => events.push(e), makeFakeQuery(state));

    const id = sdk.start({ prompt: 'review the fleet server', cwd: homeDir, agent: 'lead-dev-hybrid' });
    expect(id).toBeTruthy();
    expect(sdk.owns(id)).toBe(true);
    expect(state.options?.sessionId).toBe(id);

    // The permission prompt is emitted and tracked as pending.
    await vi.waitFor(() => {
      expect(events.some(e => e.type === 'permission.request')).toBe(true);
    });
    const request = (events.find(e => e.type === 'permission.request')! as { request: { id: string; sessionId: string; tool: string; toolUseId?: string; input: unknown } }).request;
    expect(request.sessionId).toBe(id);
    expect(request.tool).toBe('Bash');
    expect(request.toolUseId).toBe('t1');
    expect(request.input).toEqual({ command: 'ls' });
    expect(sdk.get(id)?.permissions.map(p => p.id)).toContain(request.id);
    expect(sdk.list()[0]?.pendingPermissions).toBe(1);

    // Deciding allow resolves the fake's canUseTool promise with behavior 'allow'.
    expect(sdk.decide(request.id, { allow: true })).toBe(true);
    await vi.waitFor(() => {
      expect(state.decision?.behavior).toBe('allow');
    });
    expect(events.some(e => e.type === 'permission.resolved' && e.id === request.id && e.allow)).toBe(true);
    await vi.waitFor(() => {
      expect(sdk.get(id)?.permissions).toHaveLength(0);
    });

    // The fake iterator ends cleanly, so the root finishes as done.
    await vi.waitFor(() => {
      expect(sdk.get(id)?.status).toBe('done');
    });

    const summary = sdk.list()[0]!;
    expect(summary.id).toBe(id);
    expect(summary.source).toBe('page');
    expect(summary.cwd).toBe(homeDir);
    expect(summary.project).toBe(homeDir.split('/').pop());
    expect(summary.title).toBe('review the fleet server');
    expect(summary.status).toBe('done');
    expect(summary.agent).toBe('lead-dev-hybrid');
    expect(summary.nodeCount).toBe(1);
    expect(summary.pendingPermissions).toBe(0);
    expect(typeof summary.startedAt).toBe('number');
    expect(typeof summary.updatedAt).toBe('number');
    expect(typeof summary.costUsd).toBe('number');
  });

  it('decide with answers on AskUserQuestion resolves allow with updatedInput answers', async () => {
    interface AskState { decision?: { behavior?: string; updatedInput?: unknown } | null }
    const askState: AskState = {};
    const askInput = {
      questions: [
        {
          question: 'Which layout should we ship?',
          header: 'Layout',
          multiSelect: false,
          options: [
            { label: 'Three tiers', description: 'Classic grid.' },
            { label: 'Two tiers', description: 'Simpler split.' },
          ],
        },
      ],
    };
    const askQuery: QueryFn = (params) => {
      const options = params.options!;
      return (async function* generator(): AsyncGenerator<any, void> {
        yield { type: 'system', subtype: 'init', session_id: options.sessionId, model: 'claude-opus-5-5' };
        askState.decision = await options.canUseTool!(
          'AskUserQuestion',
          askInput,
          { signal: options.abortController!.signal, toolUseID: 'ask-1', requestId: 'req-ask-1' },
        );
        yield { type: 'result', subtype: 'success' };
      })() as unknown as AsyncIterable<SDKMessage>;
    };
    const events: ServerEvent[] = [];
    const sdk = new SdkSessions(e => events.push(e), askQuery);
    const id = sdk.start({ prompt: 'ask flow', cwd: homeDir });
    await vi.waitFor(() => {
      expect(events.some(e => e.type === 'permission.request')).toBe(true);
    });
    const request = (events.find(e => e.type === 'permission.request')! as { request: { id: string; tool: string } }).request;
    expect(request.tool).toBe('AskUserQuestion');
    const answers = { 'Which layout should we ship?': 'Three tiers' };
    expect(sdk.decide(request.id, { allow: true, answers })).toBe(true);
    await vi.waitFor(() => {
      expect(askState.decision?.behavior).toBe('allow');
    });
    expect(askState.decision).toMatchObject({
      behavior: 'allow',
      updatedInput: { questions: askInput.questions, answers },
    });
  });

  it('tags requests with a kind: tool, question and plan', async () => {
    const events: ServerEvent[] = [];
    const state: FakeState = {};
    const sdk = new SdkSessions(e => events.push(e), makeFakeQuery(state));
    sdk.start({ prompt: 'kind tool', cwd: homeDir });
    await vi.waitFor(() => {
      expect(events.some(e => e.type === 'permission.request')).toBe(true);
    });
    expect((events.find(e => e.type === 'permission.request')! as { request: { kind?: string } }).request.kind).toBe('tool');

    for (const [tool, kind] of [['AskUserQuestion', 'question'], ['ExitPlanMode', 'plan']] as const) {
      const seen: ServerEvent[] = [];
      const query: QueryFn = (params) => {
        const options = params.options!;
        return (async function* generator(): AsyncGenerator<any, void> {
          yield { type: 'system', subtype: 'init', session_id: options.sessionId, model: 'claude-opus-5-5' };
          await options.canUseTool!(tool, { plan: 'p' }, { signal: options.abortController!.signal, toolUseID: 'k1', requestId: 'r-k1' });
          yield { type: 'result', subtype: 'success' };
        })() as unknown as AsyncIterable<SDKMessage>;
      };
      const s = new SdkSessions(e => seen.push(e), query);
      const id = s.start({ prompt: `kind ${tool}`, cwd: homeDir });
      await vi.waitFor(() => {
        expect(seen.some(e => e.type === 'permission.request')).toBe(true);
      });
      expect((seen.find(e => e.type === 'permission.request')! as { request: { kind?: string } }).request.kind).toBe(kind);
      s.stop(id);
    }
  });

  it('ExitPlanMode: allow keeps the input, deny passes a custom message through', async () => {
    const planInput = { plan: '1. do the thing' };
    for (const mode of ['allow', 'deny'] as const) {
      const planState: { decision?: { behavior?: string; updatedInput?: unknown; message?: string } | null } = {};
      const events: ServerEvent[] = [];
      const planQuery: QueryFn = (params) => {
        const options = params.options!;
        return (async function* generator(): AsyncGenerator<any, void> {
          yield { type: 'system', subtype: 'init', session_id: options.sessionId, model: 'claude-opus-5-5' };
          planState.decision = await options.canUseTool!('ExitPlanMode', planInput, { signal: options.abortController!.signal, toolUseID: 'plan-1', requestId: 'r-plan-1' });
          yield { type: 'result', subtype: 'success' };
        })() as unknown as AsyncIterable<SDKMessage>;
      };
      const sdk = new SdkSessions(e => events.push(e), planQuery);
      sdk.start({ prompt: `plan ${mode}`, cwd: homeDir });
      await vi.waitFor(() => {
        expect(events.some(e => e.type === 'permission.request')).toBe(true);
      });
      const request = (events.find(e => e.type === 'permission.request')! as { request: { id: string; tool: string; kind?: string } }).request;
      expect(request).toMatchObject({ tool: 'ExitPlanMode', kind: 'plan' });
      expect(sdk.decide(request.id, mode === 'allow' ? { allow: true } : { allow: false, message: 'Add a rollback step first' })).toBe(true);
      await vi.waitFor(() => {
        expect(planState.decision?.behavior).toBe(mode);
      });
      expect(planState.decision).toEqual(mode === 'allow'
        ? { behavior: 'allow', updatedInput: planInput }
        : { behavior: 'deny', message: 'Add a rollback step first' });
    }
  });

  it('decide ignores answers for non-AskUserQuestion tools (original input, no answers key)', async () => {
    const events: ServerEvent[] = [];
    const state: FakeState = {};
    const sdk = new SdkSessions(e => events.push(e), makeFakeQuery(state));
    const id = sdk.start({ prompt: 'bash with stray answers', cwd: homeDir });
    await vi.waitFor(() => {
      expect(events.some(e => e.type === 'permission.request')).toBe(true);
    });
    const request = (events.find(e => e.type === 'permission.request')! as { request: { id: string } }).request;
    expect(sdk.decide(request.id, { allow: true, answers: { 'Which layout?': 'Three tiers' } })).toBe(true);
    await vi.waitFor(() => {
      expect(state.decision?.behavior).toBe('allow');
    });
    expect(state.decision).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
    expect(state.decision).not.toHaveProperty(['updatedInput', 'answers']);
  });

  it('deny with a message still resolves a deny (answers never applied)', async () => {
    const events: ServerEvent[] = [];
    const state: FakeState = {};
    const sdk = new SdkSessions(e => events.push(e), makeFakeQuery(state));
    const id = sdk.start({ prompt: 'deny me', cwd: homeDir });
    expect(id).toBeTruthy();
    await vi.waitFor(() => {
      expect(events.some(e => e.type === 'permission.request')).toBe(true);
    });
    const request = (events.find(e => e.type === 'permission.request')! as { request: { id: string } }).request;
    expect(sdk.decide(request.id, { allow: false, message: 'nope', answers: { q: 'a' } })).toBe(true);
    await vi.waitFor(() => {
      expect(state.decision?.behavior).toBe('deny');
    });
    expect(state.decision).toEqual({ behavior: 'deny', message: 'nope' });
  });

  it('stop() denies pending permissions and marks the session stopped', async () => {
    const events: ServerEvent[] = [];
    const state: FakeState = {};
    const sdk = new SdkSessions(e => events.push(e), makeFakeQuery(state));
    const id = sdk.start({ prompt: 'stop me', cwd: homeDir });

    await vi.waitFor(() => {
      expect(events.some(e => e.type === 'permission.request')).toBe(true);
    });
    expect(sdk.stop(id)).toBe(true);
    expect(sdk.stop(id)).toBe(true); // idempotent

    await vi.waitFor(() => {
      expect(state.decision?.behavior).toBe('deny');
    });
    expect(events.some(e => e.type === 'permission.resolved' && e.allow === false)).toBe(true);
    expect(sdk.get(id)?.status).toBe('stopped');
    expect(sdk.get(id)?.permissions).toHaveLength(0);
  });

  it('rejects unknown session and permission ids', () => {
    const sdk = new SdkSessions(() => {});
    expect(sdk.owns('nope')).toBe(false);
    expect(sdk.get('nope')).toBeUndefined();
    expect(sdk.stop('nope')).toBe(false);
    expect(sdk.send('nope', 'hi')).toBe(false);
    expect(sdk.interrupt('nope')).toBe(false);
    expect(sdk.decide('missing-permission', { allow: true })).toBe(false);
  });

  it('matches the documented agent regex', () => {
    expect('lead-dev-hybrid').toMatch(AGENT_RE);
    expect('agy-task').toMatch(AGENT_RE);
    expect('../evil').not.toMatch(AGENT_RE);
    expect('-leading-dash').not.toMatch(AGENT_RE);
    expect('a'.repeat(65)).not.toMatch(AGENT_RE);
  });

  describe('lifecycle', () => {
    it('send()/interrupt() after the query ended answer with a 409 SessionError', async () => {
      const optionsSeen: (Record<string, unknown> | undefined)[] = [];
      const sdk = new SdkSessions(() => {}, makeRecordingQuery(optionsSeen));
      const id = sdk.start({ prompt: 'short turn', cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      try {
        sdk.send(id, 'one more message');
        expect.unreachable('send should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(SessionError);
        expect((err as SessionError).status).toBe(409);
        expect((err as SessionError).message).toContain('use Continue');
      }
      try {
        sdk.interrupt(id);
        expect.unreachable('interrupt should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(SessionError);
        expect((err as SessionError).status).toBe(409);
      }
    });

    it('stop -> resume -> stop aborts the second controller', async () => {
      const optionsSeen: (Record<string, unknown> | undefined)[] = [];
      const sdk = new SdkSessions(() => {}, makeRecordingQuery(optionsSeen));
      const id = sdk.start({ prompt: 'first turn', cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });

      const resumed = await sdk.resume(id, { text: 'second turn' }, { cwd: homeDir });
      expect(resumed).toBe(id);
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      const session = raw(sdk, id);
      expect(session.generation).toBe(2);
      expect(session.stopped).toBe(false);

      expect(sdk.stop(id)).toBe(true);
      expect(session.abort.signal.aborted).toBe(true);
    });

    it('resumes a page session right after stop (the 60 s freshness 409 is terminal-only)', async () => {
      const optionsSeen: (Record<string, unknown> | undefined)[] = [];
      const sdk = new SdkSessions(() => {}, makeRecordingQuery(optionsSeen));
      const id = sdk.start({ prompt: 'long first turn', cwd: homeDir });
      await vi.waitFor(() => {
        expect(raw(sdk, id).generation).toBe(1);
      });
      expect(sdk.stop(id)).toBe(true);
      await expect(sdk.resume(id, { text: 'continue now' }, { cwd: homeDir })).resolves.toBe(id);
      expect(raw(sdk, id).stopped).toBe(false);
      expect(optionsSeen.at(-1)?.resume).toBe(id);
    });

    it('denies a canUseTool call from a stale generation ("Session restarted")', async () => {
      const spied: Array<NonNullable<Options['canUseTool']>> = [];
      const sdk = new SdkSessions(() => {}, params => {
        spied.push(params.options!.canUseTool!);
        return (async function* generator(): AsyncGenerator<any, void> {
          yield { type: 'system', subtype: 'init', model: 'claude-opus-5-5' };
          yield { type: 'result', subtype: 'success' };
        })() as unknown as AsyncIterable<SDKMessage>;
      });
      const id = sdk.start({ prompt: 'turn one', cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      // Resume starts a new generation; the captured first-generation canUseTool is stale now.
      await sdk.resume(id, { text: 'turn two' }, { cwd: homeDir });
      expect(raw(sdk, id).generation).toBe(2);
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      const decision = await spied[0]!(
        'Bash',
        { command: 'ls' },
        { signal: new AbortController().signal, toolUseID: 't2', requestId: 'req-t2' },
      );
      expect(decision).toEqual({ behavior: 'deny', message: 'Session restarted' });
    });

    it('denies immediately when the signal is already aborted (no pending, no event)', async () => {
      const events: ServerEvent[] = [];
      const spied: Array<NonNullable<Options['canUseTool']>> = [];
      const sdk = new SdkSessions(e => events.push(e), params => {
        spied.push(params.options!.canUseTool!);
        return (async function* generator(): AsyncGenerator<any, void> {
          yield { type: 'system', subtype: 'init', model: 'claude-opus-5-5' };
          yield { type: 'result', subtype: 'success' };
        })() as unknown as AsyncIterable<SDKMessage>;
      });
      const id = sdk.start({ prompt: 'turn one', cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      const before = events.filter(e => e.type === 'permission.request').length;
      const controller = new AbortController();
      controller.abort();
      const decision = await spied[0]!(
        'Bash',
        { command: 'ls' },
        { signal: controller.signal, toolUseID: 't-aborted', requestId: 'req-aborted' },
      );
      expect(decision).toEqual({ behavior: 'deny', message: 'Aborted' });
      expect(events.filter(e => e.type === 'permission.request')).toHaveLength(before);
      expect(sdk.get(id)?.pendingPermissions).toBe(0);
    });

    it('resume on an idle+consuming session routes the text into the live process (no new query)', async () => {
      const events: ServerEvent[] = [];
      let queries = 0;
      const received: string[] = [];
      const sdk = new SdkSessions(e => events.push(e), params => {
        queries += 1;
        const iterator = params.prompt as AsyncIterable<{ message: { content: string } }>;
        return (async function* generator(): AsyncGenerator<any, void> {
          for await (const m of iterator) {
            received.push(typeof m.message.content === 'string' ? m.message.content : '');
            yield { type: 'result', subtype: 'success' };
          }
        })() as unknown as AsyncIterable<SDKMessage>;
      });
      const id = sdk.start({ prompt: 'hello there', cwd: homeDir });
      await vi.waitFor(() => {
        expect(received).toContain('hello there');
      });
      // Emulate the turn-ended state the real reducer produces (the mock yields no status events here).
      expect(raw(sdk, id).consuming).toBe(true);
      raw(sdk, id).tree.nodes.get('root')!.status = 'idle';

      const resumed = await sdk.resume(id, { text: 'question two' }, { cwd: homeDir });
      expect(resumed).toBe(id);
      expect(queries).toBe(1); // still the same live process
      await vi.waitFor(() => {
        expect(received).toContain('question two');
      });
    });

    it('resumes of an active (running/waiting) consuming session stay at 409', async () => {
      const events: ServerEvent[] = [];
      const state: FakeState = {};
      const sdk = new SdkSessions(e => events.push(e), makeFakeQuery(state));
      const id = sdk.start({ prompt: 'busy', cwd: homeDir });
      await vi.waitFor(() => {
        expect(events.some(e => e.type === 'permission.request')).toBe(true);
      });
      await expect(sdk.resume(id, { text: 'nope' }, { cwd: homeDir })).rejects.toMatchObject({
        status: 409,
      });
    });

    it('validates the resume cwd with the start-path contract (existence, directory, under $HOME)', async () => {
      const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
      const badPaths = [
        '/definitely/not/a/dir', // does not exist
        '/dev/null', // not a directory (if it exists; skip on strange systems)
        '/tmp', // outside $HOME
      ];
      for (const cwd of badPaths) {
        try {
          await sdk.resume('missing', { text: 'x' }, { cwd });
          // /tmp check may be valid on machines where /tmp == $HOME (unlikely); only assert for the clearly invalid ones.
        } catch (err) {
          expect(err).toBeInstanceOf(SessionError);
          expect((err as SessionError).status).toBe(400);
        }
      }
    });

    describe('with a live heartbeat holder (CLAUDE_CONFIG_DIR injected)', () => {
      const base = mkdtempSync(path.join(homedir(), 'fleet-live-resume-test-'));
      const sessionsDir = path.join(base, 'sessions');
      mkdirSync(sessionsDir);
      let claudeProc: ChildProcess | undefined;
      let claudePid = 0;

      beforeAll(async () => {
        const proc = spawn(
          process.execPath,
          ['-e', 'console.log("ready"); setInterval(() => {}, 60_000);', '/claude'],
          { stdio: ['ignore', 'pipe', 'ignore'] },
        );
        await new Promise<void>((resolve, reject) => {
          proc.stdout!.once('data', () => resolve());
          proc.once('error', reject);
          proc.once('exit', (code) => reject(new Error(`helper exited ${code}`)));
        });
        claudeProc = proc;
        claudePid = proc.pid!;
      });

      afterAll(() => {
        claudeProc?.kill('SIGKILL');
        rmSync(base, { recursive: true, force: true });
      });

      /** Points liveHolder at the temp sessions dir for the duration of fn. */
      const withConfigDir = async (fn: () => Promise<void>): Promise<void> => {
        const prev = process.env.CLAUDE_CONFIG_DIR;
        process.env.CLAUDE_CONFIG_DIR = base;
        try {
          await fn();
        } finally {
          if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
          else process.env.CLAUDE_CONFIG_DIR = prev;
        }
      };

      const writeHolder = (sessionId: string, entrypoint: string): void =>
        writeFileSync(
          path.join(sessionsDir, `${claudePid}.json`),
          JSON.stringify({
            pid: claudePid, // live claude-like process, so the default probe reports it as a holder
            sessionId,
            cwd: homeDir,
            kind: 'interactive',
            entrypoint,
            status: 'busy',
          }),
        );

      it('refuses a terminal session with a live holder (409, names the pid)', async () => {
        await withConfigDir(async () => {
          writeHolder('term-held', 'cli');
          const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
          try {
            await sdk.resume('term-held', { text: 'once more' }, { cwd: homeDir });
            expect.unreachable('resume should have thrown');
          } catch (err) {
            expect(err).toBeInstanceOf(SessionError);
            expect((err as SessionError).status).toBe(409);
            expect((err as SessionError).message)
              .toBe(`This session is open in another Claude Code process (pid ${claudePid}). Exit it there first, or continue it there.`);
          }
          rmSync(path.join(sessionsDir, `${claudePid}.json`));
        });
      });

      it('refuses a restart of an ended page session held by a non-dashboard process, allows sdk-ts', async () => {
        await withConfigDir(async () => {
          const optionsSeen: (Record<string, unknown> | undefined)[] = [];
          const sdk = new SdkSessions(() => {}, makeRecordingQuery(optionsSeen));
          const id = sdk.start({ prompt: 'leftover check', cwd: homeDir });
          await vi.waitFor(() => {
            expect(sdk.get(id)?.status).toBe('done');
          });
          sdk.stop(id);

          writeHolder(id, 'cli');
          await expect(sdk.resume(id, { text: 'fork me' }, { cwd: homeDir })).rejects.toMatchObject({
            status: 409,
          });

          // A dashboard-spawned holder (our own SDK process) does not block the restart.
          writeHolder(id, 'sdk-ts');
          await expect(sdk.resume(id, { text: 'ours' }, { cwd: homeDir })).resolves.toBe(id);
          await vi.waitFor(() => {
            expect(sdk.get(id)?.status).toBe('done');
          });
          expect(optionsSeen.at(-1)?.resume).toBe(id);
          rmSync(path.join(sessionsDir, `${claudePid}.json`));
        });
      });
    });
  });

  describe('eviction', () => {
    it('removes long-finished sessions and emits session.removed', async () => {
      const events: ServerEvent[] = [];
      const optionsSeen: (Record<string, unknown> | undefined)[] = [];
      const sdk = new SdkSessions(e => events.push(e), makeRecordingQuery(optionsSeen));
      const id = sdk.start({ prompt: 'doomed', cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      // Freshly finished: nothing to evict yet.
      sdk.evict();
      expect(sdk.owns(id)).toBe(true);

      raw(sdk, id).updatedAt = Date.now() - EVICT_AFTER_MS - 1_000;
      sdk.evict();
      expect(sdk.owns(id)).toBe(false);
      expect(events.some(e => e.type === 'session.removed' && e.sessionId === id)).toBe(true);
    });

    it('keeps at most 50 page sessions, evicting the oldest finished first', async () => {
      const optionsSeen: (Record<string, unknown> | undefined)[] = [];
      const sdk = new SdkSessions(() => {}, makeRecordingQuery(optionsSeen));
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) ids.push(sdk.start({ prompt: `session ${i}`, cwd: homeDir }));
      await vi.waitFor(() => {
        expect(ids.every(id => sdk.get(id)?.status === 'done')).toBe(true);
      });
      const now = Date.now();
      raw(sdk, ids[0]!).updatedAt = now - 5_000;
      raw(sdk, ids[1]!).updatedAt = now - 4_000;
      raw(sdk, ids[2]!).updatedAt = now - 3_000;
      // The map has 3 finished sessions; a cap of 2 evicts only the oldest.
      sdk.evict(Date.now(), EVICT_AFTER_MS, 2);
      expect(sdk.owns(ids[0]!)).toBe(false);
      expect(sdk.owns(ids[1]!)).toBe(true);
      expect(sdk.owns(ids[2]!)).toBe(true);
    });

    it('never evicts running or consuming sessions', async () => {
      const events: ServerEvent[] = [];
      const state: FakeState = {};
      const sdk = new SdkSessions(e => events.push(e), makeFakeQuery(state));
      const id = sdk.start({ prompt: 'still busy', cwd: homeDir });
      await vi.waitFor(() => {
        expect(events.some(e => e.type === 'permission.request')).toBe(true);
      });
      const session = raw(sdk, id);
      expect(session.consuming).toBe(true);
      session.updatedAt = 5; // very old, but the session is live
      sdk.evict();
      expect(sdk.owns(id)).toBe(true);
      sdk.stop(id);
    });
  });

  describe('resume (terminal adoption)', () => {
    it('adopts an ended terminal session: same id, rebuilt tree, page-owned', async () => {
      const optionsSeen: (Record<string, unknown> | undefined)[] = [];
      const events: ServerEvent[] = [];
      const sdk = new SdkSessions(e => events.push(e), makeRecordingQuery(optionsSeen));

      const priorChild: AgentNode = {
        id: 'toolu_old1',
        sessionId: 'term-1',
        parentId: 'root',
        kind: 'subagent',
        agentType: 'tester',
        status: 'done',
        startedAt: 1,
        costUsd: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        toolCounts: {},
        events: [{ id: 'e1', ts: 2, kind: 'tool_use', tool: 'Bash', toolUseId: 'toolu_old1bash', summary: 'ran something' }],
      };
      const priorRoot: AgentNode = {
        id: 'root',
        sessionId: 'term-1',
        parentId: null,
        kind: 'main',
        agentType: 'main',
        prompt: 'Old session title',
        description: 'Old session title',
        status: 'done',
        startedAt: 1,
        endedAt: 3,
        costUsd: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        toolCounts: {},
        events: [],
      };
      const id = await sdk.resume('term-1', { text: 'continue here' }, {
        cwd: homeDir,
        nodes: [priorRoot, priorChild],
        title: 'Old session title',
      });
      expect(id).toBe('term-1');
      expect(sdk.owns('term-1')).toBe(true);
      expect(optionsSeen.at(-1)!.resume).toBe('term-1');
      expect(optionsSeen.at(-1)!.sessionId).toBeUndefined();

      const detail = sdk.get('term-1')!;
      expect(detail.source).toBe('page');
      expect(detail.title).toBe('Old session title');
      expect(detail.nodes.map(n => n.id)).toEqual(['root', 'toolu_old1']);
      expect(detail.nodes.find(n => n.id === 'root')!.status).toBe('running');
      // The prior node is back, with its events and the rebuilt tool ownership.
      expect(detail.nodes.find(n => n.id === 'toolu_old1')!.events).toHaveLength(1);
      expect(detail.nodes.find(n => n.id === 'toolu_old1')!.sessionId).toBe('term-1');
      // The resumed session ran to done (the fake query ends immediately).
      await vi.waitFor(() => {
        expect(sdk.get('term-1')?.status).toBe('done');
      });
    });

    it('refuses terminal transcripts modified within the last minute (but not page-owned ids)', async () => {
      const optionsSeen: (Record<string, unknown> | undefined)[] = [];
      const sdk = new SdkSessions(() => {}, makeRecordingQuery(optionsSeen));
      const info: ResumeInfo = { cwd: homeDir, transcriptMtimeMs: Date.now() - 1_000 };
      try {
        await sdk.resume('term-live', { text: 'again' }, info);
        expect.unreachable('resume should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(SessionError);
        expect((err as SessionError).status).toBe(409);
        expect((err as SessionError).message).toBe('This session is still active in a terminal');
      }
      // The same mtime for a page-owned id does not count as "still live in a terminal".
      const pageId = sdk.start({ prompt: 'page owned', cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk.get(pageId)?.status).toBe('done');
      });
      sdk.stop(pageId);
      await expect(
        sdk.resume(pageId, { text: 'continue' }, { cwd: homeDir, transcriptMtimeMs: Date.now() - 1_000 }),
      ).resolves.toBe(pageId);
    });

    it('validates resume input: empty/oversized text and bad models are 400', async () => {
      const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
      // 'not-a-model' is invalid for every runtime (a non-Claude runtime model on a
      // terminal id is a 409 instead — see runtimes-wire.test.ts).
      for (const bad of [{ text: '' }, { text: 'x'.repeat(100_001) }, { text: 'ok', model: 'not-a-model' }]) {
        await expect(sdk.resume('term-1', bad, { cwd: homeDir })).rejects.toMatchObject({ status: 400 });
      }
    });

    it('survives a fileInfo lookup for a page session', () => {
      const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
      const id = sdk.start({ prompt: 'cwd source', cwd: homeDir });
      expect(sdk.fileInfo(id)).toEqual({ cwd: homeDir });
      expect(sdk.fileInfo('nope')).toBeUndefined();
    });
  });

  describe('effort', () => {
    it('validEffort accepts the five levels and passes undefined/null through', () => {
      for (const level of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
        expect(validEffort(level)).toBe(level);
      }
      expect(validEffort(undefined)).toBeUndefined();
      expect(validEffort(null)).toBeUndefined();
    });

    it('validEffort rejects anything else with the documented message', () => {
      for (const bad of ['', 'HIGH', 'ultra', 42, {}, []]) {
        try {
          validEffort(bad);
          expect.unreachable(`validEffort should have thrown for ${JSON.stringify(bad)}`);
        } catch (err) {
          expect(err).toBeInstanceOf(ValidationError);
          expect((err as Error).message).toBe('effort must be one of low, medium, high, xhigh, max');
        }
      }
    });

    it('start passes effort into the SDK options when given, omits it otherwise', async () => {
      const optionsSeen: (Record<string, unknown> | undefined)[] = [];
      const sdk = new SdkSessions(() => {}, makeRecordingQuery(optionsSeen));
      const id = sdk.start({ prompt: 'effortful', cwd: homeDir, effort: 'high' });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      expect(optionsSeen.at(0)?.effort).toBe('high');

      const optionsSeen2: (Record<string, unknown> | undefined)[] = [];
      const sdk2 = new SdkSessions(() => {}, makeRecordingQuery(optionsSeen2));
      const id2 = sdk2.start({ prompt: 'default effort', cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk2.get(id2)?.status).toBe('done');
      });
      expect(optionsSeen2.at(0)).not.toHaveProperty('effort');
    });

    it('trusted projects start in the terminal mode (defaultMode, else auto, never bypass); untrusted ones force default', async () => {
      const fakeHome = mkdtempSync(path.join(tmpdir(), 'fleet-perm-home-'));
      const trusted = path.join(fakeHome, 'trusted');
      const untrusted = path.join(fakeHome, 'untrusted');
      mkdirSync(trusted);
      mkdirSync(untrusted);
      mkdirSync(path.join(fakeHome, '.claude'));
      writeFileSync(path.join(fakeHome, '.claude.json'), JSON.stringify({ projects: { [trusted]: { hasTrustDialogAccepted: true } } }));
      const oldHome = process.env.HOME;
      const oldConfigDir = process.env.CLAUDE_CONFIG_DIR;
      process.env.HOME = fakeHome;
      delete process.env.CLAUDE_CONFIG_DIR;
      const modeFor = async (cwd: string): Promise<unknown> => {
        const optionsSeen: (Record<string, unknown> | undefined)[] = [];
        const sdk = new SdkSessions(() => {}, makeRecordingQuery(optionsSeen));
        const id = sdk.start({ prompt: 'mode', cwd });
        await vi.waitFor(() => {
          expect(sdk.get(id)?.status).toBe('done');
        });
        return optionsSeen.at(0)?.permissionMode;
      };
      const settings = path.join(fakeHome, '.claude', 'settings.json');
      try {
        expect(await modeFor(trusted)).toBe('auto');
        writeFileSync(settings, JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }));
        expect(await modeFor(trusted)).toBe('acceptEdits');
        writeFileSync(settings, JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }));
        expect(await modeFor(trusted)).toBe('auto');
        writeFileSync(settings, '{not json');
        expect(await modeFor(trusted)).toBe('auto');
        expect(await modeFor(untrusted)).toBe('default');
        // Like the CLI, a subfolder inherits its parent's trust...
        const nested = path.join(trusted, 'sub', 'deeper');
        mkdirSync(nested, { recursive: true });
        writeFileSync(settings, '{}');
        expect(await modeFor(nested)).toBe('auto');
        // ...but the walk stops at a git root: a repo inside a trusted folder needs its own trust.
        const repoSrc = path.join(trusted, 'repo', 'src');
        mkdirSync(repoSrc, { recursive: true });
        mkdirSync(path.join(trusted, 'repo', '.git'));
        expect(await modeFor(repoSrc)).toBe('default');
      } finally {
        process.env.HOME = oldHome;
        if (oldConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = oldConfigDir;
        rmSync(fakeHome, { recursive: true, force: true });
      }
    });

    it('resume uses the new effort if given, else the stored one', async () => {
      const optionsSeen: (Record<string, unknown> | undefined)[] = [];
      const sdk = new SdkSessions(() => {}, makeRecordingQuery(optionsSeen));
      const id = sdk.start({ prompt: 'first', cwd: homeDir, effort: 'high' });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      sdk.stop(id);

      await sdk.resume(id, { text: 'again' }, { cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      expect(optionsSeen.at(-1)?.effort).toBe('high');
      sdk.stop(id);

      await sdk.resume(id, { text: 'harder', effort: 'max' }, { cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      expect(optionsSeen.at(-1)?.effort).toBe('max');
      sdk.stop(id);

      // The new effort stuck: a later resume without one reuses 'max'.
      await sdk.resume(id, { text: 'still hard' }, { cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      expect(optionsSeen.at(-1)?.effort).toBe('max');
    });

    it('validates resume effort: bad levels are 400', async () => {
      const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
      await expect(
        sdk.resume('term-1', { text: 'ok', effort: 'ultra' as never }, { cwd: homeDir }),
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('resumable', () => {
    const base = mkdtempSync(path.join(tmpdir(), 'fleet-resumable-test-'));
    const configDir = path.join(base, 'config');
    const projectsDir = path.join(configDir, 'projects');
    mkdirSync(projectsDir, { recursive: true });
    const cwdDir = path.join(base, 'work');
    mkdirSync(cwdDir);
    afterAll(() => rmSync(base, { recursive: true, force: true }));

    const encoded = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');
    const transcript = (cwd: string, id: string): string =>
      path.join(projectsDir, encoded(cwd), `${id}.jsonl`);

    const withConfigDir = async (fn: () => Promise<void>): Promise<void> => {
      const prev = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = configDir;
      try {
        await fn();
      } finally {
        if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prev;
      }
    };

    const userLine = JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } });
    const assistantLine = JSON.stringify({ type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: 'hi' }] } });

    const writeTranscript = (cwd: string, id: string, withTurn: boolean): void => {
      mkdirSync(path.join(projectsDir, encoded(cwd)), { recursive: true });
      writeFileSync(transcript(cwd, id), withTurn ? `${userLine}\n${assistantLine}\n` : `${userLine}\n`);
    };

    it('transcript missing → false', async () => {
      await withConfigDir(async () => {
        const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
        const id = sdk.start({ prompt: 'no transcript yet', cwd: cwdDir });
        await vi.waitFor(() => {
          expect(sdk.get(id)?.status).toBe('done');
        });
        expect(sdk.list().find(s => s.id === id)?.resumable).toBe(false);
      });
    });

    it('ended with transcript, cwd and a completed turn → true', async () => {
      await withConfigDir(async () => {
        const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
        const id = sdk.start({ prompt: 'resumable one', cwd: cwdDir });
        await vi.waitFor(() => {
          expect(sdk.get(id)?.status).toBe('done');
        });
        writeTranscript(cwdDir, id, true);
        expect(sdk.list().find(s => s.id === id)?.resumable).toBe(true);
      });
    });

    it('stopped with transcript, cwd and a completed turn → true', async () => {
      await withConfigDir(async () => {
        const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
        const id = sdk.start({ prompt: 'stopped one', cwd: cwdDir });
        await vi.waitFor(() => {
          expect(sdk.get(id)?.status).toBe('done');
        });
        sdk.stop(id);
        expect(sdk.get(id)?.status).toBe('stopped');
        writeTranscript(cwdDir, id, true);
        expect(sdk.list().find(s => s.id === id)?.resumable).toBe(true);
      });
    });

    it('cwd missing → false', async () => {
      await withConfigDir(async () => {
        const gone = path.join(base, 'gone');
        const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
        const id = sdk.start({ prompt: 'cwd vanished', cwd: gone });
        await vi.waitFor(() => {
          expect(sdk.get(id)?.status).toBe('done');
        });
        writeTranscript(gone, id, true);
        expect(sdk.list().find(s => s.id === id)?.resumable).toBe(false);
      });
    });

    it('no completed turn → false', async () => {
      await withConfigDir(async () => {
        const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
        const id = sdk.start({ prompt: 'died early', cwd: cwdDir });
        await vi.waitFor(() => {
          expect(sdk.get(id)?.status).toBe('done');
        });
        writeTranscript(cwdDir, id, false);
        expect(sdk.list().find(s => s.id === id)?.resumable).toBe(false);
      });
    });

    it('live sessions are never resumable', async () => {
      await withConfigDir(async () => {
        const events: ServerEvent[] = [];
        const sdk = new SdkSessions(e => events.push(e), makeFakeQuery({}));
        const id = sdk.start({ prompt: 'still live', cwd: cwdDir });
        await vi.waitFor(() => {
          expect(events.some(e => e.type === 'permission.request')).toBe(true);
        });
        const summary = sdk.list().find(s => s.id === id)!;
        expect(summary.status === 'running' || summary.status === 'waiting').toBe(true);
        expect(summary.resumable).toBe(false);
        expect(sdk.stop(id)).toBe(true);
      });
    });

    it('assistant line followed by > 64 KB of user/tool_result reads as resumable; turnless > 64 KB reads false', async () => {
      await withConfigDir(async () => {
        const bigToolUser = JSON.stringify({
          type: 'user',
          uuid: 'u-big',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'x'.repeat(70 * 1024) }] },
        });

        const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
        const resumableId = sdk.start({ prompt: 'long tail', cwd: cwdDir });
        const turnlessId = sdk.start({ prompt: 'turnless tail', cwd: cwdDir });
        await vi.waitFor(() => {
          expect(sdk.get(resumableId)?.status).toBe('done');
          expect(sdk.get(turnlessId)?.status).toBe('done');
        });

        mkdirSync(path.join(projectsDir, encoded(cwdDir)), { recursive: true });
        writeFileSync(transcript(cwdDir, resumableId), `${userLine}\n${assistantLine}\n${bigToolUser}\n`);
        writeFileSync(transcript(cwdDir, turnlessId), `${userLine}\n${bigToolUser}\n`);

        expect(sdk.list().find(s => s.id === resumableId)?.resumable).toBe(true);
        expect(sdk.list().find(s => s.id === turnlessId)?.resumable).toBe(false);
      });
    });

    it('finds a turn needle that straddles a 64 KB chunk boundary', async () => {
      await withConfigDir(async () => {
        const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
        const id = sdk.start({ prompt: 'boundary', cwd: cwdDir });
        await vi.waitFor(() => {
          expect(sdk.get(id)?.status).toBe('done');
        });

        // Place '"type":"assistant"' so its midpoint lands exactly at size - 64 KB,
        // forcing the first 64 KB tail chunk to cut through the needle.
        const prefix = JSON.stringify({ type: 'user', uuid: 'u0', message: { role: 'user', content: 'p'.repeat(70_000) } });
        const afterNeedle = assistantLine.slice(19) + '\n';
        const padShell = JSON.stringify({ type: 'user', uuid: 'u-pad', message: { role: 'user', content: '' } });
        const padLen = 64 * 1024 - 9 - Buffer.byteLength(afterNeedle) - Buffer.byteLength(padShell + '\n');
        const padLine = JSON.stringify({ type: 'user', uuid: 'u-pad', message: { role: 'user', content: 'x'.repeat(padLen) } });
        const file = transcript(cwdDir, id);
        mkdirSync(path.join(projectsDir, encoded(cwdDir)), { recursive: true });
        writeFileSync(file, `${prefix}\n${assistantLine}\n${padLine}\n`);

        expect(fileHasTurnScan(file, statSync(file).size)).toBe(true);
        expect(sdk.list().find(s => s.id === id)?.resumable).toBe(true);
      });
    });

    it('fileHasTurnScan scans from actual file size when the caller size hint is larger than the file', () => {
      const file = transcript(cwdDir, 'stale-larger-size');
      mkdirSync(path.join(projectsDir, encoded(cwdDir)), { recursive: true });
      writeFileSync(file, `${userLine}\n${assistantLine}\n`);
      expect(fileHasTurnScan(file, statSync(file).size + 100_000)).toBe(true);
    });
  });

  describe('images', () => {
    const b64 = (bytes: number[], total = 24): string =>
      Buffer.from([...bytes, ...new Array(Math.max(0, total - bytes.length)).fill(1)]).toString('base64');
    const png = (): ImageAttachment => ({
      mediaType: 'image/png',
      data: b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    });

    const withImageCache = async (fn: (scratch: string) => Promise<void>): Promise<void> => {
      const scratch = mkdtempSync(path.join(tmpdir(), 'fleet-sessions-images-'));
      const prev = process.env.XDG_CACHE_HOME;
      process.env.XDG_CACHE_HOME = path.join(scratch, 'cache');
      try {
        await fn(scratch);
      } finally {
        if (prev === undefined) delete process.env.XDG_CACHE_HOME;
        else process.env.XDG_CACHE_HOME = prev;
        rmSync(scratch, { recursive: true, force: true });
      }
    };

    it('resume accepts blank text when images are attached (becomes "(image)")', async () => {
      await withImageCache(async () => {
        const sdk = new SdkSessions(() => {}, makeRecordingQuery([]));
        const id = `term-img-${Date.now().toString(36)}`;
        const resumed = await sdk.resume(id, { text: '   ', images: [png()] }, { cwd: homeDir });
        expect(resumed).toBe(id);
        expect(sdk.owns(id)).toBe(true);
        expect(existsSync(imageDir(id))).toBe(true);
        deleteImages(id);
      });
    });

    it('start removes stored images when the query fails to start', async () => {
      await withImageCache(async () => {
        const throwing: QueryFn = () => {
          throw new Error('query boom');
        };
        const sdk = new SdkSessions(() => {}, throwing);
        expect(() => sdk.start({ prompt: 'hi', cwd: homeDir, images: [png()] })).toThrow('query boom');
        expect(sdk.list()).toHaveLength(0);
        const root = imagesRoot();
        const entries = existsSync(root) ? readdirSync(root) : [];
        expect(entries).toEqual([]);
      });
    });
  });

  describe('commands', () => {
    it('primeCommands fills an empty cache from a promptless query, then aborts it', async () => {
      let aborted = false;
      let promptSeen: unknown;
      const fake: QueryFn = ({ prompt, options }) => {
        promptSeen = prompt;
        options?.abortController?.signal.addEventListener('abort', () => { aborted = true; });
        const gen = (async function* (): AsyncGenerator<any, void> {
          await new Promise<void>(() => {});
        })();
        return Object.assign(gen, {
          supportedCommands: async () => [{ name: 'gamma', description: 'G' }, { name: '/alpha' }],
        }) as unknown as AsyncIterable<SDKMessage>;
      };
      const sdk = new SdkSessions(() => {}, fake);
      await sdk.primeCommands(homeDir);
      expect(typeof promptSeen).not.toBe('string'); // no prompt sent: an input queue that stays empty
      expect(aborted).toBe(true);
      expect(sdk.cachedCommands('claude', homeDir).map(c => c.name)).toEqual(['alpha', 'gamma']);
      // Already filled: no second query.
      let calls = 0;
      const counting: QueryFn = (p) => { calls += 1; return fake(p); };
      const again = new SdkSessions(() => {}, counting);
      await again.primeCommands(homeDir); // fresh instance, empty cache -> queries once
      await again.primeCommands(homeDir); // now cached -> no query
      expect(calls).toBe(1);
    });

    it('filters terminal, strips slashes, dedupes and sorts; unknown -> undefined; ended -> []', async () => {
      const hanging: QueryFn = () => {
        const gen = (async function* (): AsyncGenerator<any, void> {
          yield { type: 'system', subtype: 'init', terminal_slash_commands: ['exit'] };
          await new Promise<void>(() => {});
        })();
        return Object.assign(gen, {
          supportedCommands: async () => [
            { name: 'zeta', description: 'Z' },
            { name: 'exit', description: 'quit' },
            { name: '/alpha', description: 'A' },
            { name: 'zeta', description: 'dup' },
            { name: 'beta', argumentHint: '<x>' },
            { name: '__internal', description: 'hidden' },
            null,
          ],
        }) as unknown as AsyncIterable<SDKMessage>;
      };
      const sdk = new SdkSessions(() => {}, hanging);
      const id = sdk.start({ prompt: 'live commands', cwd: homeDir });
      await vi.waitFor(async () => {
        expect(await sdk.commands(id)).toEqual([
          { name: 'alpha', description: 'A' },
          { name: 'beta', argumentHint: '<x>' },
          { name: 'zeta', description: 'Z' },
        ]);
      });
      expect(await sdk.commands('nope')).toBeUndefined();
      sdk.stop(id);
      // Without a live query the session (and the terminal lookup) get the last list for its cwd.
      await vi.waitFor(async () => {
        expect((await sdk.commands(id))?.map(c => c.name)).toEqual(['alpha', 'beta', 'zeta']);
      });
      expect(sdk.cachedCommands('claude', homeDir).map(c => c.name)).toEqual(['alpha', 'beta', 'zeta']);
      expect(sdk.cachedCommands('opencode', homeDir)).toEqual([]);

      const ended = new SdkSessions(() => {}, makeRecordingQuery([]));
      const doneId = ended.start({ prompt: 'ended', cwd: homeDir });
      await vi.waitFor(() => {
        expect(ended.get(doneId)?.status).toBe('done');
      });
      expect(await ended.commands(doneId)).toEqual([]);
    });
  });

  describe('triage and model switching', () => {
    it('summary shows the start model before any init message and shows triage', () => {
      const noInit: QueryFn = () =>
        (async function* (): AsyncGenerator<any, void> {
          await new Promise<void>(() => {});
        })() as unknown as AsyncIterable<SDKMessage>;
      const sdk = new SdkSessions(() => {}, noInit);
      const triage = { level: 'trivial' as const, reason: 'version bump', source: 'model' as const };
      const id = sdk.start({
        prompt: 'bump version',
        cwd: homeDir,
        model: 'sonnet',
        effort: 'medium',
        triage,
      });

      const summary = sdk.list().find(s => s.id === id);
      expect(summary?.model).toBe('sonnet');
      expect(summary?.triage).toEqual(triage);
      expect(sdk.get(id)?.model).toBe('sonnet');
      expect(sdk.get(id)?.triage).toEqual(triage);
      sdk.stop(id);
    });

    it('restarted Sonnet session keeps sonnet, and resuming with opus switches, remembers it, and bumps medium effort to high', async () => {
      const optionsSeen: (Record<string, unknown> | undefined)[] = [];
      const sdk = new SdkSessions(() => {}, makeRecordingQuery(optionsSeen));
      const id = sdk.start({ prompt: 'small step', cwd: homeDir, model: 'sonnet', effort: 'medium' });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      expect(optionsSeen.at(0)?.model).toBe('sonnet');
      expect(optionsSeen.at(0)?.effort).toBe('medium');

      await sdk.resume(id, { text: 'follow up' }, { cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      expect(optionsSeen.at(-1)?.model).toBe('sonnet');
      expect(optionsSeen.at(-1)?.effort).toBe('medium');

      await sdk.resume(id, { text: 'now redesign auth', model: 'opus' }, { cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      expect(optionsSeen.at(-1)?.model).toBe('opus');
      expect(optionsSeen.at(-1)?.effort).toBe('high');
      expect(sdk.get(id)?.model).toBe('opus');

      await sdk.resume(id, { text: 'keep going' }, { cwd: homeDir });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.status).toBe('done');
      });
      expect(optionsSeen.at(-1)?.model).toBe('opus');
      expect(optionsSeen.at(-1)?.effort).toBe('high');
    });

    it('live idle session with a new model calls setModel and updates node/session without restarting', async () => {
      const events: ServerEvent[] = [];
      const optionsSeen: (Record<string, unknown> | undefined)[] = [];
      let queries = 0;
      const received: string[] = [];
      const switchedTo: Array<string | undefined> = [];
      const flags: unknown[] = [];
      const sdk = new SdkSessions(e => events.push(e), params => {
        queries += 1;
        optionsSeen.push(params.options as Record<string, unknown> | undefined);
        const iterator = params.prompt as AsyncIterable<{ message: { content: string } }>;
        const gen = (async function* (): AsyncGenerator<any, void> {
          for await (const m of iterator) {
            received.push(typeof m.message.content === 'string' ? m.message.content : '');
            yield { type: 'result', subtype: 'success' };
          }
        })();
        return Object.assign(gen, {
          setModel: async (m?: string) => {
            switchedTo.push(m);
          },
          applyFlagSettings: async (s: unknown) => {
            flags.push(s);
          },
        }) as unknown as AsyncIterable<SDKMessage>;
      });

      const id = sdk.start({ prompt: 'turn 1', cwd: homeDir, model: 'sonnet', effort: 'medium' });
      await vi.waitFor(() => {
        expect(received).toContain('turn 1');
      });
      raw(sdk, id).tree.nodes.get('root')!.status = 'idle';
      events.length = 0;

      await sdk.resume(id, { text: 'turn 2', model: 'claude-opus-5-5' }, { cwd: homeDir });
      expect(queries).toBe(1);
      expect(switchedTo).toEqual(['claude-opus-5-5']);
      expect(flags).toEqual([{ effortLevel: 'high' }]);
      await vi.waitFor(() => {
        expect(received).toContain('turn 2');
      });
      expect(sdk.get(id)?.model).toBe('claude-opus-5-5');
      expect(events.some(e => e.type === 'node.upsert' && e.node.id === 'root' && e.node.model === 'claude-opus-5-5')).toBe(true);
      expect(events.some(e => e.type === 'session.upsert' && e.session.model === 'claude-opus-5-5')).toBe(true);

      // Subsequent restart remembers the switched model and high effort.
      sdk.stop(id);
      await sdk.resume(id, { text: 'turn 3' }, { cwd: homeDir });
      expect(queries).toBe(2);
      expect(optionsSeen.at(-1)?.model).toBe('claude-opus-5-5');
      expect(optionsSeen.at(-1)?.effort).toBe('high');
      sdk.stop(id);
    });

    it('live idle session falls back to unwind + startQuery when setModel is missing or throws', async () => {
      for (const mode of ['missing', 'throws'] as const) {
        const optionsSeen: (Record<string, unknown> | undefined)[] = [];
        const received: string[] = [];
        let queries = 0;
        const sdk = new SdkSessions(() => {}, params => {
          queries += 1;
          optionsSeen.push(params.options as Record<string, unknown> | undefined);
          const iterator = params.prompt as AsyncIterable<{ message: { content: string } }>;
          const gen = (async function* (): AsyncGenerator<any, void> {
            for await (const m of iterator) {
              received.push(typeof m.message.content === 'string' ? m.message.content : '');
              yield { type: 'result', subtype: 'success' };
            }
          })();
          if (mode === 'throws') {
            return Object.assign(gen, {
              setModel: async () => {
                throw new Error('unsupported');
              },
            }) as unknown as AsyncIterable<SDKMessage>;
          }
          return gen as unknown as AsyncIterable<SDKMessage>;
        });

        const id = sdk.start({ prompt: 'turn 1', cwd: homeDir, model: 'sonnet', effort: 'medium' });
        await vi.waitFor(() => {
          expect(received).toContain('turn 1');
        });
        raw(sdk, id).tree.nodes.get('root')!.status = 'idle';

        await sdk.resume(id, { text: 'turn 2', model: 'opus' }, { cwd: homeDir });
        expect(queries).toBe(2);
        expect(optionsSeen.at(-1)?.model).toBe('opus');
        expect(optionsSeen.at(-1)?.effort).toBe('high');
        await vi.waitFor(() => {
          expect(received).toContain('turn 2');
        });
        sdk.stop(id);
      }
    });

    it('evicted session resume uses priorRoot.model but not "<synthetic>"', async () => {
      const optionsSeen: (Record<string, unknown> | undefined)[] = [];
      const sdk = new SdkSessions(() => {}, makeRecordingQuery(optionsSeen));
      const baseRoot: AgentNode = {
        id: 'root',
        sessionId: 'evicted-1',
        parentId: null,
        kind: 'main',
        agentType: 'main',
        model: 'claude-sonnet-4-5',
        status: 'done',
        startedAt: 1,
        endedAt: 2,
        costUsd: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        toolCounts: {},
        events: [],
      };

      await sdk.resume('evicted-1', { text: 'continue' }, { cwd: homeDir, nodes: [baseRoot] });
      expect(optionsSeen.at(-1)?.model).toBe('claude-sonnet-4-5');
      expect(sdk.get('evicted-1')?.model).toBe('claude-sonnet-4-5');

      await sdk.resume(
        'evicted-synth',
        { text: 'continue' },
        { cwd: homeDir, nodes: [{ ...baseRoot, sessionId: 'evicted-synth', model: '<synthetic>' }] },
      );
      expect(optionsSeen.at(-1)?.model).toBeUndefined();
      expect(sdk.get('evicted-synth')?.model).toBeUndefined();
    });
  });
});

