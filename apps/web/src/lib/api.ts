import type {
  AudioControls,
  BookAudioControls,
  HistoryList,
  WidgetSnapshot,
  BookDetail,
  BookMatch,
  BookPlayback,
  BookProgress,
  BookSummary,
  BlockedMember,
  CalendarFeed,
  CalBackendPatch,
  CalBackendStatus,
  CalVoiceOutcomeReport,
  ChatAgentList,
  ChatDnd,
  MeetupQuestionList,
  ChatHistory,
  ChatMessageView,
  ChatThread,
  ChatUnread,
  ClubDetail,
  ClubSearchResponse,
  ClubSummary,
  CommentView,
  ContentReports,
  CreateReportBody,
  ReportedContent,
  Places,
  PlacesQuery,
  CreateChatMessageBody,
  CreateCommentBody,
  CreateReplyBody,
  Edition,
  Import,
  InvitePreview,
  HomeSessionInfo,
  ListeningSettings,
  LiveKitConfig,
  LiveKitTokenRequest,
  LiveKitTokenResponse,
  Locator,
  RsvpAnswer,
  SetMeetingBody,
  CreateNominationBody,
  NextBookState,
  NoteMediaKind,
  NotificationList,
  PartyControlBody,
  PartyDiagnosticsBody,
  PartyState,
  ProgressUpdateBody,
  ProgressUpdateResult,
  Publication,
  ReadAlongTrack,
  SpokenWordsWindow,
  SessionInfo,
  SignInCode,
  UploadedChatAttachment,
  UploadedNoteMedia,
  StartPartyBody,
  UpdateNominationBody,
  User,
} from '@bookclub/shared';
import { normalizeChatView } from './chat-model';
import { KEPT_MESSAGE, NOT_KEPT_MESSAGE, keepNoteForLater } from './pending-notes';

export class ApiError extends Error {
  override name = 'ApiError';
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields: Record<string, string> = {},
  ) {
    super(message);
  }
}

/**
 * Fired for any 401 from a protected endpoint, so the shell can send the user to sign in, and when
 * the server says the device's session now belongs to someone else (signed in in another tab).
 */
export const unauthorizedEvents = new EventTarget();

/**
 * Whose page this is: sent with every change, so the server never applies it to someone else.
 * Set by the signed-in area (null while nobody is, or while one person gives way to another);
 * undefined until then.
 */
let pageUser: string | null | undefined;
let pageUserGeneration = 0;

export function setPageUser(userId: string | null | undefined): void {
  if (pageUser !== userId) pageUserGeneration += 1;
  pageUser = userId;
}

export function getPageUser(): string | null | undefined {
  return pageUser;
}

export function getPageUserGeneration(): number {
  return pageUserGeneration;
}

export function invalidatePageUserGeneration(): void {
  pageUserGeneration += 1;
}

export const EXPECTED_USER_HEADER = 'X-Bookclub-User';

/** "Continue with <name>": the server sends the browser to the upstream's sign-in and back, signed in (D116). */
export const upstreamSignInHref = (next: string): string => `/api/auth/upstream?next=${encodeURIComponent(next)}`;

/** "Continue with Google" in a browser (D178): the server sends it to Google and back, signed in. */
export const googleSignInHref = (next: string): string => `/api/auth/google/start?next=${encodeURIComponent(next)}`;

export const isOfflineError = (err: unknown): boolean => err instanceof TypeError || (err instanceof ApiError && err.status === 0);

/** The browser says it has no network (it can be wrong the other way: online, with nothing getting through). */
export const browserOffline = (): boolean => typeof navigator !== 'undefined' && navigator.onLine === false;

/** How soon a request that never reached the server is tried again, once: a dropped connection that comes straight back. */
export const DROPPED_RETRY_MS = 300;

