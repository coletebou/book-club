import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BookDetail, ClubDetail, CommentView, SessionInfo, UploadedNoteMedia } from '@bookclub/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ALICE_EPUB, FIXTURES, type Client, type TestApp, bookDetail, closeApp, fileFrom, joinClub, makeTestApp, openSocket, readEpubTo, setupOwner, uploadBook, uploadNoteMedia } from './helpers';

let app: TestApp;
let club: ClubDetail;
let owner: Client;
let author: Client;
let reader: Client;
let book: BookDetail;
let scratch: string;
let recogniserLog: string;
const comments = () => `/api/books/${book.id}/comments`;
const at = (section: number, offset = 0) => ({ kind: 'epub', section, offset });
const post = (caller: Client, body: Record<string, unknown>) => caller.json<CommentView>(caller.post(comments(), {
  editionId: book.editions[0]!.id, locator: at(3, 10), aboutHere: true, ...body,
}), 201);
const list = (caller: Client, mine = true) => caller.json<CommentView[]>(mine ? caller.post(`${comments()}/view`, {}) : caller.get(comments()), 200);

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), 'bookclub-private-notes-'));
  recogniserLog = path.join(scratch, 'calls');
  writeFileSync(recogniserLog, '');
  const recogniser = path.join(scratch, 'recogniser.cjs');
  writeFileSync(recogniser, `const fs = require('node:fs');
fs.appendFileSync(process.argv[2], 'transcribed\\n');
fs.writeFileSync(process.argv[process.argv.indexOf('--out') + 1], JSON.stringify({ tracks: [{ words: [[0, 100, 'Purple'], [100, 200, 'memo']] }] }));`);
  app = await makeTestApp({ TRANSCRIBE_COMMAND: `${process.execPath} ${recogniser} ${recogniserLog}` });
  ({ club, owner } = await setupOwner(app));
  author = await joinClub(app, club, 'Note author');
  reader = await joinClub(app, club, 'Friend');
  const { bookId } = await uploadBook(owner, club.id, 'epub', [fileFrom(ALICE_EPUB, 'main', 'application/epub+zip')], { title: 'Alice', author: 'Lewis Carroll' });
  await app.settle();
  book = await bookDetail(owner, bookId);
});

