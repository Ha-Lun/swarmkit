import { describe, expect, it } from 'vitest';
import { initialState, reducer, type AppState } from '../src/client/state';
import type { AgentNodeHead, SessionDetail } from '../src/shared/types';

describe('node.upsert merge', () => {
  it('clears lastTool when the head arrives without it (JSON drops undefined)', () => {
    const detail = { summary: { id: 's1' }, nodes: [{ id: 'n1', sessionId: 's1', lastTool: 'edit a.ts', events: [] }] };
    const state: AppState = { ...initialState, details: { s1: detail as unknown as SessionDetail } };
    const head = JSON.parse(JSON.stringify({ id: 'n1', sessionId: 's1', lastTool: undefined })) as AgentNodeHead;
    const next = reducer(state, { type: 'ev', ev: { type: 'node.upsert', node: head } });
    expect(next.details.s1.nodes[0].lastTool).toBeUndefined();
  });
});

function selectedStateWithDetail(sessionId: string): AppState {
  const detail = {
    id: sessionId,
    nodes: [{ id: 'root', sessionId, events: [] }],
    permissions: [],
  } as unknown as SessionDetail;
  return {
    ...initialState,
    sessions: [{ id: sessionId, updatedAt: 1 } as unknown as AppState['sessions'][number]],
    selectedId: sessionId,
    details: { [sessionId]: detail },
  };
}

describe('node.event before the detail arrives', () => {
  const event = (sessionId: string) => ({
    type: 'node.event' as const,
    sessionId,
    nodeId: 'root',
    event: { id: 'e1', kind: 'text', summary: 'hi' } as never,
  });

  it('marks the selected session stale so App refetches the detail', () => {
    const state: AppState = {
      ...initialState,
      sessions: [{ id: 's1', updatedAt: 1 } as unknown as AppState['sessions'][number]],
      selectedId: 's1',
    };
    const next = reducer(state, { type: 'ev', ev: event('s1') });
    expect(next.staleDetail['s1']).toBe(1);
    expect(next.details['s1']).toBeUndefined();
  });

  it('counts repeated missed events', () => {
    const state: AppState = {
      ...initialState,
      sessions: [{ id: 's1', updatedAt: 1 } as unknown as AppState['sessions'][number]],
      selectedId: 's1',
    };
    const once = reducer(state, { type: 'ev', ev: event('s1') });
    const twice = reducer(once, { type: 'ev', ev: event('s1') });
    expect(twice.staleDetail['s1']).toBe(2);
  });

  it('ignores events for unselected sessions (select fetches their detail anyway)', () => {
    const state: AppState = {
      ...initialState,
      sessions: [{ id: 's1', updatedAt: 1 } as unknown as AppState['sessions'][number]],
      selectedId: null,
    };
    const next = reducer(state, { type: 'ev', ev: event('s1') });
    expect(next.staleDetail['s1']).toBeUndefined();
  });

  it('merges into the cached detail without going stale when it is present', () => {
    const state = selectedStateWithDetail('s1');
    const next = reducer(state, { type: 'ev', ev: event('s1') });
    expect(next.staleDetail['s1']).toBeUndefined();
    expect(next.details['s1'].nodes[0].events).toHaveLength(1);
  });

  it('clearStale drops the flag so App stops refetching', () => {
    const state: AppState = {
      ...initialState,
      selectedId: 's1',
      staleDetail: { s1: 2 },
    };
    const next = reducer(state, { type: 'clearStale', sessionId: 's1' });
    expect(next.staleDetail['s1']).toBeUndefined();
  });
});

describe('session.removed for the selected session', () => {  const removed = (sessionId: string) => ({ type: 'session.removed' as const, sessionId });

  it('leaves the session and raises a transient notice', () => {
    const state = selectedStateWithDetail('s1');
    const next = reducer(state, { type: 'ev', ev: removed('s1') });
    expect(next.selectedId).toBeNull();
    expect(next.details['s1']).toBeUndefined();
    expect(next.notice).toBe('This session was removed');
  });

  it('drops the stale flag of the removed session', () => {
    const state: AppState = { ...selectedStateWithDetail('s1'), staleDetail: { s1: 1 } };
    const next = reducer(state, { type: 'ev', ev: removed('s1') });
    expect(next.staleDetail['s1']).toBeUndefined();
  });

  it('keeps the selection and raises no notice for other sessions', () => {
    const state = selectedStateWithDetail('s1');
    const next = reducer(state, { type: 'ev', ev: removed('s2') });
    expect(next.selectedId).toBe('s1');
    expect(next.notice).toBeNull();
  });

  it('notice sets and clears the transient message', () => {
    const cleared = reducer({ ...initialState, notice: 'This session was removed' }, { type: 'notice', notice: null });
    expect(cleared.notice).toBeNull();
    const set = reducer(initialState, { type: 'notice', notice: 'This session was removed' });
    expect(set.notice).toBe('This session was removed');
  });
});

describe('staleDetail clearing', () => {
  const staleState = (): AppState => ({
    ...selectedStateWithDetail('s1'),
    staleDetail: { s1: 2, s2: 1 },
  });

  it('a landed detail clears the stale flag for that id only', () => {
    const detail = {
      id: 's1',
      nodes: [{ id: 'root', sessionId: 's1', events: [] }],
      permissions: [],
    } as unknown as SessionDetail;
    const next = reducer(staleState(), { type: 'detail', detail });
    expect(next.staleDetail['s1']).toBeUndefined();
    expect(next.staleDetail['s2']).toBe(1);
    expect(next.details['s1']).toBe(detail);
  });

  it('selecting a session clears the stale flag for that id only', () => {
    const next = reducer(staleState(), { type: 'select', sessionId: 's1' });
    expect(next.selectedId).toBe('s1');
    expect(next.staleDetail['s1']).toBeUndefined();
    expect(next.staleDetail['s2']).toBe(1);
  });

  it('selecting away keeps every stale flag', () => {
    const next = reducer(staleState(), { type: 'select', sessionId: null });
    expect(next.staleDetail).toEqual({ s1: 2, s2: 1 });
  });
});
