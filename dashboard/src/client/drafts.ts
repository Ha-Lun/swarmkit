// Composer draft persistence: one localStorage key per session id.
// Every access is wrapped so private-mode throws never break the composer.
export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Hard cap so a pasted log cannot blow the storage quota. */
export const DRAFT_MAX = 20_000;

export function draftKey(sessionId: string): string {
  return `swarmkit.draft.${sessionId}`;
}

/** Stored draft text, or '' when missing/unreadable. */
export function loadDraft(storage: DraftStorage, sessionId: string): string {
  try {
    const raw = storage.getItem(draftKey(sessionId));
    if (!raw) return '';
    return raw.length > DRAFT_MAX ? raw.slice(0, DRAFT_MAX) : raw;
  } catch {
    return '';
  }
}

/** Persist a draft; empty/blank text removes the key. */
export function saveDraft(storage: DraftStorage, sessionId: string, text: string): void {
  try {
    if (text.trim() === '') {
      storage.removeItem(draftKey(sessionId));
      return;
    }
    storage.setItem(draftKey(sessionId), text.length > DRAFT_MAX ? text.slice(0, DRAFT_MAX) : text);
  } catch {
    // Private mode / quota: the draft is best-effort only.
  }
}