afterAll(async () => {
  if (app) await closeApp(app);
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

it('filters private text before listing, broadcasting, revealing, searching, reporting or notifying', async () => {
  const session = await author.get('/api/session?privateNotes=1');
  expect(session.json<SessionInfo>().privateNotes).toBe(true);
  expect(session.headers['cache-control']).toBe('private, no-store');
  const socket = await openSocket(app, reader);
  try {
    socket.send({ type: 'subscribe', clubId: club.id });
    await socket.next('presence');
    const privateNote = await post(author, { text: 'maypole private observation', locator: at(3, 20), visibility: 'private' });
    const shared = await post(author, { text: 'maypole shared observation', locator: at(3, 21) });
    expect(privateNote).toMatchObject({ visibility: 'private', hidden: false });
    expect((await socket.next('comment:new', (event) => event.comment.id === shared.id)).comment.hidden).toBe(true);
    expect(await socket.quiet('comment:new', (event) => event.comment.id === privateNote.id, 0)).toBe(true);
    const authorList = await author.post(`${comments()}/view`, {});
    expect(authorList.headers['cache-control']).toBe('private, no-store');
    expect(authorList.json<CommentView[]>().map(({ id }) => id)).toContain(privateNote.id);
    expect((await list(author, false)).map(({ id }) => id)).not.toContain(privateNote.id);
    const detail = await bookDetail(owner, book.id);
    expect(detail.commentCount - book.commentCount).toBe(1);
    const places = `?edition=${book.editions[0]!.id}&section=3&from=0&to=100`;
    const nearby = await reader.get(`/api/books/${book.id}/places${places}`);
    expect(nearby.statusCode, nearby.body).toBe(200);
    expect(nearby.body).not.toContain(privateNote.id);
    expect(nearby.body).toContain(shared.id);
    for (const other of [owner, reader]) {
      const ids = (await list(other)).map(({ id }) => id);
      expect(ids).toContain(shared.id);
      expect(ids).not.toContain(privateNote.id);
      expect((await other.post(`/api/comments/${privateNote.id}/share`, {})).statusCode).toBe(404);
      expect((await other.post(`/api/comments/${privateNote.id}/replies`, { text: 'Probe' })).statusCode).toBe(404);
      expect((await other.delete(`/api/comments/${privateNote.id}`)).statusCode).toBe(404);
      expect((await other.post(`/api/clubs/${club.id}/reports`, { kind: 'comment', targetId: privateNote.id, reason: 'spam' })).statusCode).toBe(404);
    }
    const { user } = await author.json<SessionInfo>(author.get('/api/session'), 200);
    const { user: friend } = await reader.json<SessionInfo>(reader.get('/api/session'), 200);
    // Even a stale reference cannot expose a private note through the bell or unread count.
    app.ctx.db.exec("INSERT INTO notifications (id, user_id, kind, book_id, comment_id, actor_id, created_at) VALUES (?, ?, 'reached', ?, ?, ?, ?)",
      ['stale_private', friend!.id, book.id, privateNote.id, user!.id, Date.now()]);
    const bell = await reader.get('/api/notifications');
    expect(bell.statusCode).toBe(200);
    expect(bell.json()).toMatchObject({ unread: 0, items: [] });
    await readEpubTo(reader, book, 0.9);
    expect((await list(reader)).find(({ id }) => id === shared.id)).toMatchObject({ hidden: false });
    const reached = await author.get('/api/notifications');
    expect(reached.body).toContain(shared.id);
    expect(reached.body).not.toContain(privateNote.id);
    expect(reached.json()).toMatchObject({ unread: 1, items: [{ count: 1 }] });
    expect((await owner.get(`/api/clubs/${club.id}/reports`)).body).not.toContain(privateNote.id);
    const search = (caller: Client) => caller.json<{ results: { id: string }[] }>(caller.post(`/api/clubs/${club.id}/search`, { query: 'maypole' }), 200);
    expect((await search(author)).results.map(({ id }) => id)).toEqual(expect.arrayContaining([privateNote.id, shared.id]));
    expect((await search(reader)).results.map(({ id }) => id)).toEqual([shared.id]);
    const gone = await author.delete(`/api/comments/${privateNote.id}`);
    expect(gone.statusCode).toBe(204);
    expect(await socket.quiet('comment:deleted', (event) => event.commentId === privateNote.id)).toBe(true);
  } finally {
    await socket.close();
  }
});

it('author-only sharing of a voice memo keeps the spoiler gate and starts one transcript', async () => {
  const ahead = await joinClub(app, club, 'Ahead');
  const behind = await joinClub(app, club, 'Behind');
  await readEpubTo(ahead, book, 0.9);
  const blob = readFileSync(path.join(FIXTURES, 'audio/synthetic/01 - The Beginning.mp3'));
  const media = (await uploadNoteMedia(author, book.id, 'voice', blob, 'memo.mp3', 'audio/mpeg')).json<UploadedNoteMedia>();
  expect(media).toMatchObject({ kind: 'voice', status: 'ready' });
  const body = { editionId: book.editions[0]!.id, locator: at(3, 10), visibility: 'private', mediaIds: [media.id], clientId: 'private_memo_1' };
  const voice = await post(author, body);
  expect(await author.json(author.post(comments(), body), 200)).toMatchObject({ id: voice.id, visibility: 'private' });
  expect((await author.post(comments(), { ...body, visibility: 'club' })).statusCode).toBe(409);
  const url = `/media/notes/${media.id}/file`;
  await app.settle();
  expect(readFileSync(recogniserLog, 'utf8')).toBe('');
  expect(voice.media?.[0]).toMatchObject({ kind: 'voice', transcriptStatus: 'none' });
  expect(voice.hidden ? null : voice.media?.[0]?.durationMs).toBeGreaterThan(0);
  const playback = await author.get(url);
  expect(playback.statusCode).toBe(200);
  expect(playback.headers['cache-control']).toMatch(/private.*no-store/);
  for (const other of [owner, ahead, behind]) {
    expect((await other.get(url)).statusCode).toBe(404);
    expect((await other.get(`/media/notes/${media.id}/poster`)).statusCode).toBe(404);
    expect((await list(other)).map(({ id }) => id)).not.toContain(voice.id);
  }
  const shareUrl = `/api/comments/${voice.id}/share`;
  expect((await owner.post(shareUrl, {})).statusCode).toBe(404);
  const shared = await author.json<CommentView>(author.post(shareUrl, {}), 200);
  expect(shared).toMatchObject({ id: voice.id, visibility: 'club', locator: voice.locator, media: [{ transcriptStatus: 'queued' }] });
  expect((await list(behind)).find(({ id }) => id === voice.id)).toMatchObject({ hidden: true });
  expect((await behind.get(url)).statusCode).toBeGreaterThanOrEqual(400);
  await app.settle();
  expect((await list(ahead)).find(({ id }) => id === voice.id)).toMatchObject({ hidden: false, media: [{ transcript: 'Purple memo', transcriptStatus: 'ready' }] });
  expect((await ahead.get(url)).statusCode).toBe(200);
  expect(await author.json(author.post(shareUrl, {}), 200)).toMatchObject({ id: voice.id, visibility: 'club' });
  expect((await author.post(comments(), body)).statusCode).toBe(409);
  expect(await author.json(author.post(comments(), { ...body, visibility: 'club' }), 200)).toMatchObject({ id: voice.id });
  await app.settle();
  expect(readFileSync(recogniserLog, 'utf8')).toBe('transcribed\n');
  expect((await list(ahead)).map(({ id }) => id)).toContain(voice.id);
});
