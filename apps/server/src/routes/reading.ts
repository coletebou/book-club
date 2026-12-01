import {
  AudioLocatorSchema,
  type CommentView,
  CreateCommentBodySchema,
  CreateReplyBodySchema,
  type Locator,
  IdSchema,
  LIMITS,
  ProgressUpdateBodySchema,
  MAX_PAGE_CHARS,
  type Places,
  PlacesQuerySchema,
  ReadUpToBodySchema,
  type MemberProgress,
  locatorToM,
  mToT,
} from '@bookclub/shared';
import { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireBook, requireComment } from '../auth/access';
import { EXPECTED_USER_HEADER, requireUser } from '../auth/plugin';
import { type AppContext } from '../context';
import { badRequest, conflict, forbidden, notFound, parse } from '../lib/errors';
import { fromJson, toJson } from '../lib/json';
import { type BookRow, bookById, editionById, editionTimeline } from '../repos/books';
import { members } from '../repos/clubs';
import { blobById, deleteUnusedBlobRow } from '../repos/blobs';
import { type CommentMediaRow, attachMedia, commentMediaById, mediaForComment, mediaForComments, setMediaTranscript, takeMediaForComment } from '../repos/comment-media';
import { type CommentRow, type CommentWithAuthor, commentBlocked, commentByClientId, commentById, commentPlaceholder, commentVisibleTo, commentsForBook, insertComment, shareComment, softDeleteComment } from '../repos/comments';
import { progressFor, readingOf } from '../repos/progress';
import { toMemberProgress } from '../services/books';
import { type Gate, gateFor, toCommentView, writerHorizon } from '../services/gating';
import { PRIVATE_VOICE_NOTE_MAX_MS, retryVoiceTranscode, transcribeVoiceNote } from '../services/note-media';
import { notifyReached, notifyReply } from '../services/notifications';
import { applyProgress, bookProgress, readUpTo, tFor } from '../services/progress';
import { deviceOf, recordHistory } from '../services/history';

const CalRetryProgressSchema = ProgressUpdateBodySchema.extend({ ifPlaceAt: z.number().int().nonnegative().nullable() });
const PRIVATE_NOTES_AVAILABLE = 'visibility' in CreateCommentBodySchema.shape;

function publishComment(ctx: AppContext, book: BookRow, gate: Gate, comment: CommentWithAuthor, media: readonly CommentMediaRow[]): void {
  ctx.hub.publish(book.club_id, (viewerId) => !commentVisibleTo(comment, viewerId) || commentBlocked(ctx.db, comment, viewerId) ? null : ({
    type: 'comment:new',
    clubId: book.club_id,
    bookId: book.id,
    comment: gate.view(comment, viewerId, readingOf(ctx.db, viewerId, book.id), media),
  }));
}

/**
 * Claim uploaded media (D140) for a freshly posted note or reply: every id named must be theirs
 * and still unattached, or the whole attachment fails (never a note left with only some of what
 * its writer meant). A private note holds transcription until its author shares it (D347).
 */
function claimMedia(ctx: AppContext, bookId: string, userId: string, commentId: string, mediaIds: readonly string[] | undefined, privateNote = false): void {
  if (!mediaIds || mediaIds.length === 0) return;
  if (!attachMedia(ctx.db, commentId, userId, bookId, mediaIds)) throw conflict('That media was already used, or is not yours.', 'media_gone');
  if (!privateNote) return;
  for (const m of mediaForComment(ctx.db, commentId)) {
    if (m.kind !== 'voice') continue;
    if ((m.duration_ms ?? 0) > PRIVATE_VOICE_NOTE_MAX_MS) throw badRequest('A private voice note can be up to two minutes long.');
    if (m.transcript_status === 'queued') setMediaTranscript(ctx.db, m.id, null, 'none');
  }
}

/** Run a voice note's transcription in the background, then republish its comment with it (D143). */
function scheduleVoiceTranscription(ctx: AppContext, bookId: string, media: CommentMediaRow): void {
  if (!media.comment_id || media.kind !== 'voice' || media.transcript_status !== 'queued') return;
  ctx.slowJobs.enqueue(`note-transcribe:${media.id}`, async () => {
    const shared = commentById(ctx.db, media.comment_id!);
    if (shared?.visibility !== 'club') return;
    const blob = media.original_blob_id ? blobById(ctx.db, media.original_blob_id) : undefined;
    if (!blob) return;
    await transcribeVoiceNote(ctx, media.id, ctx.storage.blobPath(blob.id));
    const comment = commentById(ctx.db, media.comment_id!);
    const book = comment ? bookById(ctx.db, bookId) : undefined;
    if (!comment || !book) return;
    const gate = gateFor(ctx.db, book);
    const freshMedia = mediaForComment(ctx.db, comment.id);
    publishComment(ctx, book, gate, comment, freshMedia);
  });
}

