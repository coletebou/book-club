import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BookDetail, ClubDetail, CommentView, UploadedNoteMedia } from '@bookclub/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/context';
import { encodeVoice, ffmpegAvailable } from '../src/services/note-media';
import { ALICE_EPUB, type Client, type TestApp, bookDetail, closeApp, fileFrom, joinClub, makeTestApp, setupOwner, uploadBook, uploadNoteMedia } from './helpers';

/**
 * Untrusted-upload hardening for a voice note's playback copy (Q4-10). The recipe chat voice
 * always had (format and protocol whitelists, first audio stream only, no container metadata or
 * chapters, an output bound) holds for a note's upload and its retry too, and a file that lies
 * about its length or gives none is still held to the five-minute cap by what was measured.
 */

function ffmpeg(args: string[]): void {
  const done = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' });
  if (done.status !== 0) throw new Error(`ffmpeg failed: ${done.stderr}`);
}

describe.skipIf(!ffmpegAvailable())('a voice note is encoded under the full safety recipe (Q4-10)', () => {
  let scratch: string;
  let app: TestApp;
  let club: ClubDetail;
  let author: Client;
  let book: BookDetail;
  /** Claims ten seconds in its first frame (a Xing header) and carries five and a half minutes of audio. */
  let lying: string;
  /** Chrome's recorder output: a WebM written to a pipe, with no duration anywhere in it. */
  let noDuration: string;
  let shortNoDuration: string;
  const fakeCtx = () => ({ storage: { tmpDir: scratch } }) as unknown as AppContext;
  const comments = () => `/api/books/${book.id}/comments`;
  const blobRows = () => app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM blobs')!.n;
  const blobFiles = () => readdirSync(app.ctx.storage.blobsDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
  const mediaRow = (id: string) => app.ctx.db.get<{ original_blob_id: string | null; derived_blob_id: string | null; status: string }>('SELECT original_blob_id, derived_blob_id, status FROM comment_media WHERE id = ?', [id])!;
  const voiceUpload = async (file: string, name = 'memo.bin', mime = 'audio/mpeg') => (await uploadNoteMedia(author, book.id, 'voice', readFileSync(file), name, mime)).json<UploadedNoteMedia>();

  beforeAll(async () => {
    scratch = mkdtempSync(path.join(tmpdir(), 'bookclub-note-hardening-'));
    const head = path.join(scratch, 'head.mp3');
    const tail = path.join(scratch, 'tail.mp3');
    ffmpeg(['-f', 'lavfi', '-i', 'sine=f=440:d=10', '-ar', '8000', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '8k', head]);
    ffmpeg(['-f', 'lavfi', '-i', 'sine=f=440:d=325', '-ar', '8000', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '8k', '-write_xing', '0', tail]);
    lying = path.join(scratch, 'lying.mp3');
    writeFileSync(lying, Buffer.concat([readFileSync(head), readFileSync(tail)]));
    noDuration = path.join(scratch, 'no-duration.webm');
    const piped = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=440:d=330', '-c:a', 'libopus', '-b:a', '8k', '-f', 'webm', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 });
    expect(piped.status).toBe(0);
    writeFileSync(noDuration, piped.stdout);
    shortNoDuration = path.join(scratch, 'short-no-duration.webm');
    const shortPipe = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=440:d=5', '-c:a', 'libopus', '-b:a', '16k', '-f', 'webm', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 });
    expect(shortPipe.status).toBe(0);
    writeFileSync(shortNoDuration, shortPipe.stdout);

    app = await makeTestApp();
    let owner: Client;
    ({ club, owner } = await setupOwner(app));
    author = await joinClub(app, club, 'Note author');
    const { bookId } = await uploadBook(owner, club.id, 'epub', [fileFrom(ALICE_EPUB, 'main', 'application/epub+zip')], { title: 'Alice', author: 'Lewis Carroll' });
    await app.settle();
    book = await bookDetail(owner, bookId);
  });

  afterAll(async () => {
    if (app) await closeApp(app);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  it('drops container metadata, a location atom and chapters from the playback copy', async () => {
    const chapters = path.join(scratch, 'chapters.txt');
    writeFileSync(
      chapters,
      ';FFMETADATA1\ntitle=CANARY-TITLE\nartist=CANARY-ARTIST\ncomment=CANARY-COMMENT\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=CANARY-CHAPTER\n',
    );
    const tagged = path.join(scratch, 'tagged.m4a');
    ffmpeg(['-f', 'lavfi', '-i', 'sine=f=440:d=2', '-i', chapters, '-map_metadata', '1', '-map_chapters', '1', '-metadata', 'location=+35.6895+139.6917/', '-c:a', 'aac', tagged]);
    const before = spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_chapters', '-show_streams', tagged], { encoding: 'utf8' }).stdout;
    // The fixture really carries what a member's phone would: otherwise this proves nothing.
    expect(before).toContain('CANARY-TITLE');
    expect(before).toContain('CANARY-CHAPTER');
    expect(before).toContain('35.6895');

    const encoded = await encodeVoice(fakeCtx(), tagged, readFileSync(tagged).length);
    const out = path.join(scratch, 'tagged-out.m4a');
    writeFileSync(out, encoded.bytes);
    const after = spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_chapters', '-show_streams', out], { encoding: 'utf8' }).stdout;
    expect(after).not.toContain('CANARY');
    expect(after).not.toContain('35.6895');
    expect((JSON.parse(after) as { chapters: unknown[] }).chapters).toEqual([]);
  });

  it('refuses a container that reaches for another file, the way a concat playlist does', async () => {
    const real = path.join(scratch, 'referenced.wav');
    ffmpeg(['-f', 'lavfi', '-i', 'sine=f=440:d=1', real]);
    const playlist = path.join(scratch, 'playlist.ffconcat');
    writeFileSync(playlist, `ffconcat version 1.0\nfile '${path.basename(real)}'\n`);
    await expect(encodeVoice(fakeCtx(), playlist, readFileSync(playlist).length)).rejects.toThrow();
  });

  it('bounds the output of a file that lies about its length, so it cannot grow past the note cap', async () => {
    const encoded = await encodeVoice(fakeCtx(), lying, readFileSync(lying).length);
    // 335 s of audio behind a header that says 10 s: the bound stops it a little past five minutes.
    expect(encoded.durationMs).not.toBeNull();
    expect(encoded.durationMs!).toBeLessThan(306_000);
  });

  it('never lets a caller lift the output bound above the note cap', async () => {
    const encoded = await encodeVoice(fakeCtx(), lying, readFileSync(lying).length, 3600);
    expect(encoded.durationMs).not.toBeNull();
    expect(encoded.durationMs!).toBeLessThan(306_000);
  });

  it('refuses an upload whose header claims ten seconds and whose audio runs past five minutes, and keeps no blob and no row of it', async () => {
    const rows = blobRows();
    const files = blobFiles();
    const media = await voiceUpload(lying, 'lying.mp3');
    expect(media.status).toBe('failed');
    expect(media.error).toMatch(/longer than 5 minutes/);
    expect(blobRows()).toBe(rows);
    expect(blobFiles()).toBe(files);
    expect(mediaRow(media.id)).toEqual({ original_blob_id: null, derived_blob_id: null, status: 'failed' });
  });

  it('refuses a WebM with no duration that runs past five minutes (the length is measured after the encode), keeping nothing', async () => {
    const rows = blobRows();
    const files = blobFiles();
    const media = await voiceUpload(noDuration, 'long.webm', 'audio/webm');
    expect(media.status).toBe('failed');
    expect(media.error).toMatch(/longer than 5 minutes/);
    expect(blobRows()).toBe(rows);
    expect(blobFiles()).toBe(files);
    expect(mediaRow(media.id)).toEqual({ original_blob_id: null, derived_blob_id: null, status: 'failed' });
  });

  it('still takes a short WebM with no duration, and measures it', async () => {
    const media = await voiceUpload(shortNoDuration, 'short.webm', 'audio/webm');
    expect(media.status).toBe('ready');
    expect(media.mime).toBe('audio/mp4');
    expect(media.durationMs).toBeGreaterThan(4000);
    expect(media.durationMs).toBeLessThan(6500);
  });

  it('holds a retry to the same cap: a long recording that skipped the check at upload is not healed', async () => {
    // The tool was out of reach at upload (no ffmpeg on PATH), so the note posted on its own bytes.
    const bare = path.join(scratch, 'bare-bin');
    mkdirSync(bare, { recursive: true });
    const realPath = process.env.PATH;
    let media: UploadedNoteMedia;
    try {
      process.env.PATH = bare;
      media = await voiceUpload(lying, 'lying.mp3');
    } finally {
      process.env.PATH = realPath;
    }
    expect(media.status).toBe('ready');
    const note = await author.json<CommentView>(
      author.post(comments(), { editionId: book.editions[0]!.id, locator: { kind: 'epub', section: 3, offset: 10 }, aboutHere: true, mediaIds: [media.id] }),
      201,
    );
    const mediaOf = (c: CommentView) => (c.hidden ? undefined : c.media?.[0]);
    expect(mediaOf(note)).toMatchObject({ transcodeError: 'unavailable' });
    const rows = blobRows();
    const files = blobFiles();
    const served = mediaRow(media.id);
    const res = await author.post(`/api/notes-media/${media.id}/retry`, {});
    expect(res.statusCode).toBe(200);
    expect(mediaOf(res.json<CommentView>())).toMatchObject({ mime: null, transcodeError: 'other', transcodeRetriesLeft: 2 });
    // A refused retry writes no derived blob and does not point the row at one.
    expect(blobRows()).toBe(rows);
    expect(blobFiles()).toBe(files);
    expect(mediaRow(media.id)).toEqual(served);
    expect(served.derived_blob_id).toBe(served.original_blob_id);
  });
});
