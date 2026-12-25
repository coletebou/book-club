import type { CalConsent, CalConsentBody } from '@bookclub/shared';
import { EXPECTED_USER_HEADER, getPageUser } from './api';

import type { CalMessage } from '../cal/text-reply';

export type { CalContentPart, CalMessage } from '../cal/text-reply';

/** A thread with Cal (D183): titled by its first question; `bookTitle` is the book it was begun from, while that book is still there. */
export interface CalConversationSummary {
  readonly id: string;
  readonly title: string;
  readonly bookId: string | null;
  readonly bookTitle?: string | null;
  readonly shared: boolean;
  readonly createdAt?: string;
  readonly updatedAt: string;
}

export interface CalConversationDetail extends CalConversationSummary {
  readonly messages: CalMessage[];
}

export interface CalShelfItem {
  readonly id: string;
  readonly kind: 'pdf' | 'epub' | 'txt' | 'md' | 'url';
  readonly title: string;
  readonly sourceUrl: string | null;
  readonly status: 'pending' | 'processing' | 'ready' | 'failed';
  readonly error: string | null;
  readonly createdAt: string;
}

/** The body as JSON. A failed answer may be a proxy's own page, which leaves the caller to name the status. */
function parseJson(text: string, res: Response): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    if (res.ok) throw new Error(`Cal sent an answer that could not be read (${res.status}).`);
    return null;
  }
}

async function json<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const user = getPageUser();
  if (method !== 'GET' && user) headers[EXPECTED_USER_HEADER] = user;
  const res = await fetch(url, { method, credentials: 'same-origin', headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = parseJson(text, res);
  if (!res.ok) {
    const err = (data as { error?: { message?: string } } | null)?.error;
    throw new Error(err?.message ?? `Cal request failed (${res.status}).`);
  }
  return data as T;
}

export const calApi = {
  consent: (signal?: AbortSignal) => json<CalConsent>('GET', '/api/cal/consent', undefined, signal),
  setConsent: (body: CalConsentBody) => json<CalConsent>('PUT', '/api/cal/consent', body),
  status: (clubId: string) => json<{ enabled: boolean; webSearch: boolean; dictation?: boolean; dictationAvailable?: boolean }>('GET', `/api/clubs/${clubId}/cal/status`),
  settings: () => json<{ wholeSeries: boolean }>('GET', '/api/cal/settings'),
  setWholeSeries: (wholeSeries: boolean) => json<{ wholeSeries: boolean }>('PUT', '/api/cal/settings', { wholeSeries }),
  conversations: (clubId: string) => json<CalConversationSummary[]>('GET', `/api/clubs/${clubId}/cal/conversations`),
  createConversation: (clubId: string, body: { bookId?: string | null; title?: string }) =>
    json<CalConversationSummary>('POST', `/api/clubs/${clubId}/cal/conversations`, body),
  conversation: (id: string) => json<CalConversationDetail>('GET', `/api/cal/conversations/${id}`),
  deleteConversation: (id: string) => json<void>('DELETE', `/api/cal/conversations/${id}`),
  shelf: (clubId: string) => json<CalShelfItem[]>('GET', `/api/clubs/${clubId}/cal/shelf`),
  addShelfUrl: (clubId: string, url: string, title?: string) =>
    json<CalShelfItem>('POST', `/api/clubs/${clubId}/cal/shelf/url`, { url, title }),
  uploadShelfFile: (clubId: string, file: File, kind: Extract<CalShelfItem['kind'], 'pdf' | 'epub' | 'txt' | 'md'>) => uploadShelfFile(clubId, file, kind),
  deleteShelfItem: (id: string) => json<void>('DELETE', `/api/cal/shelf/${id}`),
};

/**
 * A shelf file (pdf, epub, txt or md), as raw bytes in the body (apps/server/src/routes/cal.ts's
 * upload route, no multipart): small documents, well under its 20 MB cap, so one plain fetch is
 * enough — no resumable chunking, as the book uploader (apps/web/src/upload) needs for a long
 * audiobook.
 */
async function uploadShelfFile(clubId: string, file: File, kind: 'pdf' | 'epub' | 'txt' | 'md'): Promise<CalShelfItem> {
  const user = getPageUser();
  const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': file.type || 'application/octet-stream' };
  if (user) headers[EXPECTED_USER_HEADER] = user;
  const qs = new URLSearchParams({ kind, title: file.name });
  const res = await fetch(`/api/clubs/${clubId}/cal/shelf/upload?${qs.toString()}`, { method: 'POST', credentials: 'same-origin', headers, body: file });
  const text = await res.text();
  const data = parseJson(text, res);
  if (!res.ok) {
    const err = (data as { error?: { message?: string } } | null)?.error;
    throw new Error(err?.message ?? `Cal could not take that file (${res.status}).`);
  }
  return data as CalShelfItem;
}