/** A comment's client id: one per note being written, so sending it again never makes two. */
export function newClientId(): string {
  return `c_${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;
}

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

async function request<T>(
  method: string,
  url: string,
  body?: unknown,
  asUser: string | null | undefined = pageUser,
  { signal, keepErrorStatus, ifMatch }: { signal?: AbortSignal; keepErrorStatus?: boolean; ifMatch?: string } = {},
): Promise<T> {
  let res: Response;
  const headers: Record<string, string> = { Accept: 'application/json' };
  const form = body instanceof FormData;
  if (body !== undefined && !form) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && asUser) headers[EXPECTED_USER_HEADER] = asUser;
  if (ifMatch !== undefined) headers['If-Match'] = `"${ifMatch}"`;
  try {
    res = await fetch(url, { method, credentials: 'same-origin', headers, ...(signal ? { signal } : {}), body: form ? body : body !== undefined ? JSON.stringify(body) : undefined });
  } catch {
    throw new ApiError(0, 'offline', 'You appear to be offline.');
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text().catch((error: unknown) => {
    if (res.ok || !keepErrorStatus) throw error;
    return '';
  });
  const data = parseJson(text);
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string; fields?: Record<string, string> } } | null)?.error;
    if ((res.status === 401 && !url.startsWith('/api/session') && !url.startsWith('/api/auth/')) || err?.code === 'session_changed') {
      unauthorizedEvents.dispatchEvent(new Event('unauthorized'));
    }
    throw new ApiError(res.status, err?.code ?? 'error', err?.message ?? `Request failed (${res.status}).`, err?.fields ?? {});
  }
  return data as T;
}

async function timedPost<T>(url: string, body: unknown): Promise<T> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10_000);
  try {
    return await request<T>('POST', url, body, pageUser, { signal: abort.signal });
  } finally {
    clearTimeout(timer);
  }
}

const get = <T>(url: string) => request<T>('GET', url);
const post = <T>(url: string, body?: unknown) => request<T>('POST', url, body ?? {});
const put = <T>(url: string, body: unknown) => request<T>('PUT', url, body);
const patch = <T>(url: string, body: unknown) => request<T>('PATCH', url, body);
const del = (url: string) => request<void>('DELETE', url);

export const api = {
  calBackend: (signal: AbortSignal) => request<CalBackendStatus>('POST', '/api/admin/cal-backend/status', undefined, pageUser, { signal }),
  calVoiceOutcomes: (signal: AbortSignal) => request<CalVoiceOutcomeReport>('POST', '/api/admin/cal-backend/voice-outcomes', undefined, pageUser, { signal }),
  previewCalBackend: (edits: CalBackendPatch, revision: string, signal: AbortSignal) =>
    request<{ requiresConsent: boolean }>('POST', '/api/admin/cal-backend/preview', edits, pageUser, { ifMatch: revision, signal }),
  updateCalBackend: (edits: CalBackendPatch, revision: string) =>
    request<CalBackendStatus>('PATCH', '/api/admin/cal-backend', edits, pageUser, { ifMatch: revision }),
  clubSearch: (clubId: string, query: string, signal: AbortSignal) =>
    request<ClubSearchResponse>('POST', `/api/clubs/${encodeURIComponent(clubId)}/search`, { query }, pageUser, { signal }),
  reportContent: (clubId: string, body: CreateReportBody) => post<void>(`/api/clubs/${clubId}/reports`, body),
  contentReports: (clubId: string, before?: string) => get<ContentReports>(`/api/clubs/${clubId}/reports${before ? `?before=${encodeURIComponent(before)}` : ''}`),
  reportedContent: (clubId: string, reportId: string) => get<ReportedContent>(`/api/clubs/${clubId}/reports/${reportId}/target`),
  memberBlocks: () => get<BlockedMember[]>('/api/settings/blocks'),
  blockMember: (clubId: string, userId: string) => put<BlockedMember[]>(`/api/clubs/${clubId}/blocks/${userId}`, {}),
  unblockMember: (userId: string) => request<BlockedMember[]>('DELETE', `/api/settings/blocks/${userId}`),
  session: () => get<SessionInfo>('/api/session'),
  homeSession: () => get<HomeSessionInfo>('/api/session?home=1'),
  setup: (body: { displayName: string; email: string; password: string; clubName?: string }) =>
    post<{ user: User; clubs: ClubSummary[] }>('/api/setup', body),
  signIn: (body: { email: string; password: string }) => post<{ user: User }>('/api/auth/signin', body),
  signUp: (body: { inviteCode: string; displayName: string; email: string; password: string }) =>
    post<{ user: User; clubId: string }>('/api/auth/signup', body),
  /** "Start a club" with no invite (D211), behind `OPEN_SIGNUP`: an account and its first club, signed in. */
  startClub: (body: { displayName: string; email: string; password: string; clubName: string }) =>
    post<{ user: User; clubId: string }>('/api/auth/start', body),
  signOut: () => post<void>('/api/auth/signout'),
  signOutEverywhere: () => post<void>('/api/auth/signout-everywhere'),
  me: () => get<{ user: User; clubs: ClubSummary[] }>('/api/me'),
  updateMe: (body: { displayName: string }) => patch<{ user: User }>('/api/me', body),
  /** Delete the account (D229): the password, or for an account with none the word DELETE. */
  deleteAccount: (body: { password?: string; confirm?: string }) => post<void>('/api/me/delete', body),
  changePassword: (body: { currentPassword: string; newPassword: string }) => post<void>('/api/me/password', body),
  resetPassword: (body: { token: string; newPassword: string }) => post<{ user: User; email: string | null }>('/api/auth/reset', body),
  signInCode: () => post<SignInCode>('/api/auth/codes'),
  signInWithCode: (code: string) => post<{ user: User }>('/api/auth/code', { code }),
  /** Native "Sign in with Apple" (D178): the identity token and raw nonce the app bridge returned. */
  signInApple: (body: { identityToken: string; nonce: string; fullName?: string }) => post<{ user: User }>('/api/auth/apple', body),
  /** The native Google handoff's one-time code and PKCE verifier (D178), redeemed inside the WebView. */
  redeemAppCode: (body: { code: string; verifier: string }) => post<{ user: User }>('/api/auth/app-code', body),

  clubs: () => get<ClubSummary[]>('/api/clubs'),
  createClub: (body: { name: string; description?: string }) => post<ClubDetail>('/api/clubs', body),
  club: (clubId: string) => get<ClubDetail>(`/api/clubs/${clubId}`),
  updateClub: (clubId: string, body: { name?: string; description?: string }) => patch<ClubDetail>(`/api/clubs/${clubId}`, body),
  rotateInvite: (clubId: string) => post<{ code: string; url: string }>(`/api/clubs/${clubId}/invite/rotate`),
  removeMember: (clubId: string, userId: string) => del(`/api/clubs/${clubId}/members/${userId}`),
  disbandClub: (clubId: string) => del(`/api/clubs/${clubId}`),
  setRole: (clubId: string, userId: string, role: 'owner' | 'member') => put<ClubDetail>(`/api/clubs/${clubId}/members/${userId}/role`, { role }),
  resetLink: (clubId: string, userId: string) => post<{ url: string; expiresAt: string }>(`/api/clubs/${clubId}/members/${userId}/reset-link`),
  invitePreview: (code: string) => get<InvitePreview>(`/api/invites/${encodeURIComponent(code)}`),
  acceptInvite: (code: string) => post<{ clubId: string; joined: boolean }>(`/api/invites/${encodeURIComponent(code)}/accept`),

  books: (clubId: string) => get<BookSummary[]>(`/api/clubs/${clubId}/books`),
  book: (bookId: string) => get<BookDetail>(`/api/books/${bookId}`),
  updateBook: (bookId: string, body: { title?: string; author?: string }) => patch<BookDetail>(`/api/books/${bookId}`, body),
  setMeeting: (bookId: string, body: SetMeetingBody) => put<BookDetail>(`/api/books/${bookId}/meeting`, body),
  clearMeeting: (bookId: string) => del(`/api/books/${bookId}/meeting`),
  /** Who is coming (D224): your answer for the meet-up as it stands; null takes it back. */
  rsvp: (bookId: string, answer: RsvpAnswer | null) => put<BookDetail>(`/api/books/${bookId}/meeting/rsvp`, { answer }),
  /** The meet-up as a calendar file (D207). */
  meetingIcsUrl: (bookId: string) => `/api/books/${bookId}/meeting.ics`,
  /** Questions for the meet-up (D209): those open to you, and how many more wait for you. */
  questions: (bookId: string) => get<MeetupQuestionList>(`/api/books/${bookId}/questions`),
  addQuestion: (bookId: string, text: string) => post<MeetupQuestionList>(`/api/books/${bookId}/questions`, { text }),
  suggestQuestions: (bookId: string) => post<MeetupQuestionList>(`/api/books/${bookId}/questions/suggest`),
  voteQuestion: (questionId: string) => put<MeetupQuestionList>(`/api/questions/${questionId}/vote`, {}),
  unvoteQuestion: (questionId: string) => request<MeetupQuestionList>('DELETE', `/api/questions/${questionId}/vote`),
  removeQuestion: (questionId: string) => request<MeetupQuestionList>('DELETE', `/api/questions/${questionId}`),
  /** Your calendar feed (D207): whether you have one; making one gives its address this once. */
  calendarFeed: () => get<CalendarFeed>('/api/me/calendar'),
  makeCalendarFeed: () => post<CalendarFeed>('/api/me/calendar'),
  removeCalendarFeed: () => del('/api/me/calendar'),
  deleteBook: (bookId: string) => del(`/api/books/${bookId}`),
  deleteEdition: (editionId: string) => del(`/api/editions/${editionId}`),

  /** Picking the next book (D214). */
  nextBook: (clubId: string) => get<NextBookState>(`/api/clubs/${clubId}/next-book`),
  openRound: (clubId: string) => post<NextBookState>(`/api/clubs/${clubId}/rounds/open`),
  closeRound: (clubId: string, roundId: string, winnerNominationId?: string) =>
    post<NextBookState>(`/api/clubs/${clubId}/rounds/${roundId}/close`, winnerNominationId ? { winnerNominationId } : {}),
  clearUpNext: (clubId: string) => del(`/api/clubs/${clubId}/up-next`),
  nominate: (clubId: string, body: CreateNominationBody) => post<NextBookState>(`/api/clubs/${clubId}/nominations`, body),
  updateNomination: (id: string, body: UpdateNominationBody) => patch<NextBookState>(`/api/nominations/${id}`, body),
  withdrawNomination: (id: string) => del(`/api/nominations/${id}`),
  voteFor: (id: string) => put<NextBookState>(`/api/nominations/${id}/vote`, {}),
  unvoteFor: (id: string) => request<NextBookState>('DELETE', `/api/nominations/${id}/vote`),
  /** The owner gives an audiobook a transcript made elsewhere (tools/align): it is lined up with the text. */
  putTranscript: (editionId: string, transcript: unknown) => put<{ status: string }>(`/api/editions/${editionId}/transcript`, transcript),
  deleteTranscript: (editionId: string) => del(`/api/editions/${editionId}/transcript`),
  setAlignment: (editionId: string, unitToChapter: (number | null)[]) => put<Edition>(`/api/editions/${editionId}/alignment`, { unitToChapter }),
  bookMatches: (clubId: string, title: string, author: string) =>
    get<BookMatch[]>(`/api/clubs/${clubId}/book-matches?title=${encodeURIComponent(title)}&author=${encodeURIComponent(author)}`),
  publication: (url: string) => get<Publication>(url),
  readAlong: (editionId: string, track: number, includeWords = false) => get<ReadAlongTrack>(`/api/editions/${editionId}/readalong?track=${track}${includeWords ? '&words=1' : ''}`),
  spokenWords: (editionId: string, track: number, window: number) => get<SpokenWordsWindow>(`/media/editions/${editionId}/spoken-words?track=${track}&window=${window}`),

  progress: (bookId: string) => get<BookProgress>(`/api/books/${bookId}/progress`),
  /** Listening speed (D195): your default, and the last speed you used for one book. */
  listening: () => get<ListeningSettings>('/api/me/listening'),
  setListening: (body: { defaultRate: number; at: number }) => request<ListeningSettings>('PUT', '/api/me/listening', body),
  setBookPlayback: (bookId: string, body: { rate: number; at: number }) => request<BookPlayback>('PUT', `/api/books/${bookId}/playback`, body),
  /** The audiobook's controls in the book (D197): your default, and one book's own choice. */
  audioControls: () => get<AudioControls>('/api/me/audio-controls'),
  setAudioControls: (body: { hidden: boolean; at: number }) => request<AudioControls>('PUT', '/api/me/audio-controls', body),
  setBookAudioControls: (bookId: string, body: { hidden: boolean | null; at: number }) => request<BookAudioControls>('PUT', `/api/books/${bookId}/audio-controls`, body),
  /** `asUser`: whose reading this is (the outbox's entries say), when not this page's person. */
  putProgress: (bookId: string, body: ProgressUpdateBody, asUser?: string) =>
    request<ProgressUpdateResult>('PUT', `/api/books/${bookId}/progress`, body, asUser ?? pageUser),
  readUpTo: (bookId: string, body: { editionId: string; locator: Locator }) => post<ProgressUpdateResult>(`/api/books/${bookId}/progress/read-up-to`, body),

  comments: async (bookId: string): Promise<CommentView[]> => {
    const url = `/api/books/${bookId}/comments`;
    if (browserOffline()) return get<CommentView[]>(url);
    try { return await post<CommentView[]>(`${url}/view`); }
    catch (err) {
      if (!isOfflineError(err) && !(err instanceof ApiError && err.status === 404)) throw err;
      return get<CommentView[]>(url);
    }
  },
  /** Where on the page in front of you the closed notes it holds are (D80). */
  places: (bookId: string, query: PlacesQuery) => get<Places>(`/api/books/${bookId}/places?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]))}`),
  /**
   * Post a comment, retrying a dropped connection or a server hiccup with the same `clientId`:
   * the server answers a repeat with the comment it already made, so a retry never duplicates.
   * With no network it is kept on the device to pin later (`keep`, lib/pending-notes.ts), and the
   * error says so (code `kept`): at once when the browser says it is offline, and after one quick
   * try more when a request finds out (the outbox pins it as soon as the network is back). A server
   * hiccup is tried twice more, a little later each time. Nothing is ever cut short for taking
   * long: a slow network still posts.
   */
  createComment: async (bookId: string, body: CreateCommentBody, options: { keep?: boolean } = {}): Promise<CommentView> => {
    const sent = { ...body, clientId: body.clientId ?? newClientId() };
    const sender = pageUser;
    const privateNote = body.visibility === 'private';
    const keeper = options.keep !== false && !privateNote ? sender : null;
    const kept = (userId: string) => {
      if (!keepNoteForLater(userId, { bookId, body: sent })) return new ApiError(0, 'offline', NOT_KEPT_MESSAGE);
      return new ApiError(0, 'kept', KEPT_MESSAGE);
    };
    if (keeper && browserOffline()) throw kept(keeper);
    for (let attempt = 0; ; attempt++) {
      try {
        // D347: Check support on every private attempt; an older API ignores unknown fields.
        // Keep private drafts out of the outbox and bind all attempts to the original account.
        if (privateNote) {
          const live = await get<SessionInfo>('/api/session?privateNotes=1');
          if (!sender || live.user?.id !== sender || pageUser !== sender || live.privateNotes !== true) {
            throw new ApiError(409, 'private_notes_unavailable', 'Private notes are unavailable.');
          }
        }
        return await request<CommentView>('POST', `/api/books/${bookId}/comments`, sent, sender);
      } catch (err) {
        const dropped = isOfflineError(err);
        const again = dropped ? attempt === 0 && !browserOffline() : err instanceof ApiError && err.status >= 500 && attempt < 2;
        if (!again) {
          if (keeper && dropped) throw kept(keeper);
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, dropped ? DROPPED_RETRY_MS : 800 * (attempt + 1)));
      }
    }
  },
  deleteComment: (commentId: string) => del(`/api/comments/${commentId}`),
  shareComment: (commentId: string) => post<CommentView>(`/api/comments/${commentId}/share`, {}),
  /** Run a voice note's failed transcode again from its stored original (D359); answers with the note as it now stands. */
  retryNoteTranscode: (mediaId: string) => post<CommentView>(`/api/notes-media/${mediaId}/retry`, {}),
  /**
   * Upload a voice recording, a photo or a video before the note that will carry it (D140): a
   * bounded multipart request, so there is no resumability to build (these are short clips, not
   * the audiobook-sized files tus is for). The server validates by content and makes it web-safe;
   * by the time this resolves, `status` says whether it worked, with `error` when it did not.
   */
  uploadNoteMedia: async (bookId: string, kind: NoteMediaKind, file: Blob, filename: string): Promise<UploadedNoteMedia> => {
    const body = new FormData();
    body.append('file', file, filename);
    const headers: Record<string, string> = {};
    if (pageUser) headers[EXPECTED_USER_HEADER] = pageUser;
    let res: Response;
    try {
      res = await fetch(`/api/books/${bookId}/media?kind=${kind}`, { method: 'POST', credentials: 'same-origin', headers, body });
    } catch {
      throw new ApiError(0, 'offline', 'You appear to be offline.');
    }
    const text = await res.text();
    const data = parseJson(text);
    if (!res.ok) {
      const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
      throw new ApiError(res.status, err?.code ?? 'error', err?.message ?? `Upload failed (${res.status}).`);
    }
    return data as UploadedNoteMedia;
  },
  dictate: (clubId: string, audio: Blob, filename: string, signal: AbortSignal, asUser: string) => {
    const body = new FormData();
    body.append('file', audio, filename);
    return request<{ text: string }>('POST', `/api/clubs/${clubId}/dictation`, body, asUser, { signal });
  },
  /**
   * Upload a picture or recording before sending its message (D203, D276). The bounded multipart
   * request returns after the server prepares the bytes for viewing or playback.
   */
  uploadChatAttachment: async (clubId: string, file: Blob, filename: string, kind: 'image' | 'voice'): Promise<UploadedChatAttachment> => {
    const body = new FormData();
    body.append('file', file, filename);
    const headers: Record<string, string> = {};
    if (pageUser) headers[EXPECTED_USER_HEADER] = pageUser;
    let res: Response;
    try {
      const query = kind === 'voice' ? '?kind=voice' : '';
      res = await fetch(`/api/clubs/${clubId}/chat/attachments${query}`, { method: 'POST', credentials: 'same-origin', headers, body });
    } catch {
      throw new ApiError(0, 'offline', 'You appear to be offline.');
    }
    const data = parseJson(await res.text());
    if (!res.ok) {
      const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
      throw new ApiError(res.status, err?.code ?? 'error', err?.message ?? `Upload failed (${res.status}).`);
    }
    return data as UploadedChatAttachment;
  },
  /** Take back an attachment before sending its message. */
  discardChatAttachment: (attachmentId: string) => del(`/api/chat/attachments/${attachmentId}`),
  /** Discard an upload before the note that would carry it is posted (closed the composer, re-recorded). */
  discardNoteMedia: (mediaId: string) => del(`/api/notes-media/${mediaId}`),
  /** Answer a note (or a reply, which answers its note), with one client id per draft. */
  reply: (commentId: string, body: CreateReplyBody) => post<CommentView>(`/api/comments/${commentId}/replies`, body),
  notifications: () => get<NotificationList>('/api/notifications'),
  /** Your own reading and listening history (D191): in one book, or across every book; older with `before`. */
  history: (bookId?: string, before?: number | null) =>
    get<HistoryList>(`${bookId ? `/api/books/${bookId}/history` : '/api/history'}${before ? `?before=${before}` : ''}`),
  forgetHistoryEntry: (id: string) => del(`/api/history/${encodeURIComponent(id)}`),
  forgetBookHistory: (bookId: string) => del(`/api/books/${bookId}/history`),
  /** What the iOS app's widgets show (D188). */
  widget: () => get<WidgetSnapshot>('/api/widget'),
  readNotifications: (ids?: string[]) => post<void>('/api/notifications/read', ids ? { ids } : {}),

  // Live chat (D150-D152).
  chat: async (clubId: string, query: { bookId?: string; channel?: string; before?: string; limit?: number } = {}): Promise<ChatHistory> => {
    const page = await get<ChatHistory>(`/api/clubs/${clubId}/chat?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]))}`);
    return { ...page, messages: page.messages.map(normalizeChatView) };
  },
  /** One conversation on its own (D200), from any message in it. */
  chatThread: async (messageId: string): Promise<ChatThread> => {
    const thread = await get<ChatThread>(`/api/chat/${messageId}/thread`);
    return { ...thread, root: normalizeChatView(thread.root), replies: thread.replies.map(normalizeChatView) };
  },
  chatUnread: (clubId: string) => get<ChatUnread>(`/api/clubs/${clubId}/chat/unread`),
  /** Who besides the members can be @-mentioned in a club's chat (D204): its agents, Cal among them when he is set up. */
  chatAgents: (clubId: string) => get<ChatAgentList>(`/api/clubs/${clubId}/chat/agents`),
  markChatRead: (clubId: string, messageId?: string) => post<void>(`/api/clubs/${clubId}/chat/read`, messageId ? { messageId } : {}),
  postChat: async (clubId: string, body: CreateChatMessageBody): Promise<ChatMessageView> => {
    // D329: a dropped response can follow a successful write. Repeat the same send once.
    const sender = pageUser;
    const generation = pageUserGeneration;
    const sent = { ...body, clientId: body.clientId ?? newClientId() };
    const send = () => request<ChatMessageView>('POST', `/api/clubs/${clubId}/chat`, sent, sender, { keepErrorStatus: true });
    try {
      return await send();
    } catch (error) {
      if (!sender || !isOfflineError(error) || browserOffline()) throw error;
      await new Promise((resolve) => setTimeout(resolve, DROPPED_RETRY_MS));
      if (generation !== pageUserGeneration || browserOffline()) throw error;
      return send();
    }
  },
  editChat: (messageId: string, text: string) => patch<ChatMessageView>(`/api/chat/${messageId}`, { text }),
  deleteChat: (messageId: string) => del(`/api/chat/${messageId}`),
  reactChat: (messageId: string, emoji: string) => request<ChatMessageView>('PUT', `/api/chat/${messageId}/reactions`, { emoji }),
  unreactChat: (messageId: string, emoji: string) => request<ChatMessageView>('DELETE', `/api/chat/${messageId}/reactions`, { emoji }),
  chatDnd: () => get<ChatDnd>('/api/chat/dnd'),
  setChatDnd: (enabled: boolean) => request<ChatDnd>('PUT', '/api/chat/dnd', { enabled }),

  // Voice channels (D153).
  livekitConfig: () => get<LiveKitConfig>('/api/livekit/config'),
  livekitToken: (body: LiveKitTokenRequest) => post<LiveKitTokenResponse>('/api/livekit/token', body),

  // Listening together (D155-D158).
  party: (bookId: string) => get<PartyState | null>(`/api/books/${bookId}/party`),
  startParty: (bookId: string, body: StartPartyBody) => post<PartyState>(`/api/books/${bookId}/party/start`, body),
  joinParty: (bookId: string) => post<PartyState>(`/api/books/${bookId}/party/join`),
  leaveParty: (bookId: string) => post<void>(`/api/books/${bookId}/party/leave`),
  partyDiagnostics: (bookId: string, body: PartyDiagnosticsBody) => timedPost<void>(`/api/books/${bookId}/party/diagnostics`, body),
  partyControl: (bookId: string, body: PartyControlBody) => timedPost<PartyState>(`/api/books/${bookId}/party/control`, body),

  createImport: (clubId: string, body: { kind: 'epub' | 'pdf' | 'audio'; files: { name: string; size: number; type: string; role: 'main' | 'track' | 'cover' }[] }) =>
    post<Import>(`/api/clubs/${clubId}/imports`, body),
  getImport: (importId: string) => get<Import>(`/api/imports/${importId}`),
  finalizeImport: (
    importId: string,
    body: { title: string; author: string; bookId?: string; trackOrder?: number[]; trackTitles?: string[] },
  ) => post<{ bookId: string; editionId: string }>(`/api/imports/${importId}/finalize`, body),
  cancelImport: (importId: string) => del(`/api/imports/${importId}`),
};

/** Progress sent as the page is hidden or closed; survives navigation. A beacon cannot carry headers, so whose it is goes in the address. */
export function beaconProgress(bookId: string, body: ProgressUpdateBody): boolean {
  if (typeof navigator === 'undefined' || !navigator.sendBeacon || !pageUser) return false;
  const blob = new Blob([JSON.stringify(body)], { type: 'application/json' });
  return navigator.sendBeacon(`/api/books/${bookId}/progress/beacon?as=${encodeURIComponent(pageUser)}`, blob);
}
