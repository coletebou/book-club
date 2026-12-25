import { type SyntheticEvent, useContext, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { NoteSheetRetention, useNoteSheetRetention } from './note-sheet-retention';
import { type CommentView, type HiddenNoteMedia, type NoteMediaView as NoteMediaViewModel, type NoteTranscodeError, formatDuration } from '@bookclub/shared';
import { api } from '../lib/api';
import { keys, mergeComment } from '../lib/queries';
import { usePauseAudiobookWhile } from '../player/pauseWhile';
import { Icon } from './Icon';
import { useToast } from './Toasts';

const KIND_LABEL: Record<HiddenNoteMedia['kind'], string> = { voice: 'a voice note', photo: 'a photo', video: 'a video' };
const KIND_ICON: Record<HiddenNoteMedia['kind'], 'mic' | 'camera' | 'video'> = { voice: 'mic', photo: 'camera', video: 'video' };

/** What a media note still closed to you says (D140): its kind, never its bytes or duration. */
export function HiddenNoteMediaMarker({ media }: { media: readonly HiddenNoteMedia[] }) {
  if (media.length === 0) return null;
  const kind = media[0]!.kind;
  const label = kind === 'photo' && media.length > 1 ? `${media.length} photos` : KIND_LABEL[kind];
  return (
    <span className="note-media-marker" data-testid="note-media-marker" data-kind={kind}>
      <Icon name={KIND_ICON[kind]} size={14} /> {label}
    </span>
  );
}

/** Keep a playing clip mounted and let a paused clip resume after the note scrolls out and back. */
function useNoteMediaControls(id: string, transcriptOpen = false) {
  const [playing, setPlaying] = useState(false);
  const positions = useContext(NoteSheetRetention)?.playbackPositions;
  useNoteSheetRetention(playing || transcriptOpen);
  usePauseAudiobookWhile(playing);
  const remember = ({ currentTarget }: SyntheticEvent<HTMLMediaElement>) => {
    if (currentTarget.ended || currentTarget.currentTime === 0) positions?.delete(id);
    else positions?.set(id, currentTarget.currentTime);
  };
  return {
    onPlay: () => setPlaying(true),
    onPause: (event: SyntheticEvent<HTMLMediaElement>) => {
      remember(event);
      setPlaying(false);
    },
    onEnded: () => {
      positions?.delete(id);
      setPlaying(false);
    },
    onSeeked: remember,
    onLoadedMetadata: ({ currentTarget }: SyntheticEvent<HTMLMediaElement>) => {
      const saved = positions?.get(id);
      if (saved !== undefined && saved < currentTarget.duration) currentTarget.currentTime = saved;
    },
  };
}

function hasTranscript(media: NoteMediaViewModel): boolean {
  return media.transcriptStatus === 'ready' && !!media.transcript;
}

/** Why a recording could not be prepared, in a member's words (D359). */
const TRANSCODE_REASON: Record<NoteTranscodeError, string> = {
  timeout: 'Preparing this recording took too long',
  unreadable: 'This recording could not be read',
  unavailable: 'The server could not prepare this recording just now',
  other: 'Something went wrong preparing this recording',
};

/**
 * What a voice note's writer sees when its recording could not be made web-safe (D359): why, that
 * it still plays as they made it, and a way to try again from what the server kept, a few times.
 * Only the writer is ever sent the failure, so only the writer sees this.
 */
function VoiceTranscodeNotice({ media, bookId }: { media: NoteMediaViewModel; bookId: string | undefined }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [trying, setTrying] = useState(false);
  if (!media.transcodeError) return null;
  const left = media.transcodeRetriesLeft ?? 0;
  const retry = async () => {
    setTrying(true);
    try {
      const note = await api.retryNoteTranscode(media.id);
      if (bookId) {
        mergeComment(qc, bookId, note);
        void qc.invalidateQueries({ queryKey: keys.comments(bookId) });
      }
    } catch (err) {
      toast.show(err instanceof Error ? err.message : 'Could not try again.', 'error');
    } finally {
      setTrying(false);
    }
  };
  return (
    <div className="note-voice-failure" data-testid="note-voice-failure">
      <p className="muted small" role="status" data-testid="note-voice-failure-reason">
        {TRANSCODE_REASON[media.transcodeError]}, so it is kept as you recorded it and may not have a transcript.
        {left === 0 ? ' It was tried several times without luck. Delete this note and record it again if you want a transcript.' : ''}
      </p>
      {left > 0 ? (
        <button type="button" className="btn btn-small" disabled={trying} onClick={() => void retry()} data-testid="note-voice-retry">
          {trying ? 'Trying again…' : 'Try again'}
        </button>
      ) : null}
    </div>
  );
}

function VoiceNotePlayer({ media, transcriptExpanded, bookId }: { media: NoteMediaViewModel; transcriptExpanded: boolean; bookId?: string }) {
  const [transcriptChoice, setTranscriptChoice] = useState<boolean>();
  const showTranscript = transcriptChoice ?? transcriptExpanded;
  const controls = useNoteMediaControls(media.id, transcriptChoice === true && hasTranscript(media));
  return (
    <div className="note-voice" data-testid="note-voice">
      {media.url ? (
        <audio controls preload="none" aria-label="Play voice note" src={media.url} {...controls} data-testid="note-voice-player" />
      ) : (
        <p className="muted small">This voice note could not be made playable.</p>
      )}
      {media.durationMs !== null ? <span className="small muted" data-testid="note-voice-duration">{formatDuration(media.durationMs)}</span> : null}
      {hasTranscript(media) ? (
        <>
          <button type="button" className="btn btn-ghost btn-small" onClick={() => setTranscriptChoice(!showTranscript)} data-testid="note-voice-transcript-toggle">
            {showTranscript ? 'Hide transcript' : 'Show transcript'}
          </button>
          {showTranscript ? <p className="note-voice-transcript small" data-testid="note-voice-transcript">{media.transcript}</p> : null}
        </>
      ) : media.transcriptStatus === 'queued' ? (
        <p className="muted small">Transcribing…</p>
      ) : null}
      {media.transcodeError ? <VoiceTranscodeNotice media={media} bookId={bookId} /> : null}
    </div>
  );
}

function VideoNotePlayer({ media }: { media: NoteMediaViewModel }) {
  const controls = useNoteMediaControls(media.id);
  if (!media.url) return <p className="muted small">This video could not be made playable.</p>;
  return (
    <video
      controls
      aria-label="Play video"
      src={media.url}
      poster={media.posterUrl ?? undefined}
      data-testid="note-video-player"
      {...controls}
    />
  );
}

/** A note's media, in full, once it is open to you (D140): the voice player with its transcript
 * under it, a photo grid, or a video with its poster frame. */
export function NoteMediaGallery({ media, transcriptExpanded = false, bookId }: { media: readonly NoteMediaViewModel[]; transcriptExpanded?: boolean; bookId?: string }) {
  if (media.length === 0) return null;
  const kind = media[0]!.kind;
  if (kind === 'voice') return <VoiceNotePlayer media={media[0]!} transcriptExpanded={transcriptExpanded} bookId={bookId} />;
  if (kind === 'video') return <VideoNotePlayer media={media[0]!} />;
  return (
    <ul className="note-photos" data-testid="note-photos" aria-label={`${media.length} ${media.length === 1 ? 'photo' : 'photos'}`}>
      {media.map((m, i) =>
        m.url ? (
          <li key={m.id}>
            <a href={m.url} target="_blank" rel="noreferrer">
              {/* The picture is all its link holds, so its alt is the link's name. */}
              <img src={m.url} alt={media.length === 1 ? 'Photo' : `Photo ${i + 1} of ${media.length}`} loading="lazy" />
            </a>
          </li>
        ) : (
          <li key={m.id} className="muted small">
            A picture could not be read.
          </li>
        ),
      )}
    </ul>
  );
}

/** Either side of the gate (D140): the gallery when a note is open, else its kind alone. */
export function NoteMedia({ comment, transcriptExpanded = false }: { comment: CommentView; transcriptExpanded?: boolean }) {
  if (comment.hidden) {
    const media = comment.media ?? [];
    return media.length > 0 ? <HiddenNoteMediaMarker media={media} /> : null;
  }
  const media = comment.media ?? [];
  return media.length > 0 ? <NoteMediaGallery media={media} transcriptExpanded={transcriptExpanded} bookId={comment.bookId} /> : null;
}

/** Matches the links, players and transcript toggle rendered by the gallery. */
export function hasNoteMediaControls(note: CommentView): boolean {
  if (note.hidden) return false;
  const media = note.media ?? [];
  const first = media[0];
  if (!first) return false;
  if (first.kind === 'voice') return !!first.url || hasTranscript(first);
  if (first.kind === 'video') return !!first.url;
  return media.some((photo) => !!photo.url);
}
