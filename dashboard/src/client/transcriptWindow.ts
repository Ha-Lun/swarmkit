// Transcript windowing, stick-to-bottom key, and lightbox focus trap.
// Pure helpers so the node test suite can cover them without a DOM.
import type { ChatItem } from './chat';

/** Chat items rendered before "Show earlier" is pressed; each press adds one page. */
export const WINDOW_PAGE = 300;

/** Last `shown` items plus how many are hidden above. */
export function windowItems<T>(items: T[], shown: number): { visible: T[]; hiddenCount: number } {
  const n = Math.max(0, Math.floor(shown));
  const visible = n >= items.length ? items.slice() : items.slice(items.length - n);
  return { visible, hiddenCount: items.length - visible.length };
}

/** Weight of the last item: streaming text growth and tool progress change the key. */
function lastWeight(item: ChatItem): number {
  switch (item.type) {
    case 'user':
    case 'assistant':
    case 'note':
      return item.text?.length ?? 0;
    case 'thinking':
      return (item.text?.length ?? 0) + (item.summary?.length ?? 0);
    case 'tools':
      return item.events.reduce((n, e) => n + (e.summary?.length ?? 0) + (e.detail?.length ?? 0), item.events.length);
    case 'handoff':
      return item.childId?.length ?? 0;
    case 'permission':
      return (item.event.summary?.length ?? 0) + (item.event.detail?.length ?? 0);
  }
}

/**
 * Key for the stick-to-bottom effect. Depends only on the items (never on how
 * many are revealed), so pressing "Show earlier" is not treated as new activity.
 */
export function scrollKey(items: ChatItem[]): string {
  if (items.length === 0) return 'empty';
  const last = items[items.length - 1];
  return `${items.length}:${last.id}:${lastWeight(last)}`;
}

/**
 * scrollTop that keeps an anchored item fixed on screen: shift by how far the
 * anchor's scroller-relative top moved after layout. Bottom appends in the
 * same commit move nothing above the anchor, so they add nothing.
 */
export function anchorScrollTop(prevScrollTop: number, prevTop: number, nextTop: number): number {
  return prevScrollTop + (nextTop - prevTop);
}

/** Distance from the bottom edge, in px, within which the transcript counts as pinned. */
export const NEAR_BOTTOM_PX = 80;

/** True when the scroller is within the pin threshold of its bottom edge. */
export function isNearBottom(scrollHeight: number, scrollTop: number, clientHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight < NEAR_BOTTOM_PX;
}

/**
 * Whether a layout change (the viewport shrank under a banner or taller composer,
 * or the content grew) needs a re-pin: only while pinned, and only if the bottom
 * actually slipped out of view. A reader who scrolled up is never moved.
 */
export function shouldRepin(pinned: boolean, scrollHeight: number, scrollTop: number, clientHeight: number): boolean {
  return pinned && scrollHeight - scrollTop - clientHeight > 0;
}

/**
 * Next focus index inside a Tab trap. `active` is the focused position, or -1
 * when focus is outside the trap; `count` is the number of focusable elements.
 */
export function trapIndex(active: number, count: number, shift: boolean): number {
  if (count <= 0) return -1;
  if (active < 0 || active >= count) return shift ? count - 1 : 0;
  return shift ? (active - 1 + count) % count : (active + 1) % count;
}
