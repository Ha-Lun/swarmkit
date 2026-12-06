// Tests for the composer draft helpers (localStorage persistence per session).
import { describe, expect, it } from 'vitest';
import { DRAFT_MAX, draftKey, loadDraft, saveDraft } from '../src/client/drafts.ts';

interface FakeStorage {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

function fakeStore(initial: Record<string, string> = {}): { storage: FakeStorage; data: Record<string, string> } {
  const data: Record<string, string> = { ...initial };
  const storage: FakeStorage = {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    },
    removeItem: (k) => {
      delete data[k];
    },
  };
  return { storage, data };
}

describe('draftKey', () => {
  it('namespaces by session id', () => {
    expect(draftKey('abc')).toBe('swarmkit.draft.abc');
  });
});

describe('loadDraft', () => {
  it('returns empty when nothing is stored', () => {
    const { storage } = fakeStore();
    expect(loadDraft(storage, 's1')).toBe('');
  });
  it('returns the stored text', () => {
    const { storage } = fakeStore({ 'swarmkit.draft.s1': 'hello' });
    expect(loadDraft(storage, 's1')).toBe('hello');
  });
  it('returns empty when storage throws', () => {
    const storage: FakeStorage = {
      getItem: () => {
        throw new Error('private mode');
      },
      setItem: () => {},
      removeItem: () => {},
    };
    expect(loadDraft(storage, 's1')).toBe('');
  });
});

describe('saveDraft', () => {
  it('writes under the session key', () => {
    const { storage, data } = fakeStore();
    saveDraft(storage, 's1', 'hello');
    expect(data['swarmkit.draft.s1']).toBe('hello');
  });
  it('empty text removes the key', () => {
    const { storage, data } = fakeStore({ 'swarmkit.draft.s1': 'old' });
    saveDraft(storage, 's1', '   ');
    expect('swarmkit.draft.s1' in data).toBe(false);
  });
  it('caps a saved draft at 20 000 chars', () => {
    const { storage, data } = fakeStore();
    saveDraft(storage, 's1', 'x'.repeat(25_000));
    expect(data['swarmkit.draft.s1']?.length).toBe(DRAFT_MAX);
    expect(DRAFT_MAX).toBe(20_000);
  });
  it('swallows storage throws', () => {
    const storage: FakeStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('private mode');
      },
    };
    expect(() => saveDraft(storage, 's1', 'hi')).not.toThrow();
    expect(() => saveDraft(storage, 's1', '')).not.toThrow();
  });
});
