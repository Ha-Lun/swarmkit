// Mermaid chunk failure: a failed dynamic import after a redeploy reloads
// once through the stale-chunk guard, otherwise the diagram error shows.
import { describe, expect, it } from 'vitest';
import { CHUNK_RELOAD_GUARD_MS } from '../src/client/chunkReload.ts';
import { chunkImportAction } from '../src/client/Mermaid.tsx';

describe('chunkImportAction', () => {
  it('reloads when no reload happened recently', () => {
    expect(chunkImportAction(1_000_000, null)).toBe('reload');
    expect(chunkImportAction(1_000_000, undefined)).toBe('reload');
    expect(chunkImportAction(1_000_000, '')).toBe('reload');
    expect(chunkImportAction(1_000_000, 'not-a-number')).toBe('reload');
    expect(chunkImportAction(1_000_000, String(1_000_000 - CHUNK_RELOAD_GUARD_MS))).toBe('reload');
  });

  it('shows the error inside the guard window instead of looping', () => {
    expect(chunkImportAction(1_000_000, String(1_000_000 - 1_000))).toBe('error');
  });
});
