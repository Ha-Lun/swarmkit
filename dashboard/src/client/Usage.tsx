// Usage panel: Claude and OpenCode Go plan limits + agy consumption. Polled every 60s
// while the tab is visible; keeps the last good report through failures.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { FleetBackend, Guard } from './api';
import type { UsageLimit, UsageReport } from '../shared/types';
import { fmtClockShort, fmtResetIn, fmtTokens, GO_WINDOW_LABELS, parseIso, relTime, usageTone } from './format';
import { RefreshIcon } from './icons';

/** "stale · updated 5m ago": names a report kept through a failed poll. Pure for tests. */
export function staleUsageLabel(updatedAt: number | string | null | undefined, now: number): string {
  const t = typeof updatedAt === 'string' ? parseIso(updatedAt) : updatedAt;
  if (typeof t !== 'number' || !Number.isFinite(t)) return 'stale · updated just now';
  return `stale · updated ${relTime(t, now)}`;
}

/** Fetch on mount, then every 60s while `active` and visible; refetch when the tab becomes visible. */
export function useUsage(
  backend: FleetBackend,
  guard: Guard,
  active: boolean,
): { report: UsageReport | null; loading: boolean; refresh: () => void; stale: boolean; updatedAt: number | null } {
  const [report, setReport] = useState<UsageReport | null>(null);
  // A failed poll keeps the last report but marks it stale (with when it landed),
  // so the UI can say so instead of passing it off as current.
  const [stale, setStale] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  // Request sequence: only the newest in-flight response may call setReport.
  const seq = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const pull = useCallback(
    (refresh: boolean) => {
      if (!active) return;
      const id = ++seq.current;
      guard(backend.usage(refresh))
        .then((r) => {
          if (alive.current && r && id === seq.current) {
            setReport(r);
            setUpdatedAt(Date.now());
            setStale(false);
          }
        })
        .catch(() => {
          // A 401 flips the UI via guard; any other failure keeps the last
          // report but marks it stale instead of showing it as current.
          if (alive.current && id === seq.current) setStale(true);
        });
    },
    [active, backend, guard],
  );

  useEffect(() => {
    if (!active) return;
    // Skip the mount pull when the tab is hidden — visibilitychange handles the wake-up.
    if (document.visibilityState !== 'hidden') pull(false);
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') pull(false);
    }, 60_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') pull(false);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active, pull]);

  const refresh = useCallback(() => pull(true), [pull]);

  // `loading` is derived: the very first report hasn't landed yet while we poll.
  return { report, loading: report === null && active, refresh, stale, updatedAt };
}

function UsageCard({ source, title, children }: { source: string; title: string; children: ReactNode }) {
  return (
    <div className={`usage-card is-${source}`}>
      <h3 className="usage-name">{title}</h3>
      {children}
    </div>
  );
}

function Segmented({
  options,
  value,
  onChange,
  label,
}: {
  options: Array<{ days: number; label: string; a11y: string }>;
  value: number;
  onChange: (days: number) => void;
  label: string;
}) {
  return (
    <div className="usage-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.days}
          type="button"
          aria-label={o.a11y}
          aria-pressed={o.days === value || undefined}
          onClick={() => onChange(o.days)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

const SEG_OPTIONS = [
  { days: 1, label: '1d', a11y: 'Last 1 day' },
  { days: 7, label: '7d', a11y: 'Last 7 days' },
  { days: 30, label: '30d', a11y: 'Last 30 days' },
];

const AGY_OPTIONS = SEG_OPTIONS.slice(0, 2);

function UsageBar({ label, limit }: { label: string; limit: UsageLimit }) {
  const u = limit.utilization;
  if (u == null || !Number.isFinite(u)) {
    return (
      <p className="usage-limit-top">
        <span className="usage-label">{label}</span>
        <span className="usage-pct muted">—</span>
      </p>
    );
  }
  const pct = Math.round(Math.min(100, Math.max(0, u)));
  const tone = usageTone(u);
  return (
    <div className="usage-limit">
      <div className="usage-limit-top">
        <span className="usage-label">{label}</span>
        <span className={`usage-pct tone-${tone}`}>{pct}%</span>
      </div>
      <div
        className="usage-bar"
        role="meter"
        aria-label={`${label} utilization`}
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className={`usage-fill tone-${tone}`} style={{ width: `${pct}%` }} />
      </div>
      {limit.resetsAt ? textOrNothing('resets ', fmtResetIn(limit.resetsAt)) : null}
    </div>
  );
}

/** Renders nothing when the formatted value is empty (unparseable date). */
function textOrNothing(prefix: string, value: string): ReactNode {
  return value ? <p className="usage-reset muted">{prefix}{value}</p> : null;
}

type LimitKey = 'fiveHour' | 'sevenDay' | 'sevenDayOpus' | 'sevenDaySonnet';

const LIMITS: Array<{ key: LimitKey; label: string }> = [
  { key: 'fiveHour', label: '5-hour window' },
  { key: 'sevenDay', label: '7-day' },
  { key: 'sevenDayOpus', label: '7-day Opus' },
  { key: 'sevenDaySonnet', label: '7-day Sonnet' },
];

function ClaudeCard({ claude }: { claude: UsageReport['claude'] }) {
  if (!claude.available) {
    return (
      <UsageCard source="claude" title="Claude">
        <p className="usage-none muted">Limits unavailable{claude.error ? ` — ${claude.error}` : ''}</p>
      </UsageCard>
    );
  }
  const sub = claude.subscription
    ? claude.subscription.charAt(0).toUpperCase() + claude.subscription.slice(1)
    : '';
  return (
    <UsageCard source="claude" title={`Plan limits${sub ? ` · ${sub}` : ''}`}>
      {LIMITS.map(({ key, label }) => {
        const l = claude[key];
        return l ? <UsageBar key={key} label={label} limit={l} /> : null;
      })}
      {claude.source === 'session' && <p className="usage-note muted">from the last live session</p>}
    </UsageCard>
  );
}

function OpenCodeCard({ oc }: { oc: UsageReport['opencode'] }) {
  return (
    <UsageCard source="opencode" title="OpenCode">
      <div className="usage-go-limits">
        <p className="usage-label">Plan limits</p>
        {oc.limits && oc.limits.length > 0 ? (
          <div className="usage-limits">
            {oc.limits.map((l) => (
              <div key={l.window}>
                <UsageBar label={GO_WINDOW_LABELS[l.window]} limit={l} />
                {l.limited && <p className="usage-note tone-fail">rate-limited</p>}
              </div>
            ))}
          </div>
        ) : (
          <p className="usage-note muted">{oc.limitsError ?? 'Plan limits unavailable.'}</p>
        )}
      </div>
    </UsageCard>
  );
}

function shortAgyGroupLabel(group: string): string {
  const lower = group.toLowerCase();
  if (lower.includes('gemini')) return 'Gemini';
  if (lower.includes('claude') || lower.includes('gpt') || lower.includes('3p')) return 'Claude/GPT';
  return group;
}

function AgyCard({
  a,
  days,
  onDays,
}: {
  a: UsageReport['agy'];
  days: number;
  onDays: (d: number) => void;
}) {
  if (!a.available) {
    return (
      <UsageCard source="agy" title="Antigravity">
        <p className="usage-none muted">Unavailable{a.error ? ` — ${a.error}` : ''}</p>
      </UsageCard>
    );
  }
  const noRuns = a.windows.every((w) => (w.runs ?? 0) === 0);
  const win = a.windows.find((w) => w.days === days);
  const limits = [...(a.limits ?? [])].sort((x, y) => {
    const gx = shortAgyGroupLabel(x.group);
    const gy = shortAgyGroupLabel(y.group);
    const gi = (g: string) => (g === 'Gemini' ? 0 : g === 'Claude/GPT' ? 1 : 2);
    const wi = (w: string) => (w === '5h' ? 0 : 1);
    return gi(gx) - gi(gy) || wi(x.window) - wi(y.window) || gx.localeCompare(gy);
  });
  return (
    <UsageCard source="agy" title="Antigravity">
      {limits.length > 0 ? (
        <div className="usage-limits">
          {limits.map((l, i) => (
            <UsageBar
              key={`${l.group}-${l.window}-${i}`}
              label={`${shortAgyGroupLabel(l.group)} · ${l.window}`}
              limit={{ utilization: l.utilization, resetsAt: l.resetsAt }}
            />
          ))}
        </div>
      ) : (
        a.error ? <p className="usage-note muted">{a.error}</p> : null
      )}
      <div className="usage-agy-consumption">
        <Segmented options={AGY_OPTIONS} value={days} onChange={onDays} label="Antigravity window" />
        {noRuns ? (
          <p className="usage-big usage-big-empty">
            {days === 1 ? 'No agy runs in the last day' : 'No agy runs this week'}
          </p>
        ) : (
          <>
            <p className="usage-big">{win ? fmtTokens(win.tokens) : '—'}</p>
            {win ? (
              <p className="usage-runs">
                {win.runs ?? 0} runs · {win.stopped ?? 0} stopped
              </p>
            ) : (
              <p className="usage-runs">—</p>
            )}
          </>
        )}
      </div>
    </UsageCard>
  );
}

export function UsagePanel({
  report,
  loading,
  onRefresh,
  stale = false,
  updatedAt = null,
  now,
}: {
  report: UsageReport | null;
  loading: boolean;
  onRefresh: () => void;
  /** A failed poll kept this report: name it stale instead of showing it as current. */
  stale?: boolean;
  /** When the report landed (ms epoch); falls back to the report's own asOf. */
  updatedAt?: number | null;
  /** Clock for the relative age; defaults to Date.now() at render. */
  now?: number;
}) {
  // The agy window lives here (not in the card) so it survives card remounts.
  const [agyDays, setAgyDays] = useState(1);
  if (!report) {
    return (
      <div className="usage">
        <p className="sr-only" aria-live="polite">
          {loading ? 'Loading usage…' : 'Usage unavailable.'}
        </p>
        <p className="muted">{loading ? 'Loading…' : 'Usage unavailable.'}</p>
      </div>
    );
  }
  const asOf = report.claude.asOf ?? report.opencode.asOf ?? report.agy.asOf;
  const asOfLabel = asOf ? fmtClockShort(asOf) : '';
  const showStale = stale && report !== null;
  return (
    <div className="usage">
      <p className="sr-only" aria-live="polite">
        Usage updated
      </p>
      <div className="usage-grid">
        <ClaudeCard claude={report.claude} />
        {!report.opencode.off && <OpenCodeCard oc={report.opencode} />}
        <AgyCard a={report.agy} days={agyDays} onDays={setAgyDays} />
      </div>
      <div className="usage-foot">
        {showStale ? (
          <span className="usage-asof muted" role="status">
            {staleUsageLabel(updatedAt ?? asOf, now ?? Date.now())} ·{' '}
            <button type="button" className="linklike" onClick={onRefresh}>
              Retry
            </button>
          </span>
        ) : (
          asOfLabel ? <span className="usage-asof muted">as of {asOfLabel}</span> : null
        )}
        <button
          type="button"
          className="icon-btn usage-refresh"
          aria-label="Refresh usage"
          aria-busy={loading || undefined}
          disabled={loading}
          title="Refresh"
          onClick={onRefresh}
        >
          <RefreshIcon />
        </button>
      </div>
    </div>
  );
}
