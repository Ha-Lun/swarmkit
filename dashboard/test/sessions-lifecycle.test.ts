// Lifecycle regression tests for SdkSessions (error preservation, generation guards,
// in-flight deduplication, consume-exit cleanup, timer cleanup, command priming, stopAll).
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Options, PermissionResult, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ActivityEvent, ServerEvent } from '../src/shared/types.ts';
import type { SessionTree } from '../server/model/reducer.ts';
import type { AcpOptions } from '../server/runtimes/acp.ts';
import { EVICT_AFTER_MS, SdkSessions, SessionError } from '../server/sdk/sessions.ts';
import type { QueryFn } from '../server/sdk/sessions.ts';

const homeDir = mkdtempSync(path.join(homedir(), 'fleet-lifecycle-test-'));
afterAll(() => rmSync(homeDir, { recursive: true, force: true }));
afterEach(() => {
  vi.useRealTimers();
});

interface RawSession {
  abort: AbortController;
  consuming: boolean;
  generation: number;
  stopped: boolean;
  updatedAt: number;
  consumePromise: Promise<void> | null;
  query: unknown;
  queuedUuids?: Set<string>;
  upsertThrottle: { lastSent: number; timer: NodeJS.Timeout | null };
  tree: SessionTree;
}

function raw(sdk: SdkSessions, id: string): RawSession {
  const map = (sdk as unknown as { sessions: Map<string, RawSession> }).sessions;
  expect(map.get(id)).toBeDefined();
  return map.get(id)!;
}

