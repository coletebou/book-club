import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BookDetail, ClubDetail, CommentView, UploadedNoteMedia } from '@bookclub/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ffmpegAvailable } from '../src/services/note-media';
import { FIXTURES, type Client, type TestApp, ALICE_EPUB, bookDetail, closeApp, fileFrom, joinClub, makeTestApp, openSocket, readEpubTo, setupOwner, uploadBook, uploadNoteMedia } from './helpers';

/**
 * A voice note whose transcode failed (D359): the writer is told why and may try again from the
 * stored original, a bounded number of times, with no new recording.
 */

const GOOD_VOICE = path.join(FIXTURES, 'audio/synthetic/01 - The Beginning.mp3');

/** An MP3 tag followed by noise: it passes the content sniff, and no decoder can open it. */
function unreadableVoice(): Uint8Array {
  const bytes = new Uint8Array(20_010);
  bytes.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
  let state = 5;
  for (let i = 10; i < bytes.length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    bytes[i] = (state >> 16) & 0xff;
  }
  return bytes;
}

describe.skipIf(!ffmpegAvailable())('voice note transcode failure and retry (D359)', () => {
  let app: TestApp;
  let club: ClubDetail;
  let owner: Client;
  let author: Client;
  let friend: Client;
  let book: BookDetail;
  let scratch: string;
  let recogniserLog: string;
  const comments = () => `/api/books/${book.id}/comments`;
  const at = (section: number, offset = 0) => ({ kind: 'epub', section, offset });
  const post = (caller: Client, body: Record<string, unknown>) =>
    caller.json<CommentView>(caller.post(comments(), { editionId: book.editions[0]!.id, locator: at(3, 10), aboutHere: true, ...body }), 201);
  const view = async (caller: Client, id: string) => (await caller.json<CommentView[]>(caller.post(`${comments()}/view`, {}), 200)).find((c) => c.id === id)!;
  const voiceNote = async (caller: Client, bytes: Uint8Array, extra: Record<string, unknown> = {}) => {
    const media = (await uploadNoteMedia(caller, book.id, 'voice', bytes, 'memo.mp3', 'audio/mpeg')).json<UploadedNoteMedia>();
    expect(media.status).toBe('ready');
    return post(caller, { mediaIds: [media.id], ...extra });
  };
  const mediaOf = (c: CommentView) => (c.hidden ? undefined : c.media?.[0]);
  const retry = (caller: Client, mediaId: string) => caller.post(`/api/notes-media/${mediaId}/retry`, {});
  const errorOf = (res: { json<T>(): T }) => res.json<{ error: { code: string } }>().error.code;

  beforeAll(async () => {
    scratch = mkdtempSync(path.join(tmpdir(), 'bookclub-transcode-retry-'));
    recogniserLog = path.join(scratch, 'calls');
    writeFileSync(recogniserLog, '');
    const recogniser = path.join(scratch, 'recogniser.cjs');
    writeFileSync(
      recogniser,
      `const fs = require('node:fs');
fs.appendFileSync(process.argv[2], 'transcribed\\n');
fs.writeFileSync(process.argv[process.argv.indexOf('--out') + 1], JSON.stringify({ tracks: [{ words: [[0, 100, 'Purple'], [100, 200, 'memo']] }] }));`,
    );
    app = await makeTestApp({ TRANSCRIBE_COMMAND: `${process.execPath} ${recogniser} ${recogniserLog}` });
    ({ club, owner } = await setupOwner(app));
    author = await joinClub(app, club, 'Note author');
    friend = await joinClub(app, club, 'Friend');
    const { bookId } = await uploadBook(owner, club.id, 'epub', [fileFrom(ALICE_EPUB, 'main', 'application/epub+zip')], { title: 'Alice', author: 'Lewis Carroll' });
    await app.settle();
    book = await bookDetail(owner, bookId);
    await readEpubTo(friend, book, 0.9);
  });

  afterAll(async () => {
    if (app) await closeApp(app);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  it('tells the writer why a recording could not be prepared, still plays it, and tells nobody else', async () => {
    const note = await voiceNote(author, unreadableVoice());
    expect(mediaOf(note)).toMatchObject({ kind: 'voice', status: 'ready', mime: null, transcriptStatus: 'none', transcodeError: 'unreadable', transcodeRetriesLeft: 3 });
    expect((await author.get(mediaOf(note)!.url!)).statusCode).toBe(200);
    await app.settle();
    const seenByFriend = await view(friend, note.id);
    expect(seenByFriend).toMatchObject({ hidden: false });
    expect(mediaOf(seenByFriend)).toMatchObject({ kind: 'voice', status: 'ready' });
    expect(mediaOf(seenByFriend)).not.toHaveProperty('transcodeError');
    expect(mediaOf(seenByFriend)).not.toHaveProperty('transcodeRetriesLeft');
    expect(JSON.stringify(await author.get(comments()).then((r) => r.json()))).not.toContain('Invalid data');
  });

  it('a good recording carries no failure and offers nothing to retry', async () => {
    const note = await voiceNote(author, readFileSync(GOOD_VOICE), { locator: at(3, 11) });
    expect(mediaOf(note)).toMatchObject({ mime: 'audio/mp4', transcodeError: null, transcodeRetriesLeft: 0 });
    const res = await retry(author, mediaOf(note)!.id);
    expect(res.statusCode).toBe(409);
    expect(errorOf(res)).toBe('nothing_to_retry');
  });

  it('only the writer may retry; a file that still cannot be read spends a try and stops after three', async () => {
    const note = await voiceNote(author, unreadableVoice(), { locator: at(3, 12) });
    const id = mediaOf(note)!.id;
    for (const other of [friend, owner]) expect((await retry(other, id)).statusCode).toBe(404);
    expect((await retry(author, '0000000000000000')).statusCode).toBe(404);
    const left: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await retry(author, id);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const m = mediaOf(res.json<CommentView>())!;
      expect(m).toMatchObject({ transcodeError: 'unreadable' });
      left.push(m.transcodeRetriesLeft);
    }
    expect(left).toEqual([2, 1, 0]);
    const spent = await retry(author, id);
    expect(spent.statusCode).toBe(409);
    expect(errorOf(spent)).toBe('retries_spent');
    expect(mediaOf(await view(author, note.id))).toMatchObject({ transcodeError: 'unreadable', transcodeRetriesLeft: 0 });
  });

  it('a failure that was only the tool being out of reach heals on retry from the stored original, and the transcript follows', async () => {
    await app.settle();
    const before = readFileSync(recogniserLog, 'utf8');
    const realPath = process.env.PATH;
    let note: CommentView;
    try {
      process.env.PATH = scratch;
      note = await voiceNote(author, readFileSync(GOOD_VOICE), { locator: at(3, 13) });
    } finally {
      process.env.PATH = realPath;
    }
    await app.settle();
    expect(mediaOf(note)).toMatchObject({ mime: null, transcriptStatus: 'none', transcodeError: 'unavailable', transcodeRetriesLeft: 3 });
    expect(readFileSync(recogniserLog, 'utf8')).toBe(before);

    const socket = await openSocket(app, friend);
    try {
      socket.send({ type: 'subscribe', clubId: club.id });
      await socket.next('presence');
      const res = await retry(author, mediaOf(note)!.id);
      expect(res.statusCode).toBe(200);
      const healed = mediaOf(res.json<CommentView>())!;
      expect(healed).toMatchObject({ status: 'ready', mime: 'audio/mp4', transcodeError: null, transcodeRetriesLeft: 0, transcriptStatus: 'queued' });
      expect(healed.durationMs).toBeGreaterThan(0);
      const played = await author.get(healed.url!);
      expect(played.statusCode).toBe(200);
      expect(played.headers['content-type']).toContain('audio/mp4');
      await app.settle();
      const done = await socket.next('comment:new', (event) => event.comment.id === note.id && !event.comment.hidden && event.comment.media?.[0]?.transcriptStatus === 'ready');
      const seen = done.comment.hidden ? null : done.comment.media?.[0];
      expect(seen).toMatchObject({ transcript: 'Purple memo' });
      expect(seen).not.toHaveProperty('transcodeError');
    } finally {
      await socket.close();
    }
    expect(readFileSync(recogniserLog, 'utf8')).toBe(`${before}transcribed\n`);
    expect(mediaOf(await view(author, note.id))).toMatchObject({ mime: 'audio/mp4', transcript: 'Purple memo', transcodeError: null });
  });

  it('a private note heals too, and its transcript waits until the writer shares it', async () => {
    await app.settle();
    const before = readFileSync(recogniserLog, 'utf8');
    const realPath = process.env.PATH;
    let note: CommentView;
    try {
      process.env.PATH = scratch;
      note = await voiceNote(author, readFileSync(GOOD_VOICE), { locator: at(3, 14), visibility: 'private' });
    } finally {
      process.env.PATH = realPath;
    }
    expect(mediaOf(note)).toMatchObject({ transcodeError: 'unavailable' });
    const res = await retry(author, mediaOf(note)!.id);
    expect(res.statusCode).toBe(200);
    expect(mediaOf(res.json<CommentView>())).toMatchObject({ mime: 'audio/mp4', transcodeError: null, transcriptStatus: 'none' });
    await app.settle();
    expect(readFileSync(recogniserLog, 'utf8')).toBe(before);
    expect((await retry(friend, mediaOf(note)!.id)).statusCode).toBe(404);
    const shared = await author.json<CommentView>(author.post(`/api/comments/${note.id}/share`, {}), 200);
    expect(mediaOf(shared)).toMatchObject({ transcriptStatus: 'queued' });
    await app.settle();
    expect(readFileSync(recogniserLog, 'utf8')).toBe(`${before}transcribed\n`);
  });

  it('a deleted note has nothing left to retry', async () => {
    const note = await voiceNote(author, unreadableVoice(), { locator: at(3, 15) });
    const id = mediaOf(note)!.id;
    expect((await retry(author, id)).statusCode).toBe(200);
    expect((await author.delete(`/api/comments/${note.id}`)).statusCode).toBe(204);
    const gone = await retry(author, id);
    expect(gone.statusCode).toBe(404);
    expect(errorOf(gone)).toBe('not_found');
  });

  it('two tries pressed together run once: the second is told it is busy and spends no try', async () => {
    const note = await voiceNote(author, unreadableVoice(), { locator: at(3, 17) });
    const id = mediaOf(note)!.id;
    // A stand-in ffmpeg that takes a second and fails, so the two requests are certain to overlap.
    const slow = path.join(scratch, 'slow-bin');
    mkdirSync(slow, { recursive: true });
    writeFileSync(path.join(slow, 'ffmpeg'), '#!/bin/sh\nsleep 1\nexit 1\n');
    chmodSync(path.join(slow, 'ffmpeg'), 0o755);
    const realPath = process.env.PATH;
    let results;
    try {
      process.env.PATH = `${slow}${path.delimiter}${realPath}`;
      results = await Promise.all([retry(author, id), retry(author, id)]);
    } finally {
      process.env.PATH = realPath;
    }
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const busy = results.find((r) => r.statusCode === 409)!;
    expect(errorOf(busy)).toBe('busy');
    const ran = results.find((r) => r.statusCode === 200)!;
    expect(mediaOf(ran.json<CommentView>())).toMatchObject({ transcodeError: 'unreadable', transcodeRetriesLeft: 2 });
    expect(mediaOf(await view(author, note.id))).toMatchObject({ transcodeError: 'unreadable', transcodeRetriesLeft: 2 });
  });

  it('a writer who has left the club cannot retry, and gets the same answer as a stranger', async () => {
    const leaver = await joinClub(app, club, 'Leaver');
    await readEpubTo(leaver, book, 0.9);
    const note = await voiceNote(leaver, unreadableVoice(), { locator: at(3, 18) });
    const id = mediaOf(note)!.id;
    const { user } = await leaver.json<{ user: { id: string } }>(leaver.get('/api/me'), 200);
    expect((await owner.delete(`/api/clubs/${club.id}/members/${user.id}`)).statusCode).toBe(204);
    const res = await retry(leaver, id);
    expect(res.statusCode).toBe(404);
    expect(errorOf(res)).toBe('not_found');
    expect(errorOf(await retry(friend, id))).toBe('not_found');
    // Nothing was spent: the row still has all its tries.
    expect(app.ctx.db.get<{ transcode_retries: number }>('SELECT transcode_retries FROM comment_media WHERE id = ?', [id])?.transcode_retries).toBe(0);
  });

  it('a shared note whose transcript failed on the original gets a new one once the recording is healed', async () => {
    await app.settle();
    const before = readFileSync(recogniserLog, 'utf8');
    const realPath = process.env.PATH;
    let note: CommentView;
    try {
      process.env.PATH = scratch;
      note = await voiceNote(author, readFileSync(GOOD_VOICE), { locator: at(3, 19) });
    } finally {
      process.env.PATH = realPath;
    }
    const id = mediaOf(note)!.id;
    // An attempt on the original (a share of a private note, say) that did not succeed.
    app.ctx.db.exec("UPDATE comment_media SET transcript_status = 'failed' WHERE id = ?", [id]);
    const res = await retry(author, id);
    expect(res.statusCode).toBe(200);
    expect(mediaOf(res.json<CommentView>())).toMatchObject({ mime: 'audio/mp4', transcodeError: null, transcriptStatus: 'queued' });
    await app.settle();
    expect(readFileSync(recogniserLog, 'utf8')).toBe(`${before}transcribed\n`);
    expect(mediaOf(await view(author, note.id))).toMatchObject({ transcriptStatus: 'ready', transcript: 'Purple memo' });
  });

  it('a private note whose length was unknown when it was posted is held to the private cap when it heals', async () => {
    // Two minutes and five seconds of silence: over a private note's limit, and no tool is needed to know it.
    const long = path.join(scratch, 'long.mp3');
    expect(spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '125', '-b:a', '8k', long]).status).toBe(0);
    const realPath = process.env.PATH;
    let note: CommentView;
    try {
      process.env.PATH = scratch;
      note = await voiceNote(author, readFileSync(long), { locator: at(3, 21) });
    } finally {
      process.env.PATH = realPath;
    }
    const id = mediaOf(note)!.id;
    expect(mediaOf(note)).toMatchObject({ transcodeError: 'unavailable' });
    // The state the review described: the file's length was not read, and the note is then private.
    app.ctx.db.exec('UPDATE comment_media SET duration_ms = NULL WHERE id = ?', [id]);
    app.ctx.db.exec("UPDATE comments SET visibility = 'private' WHERE id = ?", [note.id]);
    const res = await retry(author, id);
    expect(res.statusCode).toBe(200);
    expect(mediaOf(res.json<CommentView>())).toMatchObject({ mime: null, transcodeError: 'other', transcodeRetriesLeft: 2 });
  });

  it('serves a recording that is played as recorded under a real audio type, never audio/*', async () => {
    const note = await voiceNote(author, unreadableVoice(), { locator: at(3, 20) });
    const media = mediaOf(note)!;
    const served = await author.get(media.url!);
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toBe('audio/mpeg');
    // A recording stored by a deploy before this change carries the wildcard on its blob row.
    app.ctx.db.exec("UPDATE blobs SET mime = 'audio/*' WHERE id = (SELECT original_blob_id FROM comment_media WHERE id = ?)", [media.id]);
    const old = await author.get(media.url!);
    expect(old.statusCode).toBe(200);
    expect(old.headers['content-type']).toBe('audio/mpeg');
  });

  it('answers 404, not 500, when the file of a recording stored as audio/* is gone, and only to someone signed in', async () => {
    // Bytes of its own: recordings with the same content share one stored file.
    const bytes = unreadableVoice();
    bytes.set([0, 0, 0, 0], bytes.length - 4);
    const media = mediaOf(await voiceNote(author, bytes, { locator: at(3, 22) }))!;
    const blobId = app.ctx.db.get<{ original_blob_id: string }>('SELECT original_blob_id FROM comment_media WHERE id = ?', [media.id])!.original_blob_id;
    app.ctx.db.exec("UPDATE blobs SET mime = 'audio/*' WHERE id = ?", [blobId]);
    expect((await author.get(media.url!)).statusCode).toBe(200);
    rmSync(app.ctx.storage.blobPath(blobId));
    const gone = await author.get(media.url!);
    expect(gone.statusCode).toBe(404);
    expect(errorOf(gone)).toBe('not_found');
    expect((await app.client().get(media.url!)).statusCode).toBe(401);
  });

  it('a reply is retried the same way as a note', async () => {
    const parent = await post(author, { text: 'a question', locator: at(3, 16) });
    const media = (await uploadNoteMedia(author, book.id, 'voice', unreadableVoice(), 'memo.mp3', 'audio/mpeg')).json<UploadedNoteMedia>();
    const reply = await author.json<CommentView>(author.post(`/api/comments/${parent.id}/replies`, { mediaIds: [media.id] }), 201);
    expect(mediaOf(reply)).toMatchObject({ transcodeError: 'unreadable', transcodeRetriesLeft: 3 });
    const res = await retry(author, media.id);
    expect(res.statusCode).toBe(200);
    expect(mediaOf(res.json<CommentView>())).toMatchObject({ transcodeError: 'unreadable', transcodeRetriesLeft: 2 });
  });
});
