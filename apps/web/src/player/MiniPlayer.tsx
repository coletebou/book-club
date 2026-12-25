import { type MouseEvent, memo } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { SKIP_BACK_SECONDS, formatDuration } from '@bookclub/shared';
import { coverSrc } from '../components/BookCard';
import { Icon } from '../components/Icon';
import { AudioVoiceMemo } from '../components/QuickVoiceMemo';
import { showNote } from '../lib/note-opener';
import { textFor } from '../lib/two-formats';
import { useAudio, useAudioElapsedSeconds, useAudioNowPlaying, useAudioTransportPlaying } from './AudioProvider';
import { trackName } from './tracks';

function MiniElapsedTime() {
  return formatDuration(useAudioElapsedSeconds() * 1000);
}

/**
 * Keeps the audiobook within reach while browsing the club, and in a reader's `footer` while
 * reading along (never over the text, never changing the page's layout).
 */
export const MiniPlayer = memo(function MiniPlayer({ footer = false, onPlay }: { footer?: boolean; onPlay?: () => void }) {
  const { book, edition, track, chapter, error, canSeek, canPlayPause, roomNeedsPlayTap } = useAudioNowPlaying();
  const audio = useAudio();
  const transportPlaying = useAudioTransportPlaying();
  const location = useLocation();
  const navigate = useNavigate();
  if (!book || !edition || location.pathname.endsWith('/listen')) return null;
  // What is being heard: the chapter where it is known (in a track of several, the one playing, FR152), else the track.
  const heard = (chapter != null ? book.chapters[chapter]?.title : undefined) ?? trackName(edition, track) ?? '';
  // The book is its text (D197): it opens where the narrator is, the audiobook docked under the
  // page; a book that is only an audiobook opens in the player.
  const text = textFor(book.editions, edition);
  const listen = text ? `/books/${book.id}/read?edition=${text.id}` : `/books/${book.id}/listen?edition=${edition.id}`;
  const opens = text ? 'open the book' : 'open the player';
  const playLabel = roomNeedsPlayTap ? 'Play on this device' : transportPlaying ? 'Pause' : 'Play';
  /** The book opens at the narrator's locally saved place, as with Show the text (D197, D309). */
  const open = (e: MouseEvent) => {
    // A click for a new tab or window is the browser's, as on any link.
    if (!text || e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    e.preventDefault();
    void audio
      .saveNow({ waitForOutbox: false })
      .catch(() => undefined)
      // oxlint-disable-next-line typescript/no-misused-promises -- finally() waits for the promise its callback returns; typescript-eslint exempts finally, oxlint does not (D231)
      .finally(() => navigate(listen));
  };
  if (footer) {
    // In a reader's footer, beside the page numbers: nothing over the text (reading along).
    return (
      <span className="footer-player" role="group" aria-label="Now playing" data-testid="mini-player">
        {/* "What did they say?": back a little without leaving the page (D186). */}
        <button type="button" className="icon-btn" aria-label={`Back ${SKIP_BACK_SECONDS} seconds`} onClick={() => audio.seekBy(-SKIP_BACK_SECONDS)} disabled={!canSeek} data-testid="footer-skip-back">
          <Icon name="back15" size={18} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={roomNeedsPlayTap ? playLabel : `${playLabel} the audiobook`}
          // Play in a reader starts where you are reading, unless the narrator is already here (D186).
          onClick={() => {
            if (!canPlayPause) return;
            if (roomNeedsPlayTap) void audio.playRoomHere();
            else if (transportPlaying || !onPlay) audio.toggle();
            else onPlay();
          }}
          aria-disabled={!canPlayPause}
          data-testid="footer-play"
        >
          <Icon name={transportPlaying ? 'pause' : 'play'} size={20} />
        </button>
        <Link to={listen} onClick={open} className="icon-btn" aria-label={`${book.title}: ${heard}, ${opens}`}>
          <Icon name="headphones" size={18} />
        </Link>
      </span>
    );
  }
  return (
    <div className="mini-player" role="region" aria-label="Now playing" data-testid="mini-player">
      <Link to={listen} onClick={open} className="mini-link">
        <img src={coverSrc(book.coverUrl, 160)} width={40} height={60} alt="" />
        <span className="mini-text">
          <span className="mini-title">{book.title}</span>
          <span className="mini-sub small muted">
            {heard} · <MiniElapsedTime />
          </span>
          {/* D306: Report failures on browsing routes where the full player is hidden. */}
          {error ? <span className="small" role="alert">{error}</span> : null}
        </span>
      </Link>
      <button
        type="button"
        className="icon-btn"
        aria-label={playLabel}
        onClick={() => {
          if (roomNeedsPlayTap) void audio.playRoomHere();
          else if (canPlayPause) audio.toggle();
        }}
        aria-disabled={!canPlayPause}
      >
        <Icon name={transportPlaying ? 'pause' : 'play'} />
      </button>
      <button type="button" className="icon-btn" aria-label="Stop and close the player" onClick={() => audio.stop()}>
        <Icon name="close" />
      </button>
      <AudioVoiceMemo bookId={book.id} testId="quick-voice-memo-mini" onSaved={(id) => showNote(navigate, { bookId: book.id, noteId: id })} />
    </div>
  );
});
