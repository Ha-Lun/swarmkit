// Chat transcript for one agent: bubbles, tool rows, handoff cards, thinking indicator.
import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { AgentNode, ArtifactsResponse, DecideOptions, LimitReached, PublishedArtifact, WrittenArtifact, PermissionRequest, SessionSummary, WorkerTask } from '../shared/types';
import { MAX_EVENTS } from '../shared/types';
import { agentLabel, buildChat, isSafeImageUrl, matchWorkerTask, orbColor, orbLabel, orbState, stripImageMarkers } from './chat';
import type { ChatItem } from './chat';
import { elapsedMs, fmtBytes, fmtDuration, modelLabel, toolGroups, triageNote, workerElapsedS } from './format';
const Markdown = lazy(() => import('./Markdown').then((m) => ({ default: m.Markdown })));
import { Scanner } from './Scanner';
import { DownloadIcon, FileIcon, PaperclipIcon } from './icons';
import { matchWritten, turnArtifacts } from './artifacts';
import { PermissionPanel } from './Permission';
import { toolSummary } from './toolSummary';
import { WINDOW_PAGE, anchorScrollTop, isNearBottom, scrollKey, shouldRepin, trapIndex, windowItems } from './transcriptWindow';
import { ContinuedFrom, LimitNotice } from './Fallback';

interface Props {
  node: AgentNode;
  nodes: AgentNode[];
  permissions: PermissionRequest[];
  workers: WorkerTask[];
  workersAt: number;
  now: number;
  onOpenAgent: (nodeId: string) => void;
  onDecide: (p: PermissionRequest, allow: boolean, message?: string, answers?: Record<string, string>, opts?: DecideOptions) => void | Promise<unknown>;
  /** The session's project is untrusted: plan approval offers manual mode only. */
  untrusted?: boolean;
  /** The session's folder, for the paste guard on answers. */
  cwd?: string;
  onOpenWorkerLog?: (task: WorkerTask) => void;
  /** Plan-limit fallback links, shown on the session's main agent only. */
  limitReached?: LimitReached;
  fallbackOf?: NonNullable<SessionSummary['fallbackOf']>;
  onSelectSession?: (id: string) => void;
  /** The session's downloadable files: the strip under finished turns and the tool-row links. */
  artifacts?: ArtifactsResponse;
  /** The lead session's triage and model: a line under the first prompt names the model Auto picked. */
  triage?: SessionSummary['triage'];
  model?: string;
}

function firstLine(s: string): string {
  const line = s.split('\n')[0].trim();
  return line.length > 80 ? line.slice(0, 80) + '…' : line;
}

/** Roots of every chat item: the reveal anchor is the first of these in the column. */
const ITEM_SELECTOR = '.chat-user, .chat-user-block, .chat-assistant, .chat-thinking-row, .chat-tools, .handoff, .chat-perm-line, .chat-note';

