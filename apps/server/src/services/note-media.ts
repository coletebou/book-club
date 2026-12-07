import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { LIMITS, type NoteTranscodeError } from '@bookclub/shared';
import sharp from 'sharp';
import { parseFile } from 'music-metadata';
import { type AppContext } from '../context';
import { newId } from '../lib/crypto';
import { notFound } from '../lib/errors';
import { audioMimeFromHead, looksLikeAudio, looksLikeImage } from '../ingest/audio';
import { type BlobRow, blobById, insertBlob, sharedBlob } from '../repos/blobs';
import { type CommentMediaRow, type ProcessedMedia, claimProcessingMediaBlob, claimTranscodeRetry, commentMediaById, markMediaProcessed, setMediaTranscript, setTranscodeError } from '../repos/comment-media';
import { commentById } from '../repos/comments';

/**
 * Media notes (D140, D141): a note or reply may carry a voice recording, 1-4 photos, or a short
 * video. Validated by content, never by its declared name or type; images are resized and
 * stripped of metadata (EXIF GPS: a phone's camera roll tags where a picture was taken) with
 * sharp, which the server already carries for covers; voice and video are made web-safe with
 * ffmpeg when the deploy image has it (Dockerfile, D141), since a recording made on an iPhone is
 * AAC/MP4 and one made in Chrome is WebM/Opus, and neither phone plays the other's directly.
 * Without ffmpeg, voice still works (its own bytes are served, which the browser that made them
 * always plays; cross-browser playback degrades) but a video is refused outright with a clear
 * reason: there is no safe way to read its dimensions or cut a poster frame from an unknown
 * container without it.
 */

/** How large one upload of each kind may be (LIMITS, D140). */
export const MAX_BYTES: Record<CommentMediaRow['kind'], number> = {
  voice: LIMITS.voiceNoteBytes,
  photo: LIMITS.photoNoteBytes,
  video: LIMITS.videoNoteBytes,
};

/** The first bytes of a file, where its format says what it is. */
export function headBytes(buf: Buffer): Uint8Array {
  return buf.subarray(0, Math.min(buf.length, 4096));
}

/** The HEIC/HEIF family: an iPhone set to "High Efficiency" may send one (an MP4-family box too). */
export function looksLikeHeic(head: Uint8Array): boolean {
  const ascii = (start: number, len: number) => String.fromCharCode(...head.subarray(start, start + len));
  return ascii(4, 4) === 'ftyp' && ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'].includes(ascii(8, 4));
}

let ffmpegChecked: boolean | null = null;

/** Whether ffmpeg and ffprobe are on the server's PATH (Dockerfile's `runtime` image, D141). */
export function ffmpegAvailable(): boolean {
  if (ffmpegChecked === null) {
    try {
      ffmpegChecked = spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).status === 0 && spawnSync('ffprobe', ['-version'], { timeout: 5000 }).status === 0;
    } catch {
      ffmpegChecked = false;
    }
  }
  return ffmpegChecked;
}

/** For tests: force the cached answer (a box without ffmpeg installed, or one that pretends not to have it). */
export function setFfmpegAvailableForTests(value: boolean | null): void {
  ffmpegChecked = value;
}

/** What ffmpeg and ffprobe are given of the server's environment: enough to run, none of its secrets. */
function toolEnv(): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR'];
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => keep.includes(k)));
}

/** Signal ffmpeg and whatever it started (it leads its own process group, like the recogniser). */
function signalAll(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // already gone
  }
}

/** A tool run that failed, with the class of its failure (D359); its message is for the server's log, never a member. */
class ToolFailure extends Error {
  constructor(message: string, readonly failure: NoteTranscodeError) {
    super(message);
  }
}

/** The class a member is told, from whatever went wrong while a voice note was being made web-safe (D359). */
export function classifyTranscodeFailure(err: unknown): NoteTranscodeError {
  return err instanceof ToolFailure ? err.failure : 'other';
}

