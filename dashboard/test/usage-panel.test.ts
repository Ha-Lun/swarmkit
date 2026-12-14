// UsagePanel stale contract: a failed poll keeps the report but names it stale,
// with the age and a Retry that refetches now.
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { UsagePanel } from '../src/client/Usage.tsx';
import type { UsageReport } from '../src/shared/types.ts';

function report(): UsageReport {
  return {
    claude: { available: false, asOf: null, error: 'no limits recorded yet' },
    opencode: { available: true, asOf: null, windows: [{ days: 1, tokens: 10 }] },
    agy: { available: false, asOf: null, error: 'agy task dir unreadable', windows: [] },
  };
}

describe('UsagePanel stale', () => {
  it('shows the stale label and Retry when a poll failed', () => {
    const html = renderToStaticMarkup(
      createElement(UsagePanel, {
        report: report(),
        loading: false,
        onRefresh: () => undefined,
        stale: true,
        updatedAt: 1_000_000,
        now: 1_000_000 + 5 * 60_000,
      }),
    );
    expect(html).toContain('stale · updated 5m ago');
    expect(html).toContain('Retry');
    expect(html).toContain('role="status"');
  });

  it('shows the plain as-of line when the report is fresh', () => {
    const html = renderToStaticMarkup(
      createElement(UsagePanel, {
        report: report(),
        loading: false,
        onRefresh: () => undefined,
        stale: false,
        updatedAt: 1_000_000,
        now: 1_000_000 + 5 * 60_000,
      }),
    );
    expect(html).not.toContain('stale · updated');
    expect(html).not.toContain('Retry');
  });

  it('hides the OpenCode card when report.opencode.off is true', () => {
    const r = report();
    const withOn = renderToStaticMarkup(
      createElement(UsagePanel, {
        report: r,
        loading: false,
        onRefresh: () => undefined,
      }),
    );
    expect(withOn).toContain('is-opencode');
    expect(withOn).toContain('OpenCode');

    const withOff = renderToStaticMarkup(
      createElement(UsagePanel, {
        report: {
          ...r,
          opencode: { available: false, off: true, asOf: null, windows: [] },
        },
        loading: false,
        onRefresh: () => undefined,
      }),
    );
    expect(withOff).not.toContain('is-opencode');
    expect(withOff).not.toContain('OpenCode');
    expect(withOff).toContain('is-claude');
    expect(withOff).toContain('is-agy');
  });
});
