import type { CreateCommentBody } from '@bookclub/shared';

/*
 * Notes and reactions made with no network, kept on the device until they can be pinned: reading
 * on a plane, a reaction is not lost (FR84). Each has its client id, so sending one again never
 * makes it twice. Kept per person, as the reading outbox is, and wiped with the device's data.
 */

export interface PendingNote {
  readonly bookId: string;
  readonly body: CreateCommentBody & { readonly clientId: string };
}

const key = (userId: string) => `bookclub:pending-notes:${userId}`;

const isPendingNote = (n: unknown): n is PendingNote =>
  typeof (n as PendingNote | null)?.bookId === 'string' && typeof (n as PendingNote).body?.clientId === 'string';

export function pendingNotes(userId: string): PendingNote[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(key(userId)) ?? '[]');
    return Array.isArray(kept) ? kept.filter(isPendingNote) : [];
  } catch {
    return [];
  }
}

/** Whether they are on the device now: false when storage is full or blocked. */
function store(userId: string, notes: readonly PendingNote[]): boolean {
  try {
    if (notes.length === 0) localStorage.removeItem(key(userId));
    else localStorage.setItem(key(userId), JSON.stringify(notes));
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep a note to pin later; the same one (its client id) is kept once. False when the device could
 * not keep it: the writer must be told, while the words are still in front of them.
 */
export function keepNoteForLater(userId: string, note: PendingNote): boolean {
  const notes = pendingNotes(userId).filter((n) => n.body.clientId !== note.body.clientId);
  return store(userId, [...notes, note]);
}

export function forgetPendingNote(userId: string, clientId: string): void {
  store(userId, pendingNotes(userId).filter((n) => n.body.clientId !== clientId));
}

/** What a note made with no network is told. */
export const KEPT_MESSAGE = 'No network: this is kept on this device and will be pinned when you are back online.';
/** The same, when the device had no room for it (offline books can fill its storage) or no storage. */
export const NOT_KEPT_MESSAGE = 'No network, and this could not be kept on this device. Post it again when you are back online.';
