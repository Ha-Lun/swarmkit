// Guard for the `vite:preloadError` auto-reload (see main.tsx).
// Pure helper so it can be unit-tested without a DOM.

/** sessionStorage key holding the last auto-reload timestamp (ms since epoch). */
export const CHUNK_RELOAD_KEY = 'swarmkit.chunk-reload-at';
/** Minimum time between auto-reloads; skips the reload when crossed too soon. */
export const CHUNK_RELOAD_GUARD_MS = 10_000;

/**
 * Return true when the page should reload now.
 * @param now current time in ms (e.g. Date.now()).
 * @param stored raw sessionStorage value, or null/undefined when never reloaded.
 */
export function shouldReloadChunk(now: number, stored: string | null | undefined): boolean {
  if (stored == null || stored === '') return true;
  const last = Number(stored);
  if (!Number.isFinite(last)) return true;
  return now - last >= CHUNK_RELOAD_GUARD_MS;
}

/** The slice of Storage the chunk guard needs; sessionStorage in the browser, a fake in tests. */
export interface ChunkGuardStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** sessionStorage, or null when even touching it throws (locked-down iframes do). */
export function chunkGuardStorage(): ChunkGuardStorage | null {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Decide a failed chunk load: reload once through the guard, else show the error.
 * A storage that throws on read or write can neither prove nor record a reload,
 * so it resolves to 'error' instead of reloading forever. Pure for tests.
 */
export function chunkReloadDecision(now: number, storage: ChunkGuardStorage | null | undefined): 'reload' | 'error' {
  if (!storage) return 'error';
  let stored: string | null;
  try {
    stored = storage.getItem(CHUNK_RELOAD_KEY);
  } catch {
    return 'error';
  }
  if (!shouldReloadChunk(now, stored)) return 'error';
  try {
    storage.setItem(CHUNK_RELOAD_KEY, String(now));
  } catch {
    // Without the receipt a later failure would reload again: show the error.
    return 'error';
  }
  return 'reload';
}
