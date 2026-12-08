// Tests for transcript windowing, the stick-to-bottom key, and the lightbox Tab trap.
import { describe, expect, it } from 'vitest';
import type { ChatItem } from '../src/client/chat.ts';
import { WINDOW_PAGE, anchorScrollTop, isNearBottom, scrollKey, shouldRepin, trapIndex, windowItems } from '../src/client/transcriptWindow.ts';

function assistant(id: string, text: string): ChatItem {
  return { type: 'assistant', id, ts: 1, text };
}

describe('windowItems', () => {
  it('shows everything when under the limit', () => {
    const items = [assistant('a', 'one'), assistant('b', 'two')];
    const { visible, hiddenCount } = windowItems(items, 300);
    expect(visible).toEqual(items);
    expect(hiddenCount).toBe(0);
  });
  it('shows only the last N with the hidden count', () => {
    const items = Array.from({ length: 5 }, (_, i) => assistant(`id-${i}`, `t${i}`));
    const { visible, hiddenCount } = windowItems(items, 3);
    expect(visible.map((v) => v.id)).toEqual(['id-2', 'id-3', 'id-4']);
    expect(hiddenCount).toBe(2);
  });
  it('revealing more keeps the tail anchored', () => {
    const items = Array.from({ length: 650 }, (_, i) => assistant(`id-${i}`, `t${i}`));
    const first = windowItems(items, WINDOW_PAGE);
    expect(first.visible.length).toBe(300);
    expect(first.hiddenCount).toBe(350);
    const second = windowItems(items, WINDOW_PAGE * 2);
    expect(second.visible.length).toBe(600);
    expect(second.hiddenCount).toBe(50);
    expect(second.visible.slice(-300).map((v) => v.id)).toEqual(first.visible.map((v) => v.id));
  });
});

describe('scrollKey', () => {
  it('is empty with no items', () => {
    expect(scrollKey([])).toBe('empty');
  });
  it('changes when a new item arrives', () => {
    const a = [assistant('a', 'one')];
    const b = [...a, assistant('b', 'two')];
    expect(scrollKey(a)).not.toBe(scrollKey(b));
  });
  it('changes when the last streaming block grows in place', () => {
    expect(scrollKey([assistant('a', 'one')])).not.toBe(scrollKey([assistant('a', 'one more')]));
  });
  it('changes when the last tools group gains status', () => {
    const base: ChatItem = { type: 'tools', id: 't', ts: 1, events: [], counts: [] };
    const one: ChatItem = {
      ...base,
      events: [{ id: 'e1', ts: 1, kind: 'tool_use', tool: 'Read', summary: 'read a' }],
    };
    const two: ChatItem = {
      ...base,
      events: [
        { id: 'e1', ts: 1, kind: 'tool_use', tool: 'Read', summary: 'read a' },
        { id: 'e2', ts: 2, kind: 'tool_result', tool: 'Read', summary: 'ok' },
      ],
    };
    expect(scrollKey([one])).not.toBe(scrollKey([two]));
  });
  it('is stable for the same content', () => {
    expect(scrollKey([assistant('a', 'one')])).toBe(scrollKey([assistant('a', 'one')]));
  });
});

describe('scrollKey with missing text', () => {
  it('tolerates undefined text on note/user/assistant', () => {
    const note = { type: 'note', id: 'n', ts: 1, text: undefined } as unknown as ChatItem;
    expect(() => scrollKey([note])).not.toThrow();
    expect(scrollKey([note])).toBe('1:n:0');
  });
  it('tolerates undefined thinking text/summary and handoff childId', () => {
    const thinking = { type: 'thinking', id: 't', ts: 1, text: undefined, summary: undefined } as unknown as ChatItem;
    expect(scrollKey([thinking])).toBe('1:t:0');
    const handoff = { type: 'handoff', id: 'h', ts: 1, childId: undefined } as unknown as ChatItem;
    expect(scrollKey([handoff])).toBe('1:h:0');
  });
});

describe('anchorScrollTop', () => {
  it('holds the anchor still when content above grows', () => {
    expect(anchorScrollTop(100, 200, 500)).toBe(400);
  });
  it('is a no-op when nothing moved', () => {
    expect(anchorScrollTop(100, 200, 200)).toBe(100);
  });
  it('follows the anchor up when content above shrinks', () => {
    expect(anchorScrollTop(400, 500, 200)).toBe(100);
  });
});

describe('trapIndex', () => {
  it('keeps focus on a lone button', () => {
    expect(trapIndex(0, 1, false)).toBe(0);
    expect(trapIndex(0, 1, true)).toBe(0);
  });
  it('wraps forward and back', () => {
    expect(trapIndex(2, 3, false)).toBe(0);
    expect(trapIndex(0, 3, true)).toBe(2);
    expect(trapIndex(1, 3, false)).toBe(2);
    expect(trapIndex(1, 3, true)).toBe(0);
  });
  it('enters from outside at the right end', () => {
    expect(trapIndex(-1, 3, false)).toBe(0);
    expect(trapIndex(-1, 3, true)).toBe(2);
  });
});

describe('isNearBottom', () => {
  it('is true at the bottom and just inside the threshold', () => {
    expect(isNearBottom(1000, 500, 500)).toBe(true);
    expect(isNearBottom(1000, 421, 500)).toBe(true);
  });
  it('is false at or beyond the threshold', () => {
    expect(isNearBottom(1000, 420, 500)).toBe(false);
    expect(isNearBottom(1000, 0, 500)).toBe(false);
  });
});

describe('shouldRepin', () => {
  it('re-pins a pinned reader whose bottom slipped out of view', () => {
    // viewport shrank 528 -> 433 with scrollTop unchanged
    expect(shouldRepin(true, 1000, 472, 433)).toBe(true);
  });
  it('does nothing when already at the bottom', () => {
    expect(shouldRepin(true, 1000, 567, 433)).toBe(false);
  });
  it('never moves a reader who scrolled up', () => {
    expect(shouldRepin(false, 1000, 100, 433)).toBe(false);
  });
});