/** Media is deleted with its note (D140): its rows, and the blobs nothing else still refers to. */
async function deleteMediaOf(ctx: AppContext, commentId: string): Promise<void> {
  for (const m of takeMediaForComment(ctx.db, commentId)) {
    for (const blobId of [m.original_blob_id, m.derived_blob_id, m.poster_blob_id]) {
      if (blobId && deleteUnusedBlobRow(ctx.db, blobId)) await ctx.storage.removeBlob(blobId);
    }
  }
}

function requireReadyEdition(book: BookRow, editionId: string, ctx: AppContext) {
  const edition = editionById(ctx.db, editionId);
  if (!edition || edition.book_id !== book.id) throw badRequest('That edition does not belong to this book.');
  if (edition.status !== 'ready') throw badRequest('That edition is not ready yet.');
  return edition;
}

export function readingRoutes(app: FastifyInstance, ctx: AppContext): void {
  const broadcastProgress = (book: BookRow, userId: string) => {
    const row = progressFor(ctx.db, userId, book.id);
    const member = members(ctx.db, book.club_id).find((m) => m.userId === userId);
    if (!row || !member) return;
    const progress: MemberProgress = toMemberProgress(ctx.db, book, row, member.displayName);
    ctx.hub.publish(book.club_id, () => ({ type: 'progress', clubId: book.club_id, bookId: book.id, progress }));
  };

  app.get<{ Params: { bookId: string } }>('/api/books/:bookId/progress', async (request) => {
    const user = requireUser(request);
    const { book } = requireBook(ctx.db, parse(IdSchema, request.params.bookId), user.id);
    return bookProgress(ctx.db, user.id, book);
  });

  const updateProgress = (request: FastifyRequest<{ Params: { bookId: string } }>, calRetry = false) => {
    const user = requireUser(request);
    const { book } = requireBook(ctx.db, parse(IdSchema, request.params.bookId), user.id);
    const guarded = calRetry ? parse(CalRetryProgressSchema, request.body) : undefined;
    const body = guarded ?? parse(ProgressUpdateBodySchema, request.body);
    const edition = requireReadyEdition(book, body.editionId, ctx);
    const outcome = applyProgress(ctx.db, user.id, book, edition, body, guarded?.ifPlaceAt);
    recordHistory(ctx.db, user.id, book, edition, deviceOf(request.headers['user-agent']), body);
    if (outcome.changed) broadcastProgress(book, user.id);
    notifyReached(ctx, book, user.id, outcome.revealed);
    return { mine: outcome.mine, revealed: outcome.revealed };
  };

  app.put<{ Params: { bookId: string } }>('/api/books/:bookId/progress', async (request) => {
    return updateProgress(request);
  });

  // Keep the conditional retry separate so an older server cannot silently accept an unguarded write (D245).
  app.put<{ Params: { bookId: string } }>('/api/books/:bookId/progress/cal-retry', async (request) => {
    return updateProgress(request, true);
  });

  /** Progress sent with navigator.sendBeacon when the page is hidden (text/plain body). */
  app.post<{ Params: { bookId: string } }>('/api/books/:bookId/progress/beacon', async (request, reply) => {
    const user = requireUser(request);
    const { book } = requireBook(ctx.db, parse(IdSchema, request.params.bookId), user.id);
    let raw: unknown = request.body;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        throw badRequest('The progress report is not valid JSON.');
      }
    }
    const body = parse(ProgressUpdateBodySchema, raw);
    const edition = requireReadyEdition(book, body.editionId, ctx);
    const outcome = applyProgress(ctx.db, user.id, book, edition, body);
    recordHistory(ctx.db, user.id, book, edition, deviceOf(request.headers['user-agent']), body);
    if (outcome.changed) broadcastProgress(book, user.id);
    notifyReached(ctx, book, user.id, outcome.revealed);
    return reply.code(204).send();
  });

  app.post<{ Params: { bookId: string } }>('/api/books/:bookId/progress/read-up-to', async (request) => {
    const user = requireUser(request);
    const { book } = requireBook(ctx.db, parse(IdSchema, request.params.bookId), user.id);
    const body = parse(ReadUpToBodySchema, request.body);
    const edition = requireReadyEdition(book, body.editionId, ctx);
    const outcome = readUpTo(ctx.db, user.id, book, edition, body.locator);
    broadcastProgress(book, user.id);
    notifyReached(ctx, book, user.id, outcome.revealed);
    return { mine: outcome.mine, revealed: outcome.revealed };
  });

  /**
   * The exact places of the closed notes on the page in front of you (D80). The list gives a note
   * at a place you have not read only roughly; on the page you look at, the reader marks it on its
   * line, as on any page (D72): what is on screen, and no more than a page of it at a time.
   */
  app.get<{ Params: { bookId: string } }>('/api/books/:bookId/places', async (request): Promise<Places> => {
    const user = requireUser(request);
    const { book } = requireBook(ctx.db, parse(IdSchema, request.params.bookId), user.id);
    const query = parse(PlacesQuerySchema, request.query);
    const edition = editionById(ctx.db, query.edition);
    const timeline = edition && edition.book_id === book.id ? editionTimeline(edition) : null;
    if (!edition || !timeline) throw notFound('Edition not found.');
    const { geometry, sync } = timeline;
    let span: [number, number];
    if (geometry.kind === 'epub') {
      const { section, from, to } = query;
      if (section === undefined || from === undefined || to === undefined || section >= geometry.sectionLengths.length) throw badRequest('Say which characters of which section.');
      const at = (offset: number) => locatorToM(geometry, { kind: 'epub', section, offset: Math.min(offset, geometry.sectionLengths[section]!) });
      span = [at(from), at(Math.min(Math.max(to, from), from + MAX_PAGE_CHARS))];
    } else if (geometry.kind === 'pdf') {
      if (query.page === undefined || query.page >= geometry.pageCount) throw badRequest('Say which page.');
      span = [query.page, query.page + 1];
    } else {
      throw badRequest('An audiobook has no pages.');
    }
    const [t0, t1] = [mToT(sync, span[0]), mToT(sync, span[1])];
    const gate = gateFor(ctx.db, book);
    const reading = readingOf(ctx.db, user.id, book.id);
    const places: Places['places'] = [];
    for (const c of commentsForBook(ctx.db, book.id, user.id)) {
      if (c.t < t0 - 1e-9 || c.t > t1 + 1e-9) continue;
      const view = gate.view(c, user.id, reading);
      if (view.hidden && view.approx) places.push({ id: c.id, t: c.t, locator: fromJson<Locator>(c.locator_json, view.locator) });
    }
    return { places };
  });

  const bookComments = (book: BookRow, viewerId: string, includePrivate: boolean): CommentView[] => {
    const gate = gateFor(ctx.db, book);
    const reading = readingOf(ctx.db, viewerId, book.id);
    const comments = commentsForBook(ctx.db, book.id, viewerId, includePrivate);
    const media = mediaForComments(ctx.db, comments.map((c) => c.id));
    // In the order of the places each friend is given (a note ahead of them only roughly placed, D80).
    return comments.map((c) => gate.view(c, viewerId, reading, media.get(c.id) ?? [])).sort((a, b) => a.t - b.t);
  };

  app.get<{ Params: { bookId: string } }>('/api/books/:bookId/comments', async (request): Promise<CommentView[]> => {
    const user = requireUser(request);
    const { book } = requireBook(ctx.db, parse(IdSchema, request.params.bookId), user.id);
    return bookComments(book, user.id, false);
  });

  // D347: A POST read keeps private notes outside the GET cache of already installed workers.
  app.post<{ Params: { bookId: string } }>('/api/books/:bookId/comments/view', async (request, reply): Promise<CommentView[]> => {
    reply.header('Cache-Control', 'private, no-store');
    const user = requireUser(request);
    const { book } = requireBook(ctx.db, parse(IdSchema, request.params.bookId), user.id);
    return bookComments(book, user.id, true);
  });

  const createComment = (request: FastifyRequest<{ Params: { bookId: string } }>, reply: FastifyReply, privateOnly = false) => {
    const user = requireUser(request);
    const { book } = requireBook(ctx.db, parse(IdSchema, request.params.bookId), user.id);
    if (privateOnly && !PRIVATE_NOTES_AVAILABLE) throw notFound('Private notes are unavailable.');
    const body = parse(CreateCommentBodySchema, request.body);
    if (privateOnly) {
      if (request.headers[EXPECTED_USER_HEADER] !== user.id) throw conflict('Sign-in required.', 'session_changed');
      if (!('visibility' in body) || body.visibility !== 'private' || body.locator.kind !== 'audio'
        || !body.text || body.mediaIds?.length || body.reaction || body.endLocator || body.quote) {
        throw badRequest('A private Siri note needs text at one listening place.');
      }
    }
    if (body.clientId) {
      const existing = commentByClientId(ctx.db, user.id, body.clientId);
      if (existing) {
        // A retry returns the comment it created; it never brings a deleted one back or makes a second.
        if (existing.deleted_at !== null) throw conflict('That comment was deleted.');
        if (existing.book_id !== book.id) throw conflict('That client id belongs to a comment on another book.');
        if (existing.visibility !== (body.visibility ?? 'club')) throw conflict('That client id belongs to a comment with different visibility.');
        if (existing.visibility === 'private') reply.header('Cache-Control', 'private, no-store');
        return reply.code(200).send(toCommentView(existing, true, null, null, mediaForComment(ctx.db, existing.id), user.id));
      }
    }
    // A replay of a committed note succeeds even if background playback has since changed the place.
    if (privateOnly) {
      const progress = progressFor(ctx.db, user.id, book.id);
      const saved = AudioLocatorSchema.safeParse(fromJson<unknown>(progress?.locator_json ?? 'null', null));
      if (progress?.edition_id !== body.editionId || !saved.success || body.locator.kind !== 'audio'
        || saved.data.track !== body.locator.track || saved.data.ms !== body.locator.ms) {
        throw conflict('Listening place has not synced.', 'place_unavailable');
      }
    }
    const edition = requireReadyEdition(book, body.editionId, ctx);
    if (body.endLocator && body.endLocator.kind !== body.locator.kind) throw badRequest('A comment range must stay in one format.');
    const t = tFor(edition, body.locator);
    const rawEndT = body.endLocator ? tFor(edition, body.endLocator) : null;
    const endT = rawEndT !== null && rawEndT >= t ? rawEndT : null;
    const hasMedia = (body.mediaIds?.length ?? 0) > 0;
    // Media alone still needs a non-null `text` for the database's own invariant (CHECK: text or
    // reaction); never shown, since hasText and the UI both read an empty string as none (D140).
    const text = body.text && body.text.length > 0 ? body.text : hasMedia ? '' : null;
    const gate = gateFor(ctx.db, book);
    const place = { user_id: user.id, edition_id: edition.id, locator_json: toJson(body.locator), end_locator_json: body.endLocator ? toJson(body.endLocator) : null, t, end_t: endT };
    // One step: a note claiming media that turns out to be someone else's, or already spent,
    // must never leave a media-less note behind it.
    const id = ctx.db.tx(() => {
      const created = insertComment(ctx.db, {
        bookId: book.id,
        userId: user.id,
        editionId: edition.id,
        kind: edition.kind,
        locator: body.locator,
        endLocator: body.endLocator ?? null,
        t,
        endT,
        quote: body.quote?.trim() ? body.quote.trim() : null,
        text,
        reaction: body.reaction ?? null,
        clientId: body.clientId ?? null,
        visibility: body.visibility,
        // Words or media written from further on wait for it too (D69), unless their writer says
        // they are only about this passage; a reaction alone says nothing more.
        horizon: (!body.text && !hasMedia) || body.aboutHere ? null : writerHorizon(ctx.db, gate, book, user.id, place),
      });
      if (privateOnly) {
        const note = commentById(ctx.db, created);
        // Roll back if a partial deployment accepts the field but fails to store it (D349).
        if (!note || note.visibility !== 'private') throw notFound('Private notes are unavailable.');
      }
      claimMedia(ctx, book.id, user.id, created, body.mediaIds, body.visibility === 'private');
      return created;
    });
    const comment = commentById(ctx.db, id)!;
    const media = mediaForComment(ctx.db, id);
    for (const m of media) scheduleVoiceTranscription(ctx, book.id, m);
    // Each member gets the version they are allowed to see.
    publishComment(ctx, book, gate, comment, media);
    // The writer's own view: with where friends must have read to before its words reach them.
    if (comment.visibility === 'private') reply.header('Cache-Control', 'private, no-store');
    return reply.code(201).send(gate.view(comment, user.id, readingOf(ctx.db, user.id, book.id), media));
  };
  app.post<{ Params: { bookId: string } }>('/api/books/:bookId/comments', async (request, reply) => createComment(request, reply));
  // A distinct path prevents an older server from dropping visibility and publishing a note (D349).
  const privateNotes = '/api/books/:bookId/comments/private';
  app.get<{ Params: { bookId: string } }>(privateNotes, async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const user = requireUser(request);
    requireBook(ctx.db, parse(IdSchema, request.params.bookId), user.id);
    if (!PRIVATE_NOTES_AVAILABLE) throw notFound('Private notes are unavailable.');
    if (request.headers[EXPECTED_USER_HEADER] !== user.id) throw conflict('Sign-in required.', 'session_changed');
    return { visibility: 'private' };
  });
  app.post<{ Params: { bookId: string } }>(privateNotes, async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    return createComment(request, reply, true);
  });

  app.post<{ Params: { commentId: string } }>('/api/comments/:commentId/share', async (request, reply): Promise<CommentView> => {
    reply.header('Cache-Control', 'private, no-store');
    const user = requireUser(request);
    const { book, comment } = requireComment(ctx.db, parse(IdSchema, request.params.commentId), user.id);
    if (comment.user_id !== user.id || comment.parent_id) throw notFound('Comment not found.');
    const changed = ctx.db.tx(() => {
      if (!shareComment(ctx.db, comment.id, user.id)) return false;
      if (ctx.config.TRANSCRIBE_COMMAND) {
        for (const m of mediaForComment(ctx.db, comment.id)) {
          if (m.kind === 'voice' && m.status === 'ready' && m.original_blob_id && m.transcript_status === 'none') {
            setMediaTranscript(ctx.db, m.id, null, 'queued');
          }
        }
      }
      return true;
    });
    const shared = commentById(ctx.db, comment.id)!;
    const media = mediaForComment(ctx.db, shared.id);
    const gate = gateFor(ctx.db, book);
    if (changed) {
      for (const m of media) scheduleVoiceTranscription(ctx, book.id, m);
      publishComment(ctx, book, gate, shared, media);
    }
    return { ...gate.view(shared, user.id, readingOf(ctx.db, user.id, book.id), media), visibility: 'club' };
  });

  /**
   * Try a voice note's failed transcode again (D359), from the stored original and with no new
   * recording. Only its writer may; a note that is fine, or has used its tries, says so (409). Runs
   * inline, as the upload did (D142): the answer is the note as it now stands.
   */
  app.post<{ Params: { mediaId: string } }>('/api/notes-media/:mediaId/retry', async (request, reply): Promise<CommentView> => {
    reply.header('Cache-Control', 'private, no-store');
    const user = requireUser(request);
    const media = commentMediaById(ctx.db, parse(IdSchema, request.params.mediaId));
    if (!media || media.user_id !== user.id || media.kind !== 'voice' || !media.comment_id) throw notFound('Upload not found.');
    const { book, comment } = requireComment(ctx.db, media.comment_id, user.id);
    if (comment.user_id !== user.id) throw notFound('Upload not found.');
    if (media.transcode_error === null) throw conflict('That recording has nothing to try again.', 'nothing_to_retry');
    if (media.transcode_retries >= LIMITS.voiceTranscodeRetries) throw conflict('That recording has been tried as often as it can be.', 'retries_spent');
    const outcome = await retryVoiceTranscode(ctx, media);
    if (outcome === 'busy') throw conflict('That recording is already being tried again.', 'busy');
    if (outcome === 'refused') throw conflict('That recording has nothing to try again.', 'nothing_to_retry');
    const fresh = commentById(ctx.db, comment.id)!;
    const all = mediaForComment(ctx.db, fresh.id);
    const gate = gateFor(ctx.db, book);
    if (outcome === 'healed') {
      for (const m of all) scheduleVoiceTranscription(ctx, book.id, m);
      publishComment(ctx, book, gate, fresh, all);
    }
    return gate.view(fresh, user.id, readingOf(ctx.db, user.id, book.id), all);
  });

  /**
   * Answer a note (D48). A reply sits at the note's place, and waits as well for where its writer
   * had read to (D69): a friend far ahead answers an early note without the later chapters
   * reaching those who have read only that far. You can only answer a note you can read, and
   * answering a reply answers its note.
   */
  app.post<{ Params: { commentId: string } }>('/api/comments/:commentId/replies', async (request, reply) => {
    const user = requireUser(request);
    const access = requireComment(ctx.db, parse(IdSchema, request.params.commentId), user.id);
    if (access.comment.visibility === 'private') throw forbidden('Share this note before replying.');
    const body = parse(CreateReplyBodySchema, request.body);
    const book = access.book;
    if (body.clientId) {
      const existing = commentByClientId(ctx.db, user.id, body.clientId);
      if (existing) {
        if (existing.deleted_at !== null) throw conflict('That reply was deleted.');
        if (existing.book_id !== book.id) throw conflict('That client id belongs to a comment on another book.');
        return reply.code(200).send(toCommentView(existing, true, null, null, mediaForComment(ctx.db, existing.id), user.id));
      }
    }
    const root = access.comment.parent_id ? commentById(ctx.db, access.comment.parent_id) : access.comment;
    if (!root || commentBlocked(ctx.db, access.comment, user.id)) throw notFound('That note is gone.');
    const gate = gateFor(ctx.db, book);
    if (!gate.isOpen(root, user.id, readingOf(ctx.db, user.id, book.id))) throw forbidden('Read this far first: the note is ahead of you.');
    const hasMedia = (body.mediaIds?.length ?? 0) > 0;
    const text = body.text && body.text.length > 0 ? body.text : hasMedia ? '' : null;
    const id = ctx.db.tx(() => {
      const created = insertComment(ctx.db, {
        bookId: book.id,
        userId: user.id,
        editionId: root.edition_id,
        kind: root.kind,
        locator: fromJson<Locator>(root.locator_json, { kind: 'epub', section: 0, offset: 0 }),
        endLocator: root.end_locator_json ? fromJson<Locator>(root.end_locator_json, { kind: 'epub', section: 0, offset: 0 }) : null,
        t: root.t,
        endT: root.end_t,
        quote: null,
        text,
        reaction: body.reaction ?? null,
        clientId: body.clientId ?? null,
        parentId: root.id,
        // Only about the note's passage, its writer says: it opens with the note (D69).
        horizon: body.aboutHere ? null : writerHorizon(ctx.db, gate, book, user.id, root),
      });
      claimMedia(ctx, book.id, user.id, created, body.mediaIds);
      return created;
    });
    const created = commentById(ctx.db, id)!;
    const media = mediaForComment(ctx.db, id);
    for (const m of media) scheduleVoiceTranscription(ctx, book.id, m);
    publishComment(ctx, book, gate, created, media);
    notifyReply(ctx, book, root, created);
    return reply.code(201).send(gate.view(created, user.id, readingOf(ctx.db, user.id, book.id), media));
  });

  app.delete<{ Params: { commentId: string } }>('/api/comments/:commentId', async (request, reply) => {
    const user = requireUser(request);
    const access = requireComment(ctx.db, parse(IdSchema, request.params.commentId), user.id);
    if (access.comment.user_id !== user.id && access.membership.role !== 'owner') throw forbidden('You can only delete your own comments.');
    softDeleteComment(ctx.db, access.comment.id);
    // Its media goes with it (D140): a deleted note keeps no bytes, even as a placeholder.
    await deleteMediaOf(ctx, access.comment.id);
    const book = access.book;
    const gone = (comment: Pick<CommentRow, 'id' | 'user_id' | 'parent_id' | 'visibility'>) => ctx.hub.publish(book.club_id, (viewerId) => (
      !commentVisibleTo(comment, viewerId) || commentBlocked(ctx.db, comment, viewerId) ? null : { type: 'comment:deleted', clubId: book.club_id, bookId: book.id, commentId: comment.id }
    ));
    const placeholder = (id: string) => {
      const kept = commentPlaceholder(ctx.db, id);
      if (!kept) return false;
      const gate = gateFor(ctx.db, book);
      publishComment(ctx, book, gate, kept, []);
      return true;
    };
    const parentId = access.comment.parent_id;
    // A note with replies stays for them, without its words; a reply that was the last one under a
    // deleted note takes the note's placeholder with it.
    if (parentId === null) {
      if (!placeholder(access.comment.id)) gone(access.comment);
    } else {
      gone(access.comment);
      if (!commentById(ctx.db, parentId) && !commentPlaceholder(ctx.db, parentId)) {
        const root = ctx.db.get<Pick<CommentRow, 'id' | 'user_id' | 'parent_id' | 'visibility'>>('SELECT id, user_id, parent_id, visibility FROM comments WHERE id = ?', [parentId]);
        if (root) gone(root);
      }
    }
    return reply.code(204).send();
  });
}
