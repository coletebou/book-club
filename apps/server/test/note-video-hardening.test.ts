import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BookDetail, ClubDetail, UploadedNoteMedia } from '@bookclub/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ffmpegAvailable } from '../src/services/note-media';
import { ALICE_EPUB, type Client, type TestApp, bookDetail, closeApp, fileFrom, joinClub, makeTestApp, setupOwner, uploadBook, uploadNoteMedia } from './helpers';

/**
 * Untrusted-upload hardening for a video note (Q4 review S1). The recipe a voice note's encode
 * carries holds for a video's probe and encode too: a file that merely starts with an audio or
 * video magic number (an `ID3` tag, say) is not handed to whichever demuxer ffmpeg guesses, only
 * to the containers a phone makes; the first picture and first sound track are kept, container
 * metadata and chapters are dropped, and the output is bounded and then measured, so a file that
 * lies about its length (or has none, as a browser's recording does) meets the two minute cap.
 */

function ffmpeg(args: string[]): void {
  const done = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' });
  if (done.status !== 0) throw new Error(`ffmpeg failed: ${done.stderr}`);
}

const probeJson = (file: string, extra: string[] = []): string => spawnSync('ffprobe', ['-v', 'error', ...extra, '-print_format', 'json', '-show_format', '-show_chapters', '-show_streams', file], { encoding: 'utf8' }).stdout;

describe.skipIf(!ffmpegAvailable())('a video note is probed and encoded under the safety recipe (Q4 S1)', () => {
  let scratch: string;
  let app: TestApp;
  let club: ClubDetail;
  let author: Client;
  let book: BookDetail;
  let normal: string;
  let tagged: string;
  let longNoDuration: string;
  let playlist: string;
  const upload = async (file: string, name = 'clip.mp4', mime = 'video/mp4') => (await uploadNoteMedia(author, book.id, 'video', readFileSync(file), name, mime)).json<UploadedNoteMedia>();
  const blobRows = () => app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM blobs')!.n;
  const blobFiles = () => readdirSync(app.ctx.storage.blobsDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
  const mediaRow = (id: string) => app.ctx.db.get<{ original_blob_id: string | null; derived_blob_id: string | null; poster_blob_id: string | null }>('SELECT original_blob_id, derived_blob_id, poster_blob_id FROM comment_media WHERE id = ?', [id])!;

  beforeAll(async () => {
    scratch = mkdtempSync(path.join(tmpdir(), 'bookclub-video-hardening-'));
    normal = path.join(scratch, 'normal.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', normal]);
    const chapters = path.join(scratch, 'chapters.txt');
    writeFileSync(chapters, ';FFMETADATA1\ntitle=CANARY-TITLE\nartist=CANARY-ARTIST\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=500\ntitle=CANARY-CHAPTER\n');
    tagged = path.join(scratch, 'tagged.mp4');
    ffmpeg([
      '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=1',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
      '-i', chapters,
      '-shortest', '-map', '0:v', '-map', '1:a', '-map_metadata', '2', '-map_chapters', '2',
      '-metadata', 'location=+35.6895+139.6917/',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', tagged,
    ]);
    // Chrome's recorder output: a Matroska/WebM written to a pipe has no duration anywhere in it. 130 s against a 120 s cap.
    const piped = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=5:d=130', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '40', '-f', 'matroska', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 });
    expect(piped.status).toBe(0);
    longNoDuration = path.join(scratch, 'long.mkv');
    writeFileSync(longNoDuration, piped.stdout);

    app = await makeTestApp();
    let owner: Client;
    ({ club, owner } = await setupOwner(app));
    author = await joinClub(app, club, 'Video author');
    const { bookId } = await uploadBook(owner, club.id, 'epub', [fileFrom(ALICE_EPUB, 'main', 'application/epub+zip')], { title: 'Alice', author: 'Lewis Carroll' });
    await app.settle();
    book = await bookDetail(owner, bookId);

    // A playlist behind an ID3 tag (the one thing the upload gate asks of a file's first bytes),
    // naming a real clip that sits beside the upload in the server's tmp directory.
    ffmpeg(['-i', normal, '-c', 'copy', path.join(app.ctx.storage.tmpDir, 'ref.mp4')]);
    playlist = path.join(scratch, 'playlist.bin');
    writeFileSync(playlist, Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0]), Buffer.from("ffconcat version 1.0\nfile 'ref.mp4'\n")]));
    ffmpeg(['-i', normal, '-c', 'copy', path.join(scratch, 'ref.mp4')]);
  });

  afterAll(async () => {
    if (app) await closeApp(app);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  it('control: a plain ffprobe really does take that file for a concat playlist and read the clip it names', () => {
    const plain = JSON.parse(probeJson(playlist)) as { format: { format_name: string }; streams: { codec_type: string }[] };
    expect(plain.format.format_name).toBe('concat');
    expect(plain.streams.some((s) => s.codec_type === 'video')).toBe(true);
  });

  it('refuses an ID3-tagged ffconcat playlist as a video, and keeps nothing', async () => {
    const rows = blobRows();
    const files = blobFiles();
    const media = await upload(playlist, 'trick.mp4');
    expect(media.status).toBe('failed');
    expect(blobRows()).toBe(rows);
    expect(blobFiles()).toBe(files);
    expect(mediaRow(media.id)).toEqual({ original_blob_id: null, derived_blob_id: null, poster_blob_id: null });
  });

  it('still takes a normal video, and its copy carries no container metadata, location or chapters', async () => {
    const before = probeJson(tagged);
    // The fixture really carries what a member's phone would: otherwise this proves nothing.
    expect(before).toContain('CANARY-TITLE');
    expect(before).toContain('CANARY-CHAPTER');
    expect(before).toContain('35.6895');
    const media = await upload(tagged);
    expect(media.status).toBe('ready');
    expect(media.mime).toBe('video/mp4');
    expect(media.width).toBe(64);
    const row = mediaRow(media.id);
    expect(row.derived_blob_id).not.toBeNull();
    expect(row.poster_blob_id).not.toBeNull();
    const out = path.join(scratch, 'derived-out.mp4');
    writeFileSync(out, readFileSync(app.ctx.storage.blobPath(row.derived_blob_id!)));
    const after = probeJson(out);
    expect(after).not.toContain('CANARY');
    expect(after).not.toContain('35.6895');
    expect((JSON.parse(after) as { chapters: unknown[] }).chapters).toEqual([]);
    const kinds = (JSON.parse(after) as { streams: { codec_type: string }[] }).streams.map((s) => s.codec_type).sort();
    expect(kinds).toEqual(['audio', 'video']);
  });

  it('takes a plain clip as before', async () => {
    const media = await upload(normal);
    expect(media.status).toBe('ready');
    expect(media.durationMs).toBeGreaterThan(0);
  });

  it('refuses a recording with no duration that runs past the two minute cap (bounded, then measured), and keeps nothing', async () => {
    const rows = blobRows();
    const files = blobFiles();
    const media = await upload(longNoDuration, 'long.webm', 'video/webm');
    expect(media.status).toBe('failed');
    expect(media.error).toMatch(/longer than 2 minutes/);
    expect(blobRows()).toBe(rows);
    expect(blobFiles()).toBe(files);
    expect(mediaRow(media.id)).toEqual({ original_blob_id: null, derived_blob_id: null, poster_blob_id: null });
  });
});
