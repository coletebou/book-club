import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseFile } from 'music-metadata';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { readTrack } from '../src/ingest/track-worker';
import { FIXTURES, bookDetail, closeApp, makeTestApp, setupOwner, uploadBook } from './helpers';

/*
 * An MP3 whose ID3v2.4 tag has its frame sizes as plain numbers, as older iTunes versions wrote
 * them, read through music-metadata itself: the tag is read again only when music-metadata gives
 * the warning id3v2ReadAgain looks for, so a warning reworded in an update fails here.
 */

const LIMITS = { chapters: 10, text: 4096, pictureBytes: 32 * 1024 * 1024 };
const COVER = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(4998, 1)]);

/** A frame with its size as a plain number, where ID3v2.4 has it syncsafe. */
function plainFrame(id: string, content: Uint8Array): Buffer {
  const head = Buffer.alloc(10);
  head.write(id, 0, 'latin1');
  head.writeUInt32BE(content.length, 4);
  return Buffer.concat([head, content]);
}
const utf8 = (text: string) => Buffer.concat([Buffer.from([3]), Buffer.from(text, 'utf8')]);

/** The track: an album, a cover, and after them the title and the author. */
function trackWith(cover: Uint8Array): Buffer {
  const body = Buffer.concat([
    plainFrame('TALB', utf8('Album')),
    plainFrame('APIC', Buffer.concat([Buffer.from([0]), Buffer.from('image/jpeg\0', 'latin1'), Buffer.from([3, 0]), cover])),
    plainFrame('TIT2', utf8('The title')),
    plainFrame('TPE1', utf8('Author')),
  ]);
  const n = body.length;
  const header = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, (n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
  // Fifty silent MPEG frames: 128 kbit/s at 44.1 kHz, 417 bytes each.
  const mpeg = Buffer.alloc(417);
  mpeg.set([0xff, 0xfb, 0x90, 0x64]);
  return Buffer.concat([header, body, ...Array.from({ length: 50 }, () => mpeg)]);
}

let dir: string;
let file: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'bookclub-plain-size-'));
  file = path.join(dir, 'track.mp3');
  writeFileSync(file, trackWith(COVER));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('music-metadata runs past the end of such a tag, and says so (the check that the next test can fail)', async () => {
  const meta = await parseFile(file);
  expect(meta.quality.warnings.map((w) => w.message)).toContain('Illegal ID3v2 tag length');
  expect(meta.common.title).toBeUndefined();
});

it('a track tagged so keeps its title, author and whole cover', async () => {
  const reply = await readTrack({ id: 1, file, chapters: false }, LIMITS);
  if (!('track' in reply)) throw new Error(reply.error);
  expect(reply.track).toMatchObject({ title: 'The title', artist: 'Author', album: 'Album' });
  expect(Buffer.from(reply.track.picture!.data).equals(COVER)).toBe(true);
});

it('uploaded as an audiobook, it is named by its title, and its author and cover are kept', async () => {
  const t = await makeTestApp();
  try {
    const { owner, club } = await setupOwner(t);
    const cover = readFileSync(path.join(FIXTURES, 'audio/alice-tiny/Alice_in_Wonderland.jpg'));
    const { bookId, editionId } = await uploadBook(owner, club.id, 'audio', [{ name: '01.mp3', bytes: trackWith(cover), type: 'audio/mpeg', role: 'track' }]);
    await t.settle();
    const book = await bookDetail(owner, bookId);
    const audio = book.editions.find((e) => e.kind === 'audio')!;
    expect(audio.status).toBe('ready');
    expect(audio.tracks.map((track) => track.title)).toEqual(['The title']);
    expect(book.hasCover).toBe(true);
    const meta = JSON.parse(t.ctx.db.get<{ meta_json: string }>('SELECT meta_json FROM editions WHERE id = ?', [editionId])!.meta_json) as Record<string, unknown>;
    expect(meta).toMatchObject({ album: 'Album', artist: 'Author' });
  } finally {
    await closeApp(t);
  }
});