/** Run ffmpeg, bounded: killed on the clock, its stderr kept for the failure message. */
function run(bin: string, args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...args], { stdio: ['ignore', 'ignore', 'pipe'], env: toolEnv(), detached: true });
    const abort = () => signalAll(child, 'SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    let stderr = '';
    let timedOut = false;
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      signalAll(child, 'SIGTERM');
      setTimeout(() => signalAll(child, 'SIGKILL'), 5000).unref();
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(new ToolFailure(err.message, 'unavailable'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      else if (code === 0) resolve();
      else if (timedOut) reject(new ToolFailure(`took longer than ${Math.round(timeoutMs / 1000)}s`, 'timeout'));
      else reject(new ToolFailure(stderr.trim().split('\n').pop() ?? `exited with ${code}`, 'unreadable'));
    });
  });
}

interface Probed {
  readonly durationMs: number | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly hasVideo: boolean;
}

/**
 * What ffmpeg and ffprobe may open: files and a pipe, never the network, and only the containers
 * a phone or browser makes. A file that merely starts like audio (an `ID3` tag, which is all the
 * upload gate asks) must not be handed to whichever demuxer ffmpeg guesses, a concat playlist or
 * a streaming manifest among them.
 */
const SAFE_PROTOCOLS = 'file,pipe';
const VOICE_FORMATS = 'aac,flac,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mp3,ogg,wav';
const VIDEO_FORMATS = 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi';
/** The input arguments that carry those limits; they come before `-i`. */
const inputLimits = (formats: string): string[] => ['-protocol_whitelist', SAFE_PROTOCOLS, '-format_whitelist', formats];

/** ffprobe's JSON: the stream and format info this needs, nothing else trusted from the file. */
function probe(file: string, formats: string, timeoutMs: number, signal?: AbortSignal): Promise<Probed> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'quiet', ...inputLimits(formats), '-print_format', 'json', '-show_format', '-show_streams', file], { stdio: ['ignore', 'pipe', 'ignore'], env: toolEnv(), detached: true });
    const abort = () => signalAll(child, 'SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    let stdout = '';
    const timer = setTimeout(() => signalAll(child, 'SIGKILL'), timeoutMs);
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
        return;
      }
      if (code !== 0) {
        reject(new Error(`ffprobe exited with ${code}`));
        return;
      }
      try {
        const data = JSON.parse(stdout) as { format?: { duration?: string }; streams?: { codec_type?: string; width?: number; height?: number; duration?: string }[] };
        const video = data.streams?.find((s) => s.codec_type === 'video');
        const durationS = Number(data.format?.duration ?? video?.duration ?? NaN);
        resolve({ durationMs: Number.isFinite(durationS) ? Math.round(durationS * 1000) : null, width: video?.width ?? null, height: video?.height ?? null, hasVideo: !!video });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

/** Longest ffmpeg may take on one file: generous for a clip this short, never unbounded. */
function timeoutFor(bytes: number): number {
  return 60_000 + Math.ceil(bytes / (1024 * 1024)) * 4000;
}

function failed(error: string): ProcessedMedia {
  return { status: 'failed', originalBlobId: null, derivedBlobId: null, posterBlobId: null, mime: null, durationMs: null, width: null, height: null, transcriptStatus: 'none', error };
}

/** When supplied, record the new use of the blob in the transaction that finds or inserts it. */
export async function storeBlob(ctx: AppContext, bytes: Buffer, mime: string, claim?: (blobId: string) => void): Promise<BlobRow | { id: string; sha256: string; size: number }> {
  const stored = await ctx.storage.putBytes(bytes);
  let blob;
  try {
    blob = ctx.db.tx(() => {
      const shared = sharedBlob(ctx.db, ctx.storage, stored.sha256, stored.size);
      if (!shared) insertBlob(ctx.db, { id: stored.id, sha256: stored.sha256, size: stored.size, mime });
      claim?.((shared ?? stored).id);
      return shared ?? stored;
    });
  } catch (error) {
    await ctx.storage.removeBlob(stored.id).catch(() => {});
    throw error;
  }
  if (blob !== stored) await ctx.storage.removeBlob(stored.id);
  return blob;
}

async function processPhoto(ctx: AppContext, bytes: Buffer): Promise<ProcessedMedia> {
  const head = headBytes(bytes);
  if (!looksLikeImage(head) && !looksLikeHeic(head)) return failed('That is not a picture we can read.');
  try {
    const image = sharp(bytes, { limitInputPixels: 80_000_000 }).rotate();
    const meta = await image.metadata();
    // EXIF orientations 5-8 turn the picture a quarter: its width is the stored height (as covers.ts).
    const [w, h] = (meta.orientation ?? 1) >= 5 ? [meta.height ?? 0, meta.width ?? 0] : [meta.width ?? 0, meta.height ?? 0];
    // Re-encoding without .withMetadata() drops EXIF entirely, the GPS tag with it.
    const jpeg = await image.resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 84, mozjpeg: true }).toBuffer();
    const original = await storeBlob(ctx, bytes, 'image/*');
    const derived = await storeBlob(ctx, jpeg, 'image/jpeg');
    return { status: 'ready', originalBlobId: original.id, derivedBlobId: derived.id, posterBlobId: null, mime: 'image/jpeg', durationMs: null, width: w || null, height: h || null, transcriptStatus: 'none', error: null };
  } catch (err) {
    return failed(err instanceof Error ? err.message : 'That picture could not be read.');
  }
}

