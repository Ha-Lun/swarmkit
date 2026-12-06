// Shared chunk-reload decision: a throwing storage can neither prove nor record
// a reload, so it resolves to 'error' instead of reloading forever.
import { describe, expect, it } from 'vitest';
import { CHUNK_RELOAD_GUARD_MS, chunkReloadDecision } from '../src/client/chunkReload.ts';

function memStorage(initial: Record<string, string> = {}): Storage {
  const data = { ...initial };
  return {
    getItem: (k: string) => (k in data ? data[k]! : null),
    setItem: (k: string, v: string) => void (data[k] = v),
    removeItem: (k: string) => void delete data[k],
    clear: () => void Object.keys(data).forEach((k) => delete data[k]),
    key: (i: number) => Object.keys(data)[i] ?? null,
    get length() {
      return Object.keys(data).length;
    },
  } as Storage;
}

function throwingStorage(which: 'get' | 'set'): Storage {
  const mem = memStorage();
  return {
    ...mem,
    getItem:
      which === 'get'
        ? () => {
            throw new Error('denied');
          }
        : mem.getItem.bind(mem),
    setItem:
      which === 'set'
        ? () => {
            throw new Error('denied');
          }
        : mem.setItem.bind(mem),
  } as Storage;
}

describe('chunkReloadDecision', () => {
  it('reloads when no reload happened recently', () => {
    expect(chunkReloadDecision(1_000_000, memStorage())).toBe('reload');
    expect(chunkReloadDecision(1_000_000, memStorage({ 'swarmkit.chunk-reload-at': 'not-a-number' }))).toBe('reload');
    expect(chunkReloadDecision(1_000_000, memStorage({ 'swarmkit.chunk-reload-at': String(1_000_000 - CHUNK_RELOAD_GUARD_MS) }))).toBe('reload');
  });

  it('shows the error inside the guard window instead of looping', () => {
    expect(chunkReloadDecision(1_000_000, memStorage({ 'swarmkit.chunk-reload-at': String(1_000_000 - 1_000) }))).toBe('error');
  });

  it('shows the error when reading the guard throws', () => {
    expect(chunkReloadDecision(1_000_000, throwingStorage('get'))).toBe('error');
  });

  it('shows the error when recording the guard throws (no reload without a receipt)', () => {
    expect(chunkReloadDecision(1_000_000, throwingStorage('set'))).toBe('error');
  });

  it('shows the error without any storage', () => {
    expect(chunkReloadDecision(1_000_000, null)).toBe('error');
    expect(chunkReloadDecision(1_000_000, undefined)).toBe('error');
  });
});