function rawOptional(sdk: SdkSessions, id: string): RawSession | undefined {
  return (sdk as unknown as { sessions: Map<string, RawSession> }).sessions.get(id);
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function doneQuery(): AsyncIterable<SDKMessage> {
  return (async function* (): AsyncGenerator<SDKMessage> {
    yield { type: 'system', subtype: 'init', model: 'fake' } as unknown as SDKMessage;
    yield { type: 'result', subtype: 'success', is_error: false } as unknown as SDKMessage;
  })();
}

describe('SdkSessions lifecycle fixes', () => {
  describe('1. error status preservation at consume loop exit', () => {
    it('keeps root status as error when consume exits cleanly after an is_error result', async () => {
      const events: ServerEvent[] = [];
      const queryFn: QueryFn = () =>
        (async function* (): AsyncGenerator<SDKMessage> {
          yield { type: 'system', subtype: 'init', session_id: 's-err', model: 'm1' } as unknown as SDKMessage;
          yield {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            result: 'agent process exited',
            uuid: 'res-err',
          } as unknown as SDKMessage;
        })();

      const sdk = new SdkSessions(e => events.push(e), queryFn);
      const id = sdk.start({ prompt: 'fail cleanly', cwd: homeDir, runtime: 'claude' });
      await raw(sdk, id).consumePromise;

      expect(sdk.get(id)?.status).toBe('error');
      expect(sdk.list().find(s => s.id === id)?.status).toBe('error');
      const upserts = events.filter(
        (e): e is Extract<ServerEvent, { type: 'session.upsert' }> =>
          e.type === 'session.upsert' && e.session.id === id,
      );
      expect(upserts.at(-1)?.session.status).toBe('error');
      expect(upserts.some(u => u.session.status === 'done')).toBe(false);
    });

    it('clears errored state when a later turn on the same stream succeeds', async () => {
      const gate = deferred<void>();
      let turns = 0;
      const queryFn: QueryFn = ({ prompt }) =>
        (async function* (): AsyncGenerator<SDKMessage> {
          yield { type: 'system', subtype: 'init', session_id: 's-recover', model: 'm1' } as unknown as SDKMessage;
          for await (const _m of prompt as AsyncIterable<SDKUserMessage>) {
            void _m;
            turns += 1;
            if (turns === 1) {
              yield {
                type: 'result',
                subtype: 'error_during_execution',
                is_error: true,
                result: 'turn 1 failed',
                uuid: 'r-1',
              } as unknown as SDKMessage;
            } else {
              yield {
                type: 'result',
                subtype: 'success',
                is_error: false,
                uuid: 'r-2',
              } as unknown as SDKMessage;
              await gate.promise;
              return;
            }
          }
        })();

      const sdk = new SdkSessions(() => {}, queryFn);
      const id = sdk.start({ prompt: 'turn 1', cwd: homeDir });
      await vi.waitFor(() => expect(sdk.get(id)?.status).toBe('error'));

      expect(sdk.send(id, 'turn 2')).toBe(true);
      await vi.waitFor(() => expect(turns).toBe(2));
      gate.resolve();
      await raw(sdk, id).consumePromise;

      expect(sdk.get(id)?.status).toBe('done');
    });
  });

  describe('2. generation-guarded consuming flag', () => {
    it('does not let a stale generation exiting after unwind timeout clear consuming of the new generation', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const gen1Hang = deferred<void>();
      const gen2KeepOpen = deferred<void>();
      const gen2Received: string[] = [];
      let calls = 0;

      const queryFn: QueryFn = ({ prompt }) => {
        calls += 1;
        const call = calls;
        return (async function* (): AsyncGenerator<SDKMessage> {
          yield { type: 'system', subtype: 'init', session_id: `s-gen-${call}`, model: 'm1' } as unknown as SDKMessage;
          if (call === 1) {
            // Ignore abort so unwind() hits RESUME_UNWIND_MS and starts gen 2 while gen 1 is still alive.
            await gen1Hang.promise;
            return;
          }
          for await (const m of prompt as AsyncIterable<SDKUserMessage>) {
            gen2Received.push(typeof m.message.content === 'string' ? m.message.content : '');
            yield { type: 'result', subtype: 'success', uuid: `r-${gen2Received.length}` } as unknown as SDKMessage;
            if (gen2Received.length >= 2) break;
          }
          await gen2KeepOpen.promise;
        })();
      };

      const sdk = new SdkSessions(() => {}, queryFn);
      const id = sdk.start({ prompt: 'gen 1', cwd: homeDir });
      expect(raw(sdk, id).consuming).toBe(true);
      const gen1Consume = raw(sdk, id).consumePromise!;

      sdk.stop(id);
      let settled = false;
      const resumed = sdk.resume(id, { text: 'gen 2' }, { cwd: homeDir }).finally(() => {
        settled = true;
      });
      for (let i = 0; i < 200 && !settled; i++) {
        await new Promise(resolve => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(1_000);
      }
      await expect(resumed).resolves.toBe(id);
      vi.useRealTimers();
      expect(raw(sdk, id).generation).toBe(2);
      expect(raw(sdk, id).consuming).toBe(true);

      // Now let stale generation 1 unwind and run its finally block.
      gen1Hang.resolve();
      await gen1Consume;

      expect(raw(sdk, id).consuming).toBe(true);
      expect(raw(sdk, id).query).not.toBeNull();
      expect(sdk.send(id, 'after stale exit')).toBe(true);
      await vi.waitFor(() => expect(gen2Received).toContain('after stale exit'));

      gen2KeepOpen.resolve();
      sdk.stop(id);
    });
  });

  describe('3. in-flight deduplication for resume / resumeRuntime / restart', () => {
    it('returns the same promise for concurrent resume calls on an ended Claude session and clears in finally', async () => {
      let queryCalls = 0;
      const queryFn: QueryFn = () => {
        queryCalls += 1;
        return doneQuery();
      };
      const sdk = new SdkSessions(() => {}, queryFn);
      const id = sdk.start({ prompt: 'first', cwd: homeDir });
      await raw(sdk, id).consumePromise;
      sdk.stop(id);

      const p1 = sdk.resume(id, { text: 'second' }, { cwd: homeDir });
      const p2 = sdk.resume(id, { text: 'second' }, { cwd: homeDir });
      expect(p2).toBe(p1);
      await expect(Promise.all([p1, p2])).resolves.toEqual([id, id]);
      expect(queryCalls).toBe(2);

      // Cleared in finally: a subsequent resume runs a fresh promise and query.
      await raw(sdk, id).consumePromise;
      const p3 = sdk.resume(id, { text: 'third' }, { cwd: homeDir });
      expect(p3).not.toBe(p1);
      await expect(p3).resolves.toBe(id);
      expect(queryCalls).toBe(3);
    });

    it('deduplicates concurrent resume calls for non-Claude runtime sessions (resumeRuntime path)', async () => {
      let acpCalls = 0;
      const sdk = new SdkSessions(() => {}, () => doneQuery(), {
        acp: (o: AcpOptions): QueryFn => {
          acpCalls += 1;
          o.onSessionId?.(`acp-${acpCalls}`);
          return ({ options }) =>
            (async function* (): AsyncGenerator<SDKMessage> {
              yield { type: 'system', subtype: 'init', model: 'fake' } as unknown as SDKMessage;
              await new Promise<void>(resolve => {
                const signal = options?.abortController?.signal;
                if (acpCalls > 1) resolve();
                else if (signal?.aborted) setTimeout(resolve, 25);
                else signal?.addEventListener('abort', () => setTimeout(resolve, 25), { once: true });
              });
              yield { type: 'result', subtype: 'success' } as unknown as SDKMessage;
            })();
        },
      });

      const id = sdk.start({ prompt: 'turn 1', cwd: homeDir, runtime: 'opencode' });
      await vi.waitFor(() => expect(acpCalls).toBe(1));
      sdk.stop(id);

      const p1 = sdk.resume(id, { text: 'turn 2' }, { cwd: homeDir });
      const p2 = sdk.resume(id, { text: 'turn 2' }, { cwd: homeDir });
      expect(p2).toBe(p1);
      await expect(Promise.all([p1, p2])).resolves.toEqual([id, id]);
      expect(acpCalls).toBe(2);
      sdk.stop(id);
    });

    it('deduplicates concurrent restart and resume calls without deadlocking internal stop()', async () => {
      let queryCalls = 0;
      const queryFn: QueryFn = ({ options }) => {
        queryCalls += 1;
        const n = queryCalls;
        return (async function* (): AsyncGenerator<SDKMessage> {
          yield { type: 'system', subtype: 'init', session_id: `s-${n}`, model: 'm1' } as unknown as SDKMessage;
          if (n === 1) {
            await new Promise<void>(resolve => {
              const signal = options?.abortController?.signal;
              if (signal?.aborted) setTimeout(resolve, 25);
              else signal?.addEventListener('abort', () => setTimeout(resolve, 25), { once: true });
            });
          } else {
            yield { type: 'result', subtype: 'success' } as unknown as SDKMessage;
          }
        })();
      };

      const sdk = new SdkSessions(() => {}, queryFn);
      const id = sdk.start({ prompt: 'initial', cwd: homeDir });
      await vi.waitFor(() => expect(raw(sdk, id).consuming).toBe(true));

      const r1 = sdk.restart(id, { text: 'restarted' });
      const r2 = sdk.restart(id, { text: 'restarted' });
      const r3 = sdk.resume(id, { text: 'raced' }, { cwd: homeDir });
      expect(r2).toBe(r1);
      expect(r3).toBe(r1);
      await expect(Promise.all([r1, r2, r3])).resolves.toEqual([id, id, id]);
      expect(queryCalls).toBe(2);

      await raw(sdk, id).consumePromise;
      const r4 = sdk.restart(id, {});
      expect(r4).not.toBe(r1);
      await expect(r4).resolves.toBe(id);
      expect(queryCalls).toBe(3);
    });

    it('clears in-flight entry after a rejected resume so later retries succeed', async () => {
      const hang = deferred<void>();
      const queryFn: QueryFn = () =>
        (async function* (): AsyncGenerator<SDKMessage> {
          yield { type: 'system', subtype: 'init', model: 'm1' } as unknown as SDKMessage;
          await hang.promise;
          yield { type: 'result', subtype: 'success' } as unknown as SDKMessage;
        })();

      const sdk = new SdkSessions(() => {}, queryFn);
      const id = sdk.start({ prompt: 'busy', cwd: homeDir });
      await vi.waitFor(() => expect(raw(sdk, id).consuming).toBe(true));

      const err1 = sdk.resume(id, { text: 'too early' }, { cwd: homeDir });
      const err2 = sdk.resume(id, { text: 'too early' }, { cwd: homeDir });
      expect(err2).toBe(err1);
      await expect(err1).rejects.toMatchObject({ status: 409 });

      hang.resolve();
      sdk.stop(id);
      await raw(sdk, id).consumePromise;

      await expect(sdk.resume(id, { text: 'now ok' }, { cwd: homeDir })).resolves.toBe(id);
      hang.resolve();
      sdk.stop(id);
    });
  });

  describe('4. consume loop exit cleanup and unwind pending permissions', () => {
    it('on crash without stop(): denies pending permissions, clears queued messages, settles child nodes to error', async () => {
      const events: ServerEvent[] = [];
      const crashGate = deferred<void>();
      let permResult: PermissionResult | null | undefined;
      const permDone = deferred<PermissionResult | null>();

      const sdk = new SdkSessions(e => events.push(e), () => doneQuery(), {
        acp: (): QueryFn => ({ options }) =>
          (async function* (): AsyncGenerator<SDKMessage> {
            yield { type: 'system', subtype: 'init', session_id: 's-crash', model: 'm1' } as unknown as SDKMessage;
            // Create a running subagent ('sub-run') and a subagent that asks permission ('sub-wait').
            yield {
              type: 'assistant',
              uuid: 'a-sub',
              message: {
                id: 'm-sub',
                model: 'm1',
                content: [
                  { type: 'tool_use', id: 'sub-run', name: 'Agent', input: { subagent_type: 'explore', description: 'run' } },
                  { type: 'tool_use', id: 'sub-wait', name: 'Agent', input: { subagent_type: 'explore', description: 'wait' } },
                ],
              },
            } as unknown as SDKMessage;
            yield {
              type: 'assistant',
              uuid: 'a-child-tool',
              parent_tool_use_id: 'sub-wait',
              message: {
                id: 'm-child-tool',
                model: 'm1',
                content: [{ type: 'tool_use', id: 'tu-child', name: 'Bash', input: { command: 'ls' } }],
              },
            } as unknown as SDKMessage;
            // Unlinked signal: mimics acp.ts unblocking without aborting session.abort.
            void options!.canUseTool!(
              'Bash',
              { command: 'ls' },
              { signal: new AbortController().signal, toolUseID: 'tu-child', requestId: 'r-child' },
            ).then(res => {
              permResult = res;
              permDone.resolve(res);
            });
            await crashGate.promise;
            throw new Error('acp process crashed');
          })(),
      });

      const id = sdk.start({ prompt: 'start crash', cwd: homeDir, runtime: 'opencode' });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.pendingPermissions).toBe(1);
      });
      expect(sdk.get(id)?.nodes.find(n => n.id === 'sub-run')?.status).toBe('running');
      expect(sdk.get(id)?.nodes.find(n => n.id === 'sub-wait')?.status).toBe('waiting');

      // Queue a follow-up message while the turn is active.
      sdk.send(id, 'queued during crash');
      const queuedEv = events.find(
        (e): e is Extract<ServerEvent, { type: 'node.event' }> =>
          e.type === 'node.event' && e.event.kind === 'user' && e.event.summary === 'queued during crash',
      );
      expect(queuedEv?.event.queued).toBe(true);

      crashGate.resolve();
      await raw(sdk, id).consumePromise;

      await expect(permDone.promise).resolves.toEqual({ behavior: 'deny', message: 'Denied in SwarmKit' });
      expect(permResult).toEqual({ behavior: 'deny', message: 'Denied in SwarmKit' });
      expect(events.some(e => e.type === 'permission.resolved' && e.sessionId === id && !e.allow)).toBe(true);

      const detail = sdk.get(id)!;
      expect(detail.status).toBe('error');
      expect(detail.pendingPermissions).toBe(0);
      expect(detail.permissions).toEqual([]);
      expect(detail.nodes.find(n => n.id === 'sub-run')?.status).toBe('error');
      expect(detail.nodes.find(n => n.id === 'sub-wait')?.status).toBe('error');
      const rootUser = detail.nodes.find(n => n.id === 'root')?.events.find(e => e.id === queuedEv?.event.id) as ActivityEvent | undefined;
      expect(rootUser?.queued).toBeUndefined();
      const clearedEvents = events.filter(
        (e): e is Extract<ServerEvent, { type: 'node.event' }> =>
          e.type === 'node.event' && e.event.id === queuedEv?.event.id,
      );
      expect(clearedEvents.at(-1)?.event.queued).toBeUndefined();
      const upserts = events.filter(
        (e): e is Extract<ServerEvent, { type: 'session.upsert' }> =>
          e.type === 'session.upsert' && e.session.id === id,
      );
      expect(upserts.at(-1)?.session).toMatchObject({ status: 'error', pendingPermissions: 0 });
    });

    it('on normal exit without stop(): denies pending permissions, clears queued messages, settles child nodes', async () => {
      const events: ServerEvent[] = [];
      const exitGate = deferred<void>();
      const permDone = deferred<PermissionResult | null>();

      const sdk = new SdkSessions(e => events.push(e), () => doneQuery(), {
        acp: (): QueryFn => ({ options }) =>
          (async function* (): AsyncGenerator<SDKMessage> {
            yield { type: 'system', subtype: 'init', session_id: 's-norm', model: 'm1' } as unknown as SDKMessage;
            yield {
              type: 'assistant',
              uuid: 'a-sub-norm',
              message: {
                id: 'm-sub-norm',
                model: 'm1',
                content: [{ type: 'tool_use', id: 'sub-norm', name: 'Agent', input: { subagent_type: 'explore', description: 'norm' } }],
              },
            } as unknown as SDKMessage;
            void options!.canUseTool!(
              'Bash',
              { command: 'pwd' },
              { signal: new AbortController().signal, toolUseID: 'tu-norm', requestId: 'r-norm' },
            ).then(res => permDone.resolve(res));
            await exitGate.promise;
            yield { type: 'result', subtype: 'success', is_error: false, uuid: 'r-norm-end' } as unknown as SDKMessage;
          })(),
      });

      const id = sdk.start({ prompt: 'normal exit', cwd: homeDir, runtime: 'opencode' });
      await vi.waitFor(() => {
        expect(sdk.get(id)?.pendingPermissions).toBe(1);
      });
      sdk.send(id, 'queued before normal end');

      exitGate.resolve();
      await raw(sdk, id).consumePromise;

      await expect(permDone.promise).resolves.toEqual({ behavior: 'deny', message: 'Denied in SwarmKit' });
      expect(events.some(e => e.type === 'permission.resolved' && e.sessionId === id && !e.allow)).toBe(true);

      const detail = sdk.get(id)!;
      expect(detail.status).toBe('done');
      expect(detail.pendingPermissions).toBe(0);
      expect(detail.nodes.find(n => n.id === 'sub-norm')?.status).toBe('stopped');
      const queuedUser = detail.nodes.find(n => n.id === 'root')?.events.find(e => e.summary === 'queued before normal end');
      expect(queuedUser?.queued).toBeUndefined();
      const upserts = events.filter(
        (e): e is Extract<ServerEvent, { type: 'session.upsert' }> =>
          e.type === 'session.upsert' && e.session.id === id,
      );
      expect(upserts.at(-1)?.session).toMatchObject({ status: 'done', pendingPermissions: 0 });
    });

    it('unwind() drains pending permissions via denyPending instead of clearing silently', async () => {
      const events: ServerEvent[] = [];
      let capturedCanUse: Options['canUseTool'];
      const queryFn: QueryFn = ({ options }) => {
        capturedCanUse ??= options?.canUseTool;
        return doneQuery();
      };
      const sdk = new SdkSessions(e => events.push(e), queryFn);

      const id = sdk.start({ prompt: 'first turn', cwd: homeDir });
      await raw(sdk, id).consumePromise;
      expect(capturedCanUse).toBeDefined();

      // Pending request with an unlinked signal: only unwind()'s denyAllPending() resolves it.
      const permPromise = capturedCanUse!(
        'Bash',
        { command: 'echo hi' },
        { signal: new AbortController().signal, toolUseID: 'tu-unwind', requestId: 'r-unwind' },
      );
      await vi.waitFor(() => expect(sdk.get(id)?.pendingPermissions).toBe(1));

      await sdk.resume(id, { text: 'second turn' }, { cwd: homeDir });
      await expect(permPromise).resolves.toEqual({ behavior: 'deny', message: 'Denied in SwarmKit' });
      expect(events.some(e => e.type === 'permission.resolved' && e.sessionId === id && !e.allow)).toBe(true);
      expect(sdk.get(id)?.pendingPermissions).toBe(0);
      await raw(sdk, id).consumePromise;
      sdk.stop(id);
    });
  });

  describe('5. clear upsert throttle timer on dropSession and dropForkPlaceholder', () => {
    it('dropSession clears an armed upsertThrottle timer so no zombie upsert fires after eviction', async () => {
      const events: ServerEvent[] = [];
      const sdk = new SdkSessions(e => events.push(e), () => doneQuery());
      const id = sdk.start({ prompt: 'evict me', cwd: homeDir });
      await raw(sdk, id).consumePromise;
      expect(sdk.get(id)?.status).toBe('done');

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      // Arm the 250 ms throttled upsert timer right after flushUpsert stamped lastSent.
      (sdk as unknown as { scheduleUpsert(s: RawSession): void }).scheduleUpsert(raw(sdk, id));
      const session = raw(sdk, id);
      expect(session.upsertThrottle.timer).not.toBeNull();

      session.updatedAt = Date.now() - EVICT_AFTER_MS - 1_000;
      sdk.evict(Date.now());
      expect(sdk.owns(id)).toBe(false);
      expect(session.upsertThrottle.timer).toBeNull();

      const removedAt = events.findIndex(e => e.type === 'session.removed' && e.sessionId === id);
      expect(removedAt).toBeGreaterThanOrEqual(0);

      await vi.advanceTimersByTimeAsync(1_000);
      const zombieUpserts = events
        .slice(removedAt + 1)
        .filter(e => e.type === 'session.upsert' && e.session.id === id);
      expect(zombieUpserts).toEqual([]);
    });

    it('dropForkPlaceholder clears an armed upsertThrottle timer on placeholder removal', async () => {
      const initGate = deferred<void>();
      const queryFn: QueryFn = () =>
        (async function* (): AsyncGenerator<SDKMessage> {
          await initGate.promise;
          yield { type: 'system', subtype: 'init', session_id: 'forked-real-id', model: 'm1' } as unknown as SDKMessage;
          yield { type: 'result', subtype: 'success' } as unknown as SDKMessage;
        })();

      const events: ServerEvent[] = [];
      const sdk = new SdkSessions(e => events.push(e), queryFn);
      const pending = sdk.resume('fork-source', { text: 'copy', fork: true }, { cwd: homeDir });
      await vi.waitFor(() => expect(events.some(e => e.type === 'node.event')).toBe(true));

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const placeholderId = (events.find(e => e.type === 'node.event') as Extract<ServerEvent, { type: 'node.event' }>).sessionId;
      const placeholder = raw(sdk, placeholderId);
      let leakedFired = false;
      placeholder.upsertThrottle.timer = setTimeout(() => {
        leakedFired = true;
      }, 100);

      initGate.resolve();
      await expect(pending).resolves.toBe('forked-real-id');
      expect(placeholder.upsertThrottle.timer).toBeNull();

      await vi.advanceTimersByTimeAsync(500);
      expect(leakedFired).toBe(false);
    });
  });

  describe('6. primeCommands uses exact cache hit (has)', () => {
    it('primes a new cwd even after another cwd populated the cache, and deduplicates concurrent primes', async () => {
      const dirA = path.join(homeDir, 'proj-a');
      const dirB = path.join(homeDir, 'proj-b');
      const dirC = path.join(homeDir, 'proj-c');
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      mkdirSync(dirC, { recursive: true });

      const seenCwds: string[] = [];
      const queryFn: QueryFn = ({ options }) => {
        const cwd = String(options?.cwd ?? '');
        seenCwds.push(cwd);
        const gen = (async function* (): AsyncGenerator<SDKMessage> {
          await new Promise<void>(() => {});
        })();
        return Object.assign(gen, {
          supportedCommands: async () => [{ name: `cmd-${path.basename(cwd)}`, description: cwd }],
        }) as unknown as AsyncIterable<SDKMessage>;
      };

      const sdk = new SdkSessions(() => {}, queryFn);
      await sdk.primeCommands(dirA);
      await sdk.primeCommands(dirB);
      await sdk.primeCommands(dirB);
      await Promise.all([sdk.primeCommands(dirC), sdk.primeCommands(dirC)]);

      expect(seenCwds).toEqual([dirA, dirB, dirC]);
      expect(sdk.cachedCommands('claude', dirA).map(c => c.name)).toEqual(['cmd-proj-a']);
      expect(sdk.cachedCommands('claude', dirB).map(c => c.name)).toEqual(['cmd-proj-b']);
      expect(sdk.cachedCommands('claude', dirC).map(c => c.name)).toEqual(['cmd-proj-c']);
    });
  });

  describe('7. stopAll stops normal sessions and fork placeholders', () => {
    it('stops every session including hidden fork placeholders', async () => {
      const abortSignals: AbortSignal[] = [];
      let started = 0;
      const queryFn: QueryFn = ({ options }) => {
        started += 1;
        const signal = options!.abortController!.signal;
        abortSignals.push(signal);
        return (async function* (): AsyncGenerator<SDKMessage> {
          await new Promise<void>(resolve => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          });
        })();
      };

      const events: ServerEvent[] = [];
      const sdk = new SdkSessions(e => events.push(e), queryFn);
      const regularId = sdk.start({ prompt: 'regular', cwd: homeDir });
      const forkPromise = sdk.resume('fork-src', { text: 'fork copy', fork: true }, { cwd: homeDir });

      await vi.waitFor(() => expect(started).toBe(2));
      const placeholderId = (
        events.find(e => e.type === 'node.event' && e.sessionId !== regularId) as Extract<ServerEvent, { type: 'node.event' }>
      ).sessionId;
      expect(sdk.owns(placeholderId)).toBe(true);
      expect(sdk.list().map(s => s.id)).toEqual([regularId]);

      sdk.stopAll();

      expect(abortSignals.every(s => s.aborted)).toBe(true);
      expect(sdk.get(regularId)?.status).toBe('stopped');
      await expect(forkPromise).rejects.toBeInstanceOf(SessionError);
      await raw(sdk, regularId).consumePromise;
      expect(rawOptional(sdk, placeholderId)).toBeUndefined();
      expect(sdk.owns(placeholderId)).toBe(false);
    });
  });
});
