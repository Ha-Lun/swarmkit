// Stale-usage label: a failed poll keeps the last report but says so.
import { describe, expect, it } from 'vitest';
import { staleUsageLabel } from '../src/client/Usage.tsx';

describe('staleUsageLabel', () => {
  it('names the stale report and its age', () => {
    expect(staleUsageLabel(1_000_000, 1_000_000 + 5 * 60_000)).toBe('stale · updated 5m ago');
    expect(staleUsageLabel(1_000_000, 1_000_000 + 2 * 3_600_000)).toBe('stale · updated 2h ago');
  });

  it('says just now for a fresh failure', () => {
    expect(staleUsageLabel(1_000_000, 1_000_000 + 10_000)).toBe('stale · updated just now');
  });

  it('accepts the ISO asOf straight off the report', () => {
    const asOf = new Date(1_000_000).toISOString();
    expect(staleUsageLabel(asOf, 1_000_000 + 60_000)).toBe('stale · updated 1m ago');
  });

  it('falls back to just now without a timestamp', () => {
    expect(staleUsageLabel(null, 1_000_000)).toBe('stale · updated just now');
    expect(staleUsageLabel(undefined, 1_000_000)).toBe('stale · updated just now');
    expect(staleUsageLabel('not-a-date', 1_000_000)).toBe('stale · updated just now');
  });
});
