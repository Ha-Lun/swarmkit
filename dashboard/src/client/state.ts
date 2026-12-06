// Client state: one reducer keyed by session id (details cache) and node id (nodes inside a detail).
import type {
  ActivityEvent,
  AgentNode,
  AgentNodeHead,
  PermissionRequest,
  ServerEvent,
  SessionDetail,
  SessionSummary,
  WorkerTask,
} from '../shared/types';

export interface AppState {
  sessions: SessionSummary[];
  selectedId: string | null;
  details: Record<string, SessionDetail>;
  connected: boolean;
  workers: WorkerTask[];
  /** Build id from the first hello; a later hello with another id sets `updated`. */
  build?: string;
  /** The server was redeployed since this page loaded: offer a reload. */
  updated?: boolean;
  /** Missed live events per session: node.event arrived with no cached detail
   *  (the GET detail had not resolved yet), so App refetches that detail. */
  staleDetail: Record<string, number>;
  /** Transient toast, e.g. "This session was removed"; App clears it after a few seconds. */
  notice: string | null;
}

export type Action =
  | { type: 'ev'; ev: ServerEvent }
  | { type: 'detail'; detail: SessionDetail }
  | { type: 'select'; sessionId: string | null }
  | { type: 'connected'; connected: boolean }
  | { type: 'clearStale'; sessionId: string }
  | { type: 'notice'; notice: string | null };

export const initialState: AppState = {
  sessions: [],
  selectedId: null,
  details: {},
  connected: false,
  workers: [],
  staleDetail: {},
  notice: null,
};

const byRecency = (a: SessionSummary, b: SessionSummary) => b.updatedAt - a.updatedAt;

function mergeSessions(list: SessionSummary[], s: SessionSummary): SessionSummary[] {
  const i = list.findIndex((x) => x.id === s.id);
  const next = i >= 0 ? list.map((x) => (x.id === s.id ? s : x)) : [...list, s];
  return next.sort(byRecency);
}

function mergeHead(detail: SessionDetail, head: AgentNodeHead): SessionDetail {
  const i = detail.nodes.findIndex((n) => n.id === head.id);
  const nodes: AgentNode[] =
    i >= 0
      ? // lastTool is optional: JSON drops a cleared (undefined) one, so take it from the head, never keep the old one
        detail.nodes.map((n) => (n.id === head.id ? { ...n, ...head, lastTool: head.lastTool, events: n.events } : n))
      : [...detail.nodes, { ...head, events: [] }];
  return { ...detail, nodes };
}

function appendEvent(detail: SessionDetail, nodeId: string, event: ActivityEvent): SessionDetail {
  const i = detail.nodes.findIndex((n) => n.id === nodeId);
  if (i < 0) return detail;
  return {
    ...detail,
    nodes: detail.nodes.map((n) => {
      if (n.id !== nodeId) return n;
      // A known id replaces the event in place (e.g. a user message leaving the Queued state).
      if (n.events.some((e) => e.id === event.id)) return { ...n, events: n.events.map((e) => (e.id === event.id ? event : e)) };
      return { ...n, events: [...n.events, event], lastActivity: event.summary };
    }),
  };
}

function appendPermission(detail: SessionDetail, request: PermissionRequest): SessionDetail {
  if (detail.permissions.some((p) => p.id === request.id)) return detail;
  return { ...detail, permissions: [...detail.permissions, request] };
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'ev': {
      const ev = action.ev;
      switch (ev.type) {
        case 'hello': {
          const sessions = [...ev.sessions].sort(byRecency);
          // The landing page is the home screen on every width: never auto-select.
          if (!ev.build) return { ...state, sessions };
          if (!state.build) return { ...state, sessions, build: ev.build };
          return { ...state, sessions, updated: state.updated || ev.build !== state.build };
        }
        case 'session.upsert': {
          const sessions = mergeSessions(state.sessions, ev.session);
          const cached = state.details[ev.session.id];
          const details = cached
            ? { ...state.details, [ev.session.id]: { ...cached, ...ev.session } }
            : state.details;
          return { ...state, sessions, details };
        }
        case 'session.removed': {
          const sessions = state.sessions.filter((s) => s.id !== ev.sessionId);
          const details = { ...state.details };
          delete details[ev.sessionId];
          const staleDetail = { ...state.staleDetail };
          delete staleDetail[ev.sessionId];
          const wasSelected = state.selectedId === ev.sessionId;
          const selectedId = wasSelected ? null : state.selectedId;
          // Leaving silently strands the user on a blank loader: say what happened.
          const notice = wasSelected ? 'This session was removed' : state.notice;
          return { ...state, sessions, details, staleDetail, selectedId, notice };
        }
        case 'node.upsert': {
          const cached = state.details[ev.node.sessionId];
          if (!cached) return state;
          return {
            ...state,
            details: { ...state.details, [ev.node.sessionId]: mergeHead(cached, ev.node) },
          };
        }
        case 'node.event': {
          const cached = state.details[ev.sessionId];
          if (!cached) {
            // The detail GET has not resolved yet: the event has nowhere to merge,
            // so count it and let App refetch once the detail lands.
            if (ev.sessionId !== state.selectedId) return state;
            const stale = state.staleDetail[ev.sessionId] ?? 0;
            return {
              ...state,
              staleDetail: { ...state.staleDetail, [ev.sessionId]: stale + 1 },
            };
          }
          return {
            ...state,
            details: {
              ...state.details,
              [ev.sessionId]: appendEvent(cached, ev.nodeId, ev.event),
            },
          };
        }
        case 'permission.request': {
          const cached = state.details[ev.request.sessionId];
          if (!cached) return state;
          return {
            ...state,
            details: {
              ...state.details,
              [ev.request.sessionId]: appendPermission(cached, ev.request),
            },
          };
        }
        case 'permission.resolved': {
          const cached = state.details[ev.sessionId];
          if (!cached) return state;
          return {
            ...state,
            details: {
              ...state.details,
              [ev.sessionId]: {
                ...cached,
                permissions: cached.permissions.filter((p) => p.id !== ev.id),
              },
            },
          };
        }
        case 'workers.update':
          return { ...state, workers: ev.workers };
        default:
          return state;
      }
    }

    case 'detail': {
      const sessions = mergeSessions(state.sessions, action.detail);
      // The fresh detail supersedes any missed-event refetch signal for this id.
      const staleDetail = { ...state.staleDetail };
      delete staleDetail[action.detail.id];
      return {
        ...state,
        sessions,
        details: { ...state.details, [action.detail.id]: action.detail },
        staleDetail,
        selectedId: state.selectedId,
      };
    }

    case 'select': {
      // A fresh selection refetches the detail anyway: drop its stale signal.
      if (action.sessionId == null) return { ...state, selectedId: action.sessionId };
      const staleDetail = { ...state.staleDetail };
      delete staleDetail[action.sessionId];
      return { ...state, selectedId: action.sessionId, staleDetail };
    }

    case 'clearStale': {
      if (state.staleDetail[action.sessionId] == null) return state;
      const staleDetail = { ...state.staleDetail };
      delete staleDetail[action.sessionId];
      return { ...state, staleDetail };
    }

    case 'notice':
      return { ...state, notice: action.notice };

    case 'connected':
      return { ...state, connected: action.connected };

    default:
      return state;
  }
}

export function nodeById(detail: SessionDetail | undefined, id: string): AgentNode | undefined {
  return detail?.nodes.find((n) => n.id === id);
}