/** User bubble: stored-image thumbnails above the text plus a lightbox viewer. */
function UserBubble({ item }: { item: Extract<ChatItem, { type: 'user' }> }) {
  const images = (item.images ?? []).filter(isSafeImageUrl);
  const text = images.length > 0 ? stripImageMarkers(item.text) : item.text;
  const [open, setOpen] = useState<number | null>(null);
  const thumbRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const closeRef = useRef<HTMLButtonElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const returnTo = useRef<number | null>(null);

  useEffect(() => {
    if (open === null) return;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        returnTo.current = open;
        setOpen(null);
        return;
      }
      if (e.key === 'Tab') {
        // Keep Tab inside the viewer while it is open.
        const root = innerRef.current;
        if (!root) return;
        e.preventDefault();
        e.stopPropagation();
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>(
            'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => !el.hasAttribute('disabled'));
        if (focusables.length === 0) return;
        const next = trapIndex(focusables.indexOf(document.activeElement as HTMLElement), focusables.length, e.shiftKey);
        focusables[next]?.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  useEffect(() => {
    if (open === null && returnTo.current !== null) {
      thumbRefs.current[returnTo.current]?.focus();
      returnTo.current = null;
    }
  }, [open]);

  const close = (index: number) => {
    returnTo.current = index;
    setOpen(null);
  };

  const chip = item.queued ? (
    <span className="chat-queued" role="status" aria-label="Queued until the current turn ends">
      [queued]
    </span>
  ) : null;
  const files = item.files ?? [];
  const fileRow = files.length > 0 ? (
    <ul className="chat-user-files" aria-label="Attached files">
      {files.map((name, i) => (
        <li key={`${i}-${name}`} className="chat-user-file" title={name}>
          <FileIcon size={13} /> {name}
        </li>
      ))}
    </ul>
  ) : null;
  if (images.length === 0) {
    if (!chip && !fileRow) return <p className="chat-user">{text}</p>;
    return (
      <div className={item.queued ? 'chat-user-block is-queued' : 'chat-user-block'}>
        {fileRow}
        <p className="chat-user">{text}</p>
        {chip}
      </div>
    );
  }
  return (
    <div className={item.queued ? 'chat-user-block is-queued' : 'chat-user-block'}>
      <div className="chat-user-images">
        {images.map((src, i) => (
          <button
            key={`${i}-${src.slice(0, 32)}`}
            ref={(el) => {
              thumbRefs.current[i] = el;
            }}
            type="button"
            className="chat-user-thumb"
            aria-label={`Open image ${i + 1} of ${images.length}`}
            onClick={() => setOpen(i)}
          >
            <img src={src} alt={`Attached image ${i + 1}`} />
          </button>
        ))}
      </div>
      {fileRow}
      {text ? <p className="chat-user">{text}</p> : null}
      {chip}
      {open !== null && images[open] && (
        <div className="lightbox" onClick={() => close(open)}>
          <div
            className="lightbox-inner"
            ref={innerRef}
            role="dialog"
            aria-modal="true"
            aria-label={`Image ${open + 1} of ${images.length}`}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              ref={closeRef}
              type="button"
              className="lightbox-close"
              aria-label="Close image viewer"
              onClick={() => close(open)}
            >
              ✕
            </button>
            <img className="lightbox-img" src={images[open]} alt={`Attached image ${open + 1}`} />
          </div>
        </div>
      )}
    </div>
  );
}

function ToolsRow({ item, written }: { item: Extract<ChatItem, { type: 'tools' }>; written: WrittenArtifact[] }) {
  if (!item.events.some((e) => e.kind === 'tool_use')) return null;
  const counts: Record<string, number> = {};
  for (const c of item.counts) counts[c.tool] = c.count;
  const groups = toolGroups(counts);
  const uses = item.events.filter((e) => e.kind === 'tool_use');
  return (
    <details className="chat-tools">
      <summary>{toolSummary(groups)}</summary>
      <div className="chat-tools-list">
        {item.events.map((e) => {
          if (e.kind === 'tool_use') {
            const body = (
              <span className="chat-tool-row">
                <b>{e.tool ?? 'Tool'}</b>
                <span>{e.summary}</span>
              </span>
            );
            const file = matchWritten(e.tool, e.summary, written);
            const entry = e.detail ? (
              <details className="chat-tool-item">
                <summary>{body}</summary>
                <pre>{e.detail}</pre>
              </details>
            ) : (
              <div className="chat-tool-item">{body}</div>
            );
            // The link sits beside the details, not in its <summary>, so it never toggles the row.
            return file ? (
              <div key={e.id} className="chat-tool-entry">
                {entry}
                <a
                  className="chat-tool-dl"
                  href={file.url}
                  download
                  aria-label={`Download ${file.rel}`}
                  title={`Download ${file.rel}`}
                >
                  <DownloadIcon size={14} />
                </a>
              </div>
            ) : (
              <div key={e.id} className="chat-tool-entry">{entry}</div>
            );
          }
          return (
            <div key={e.id} className={`chat-tool-result${e.isError ? ' is-error' : ''}`}>
              <span>
                {e.tool ?? 'Result'} · {e.summary}
              </span>
            </div>
          );
        })}
        {uses.length === 0 && <p className="muted">No tool calls.</p>}
      </div>
    </details>
  );
}

/** Files published during one finished turn, as download chips under its last reply. */
function ArtifactStrip({ files }: { files: PublishedArtifact[] }) {
  return (
    <ul className="chat-artifacts" aria-label="Files published this turn">
      {files.map((f) => (
        <li key={f.name}>
          <a className="chat-artifact" href={f.url} download aria-label={`Download ${f.name}`} title={`Download ${f.name}`}>
            <PaperclipIcon size={13} />
            <span className="chat-artifact-name">{f.name}</span>
            <span className="chat-artifact-size">· {fmtBytes(f.size)}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

function HandoffCard({
  child,
  task,
  permission,
  now,
  workersAt,
  onOpenAgent,
  onDecide,
  untrusted,
  cwd,
}: {
  child: AgentNode;
  task?: WorkerTask;
  permission?: PermissionRequest;
  now: number;
  workersAt: number;
  onOpenAgent: (nodeId: string) => void;
  onDecide: (p: PermissionRequest, allow: boolean, message?: string, answers?: Record<string, string>, opts?: DecideOptions) => void | Promise<unknown>;
  untrusted?: boolean;
  cwd?: string;
}) {
  const [showFull, setShowFull] = useState(false);
  const name = agentLabel(child);
  const waiting = child.status === 'waiting' || permission != null;
  const elapsed = task
    ? fmtDuration(workerElapsedS(task, now, workersAt) * 1000)
    : fmtDuration(elapsedMs(child, now));
  const statusClass =
    child.status === 'done' ? 'is-done' : child.status === 'error' || child.status === 'stopped' ? 'is-error' : waiting ? 'is-waiting' : 'is-running';
  const running = child.status === 'running' || waiting;
  const activity = task?.lastTool ?? child.lastActivity;
  const recentTools = child.events
    .filter((e) => e.kind === 'tool_use')
    .slice(-3);
  const resultLines = (child.result ?? '').split('\n');
  const resultPreview = resultLines.slice(0, 4).join('\n');
  const truncated = resultLines.length > 4;

  return (
    <div className={`handoff ${statusClass}`}>
      <div className="handoff-main">
        <span className="handoff-mark" aria-hidden="true">
          {child.status === 'done' ? (
            <span className="handoff-check">✓</span>
          ) : child.status === 'error' || child.status === 'stopped' ? (
            <span className="handoff-x">✕</span>
          ) : (
            <Scanner size="sm" state={orbState(child, waiting)} color={orbColor(child, task)} />
          )}
        </span>
        <div className="handoff-body">
          <p className="handoff-top">
            <b>{name}</b>
            {(task?.model ?? child.model) && <span className="chip">{modelLabel(task?.model ?? child.model)}</span>}
            <span className="handoff-time">{elapsed}</span>
            <button type="button" className="handoff-open" onClick={() => onOpenAgent(child.id)}>
              Open →
            </button>
          </p>
          {child.description && <p className="handoff-desc">{child.description}</p>}
          {running && activity && <p className="node-activity is-live">{activity}</p>}
          {running && recentTools.length > 0 && (
            <ul className="handoff-tools">
              {recentTools.map((e) => (
                <li key={e.id}>
                  {e.tool ?? 'Tool'} · {e.summary}
                </li>
              ))}
            </ul>
          )}
          {!running && child.result && (
            <div className={`handoff-result${showFull ? ' is-full' : ''}`}>
              <Suspense fallback={<p className="chat-assistant md-plain">{showFull ? child.result : resultPreview}</p>}>
                <Markdown text={showFull ? child.result : resultPreview} />
              </Suspense>
              {truncated && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowFull((v) => !v)}>
                  {showFull ? 'Show less' : 'Show full result'}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      {permission && (
        <PermissionPanel key={permission.id} request={permission} untrusted={untrusted} cwd={cwd} onDecide={(allow, message, answers, opts) => onDecide(permission, allow, message, answers, opts)} />
      )}
    </div>
  );
}

/** Live thinking line: Scanner + shimmering label + elapsed seconds + last activity. */
function ThinkingStatus({ node, color, waiting }: { node: AgentNode; color: string; waiting: boolean }) {
  const state = orbState(node, waiting);
  const base = orbLabel(state).replace(/…|\.\.\.$/, '').trim() || 'Working';
  const startTs = node.events.length > 0 ? node.events[node.events.length - 1].ts : node.startedAt;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, []);
  void tick;
  const secs = Math.max(0, Math.floor((Date.now() - startTs) / 1000));
  return (
    <div className="chat-thinking">
      <Scanner size="sm" state={state} color={color} />
      <span className="chat-thinking-label">{base}</span>
      <span className="chat-thinking-elapsed" aria-label={`${secs} seconds`}>· {secs}s</span>
      {node.lastTool && <span className="chat-thinking-activity">{node.lastTool}</span>}
    </div>
  );
}

export function ChatView({ node, nodes, permissions, workers, workersAt, now, onOpenAgent, onDecide, untrusted, cwd, onOpenWorkerLog, limitReached, fallbackOf, onSelectSession, artifacts, triage, model }: Props) {
  const children = nodes.filter((n) => n.parentId === node.id);
  const items = buildChat(node, children);
  const written = artifacts?.written ?? [];
  // Published files belong to the session, so only the lead's turns get a strip.
  const strips = node.kind === 'main' && artifacts ? turnArtifacts(node.events, artifacts.published) : new Map<string, PublishedArtifact[]>();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const firstUserId = items.find((i) => i.type === 'user')?.id;
  const permByNode = new Map<string, PermissionRequest>();
  for (const p of permissions) {
    if (!permByNode.has(p.nodeId)) permByNode.set(p.nodeId, p);
  }
  const pendingForNode = permissions.filter((p) => p.nodeId === node.id);
  const task = matchWorkerTask(node, workers);
  const trimmed = node.events.length >= MAX_EVENTS;

  const scrollRef = useRef<HTMLDivElement>(null);
  const [showPill, setShowPill] = useState(false);
  const stickRef = useRef(true);
  // Only the tail renders on long transcripts; "Show earlier" reveals one page more.
  // App keys ChatView by session+node, so a node switch remounts and this initialises fresh.
  const [shown, setShown] = useState(WINDOW_PAGE);
  // Pending reveal anchor: while set, stick-to-bottom is suppressed and the anchor
  // is restored to its viewport position, so a bottom message landing in the same
  // commit cannot shift the visible content. Keyed lists preserve the anchor node.
  const anchorRef = useRef<{ el: HTMLElement | null; top: number; scrollTop: number; height: number } | null>(null);
  const { visible, hiddenCount } = windowItems(items, shown);
  const lastKey = scrollKey(items);

  // One effect for both triggers: a pending reveal wins over stick-to-bottom.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (anchor) {
      if (anchor.el && anchor.el.isConnected) {
        const nextTop = anchor.el.getBoundingClientRect().top - el.getBoundingClientRect().top;
        el.scrollTop = anchorScrollTop(anchor.scrollTop, anchor.top, nextTop);
      } else {
        el.scrollTop = anchor.scrollTop + (el.scrollHeight - anchor.height);
      }
      return;
    }
    if (stickRef.current) {
      el.scrollTop = el.scrollHeight;
      setShowPill(false);
    } else {
      setShowPill(true);
    }
  }, [lastKey, shown]);

  // The viewport shrinks when a banner or the taller "Continue" composer appears
  // at finish, and the content grows without an item change (late images, code
  // blocks). Neither fires a scroll event, so re-pin here while the reader is
  // at the bottom; a reader who scrolled up has stickRef false and is left alone.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const repin = () => {
      if (!shouldRepin(stickRef.current, el.scrollHeight, el.scrollTop, el.clientHeight)) return;
      el.scrollTop = el.scrollHeight;
    };
    const ro = new ResizeObserver(repin);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, []);

  const showEarlier = () => {
    const el = scrollRef.current;
    if (el) {
      // Anchor on the first visible item: prepended items grow above it, while a
      // bottom message in the same commit grows below it and must not move it.
      const first = el.querySelector(ITEM_SELECTOR) as HTMLElement | null;
      anchorRef.current = first
        ? { el: first, top: first.getBoundingClientRect().top - el.getBoundingClientRect().top, scrollTop: el.scrollTop, height: el.scrollHeight }
        : { el: null, top: 0, scrollTop: el.scrollTop, height: el.scrollHeight };
    }
    setShown((s) => s + WINDOW_PAGE);
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = isNearBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
    stickRef.current = nearBottom;
    if (nearBottom) setShowPill(false);
  };

  const scrollDown = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = true;
    el.scrollTop = el.scrollHeight;
    setShowPill(false);
  };

  const thinking = node.status === 'running' || node.status === 'waiting';

  return (
    <div className="chat-wrap">
      <div className="chat" role="log" aria-live="off" ref={scrollRef} onScroll={onScroll}>
        <div className="chat-col" style={{ '--lane': orbColor(node, task) } as CSSProperties}>
          {fallbackOf && node.kind === 'main' && onSelectSession && (
            <ContinuedFrom from={fallbackOf} onSelectSession={onSelectSession} />
          )}
          {hiddenCount > 0 && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={showEarlier}>
              Show earlier ({hiddenCount} hidden)
            </button>
          )}
          {trimmed && hiddenCount === 0 && <p className="chat-trimmed">Earlier activity trimmed</p>}
          {node.prompt && node.kind !== 'main' && (
            <details className="chat-given">
              <summary>What it was given</summary>
              <pre>{node.prompt}</pre>
              {node.kind === 'worker' && task && onOpenWorkerLog && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpenWorkerLog(task)}>
                  Open worker log
                </button>
              )}
            </details>
          )}
          {visible.map((item) => {
            if (item.type === 'user') {
              const showTriage = node.kind === 'main' && triage && item.id === firstUserId;
              return (
                <Fragment key={item.id}>
                  <UserBubble item={item} />
                  {showTriage && <p className="chat-triage">{triageNote(triage, model)}</p>}
                </Fragment>
              );
            }
            if (item.type === 'assistant') {
              const strip = strips.get(item.id);
              return (
                <Fragment key={item.id}>
                  <Suspense fallback={<p className="chat-assistant md-plain">{item.text}</p>}>
                    <Markdown className="chat-assistant" text={item.text} />
                  </Suspense>
                  {strip && <ArtifactStrip files={strip} />}
                </Fragment>
              );
            }
            if (item.type === 'thinking') {
              return (
                <details key={item.id} className="chat-thinking-row">
                  <summary>
                    <i>Thinking · {firstLine(item.summary)}</i>
                  </summary>
                  <Suspense fallback={<p className="md-plain">{item.text}</p>}>
                    <Markdown text={item.text} />
                  </Suspense>
                </details>
              );
            }
            if (item.type === 'tools') {
              return <ToolsRow key={item.id} item={item} written={written} />;
            }
            if (item.type === 'handoff') {
              const child = byId.get(item.childId);
              if (!child) return null;
              return (
                <HandoffCard
                  key={item.id}
                  child={child}
                  task={matchWorkerTask(child, workers)}
                  permission={permByNode.get(child.id)}
                  now={now}
                  workersAt={workersAt}
                  onOpenAgent={onOpenAgent}
                  onDecide={onDecide}
                  untrusted={untrusted}
                  cwd={cwd}
                />
              );
            }
            if (item.type === 'permission') {
              return (
                <p key={item.id} className="chat-perm-line">
                  {item.event.tool ?? 'Permission'} · {item.event.summary}
                </p>
              );
            }
            return (
              <p key={item.id} className={`chat-note${item.isError ? ' is-error' : ''}`}>
                {item.text}
              </p>
            );
          })}
          {pendingForNode.map((p) => (
            <PermissionPanel key={p.id} request={p} untrusted={untrusted} cwd={cwd} onDecide={(allow, message, answers, opts) => onDecide(p, allow, message, answers, opts)} />
          ))}
          {thinking && (
            <ThinkingStatus node={node} color={orbColor(node, task)} waiting={node.status === 'waiting' || permByNode.has(node.id)} />
          )}
          {limitReached && node.kind === 'main' && onSelectSession && (
            <LimitNotice limit={limitReached} now={now} onSelectSession={onSelectSession} />
          )}
        </div>
      </div>
      {showPill && (
        <button type="button" className="chat-newpill" onClick={scrollDown}>
          ↓ New activity
        </button>
      )}
    </div>
  );
}