/**
 * How far past the five-minute cap one voice encode may run: a little over the 2 s the length check
 * allows, so a file that lies about its length (or gives none) stops here and is then measured.
 */
const NOTE_ENCODE_BOUND_SECONDS = LIMITS.voiceNoteSeconds + 3;

/**
 * The playback encoding shared by note and chat recordings (D141, D276). The safety arguments are
 * never optional, so a note's upload and its retry carry them as chat voice does: format and
 * protocol whitelists, the first audio stream only, no container metadata (a phone's location and
 * date) or chapters, and an output bound. `stopAfterSeconds` tightens the bound for a caller with
 * a lower cap; it never lifts it.
 */
export async function encodeVoice(ctx: AppContext, file: string, size: number, stopAfterSeconds: number = NOTE_ENCODE_BOUND_SECONDS, signal?: AbortSignal): Promise<{ bytes: Buffer; durationMs: number | null }> {
  const out = path.join(ctx.storage.tmpDir, `voice-${newId()}.m4a`);
  try {
    const output = ['-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1', '-t', String(Math.min(stopAfterSeconds, NOTE_ENCODE_BOUND_SECONDS))];
    await run('ffmpeg', ['-y', ...inputLimits(VOICE_FORMATS), '-i', file, ...output, '-vn', '-ac', '1', '-ar', '44100', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', out], timeoutFor(size), signal);
    const info = await probe(out, VOICE_FORMATS, 15_000, signal).catch(() => null);
    signal?.throwIfAborted();
    return { bytes: await readFile(out, { signal }), durationMs: info?.durationMs ?? null };
  } finally {
    await unlink(out).catch(() => {});
  }
}

/** The longest a note's recording may measure after its encode: the five-minute cap and the clock's rounding. */
const NOTE_VOICE_MAX_MS = LIMITS.voiceNoteSeconds * 1000 + 2000;
const NOTE_VOICE_TOO_LONG = `That recording is longer than ${Math.round(LIMITS.voiceNoteSeconds / 60)} minutes.`;

async function processVoice(ctx: AppContext, mediaId: string, file: string, bytes: Buffer, size: number): Promise<ProcessedMedia> {
  if (!looksLikeAudio(headBytes(bytes))) return failed('That is not an audio recording we can play.');
  let durationMs: number | null;
  try {
    durationMs = Math.round(((await parseFile(file, { duration: true, skipCovers: true })).format.duration ?? 0) * 1000) || null;
  } catch {
    durationMs = null;
  }
  if (durationMs !== null && durationMs > NOTE_VOICE_MAX_MS) return failed(NOTE_VOICE_TOO_LONG);
  const claim = (column: 'original_blob_id' | 'derived_blob_id') => (blobId: string) => {
    if (!claimProcessingMediaBlob(ctx.db, mediaId, column, blobId)) throw notFound('Upload not found.');
  };
  // Stored under the type its bytes say, so a recording served as recorded (below) has a real one (D359).
  const mediaType = audioMimeFromHead(headBytes(bytes)) ?? 'application/octet-stream';
  if (!ffmpegAvailable()) {
    const original = await storeBlob(ctx, bytes, mediaType, claim('original_blob_id'));
    // Served as its own bytes: the browser that recorded it always plays them (D141's fallback).
    return { status: 'ready', originalBlobId: original.id, derivedBlobId: original.id, posterBlobId: null, mime: null, durationMs, width: null, height: null, transcriptStatus: 'none', error: null };
  }
  // Encoded before anything is stored, so a recording whose measured length is over the cap (a file
  // that lies about its length, or gives none, as Chrome's WebM does) is refused with nothing kept.
  let encoded: { bytes: Buffer; durationMs: number | null } | undefined;
  let encodeFailure: unknown;
  try {
    encoded = await encodeVoice(ctx, file, size);
  } catch (err) {
    encodeFailure = err;
  }
  if (encoded && (encoded.durationMs ?? 0) > NOTE_VOICE_MAX_MS) return failed(NOTE_VOICE_TOO_LONG);
  const original = await storeBlob(ctx, bytes, mediaType, claim('original_blob_id'));
  try {
    if (!encoded) throw encodeFailure;
    const derived = await storeBlob(ctx, encoded.bytes, 'audio/mp4', claim('derived_blob_id'));
    return {
      status: 'ready',
      originalBlobId: original.id,
      derivedBlobId: derived.id,
      posterBlobId: null,
      mime: 'audio/mp4',
      durationMs: encoded.durationMs ?? durationMs,
      width: null,
      height: null,
      transcriptStatus: ctx.config.TRANSCRIBE_COMMAND ? 'queued' : 'none',
      error: null,
    };
  } catch (err) {
    if (!commentMediaById(ctx.db, mediaId)) throw err;
    ctx.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'a voice note could not be transcoded; its own bytes are served');
    // Served as recorded, and its writer is told why and may try again (D359).
    return { status: 'ready', originalBlobId: original.id, derivedBlobId: original.id, posterBlobId: null, mime: null, durationMs, width: null, height: null, transcriptStatus: 'none', error: null, transcodeError: classifyTranscodeFailure(err) };
  }
}

/** The longest a private voice note may be (a little over two minutes, for the clock's rounding; D347). */
export const PRIVATE_VOICE_NOTE_MAX_MS = 122_000;

/** Voice notes being tried again right now: one try at a time per note (D359). */
const retrying = new Set<string>();

/**
 * Run a voice note's failed transcode again from the stored original (D359), with no new
 * recording. `busy`: a try is already running; `refused`: nothing to retry or no tries left (the
 * route has said which, so this is a race); `healed`: the web-safe copy is stored, the failure is
 * cleared, and, when the note is shared and a recogniser is set, its transcript is queued (a private
 * note's waits until it is shared, D347); `failed`: it failed again and says why.
 */
export async function retryVoiceTranscode(ctx: AppContext, media: CommentMediaRow): Promise<'healed' | 'failed' | 'busy' | 'refused'> {
  if (retrying.has(media.id)) return 'busy';
  retrying.add(media.id);
  try {
    if (!claimTranscodeRetry(ctx.db, media.id, LIMITS.voiceTranscodeRetries)) return 'refused';
    try {
      const original = media.original_blob_id ? blobById(ctx.db, media.original_blob_id) : undefined;
      if (!original) throw new Error('the stored recording is missing');
      const encoded = await encodeVoice(ctx, ctx.storage.blobPath(original.id), original.size);
      const comment = media.comment_id ? commentById(ctx.db, media.comment_id) : undefined;
      // A recording whose length was unknown when its note was posted skipped the caps; the heal measures it.
      if ((encoded.durationMs ?? 0) > NOTE_VOICE_MAX_MS) throw new ToolFailure('longer than a voice note may be', 'other');
      if (comment?.visibility === 'private' && (encoded.durationMs ?? 0) > PRIVATE_VOICE_NOTE_MAX_MS) {
        throw new ToolFailure('longer than a private voice note may be', 'other');
      }
      const queue = comment?.visibility === 'club' && !!ctx.config.TRANSCRIBE_COMMAND;
      await storeBlob(ctx, encoded.bytes, 'audio/mp4', (blobId) => {
        const done = ctx.db.exec(
          `UPDATE comment_media SET derived_blob_id = ?, mime = 'audio/mp4', duration_ms = COALESCE(?, duration_ms), transcode_error = NULL,
             transcript_status = CASE WHEN ? AND transcript_status IN ('none', 'failed') THEN 'queued' ELSE transcript_status END
           WHERE id = ? AND transcode_error IS NOT NULL`,
          [blobId, encoded.durationMs, queue ? 1 : 0, media.id],
        );
        if (done.changes !== 1) throw notFound('Upload not found.');
      });
      return 'healed';
    } catch (err) {
      // The note was deleted while this ran: there is nothing to report to.
      if (!commentMediaById(ctx.db, media.id)) throw notFound('Upload not found.');
      ctx.log.warn({ err: err instanceof Error ? err.message : String(err), mediaId: media.id }, 'a voice note could not be transcoded again; its own bytes are served');
      setTranscodeError(ctx.db, media.id, classifyTranscodeFailure(err));
      return 'failed';
    }
  } finally {
    retrying.delete(media.id);
  }
}

/** How far past the two-minute cap one video encode may run (as NOTE_ENCODE_BOUND_SECONDS for a recording). */
const VIDEO_ENCODE_BOUND_SECONDS = LIMITS.videoNoteSeconds + 3;
/** The longest a video may measure after its encode: the cap and the clock's rounding. */
const VIDEO_MAX_MS = LIMITS.videoNoteSeconds * 1000 + 2000;
const VIDEO_TOO_LONG = `That video is longer than ${Math.round(LIMITS.videoNoteSeconds / 60)} minutes.`;

async function processVideo(ctx: AppContext, file: string, bytes: Buffer, size: number): Promise<ProcessedMedia> {
  if (!looksLikeAudio(headBytes(bytes))) return failed('That is not a video we can play.');
  if (!ffmpegAvailable()) return failed('Video notes need ffmpeg on the server, which this deploy does not have.');
  let probed: Probed;
  try {
    probed = await probe(file, VIDEO_FORMATS, 15_000);
  } catch {
    return failed('That video could not be read.');
  }
  if (!probed.hasVideo) return failed('That file has no picture to show.');
  if (probed.durationMs !== null && probed.durationMs > VIDEO_MAX_MS) return failed(VIDEO_TOO_LONG);
  const outVideo = path.join(ctx.storage.tmpDir, `note-video-${newId()}.mp4`);
  const outPoster = path.join(ctx.storage.tmpDir, `note-poster-${newId()}.jpg`);
  try {
    // The same recipe as a recording: whitelisted input, the first picture and first sound only (no
    // subtitle, data or attachment streams), no container metadata (a phone's location and date) or
    // chapters, and an output bound, since a header's own claim of its length is no limit.
    await run(
      'ffmpeg',
      [
        '-y', ...inputLimits(VIDEO_FORMATS), '-i', file,
        '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1', '-t', String(VIDEO_ENCODE_BOUND_SECONDS),
        '-vf', "scale='min(1280,iw)':-2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outVideo,
      ],
      timeoutFor(size),
    );
    const posterAt = probed.durationMs && probed.durationMs > 1000 ? '00:00:00.5' : '00:00:00.0';
    await run('ffmpeg', ['-y', ...inputLimits(VIDEO_FORMATS), '-ss', posterAt, '-i', outVideo, '-frames:v', '1', outPoster], 20_000);
    // Measured from what was written (it always has a real duration), never from the upload's own claim.
    const info = await probe(outVideo, VIDEO_FORMATS, 15_000);
    if (info.durationMs === null || info.durationMs > VIDEO_MAX_MS) return failed(info.durationMs === null ? 'That video could not be read.' : VIDEO_TOO_LONG);
    const original = await storeBlob(ctx, bytes, 'video/*');
    const derived = await storeBlob(ctx, await readFile(outVideo), 'video/mp4');
    const poster = await storeBlob(ctx, await readFile(outPoster), 'image/jpeg');
    return {
      status: 'ready',
      originalBlobId: original.id,
      derivedBlobId: derived.id,
      posterBlobId: poster.id,
      mime: 'video/mp4',
      durationMs: info.durationMs,
      width: info.width ?? probed.width,
      height: info.height ?? probed.height,
      transcriptStatus: 'none',
      error: null,
    };
  } catch (err) {
    return failed(`That video could not be made playable: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await unlink(outVideo).catch(() => {});
    await unlink(outPoster).catch(() => {});
  }
}

/**
 * Validate and process one upload (D140-D142): true content, never the declared name; images
 * resized and stripped of metadata; voice and video made web-safe when ffmpeg is there. Runs
 * inline in the upload request (clips are short; D142): by the time it returns, the note's writer
 * already knows whether it worked, with a reason when it did not.
 */
export async function processNoteMediaUpload(ctx: AppContext, media: CommentMediaRow, file: string): Promise<ProcessedMedia> {
  const { size } = await stat(file);
  if (size <= 0) return failed('That file is empty.');
  if (size > MAX_BYTES[media.kind]) return failed('That file is larger than this kind of note allows.');
  const bytes = await readFile(file);
  const result = media.kind === 'photo' ? await processPhoto(ctx, bytes) : media.kind === 'voice' ? await processVoice(ctx, media.id, file, bytes, size) : await processVideo(ctx, file, bytes, size);
  markMediaProcessed(ctx.db, media.id, result);
  return result;
}

/** How long a voice note's transcript may take: generous, since the file is at most a few minutes. */
const TRANSCRIBE_TIMEOUT_MS = 10 * 60_000;

/** Split a command line on spaces, quoted parts together (mirrors services/readalong.ts). */
function splitCommand(command: string): string[] {
  return [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
}

interface NoteTranscriptDoc {
  readonly tracks: readonly { readonly words: readonly (readonly [number, number, string, number?])[] }[];
}

/**
 * A voice note's transcript (D79, D143), from the same recogniser audiobooks use
 * (TRANSCRIBE_COMMAND): the note is one track, and its recognised words are joined into plain
 * text. Run in the background (services/jobs.ts' slow queue) so posting a voice note never waits
 * on it; the comment is republished over the socket once it is ready (routes/reading.ts), so the
 * transcript appears live under the player, the way a delete's placeholder is republished too.
 */
export async function transcribeVoiceNote(ctx: AppContext, mediaId: string, file: string): Promise<string | null> {
  const command = ctx.config.TRANSCRIBE_COMMAND;
  if (!command) return null;
  const parts = splitCommand(command);
  const out = path.join(ctx.storage.tmpDir, `note-transcript-${mediaId}.json`);
  try {
    await run(parts[0]!, [...parts.slice(1), '--out', out, file], TRANSCRIBE_TIMEOUT_MS);
    const doc = JSON.parse(await readFile(out, 'utf8')) as NoteTranscriptDoc;
    const words = doc.tracks[0]?.words.map((w) => w[2]).join(' ') ?? '';
    const text = words.replace(/\s+/g, ' ').trim().slice(0, LIMITS.noteTranscriptWords * 8) || null;
    setMediaTranscript(ctx.db, mediaId, text, text ? 'ready' : 'failed');
    return text;
  } catch (err) {
    ctx.log.warn({ err: err instanceof Error ? err.message : String(err), mediaId }, 'a voice note could not be transcribed');
    setMediaTranscript(ctx.db, mediaId, null, 'failed');
    return null;
  } finally {
    await unlink(out).catch(() => {});
  }
}
