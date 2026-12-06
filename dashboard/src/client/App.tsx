// Top-level app: routing state and chrome (the backend is resolved in main.tsx).
import { Component, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import type { DecideOptions, GitInfo, PermissionRequest, SessionDetail, SessionSummary, WorkerTask } from '../shared/types';
import { ApiError, authenticate } from './api';
import type { FleetBackend, Guard } from './api';
import { Archive } from './Archive';
import { Composer } from './Composer';
import { Continue } from './Continue';
import { AgentTabs } from './AgentTabs';
import { ChatView } from './ChatView';
import { agentLabel, agentSubtitle, agentTabs } from './chat';
import { Drawer } from './Drawer';
import { Orb } from './Orb';
import { Scanner } from './Scanner';
import { fmtCost, sessionHint, UNTRUSTED_NOTICE } from './format';
import { Logo } from './icons';
import { InfoPanel } from './InfoPanel';
import { RemoteRail } from './RemoteRail';
import { Landing } from './Landing';
import { PendingChat } from './PendingChat';
import type { StartDraft } from './StartForm';
import { NewSession } from './NewSession';
import { packInstallDone, RestartBanner } from './RestartBanner';
import { startPresence } from './presence';
import { parseDeepLink, pushSupported, registerWorker, stripDeepLink } from './push';
import type { DeepLink } from './push';
import { StatusBar } from './StatusBar';
import { TerminalComposer } from './TerminalComposer';
import { initialState, nodeById, reducer } from './state';
import { SecretsContext, useSecretsDialog } from './Secrets';
import type { SecretsRestart } from './Secrets';
import { TopBar } from './TopBar';
import { Tree } from './Tree';
import { useUsage } from './Usage';
import { resultKey } from './artifacts';
import { useArtifacts } from './useArtifacts';
import { WorkerDrawer } from './WorkerDrawer';
import { workerKey, WorkersView } from './Workers';

const RESTART_KEY = 'fleet.restart-dismissed';

function readDismissed(): string[] {
  try {
    return JSON.parse(sessionStorage.getItem(RESTART_KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
}

function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [active]);
  return now;
}

/** An input whose focus means the user may be typing (raises the keyboard). */
const TEXT_ENTRY_INPUTS: ReadonlySet<string> = new Set(['text', 'password', 'search', 'email', 'url', 'tel', 'number']);

/** A focused text input, textarea or contenteditable: the keyboard may be up. Pure for tests. */
export function isTextEntry(active: { tagName?: unknown; type?: unknown; isContentEditable?: unknown } | null | undefined): boolean {
  if (!active) return false;
  if (active.isContentEditable === true) return true;
  const tag = typeof active.tagName === 'string' ? active.tagName.toUpperCase() : '';
  if (tag === 'TEXTAREA') return true;
  if (tag !== 'INPUT') return false;
  // Checkbox, radio, buttons and range take focus but never raise the keyboard.
  const t = typeof active.type === 'string' && active.type ? active.type.toLowerCase() : 'text';
  return TEXT_ENTRY_INPUTS.has(t);
}

/** Pinch-zoom also shrinks the visual viewport: only count the gap as a keyboard
 *  inset while the user is typing, otherwise zooming hides the status bar. Pure for tests. */
export function keyboardInset(
  innerHeight: number,
  viewportHeight: number,
  active: { tagName?: unknown; type?: unknown; isContentEditable?: unknown } | null | undefined,
): number {
  if (!isTextEntry(active)) return 0;
  return Math.max(0, Math.round(innerHeight - viewportHeight));
}

/** Pad the composer zone above the on-screen keyboard (visualViewport, iOS-safe). */
function useKeyboardInset(): void {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const apply = () => {
      const kb = keyboardInset(window.innerHeight, vv.height, document.activeElement);
      document.documentElement.style.setProperty('--kb', `${kb}px`);
      // the status bar sits below the composer: hide it while the keyboard is up
      document.documentElement.classList.toggle('kb-open', kb > 0);
    };
    apply();
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
    // Focus alone changes the inset (pinch-zoom never fires resize): recompute on
    // focus moves too. focusout reads the stale element, so defer past the switch.
    const onFocusOut = () => queueMicrotask(apply);
    document.addEventListener('focusin', apply);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      vv.removeEventListener('resize', apply);
      vv.removeEventListener('scroll', apply);
      document.removeEventListener('focusin', apply);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, []);
}

/** True when an error looks like a stale lazy chunk after a redeploy. */
export function isStaleChunkError(message: string): boolean {
  return /dynamically imported module|importing a module script failed|failed to fetch dynamically imported module|error loading dynamically imported module/i.test(
    message,
  );
}

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  readonly state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('SwarmKit crashed:', error, info.componentStack);
  }
  render() {
    if (this.state.error) {
      if (isStaleChunkError(this.state.error.message)) {
        return (
          <div className="crash">
            <div>
              <Logo size={40} />
              <p style={{ fontWeight: 600 }}>SwarmKit was updated.</p>
              <p className="muted" style={{ fontSize: 12.5 }}>Reload to load the new version.</p>
              <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
                Reload
              </button>
            </div>
          </div>
        );
      }
      return (
        <div className="crash">
          <div>
            <Logo size={40} />
            <p style={{ fontWeight: 600 }}>SwarmKit hit an error.</p>
            <p className="muted" style={{ fontSize: 12.5 }}>{this.state.error.message}</p>
            <button type="button" className="btn btn-primary" onClick={() => this.setState({ error: null })}>
              Try again
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function TokenScreen() {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signIn = useCallback(async (raw: string) => {
    const t = raw.trim();
    if (!t) return;
    setBusy(true);
    setError(null);
    try {
      await authenticate(t);
      window.location.reload();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 401 ? 'That token was not accepted.' : e instanceof Error ? e.message : 'Sign-in failed.');
      setBusy(false);
    }
  }, []);

  // A `#token=…` fragment signs in once, then is stripped from the address bar.
  useEffect(() => {
    const fromHash = () => {
      const m = /^#token=(.+)$/.exec(window.location.hash);
      if (!m) return;
      let t = m[1];
      try {
        t = decodeURIComponent(t);
      } catch {
        // keep the raw fragment
      }
      history.replaceState(null, '', window.location.pathname + window.location.search);
      void signIn(t);
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    return () => window.removeEventListener('hashchange', fromHash);
  }, [signIn]);

  return (
    <div className="center-screen">
      <div className="token-card">
        <Logo size={40} />
        <h1>SwarmKit</h1>
        <p>This dashboard needs an access token. Paste it and press Open — the server will set a cookie.</p>
        <p className="muted token-hint">Enter your SwarmKit access token once on this device; it stays signed in for 30 days.</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void signIn(token);
          }}
        >
          <input
            aria-label="Access token"
            type="password"
            autoComplete="off"
            placeholder="swarmkit access token"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
          <button type="submit" className="btn btn-primary" disabled={busy || !token.trim()}>
            {busy ? 'Opening…' : 'Open'}
          </button>
        </form>
        {error && (
          <p className="dialog-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

function readSessionView(): 'chat' | 'map' {
  try {
    return localStorage.getItem('fleet.sessionView') === 'map' ? 'map' : 'chat';
  } catch {
    return 'chat';
  }
}

const INFO_KEY = 'fleet.info';
const INFO_WIDE = '(min-width: 1200px)';

function readInfoPref(): boolean | null {
  try {
    const v = localStorage.getItem(INFO_KEY);
    return v === '1' ? true : v === '0' ? false : null;
  } catch {
    return null;
  }
}

/** Info panel: open by default on wide screens (remembered in localStorage); on narrow screens it is an overlay that opens per visit. */
function useInfoPanel(): { open: boolean; overlay: boolean; toggle: () => void; close: () => void } {
  const [wide, setWide] = useState(() => window.matchMedia(INFO_WIDE).matches);
  const [pref, setPref] = useState<boolean | null>(readInfoPref);
  const [narrowOpen, setNarrowOpen] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(INFO_WIDE);
    const on = () => setWide(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  const open = wide ? (pref ?? true) : narrowOpen;
  const set = useCallback(
    (next: boolean) => {
      if (!wide) {
        setNarrowOpen(next);
        return;
      }
      setPref(next);
      try {
        localStorage.setItem(INFO_KEY, next ? '1' : '0');
      } catch {
        // private mode — per pageload then
      }
    },
    [wide],
  );
  const toggle = useCallback(() => set(!open), [set, open]);
  const close = useCallback(() => set(false), [set]);
  return { open, overlay: !wide, toggle, close };
}

const RESTART_TEXT =
  'The new agents are installed and the session was restarted. Continue the task where you left off.';

/** Restart control: asks first while a turn is running, since restart stops it. */
function RestartControl({
  active,
  busy,
  error,
  onRestart,
}: {
  active: boolean;
  busy: boolean;
  error: string | null;
  onRestart: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const askRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!active) setConfirming(false);
  }, [active]);
  const cancel = () => {
    setConfirming(false);
    askRef.current?.focus();
  };
  return (
    <div className="restart-ctl">
      {error && !confirming && (
        <span className="restart-ctl-error" role="alert" title={error}>
          Restart failed: {error}
        </span>
      )}
      {confirming ? (
        <span
          className="restart-ctl-confirm"
          role="group"
          aria-label="Confirm restart"
          onKeyDown={(e) => {
            if (e.key === 'Escape') cancel();
          }}
        >
          <span>Restart stops the current turn.</span>
          <button
            type="button"
            className="btn btn-sm"
            autoFocus
            onClick={() => {
              setConfirming(false);
              onRestart();
            }}
          >
            Restart
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={cancel}>
            Cancel
          </button>
        </span>
      ) : (
        <button
          ref={askRef}
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={busy}
          aria-label={busy ? 'Restarting session' : 'Restart session'}
          onClick={() => (active ? setConfirming(true) : onRestart())}
        >
          {busy ? 'Restarting…' : 'Restart'}
        </button>
      )}
    </div>
  );
}

function Topbar({
  session,
  sessionView,
  onView,
  canRestart,
  restartBusy,
  restartError,
  onRestart,
  infoOpen,
  onToggleInfo,
  isLivePage,
  onStop,
  onCloseSession,
}: {
  session: SessionSummary;
  sessionView: 'chat' | 'map';
  onView: (v: 'chat' | 'map') => void;
  canRestart: boolean;
  restartBusy: boolean;
  restartError: string | null;
  onRestart: () => void;
  infoOpen: boolean;
  onToggleInfo: () => void;
  isLivePage: boolean;
  onStop: () => void;
  onCloseSession: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const secrets = useSecretsDialog(session.cwd, session.id);

  useEffect(() => {
    if (!menuOpen) {
      setConfirmStop(false);
      return;
    }
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMenuOpen(false);
        btnRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const closeMenu = () => {
    setMenuOpen(false);
    btnRef.current?.focus();
  };

  return (
    <header className="topbar">
      <h1 className="topbar-title" title={sessionHint(session)}>
        {session.title || session.project}
      </h1>
      <span className={`node-status st-${session.status} topbar-status`} title={`Status ${session.status}`}>
        <i className="dot" aria-hidden="true" />
        <span className="sr-only">{session.status}</span>
      </span>
      {session.pendingPermissions > 0 && (
        <span className="pending-chip" title="Waiting on your decision">
          {session.pendingPermissions}
        </span>
      )}
      <div className="view-toggle" role="group" aria-label="Session view">
        <button
          type="button"
          aria-pressed={sessionView === 'chat'}
          className={sessionView === 'chat' ? 'is-active' : undefined}
          onClick={() => onView('chat')}
        >
          Chat
        </button>
        <button
          type="button"
          aria-pressed={sessionView === 'map'}
          className={sessionView === 'map' ? 'is-active' : undefined}
          onClick={() => onView('map')}
        >
          Map
        </button>
      </div>
      <div className="topbar-menu-wrap" ref={wrapRef}>
        <button
          ref={btnRef}
          type="button"
          className="topbar-menu-btn"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label="Session actions"
          title="Session actions"
          onClick={() => setMenuOpen((v) => !v)}
        >
          <span aria-hidden="true">⋯</span>
        </button>
        {menuOpen && (
          <div className="topbar-menu" role="menu" aria-label="Session actions">
            <button
              type="button"
              role="menuitem"
              className={`topbar-menu-item${infoOpen ? ' is-active' : ''}`}
              onClick={() => {
                onToggleInfo();
                setMenuOpen(false);
              }}
            >
              {infoOpen ? 'Hide session info' : 'Show session info'}
            </button>
            <button
              type="button"
              role="menuitem"
              className="topbar-menu-item"
              onClick={() => {
                setMenuOpen(false);
                btnRef.current?.focus();
                secrets.open();
              }}
            >
              Secrets…
            </button>
            {canRestart && (
              <>
                <div className="topbar-menu-sep" aria-hidden="true" />
                <RestartControl
                  active={session.status === 'running' || session.status === 'waiting'}
                  busy={restartBusy}
                  error={restartError}
                  onRestart={() => {
                    onRestart();
                    setMenuOpen(false);
                  }}
                />
              </>
            )}
            <div className="topbar-menu-sep" aria-hidden="true" />
            {isLivePage ? (
              confirmStop ? (
                <span
                  className="restart-ctl-confirm"
                  role="group"
                  aria-label="Confirm stop"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setConfirmStop(false);
                  }}
                >
                  <span>Stop this session?</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    autoFocus
                    onClick={() => {
                      setConfirmStop(false);
                      setMenuOpen(false);
                      onStop();
                    }}
                  >
                    Stop session
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmStop(false)}>
                    Cancel
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className="topbar-menu-item is-danger"
                  onClick={() => setConfirmStop(true)}
                >
                  Stop session
                </button>
              )
            ) : (
              <button
                type="button"
                role="menuitem"
                className="topbar-menu-item"
                onClick={() => {
                  setMenuOpen(false);
                  onCloseSession();
                }}
              >
                Close
              </button>
            )}
            <div className="topbar-menu-note">
              {fmtCost(session.costUsd)} · {session.runtime ?? 'claude'}
            </div>
          </div>
        )}
      </div>
      {secrets.dialog}
    </header>
  );
}

function App({ backend, mock }: { backend: FleetBackend; mock: boolean }) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [authNeeded, setAuthNeeded] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [drawerNodeId, setDrawerNodeId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [view, setView] = useState<'session' | 'workers' | 'archive'>('session');
  const [workerDrawerKey, setWorkerDrawerKey] = useState<string | null>(null);
  const [endedDraft, setEndedDraft] = useState<{ id: string; text: string } | null>(null);
  // Session whose Continue bar has "Use Opus" ticked; kept here so the 409 remount does not drop it.
  const [opusFor, setOpusFor] = useState<string | null>(null);
  const [restartBusy, setRestartBusy] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const [dismissedRestart, setDismissedRestart] = useState<string[]>(readDismissed);
  const [sessionView, setSessionView] = useState<'chat' | 'map'>(readSessionView);
  const [activeAgentId, setActiveAgentId] = useState('root');
  const [returnStay, setReturnStay] = useState(false);
  const workersAtRef = useRef(Date.now());
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  // A notification deep link (?session=<id> / ?workers=1) waits here until auth and the session list are in.
  const [pendingLink, setPendingLink] = useState<DeepLink | null>(() => parseDeepLink(location.search));

  useEffect(() => {
    try {
      localStorage.setItem('fleet.sessionView', sessionView);
    } catch {
      // private mode — per pageload then
    }
  }, [sessionView]);

  /** Wrap every call: a 401 surfaces the token screen instead of crashing. */
  const guard = useCallback<Guard>(async (p) => {
    try {
      return await p;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setAuthNeeded(true);
        return undefined;
      }
      throw e;
    }
  }, []);

  const guardSilent = useCallback(
    <T,>(p: Promise<T>) => guard(p).catch((): undefined => undefined),
    [guard],
  );

  // One owner for every detail GET: each launch is stamped with a shared sequence
  // and only the latest response for its id lands, so an older, slower response
  // can never overwrite newer data. Responses after unmount are ignored.
  const detailSeq = useRef(0);
  const detailFlight = useRef<{ id: string; seq: number } | null>(null);
  const detailQueued = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => () => {
    mountedRef.current = false;
  }, []);
  const launchDetail = useCallback(
    (id: string): Promise<{ detail: SessionDetail | undefined; latest: boolean }> => {
      const seq = ++detailSeq.current;
      detailFlight.current = { id, seq };
      return guard(backend.detail(id)).then(
        (d) => {
          if (!mountedRef.current) return { detail: undefined, latest: false };
          if (detailFlight.current?.seq !== seq) return { detail: undefined, latest: false };
          detailFlight.current = null;
          return { detail: d ?? undefined, latest: true };
        },
        () => {
          if (detailFlight.current?.seq === seq) detailFlight.current = null;
          return { detail: undefined, latest: true as const };
        },
      );
    },
    [backend, guard],
  );

  useKeyboardInset();

  // Usage report shared by the landing panel and the sidebar pill.
  // Inactive until auth succeeds: the token screen shouldn't poll the API.
  const usage = useUsage(backend, guard, !authNeeded);

  // Live event stream.
  useEffect(() => {
    return backend.connect(
      (ev) => {
        if (ev.type === 'workers.update') workersAtRef.current = Date.now();
        dispatch({ type: 'ev', ev });
      },
      (up) => {
        dispatch({ type: 'connected', connected: up });
        if (up) {
          // Stream reopened (or first hello): refresh the selected detail so
          // anything missed while offline lands.
          const sel = stateRef.current.selectedId;
          if (sel) {
            void launchDetail(sel).then(({ detail }) => {
              if (detail) dispatch({ type: 'detail', detail });
            });
          }
        }
      },
    );
  }, [backend, launchDetail]);

  // Initial session list (the hello event also refreshes it).
  useEffect(() => {
    guardSilent(backend.sessions()).then((sessions) => {
      if (sessions) {
        dispatch({ type: 'ev', ev: { type: 'hello', sessions } });
        setSessionsLoaded(true);
      }
    });
  }, [backend, guardSilent]);

  // Web Push: register the service worker once (not in mock/demo), and take taps on a
  // notification that focused this already-open window.
  useEffect(() => {
    if (mock || !pushSupported()) return;
    void registerWorker();
    const onMessage = (e: MessageEvent) => {
      const data: unknown = e.data;
      if (typeof data !== 'object' || data === null) return;
      const { type, url } = data as { type?: unknown; url?: unknown };
      if (type !== 'swarmkit-open' || typeof url !== 'string') return;
      const link = parseDeepLink(url);
      if (link) setPendingLink(link);
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [mock]);

  useEffect(() => {
    if (!pendingLink || authNeeded || !sessionsLoaded) return;
    if (pendingLink.session) {
      dispatch({ type: 'select', sessionId: pendingLink.session });
      setView('session');
    } else if (pendingLink.workers) {
      setView('workers');
    }
    setPendingLink(null);
    history.replaceState(null, '', `${location.pathname}${stripDeepLink(location.search)}${location.hash}`);
  }, [pendingLink, authNeeded, sessionsLoaded]);

  // Initial worker list (the workers.update event right after connect also refreshes it).
  useEffect(() => {
    guardSilent(backend.workers()).then((w) => {
      if (w) {
        workersAtRef.current = Date.now();
        dispatch({ type: 'ev', ev: { type: 'workers.update', workers: w } });
      }
    });
  }, [backend, guardSilent]);

  // Tell the server this tab is visible (gates terminal prompts); the mock backend's presence() is a no-op.
  useEffect(() => (authNeeded ? undefined : startPresence(backend)), [backend, authNeeded]);

  // Load (or retry) the selected session's detail.
  const detail = state.selectedId ? state.details[state.selectedId] : undefined;
  const selected = useMemo(
    () => state.sessions.find((s) => s.id === state.selectedId) ?? detail,
    [state.sessions, state.selectedId, detail],
  );

  const prevSelected = useRef<string | null>(null);
  useEffect(() => {
    if (prevSelected.current !== state.selectedId) {
      prevSelected.current = state.selectedId;
      setDrawerNodeId(null);
      setLoadError(false);
      setActiveAgentId('root');
      setReturnStay(false);
    }
    const id = state.selectedId;
    if (id == null) return;
    if (detailQueued.current != null && detailQueued.current !== id) detailQueued.current = null;
    if (detailFlight.current?.id === id) {
      // A GET for this id is already in flight: coalesce to it, plus at most one
      // queued follow-up for events that land meanwhile. The reducer clears the
      // stale flag when a detail lands, so the queued run covers the gap.
      if (state.details[id] != null && (state.staleDetail[id] ?? 0) > 0) detailQueued.current = id;
      return;
    }
    const needsInitial = state.details[id] == null;
    if (!needsInitial && (state.staleDetail[id] ?? 0) <= 0 && detailQueued.current !== id) return;
    detailQueued.current = null;
    void launchDetail(id).then(({ detail, latest }) => {
      if (!latest) return; // out-of-order or after cleanup: a newer GET owns this id
      if (detail) {
        dispatch({ type: 'detail', detail });
        setLoadError(false);
      } else if (needsInitial) {
        setLoadError(true);
      }
      // A failed catch-up keeps its stale flag: the next missed event retries.
    });
  }, [state.selectedId, state.details, state.staleDetail, backend, guard, launchDetail, retryNonce]);

  // A removed-while-selected session raises a transient notice: clear it after a few seconds.
  useEffect(() => {
    if (!state.notice) return;
    const t = window.setTimeout(() => dispatch({ type: 'notice', notice: null }), 5000);
    return () => window.clearTimeout(t);
  }, [state.notice]);

  // Git state of the open session's cwd: refetched on open, on status changes and every 10 s while visible,
  // since the lead and its workers change files and branches as it runs.
  const [git, setGit] = useState<{ id: string; info?: GitInfo } | null>(null);
  const gitId = view === 'session' ? state.selectedId : null;
  const gitStatus = selected?.status;
  useEffect(() => {
    if (!gitId) return;
    let live = true;
    const load = () => {
      if (document.visibilityState === 'hidden') return;
      backend.git(gitId).then(
        (r) => live && setGit({ id: gitId, info: r.git }),
        () => {},
      );
    };
    load();
    const t = window.setInterval(load, 10_000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [backend, gitId, gitStatus]);
  const gitInfo = git && git.id === gitId ? git.info : undefined;

  // Downloadable files: one fetch on open and after each new result of the lead, shared by the panel and the chat.
  const leadEvents = detail?.nodes.find((n) => n.kind === 'main')?.events ?? detail?.nodes.find((n) => n.id === 'root')?.events;
  const artifacts = useArtifacts(backend, gitId, resultKey(leadEvents));

  const baseActive =
    detail?.nodes.some((n) => n.status === 'running' || n.status === 'waiting') ||
    state.workers.some((w) => w.state === 'running') ||
    state.sessions.some((s) => s.status === 'running' || s.status === 'waiting');
  const recentEnd = detail?.nodes.some((n) => n.endedAt != null && Date.now() - n.endedAt < 10_000) ?? false;
  const anyActive = Boolean(baseActive) || recentEnd;
  const now = useTicker(anyActive);
  const tabs = detail ? agentTabs(detail.nodes, now, detail.permissions) : [];

  const visibleTabs = tabs.slice();
  if (detail && activeAgentId !== 'root' && !visibleTabs.some((t) => t.node.id === activeAgentId)) {
    const kept = nodeById(detail, activeAgentId);
    if (kept) {
      const phase =
        kept.status === 'waiting'
          ? 'waiting'
          : kept.status === 'running'
            ? 'live'
            : kept.status === 'done' || kept.status === 'idle'
              ? 'done'
              : 'error';
      visibleTabs.push({ node: kept, phase });
    }
  }
  const pickedNode = detail
    ? (nodeById(detail, activeAgentId) ??
      detail.nodes.find((n) => n.kind === 'main') ??
      detail.nodes.find((n) => n.id === 'root') ??
      detail.nodes[0])
    : undefined;
  // A terminal transcript never ends its root node; the session status (live holder or
  // file age) says whether it is still working, so an idle/done session shows no
  // "Writing…" line.
  const sessionStatus = selected?.status;
  const activeNode =
    pickedNode?.id === 'root' &&
    (pickedNode.status === 'running' || pickedNode.status === 'waiting') &&
    sessionStatus &&
    sessionStatus !== 'running' &&
    sessionStatus !== 'waiting'
      ? { ...pickedNode, status: sessionStatus }
      : pickedNode;

  const drawerNode = detail && drawerNodeId ? nodeById(detail, drawerNodeId) : undefined;
  const drawerTask = workerDrawerKey
    ? state.workers.find((w) => workerKey(w) === workerDrawerKey)
    : undefined;

  const openNode = useCallback((nodeId: string) => setDrawerNodeId(nodeId), []);
  const selectSession = useCallback((id: string) => {
    dispatch({ type: 'select', sessionId: id });
    setView('session');
  }, []);
  // A Claude start's prompt, kept on screen until the new session's detail has loaded.
  const [handoff, setHandoff] = useState<(StartDraft & { id: string }) | null>(null);
  const onStarted = useCallback((id: string, draft?: StartDraft) => {
    setHandoff(draft ? { ...draft, id } : null);
    setNewOpen(false);
    setDrawerNodeId(null);
    dispatch({ type: 'select', sessionId: id });
    setView('session');
  }, []);

  // Drop the handoff (and its thumbnail URLs) once the session's own chat can take over, or on navigating away.
  const handoffDone = handoff !== null && (detail?.id === handoff.id || state.selectedId !== handoff.id || loadError);
  useEffect(() => {
    if (!handoffDone || !handoff) return;
    for (const src of handoff.images) URL.revokeObjectURL(src);
    setHandoff(null);
  }, [handoffDone, handoff]);

  const openWorker = useCallback((task: WorkerTask) => setWorkerDrawerKey(workerKey(task)), []);

  // Info panel entries: agents open in the chat tab (or the map drawer), workers in the worker drawer.
  const info = useInfoPanel();
  const { overlay: infoOverlay, close: closeInfo } = info;
  const openFromInfo = useCallback(
    (nodeId: string) => {
      if (sessionView === 'map') setDrawerNodeId(nodeId);
      else setActiveAgentId(nodeId);
      if (infoOverlay) closeInfo();
    },
    [sessionView, infoOverlay, closeInfo],
  );
  const openWorkerFromInfo = useCallback(
    (task: WorkerTask) => {
      openWorker(task);
      if (infoOverlay) closeInfo();
    },
    [openWorker, infoOverlay, closeInfo],
  );

  // Home just clears the selection: the landing page is the home screen, and the
  // reducer never re-selects a session, so later 'detail' events can't pull us
  // back into a session.
  const goHome = useCallback(() => {
    dispatch({ type: 'select', sessionId: null });
    setView('session');
  }, []);

  const viewWorkerInTree = useCallback(
    (sessionId: string, nodeId: string) => {
      setWorkerDrawerKey(null);
      selectSession(sessionId);
      setSessionView('map');
      setDrawerNodeId(nodeId);
    },
    [selectSession],
  );

  const decide = useCallback(
    (p: PermissionRequest, allow: boolean, message?: string, answers?: Record<string, string>, opts?: DecideOptions): Promise<void> => {
      // Return the promise so the panel can re-enable and show the error on failure;
      // guard still flips to the token screen on 401, which resolves here.
      return guard(backend.decide(p.id, allow, message, answers, opts)).then(() => undefined);
    },
    [backend, guard],
  );

  // ---- restart after a pack install ----
  const restartNeeded = detail ? packInstallDone(detail.nodes) : false;
  const showRestart =
    view === 'session' && restartNeeded && selected != null && !dismissedRestart.includes(selected.id);

  const dismissRestart = useCallback(() => {
    const id = stateRef.current.selectedId;
    if (!id) return;
    setDismissedRestart((prev) => {
      const next = prev.includes(id) ? prev : [...prev, id];
      try {
        sessionStorage.setItem(RESTART_KEY, JSON.stringify(next));
      } catch {
        // private mode — dismissal is per pageload then
      }
      return next;
    });
  }, []);

  useEffect(() => setRestartError(null), [state.selectedId]);

  const restartSession = useCallback(
    async (text?: string) => {
      const id = stateRef.current.selectedId;
      if (!id || restartBusy) return;
      setRestartBusy(true);
      setRestartError(null);
      try {
        await guard(backend.restart(id, text));
        const d = await guard(backend.detail(id));
        if (d) dispatch({ type: 'detail', detail: d });
        dismissRestart();
      } catch (e) {
        // errors go to restartError, shown by the Topbar RestartControl so the user can retry
        setRestartError(e instanceof Error ? e.message : 'Restart failed');
      }
      setRestartBusy(false);
    },
    [backend, guard, restartBusy, dismissRestart],
  );

  /** A 409 from message/interrupt means the query is gone: switch the composer to Continue, keeping the text. */
  const callSession = useCallback(
    async (call: (id: string) => Promise<unknown>, text = '') => {
      const id = stateRef.current.selectedId;
      if (!id) return;
      try {
        await guard(call(id));
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          setEndedDraft({ id, text });
          return;
        }
        throw e;
      }
    },
    [guard],
  );

  // ---- continue (resume) ----
  const handleResumed = useCallback(
    (id: string) => {
      setEndedDraft(null);
      setOpusFor(null);
      setView('session');
      void launchDetail(id).then(({ detail }) => {
        if (detail) dispatch({ type: 'detail', detail });
      });
    },
    [launchDetail],
  );

  // A fork (terminal continue-as-a-copy) creates a new id: select it too, or the UI
  // stays on the untouched terminal session even though the detail is the copy's.
  const handleForked = useCallback(
    (id: string) => {
      dispatch({ type: 'select', sessionId: id });
      handleResumed(id);
    },
    [dispatch, handleResumed],
  );

  const returnName = activeNode
    ? [agentLabel(activeNode), agentSubtitle(activeNode)].filter(Boolean).join(' — ').slice(0, 80)
    : '';
  // Auto-return only when the viewed agent finishes while we watch it; opening an
  // already finished agent stays put.
  const activeEnded =
    !!activeNode &&
    activeAgentId !== 'root' &&
    (activeNode.status === 'done' ||
      activeNode.status === 'idle' ||
      activeNode.status === 'error' ||
      activeNode.status === 'stopped');
  const activeLive = !!activeNode && (activeNode.status === 'running' || activeNode.status === 'waiting');
  const seenLiveRef = useRef<string | null>(null);
  if (activeAgentId === 'root') seenLiveRef.current = null;
  else if (activeLive) seenLiveRef.current = `${detail?.id}:${activeAgentId}`;
  const showReturn =
    sessionView === 'chat' && activeEnded && seenLiveRef.current === `${detail?.id}:${activeAgentId}`;

  useEffect(() => {
    setReturnStay(false);
  }, [activeAgentId, detail?.id]);

  // No auto-return timer: the Return banner stays until the user picks Stay or
  // another agent, so the UI never moves them away on its own.

  const ended = !!selected && endedDraft?.id === selected.id;
  const running = selected && !ended ? selected.status === 'running' || selected.status === 'waiting' : false;
  // Ended sessions the server could not continue (no transcript turn, folder gone) are view only.
  const viewOnly =
    !!selected && !running && !ended && !selected.resumable && ['done', 'error', 'stopped'].includes(selected.status);
  const canContinue = !!selected && !running && !viewOnly;
  // A held terminal session without a pane continues as a copy (fork); one with a pane
  // gets the terminal composer. Ended sessions without a holder resume normally.
  const forkMode = !!selected && selected.source === 'terminal' && !!selected.terminal && !selected.terminal.pane && !selected.terminal.remote;

  const isLivePageSession = (s: SessionSummary) =>
    s.source === 'page' && (s.status === 'running' || s.status === 'waiting');

  /** Close a session tab: stop live page sessions (after the tab's inline confirm),
      then go home when the closed tab was selected. */
  const closeSession = useCallback(
    (id: string) => {
      const s = stateRef.current.sessions.find((x) => x.id === id);
      if (s && isLivePageSession(s)) {
        void guardSilent(backend.stop(id));
      }
      if (stateRef.current.selectedId === id) goHome();
    },
    [backend, guardSilent, goHome],
  );

  const stopSelected = useCallback(() => {
    if (state.selectedId) void guardSilent(backend.stop(state.selectedId));
  }, [backend, guardSilent, state.selectedId]);

  // Secrets dialogs offer a restart only for a live, restartable session (page-owned Claude lead).
  const secretsRestart = useMemo<SecretsRestart | undefined>(
    () =>
      selected && isLivePageSession(selected) && (selected.runtime ?? 'claude') === 'claude'
        ? {
            sessionId: selected.id,
            active: selected.status === 'running' || selected.status === 'waiting',
            busy: restartBusy,
            error: restartError,
            onRestart: () => void restartSession(),
          }
        : undefined,
    [selected, restartBusy, restartError, restartSession],
  );
  const secretsCtx = useMemo(() => ({ backend, guard, restart: secretsRestart }), [backend, guard, secretsRestart]);

  // After every hook: an early return above them changes the hook count (React #300).
  if (authNeeded) return <TokenScreen />;

  return (
    <SecretsContext.Provider value={secretsCtx}>
    <div className="app">
      {state.updated && (
        <div className="update-bar" role="status">
          <span>SwarmKit was updated. Reload to get the new version.</span>
          <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      )}
      <TopBar
        sessions={state.sessions}
        selectedId={state.selectedId}
        onHome={goHome}
        onSelect={selectSession}
        onNew={() => setNewOpen(true)}
        onClose={closeSession}
        isLivePage={isLivePageSession}
        backend={backend}
        guard={guard}
        pushEnabled={!mock}
      />
      <div className="app-body">
        <RemoteRail backend={backend} guard={guard} selectedId={state.selectedId} onSelect={selectSession} />
        <div className="main">
          {view === 'session' && selected && (
            <Topbar
              key={selected.id}
              session={selected}
              sessionView={sessionView}
              onView={setSessionView}
              canRestart={selected.source === 'page' && (selected.runtime ?? 'claude') === 'claude'}
              restartBusy={restartBusy}
              restartError={restartError}
              onRestart={() => void restartSession()}
              infoOpen={info.open}
              onToggleInfo={info.toggle}
              isLivePage={isLivePageSession(selected)}
              onStop={stopSelected}
              onCloseSession={goHome}
            />
          )}
          {view === 'session' && selected?.untrustedProject && (
            <p className="notice" role="note">
              {UNTRUSTED_NOTICE}
            </p>
          )}
          {state.notice && (
            <p className="notice" role="status">
              {state.notice}
            </p>
          )}
          {!state.connected && !mock && (
            <div className="conn-banner" aria-live="polite">
              Connection lost — reconnecting…
            </div>
          )}

          {view === 'workers' ? (
            <WorkersView workers={state.workers} now={now} at={workersAtRef.current} onOpen={openWorker} />
          ) : view === 'archive' ? (
            <Archive sessions={state.sessions} now={now} onSelect={selectSession} />
          ) : handoff && !handoffDone ? (
            <PendingChat draft={handoff} label="Starting session…" />
          ) : !selected ? (
            <Landing
              backend={backend}
              guard={guard}
              sessions={state.sessions}
              workers={state.workers}
              now={now}
              connected={state.connected || mock}
              usage={usage.report}
              usageLoading={usage.loading}
              onRefreshUsage={usage.refresh}
              onSelect={selectSession}
              onOpenWorker={openWorker}
              onOpenWorkers={() => setView('workers')}
              onOpenArchive={() => setView('archive')}
              onStarted={onStarted}
            />
          ) : !detail ? (
            loadError ? (
              <div className="canvas-empty">
                <div>
                  <p>Couldn’t load this session.</p>
                  <button type="button" className="btn btn-ghost" onClick={() => setRetryNonce((n) => n + 1)}>
                    Retry
                  </button>
                </div>
              </div>
            ) : (
              <div className="canvas-loading" aria-live="polite">
                {sessionView === 'map' ? (
                  <Orb size={32} state="connecting" color="#e7e9ee" />
                ) : (
                  <Scanner size="md" state="connecting" color="#e7e9ee" />
                )}
                Loading session…
              </div>
            )
          ) : sessionView === 'chat' && activeNode ? (
            <>
              {(visibleTabs.length > 0 || activeAgentId !== 'root') && (
                <AgentTabs
                  tabs={visibleTabs}
                  activeId={activeAgentId}
                  now={now}
                  workers={state.workers}
                  workersAt={workersAtRef.current}
                  onSelect={setActiveAgentId}
                />
              )}
              <ChatView
                key={`${detail.id}:${activeNode.id}`}
                node={activeNode}
                nodes={detail.nodes}
                permissions={detail.permissions}
                workers={state.workers}
                workersAt={workersAtRef.current}
                now={now}
                onOpenAgent={setActiveAgentId}
                onDecide={decide}
                untrusted={selected?.untrustedProject === true}
                cwd={selected?.cwd}
                onOpenWorkerLog={(task) => setWorkerDrawerKey(workerKey(task))}
                limitReached={selected?.limitReached}
                fallbackOf={selected?.fallbackOf}
                onSelectSession={selectSession}
                artifacts={artifacts}
                triage={selected?.triage}
                model={selected?.model}
              />
            </>
          ) : (
            <Tree
              key={`tree:${detail.id}`}
              nodes={detail.nodes}
              permissions={detail.permissions}
              workers={state.workers}
              workersAt={workersAtRef.current}
              now={now}
              openNodeId={drawerNodeId}
              onOpen={openNode}
              onDecide={decide}
              untrusted={selected?.untrustedProject === true}
              cwd={selected?.cwd}
            />
          )}

          {detail && showRestart && (
            <RestartBanner
              source={detail.source}
              busy={restartBusy}
              onRestart={() => void restartSession(RESTART_TEXT)}
              onDismiss={dismissRestart}
            />
          )}

          {view === 'session' && selected && showReturn && !returnStay && (
            <div className="chat-return" role="status">
              <span>✓ {returnName} finished</span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setActiveAgentId('root')}>
                Return to Main
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReturnStay(true)}>
                Dismiss
              </button>
            </div>
          )}

          {view === 'session' && selected && (
            selected.source === 'page' && running ? (
              <Composer
                key={`composer:${selected.id}`}
                session={selected}
                git={gitInfo}
                onSend={(text, images, files) => callSession((id) => backend.send(id, text, images, files), text)}
                onInterrupt={() => callSession((id) => backend.interrupt(id))}
                onStop={() => {
                  if (state.selectedId) void guardSilent(backend.stop(state.selectedId));
                }}
                loadCommands={() => backend.commands(selected.id).then((r) => r.commands)}
              />
            ) : selected.source === 'terminal' && selected.terminal?.remote ? (
              <div className="readonly-bar">
                Remote Control session — continue it at{' '}
                <a href={selected.terminal.remote} target="_blank" rel="noopener noreferrer">
                  claude.ai
                </a>
                .
              </div>
            ) : selected.source === 'terminal' && selected.terminal?.pane ? (
              <TerminalComposer
                key={`term-composer:${selected.id}`}
                session={selected}
                onSend={(text) => guard(backend.terminalMessage(selected.id, text)).then(() => undefined)}
              />
            ) : running ? (
              <div className="readonly-bar">
                Read-only — this session is running in a terminal. Continue becomes available when it stops.
              </div>
            ) : viewOnly ? (
              <div className="readonly-bar">View only — this session has ended and can’t be continued.</div>
            ) : canContinue ? (
              <Continue
                key={`${selected.id}:${ended ? 'ended' : ''}:${forkMode ? 'fork' : ''}`}
                initialText={ended ? endedDraft?.text : undefined}
                useOpus={opusFor === selected.id}
                onUseOpus={(on) => setOpusFor(on ? selected.id : null)}
                ended={ended}
                backend={backend}
                guard={guard}
                session={selected}
                git={gitInfo}
                sessionId={selected.id}
                source={selected.source}
                fork={forkMode}
                onResumed={forkMode ? handleForked : handleResumed}
                loadCommands={() => backend.commands(selected.id).then((r) => r.commands)}
              />
            ) : null
          )}
        </div>

        {view === 'session' && selected && info.open && (
          <InfoPanel
            key={selected.id}
            session={selected}
            detail={detail}
            git={gitInfo}
            artifacts={artifacts}
            workers={state.workers}
            activeAgentId={sessionView === 'map' ? (drawerNodeId ?? '') : activeAgentId}
            overlay={info.overlay}
            onOpenAgent={openFromInfo}
            onOpenWorker={openWorkerFromInfo}
            onClose={info.close}
          />
        )}
      </div>

      <StatusBar
        sessions={state.sessions}
        workers={state.workers}
        connected={state.connected || mock}
        usage={usage.report ?? undefined}
        usageLoading={usage.loading}
        onRefreshUsage={usage.refresh}
        usageStale={usage.stale}
        usageUpdatedAt={usage.updatedAt}
        onOpenWorkers={() => setView('workers')}
        onOpenArchive={() => setView('archive')}
      />

      {drawerNode && sessionView === 'map' && view === 'session' && (
        <Drawer node={drawerNode} onClose={() => setDrawerNodeId(null)} />
      )}

      {drawerTask && (
        <WorkerDrawer
          task={drawerTask}
          backend={backend}
          guard={guard}
          now={now}
          at={workersAtRef.current}
          onClose={() => setWorkerDrawerKey(null)}
          onViewInTree={viewWorkerInTree}
        />
      )}

      {newOpen && (
        <NewSession
          backend={backend}
          guard={guard}
          onClose={() => setNewOpen(false)}
          onStarted={onStarted}
        />
      )}
    </div>
    </SecretsContext.Provider>
  );
}

export default function AppRoot({ backend, mock }: { backend: FleetBackend; mock: boolean }) {
  return (
    <ErrorBoundary>
      <App backend={backend} mock={mock} />
    </ErrorBoundary>
  );
}
