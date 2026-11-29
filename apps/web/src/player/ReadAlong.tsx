import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { type Edition, type ReadAlongTrack, type ReadAlongWordTiming, SPOKEN_WORDS_WINDOW_MS } from '@bookclub/shared';
import { useReadAlong, useSpokenWords } from '../lib/queries';
import { type Sentence, narrationAt, sentenceIndexAt, sentencesOf } from '../reader/readalong';
import { useAudioMaybe } from './AudioProvider';
import { audioDisplayClock } from './native-bridge';

const WORDS_PAGE_SIZE = 24;
type NarratedLine = Pick<Sentence, 'index' | 'text' | 'startMs' | 'endMs'>;
type TimedLines = Pick<ReadAlongTrack, 'audioEditionId' | 'track' | 'wordTimings'>;

function spokenWindowAt(ms: number, maxWindow: number): number {
  return Math.max(0, Math.min(maxWindow, Math.floor(ms / SPOKEN_WORDS_WINDOW_MS)));
}

function wordAt(words: readonly ReadAlongWordTiming[] | undefined, ms: number): ReadAlongWordTiming | undefined {
  return words?.findLast(([, , from, to]) => from <= ms && ms < to);
}

/** Paint short words between transport updates. D260 wakes at the next change. */
function useNarrationTime(audio: ReturnType<typeof useAudioMaybe>, data: TimedLines | undefined, sentences: readonly NarratedLine[], observedMs: number, raw: boolean): number {
  const element = audio?.element;
  const playing = audio?.state.playing && !audio.state.buffering && audio.state.edition?.id === data?.audioEditionId && audio.state.track === data?.track;
  const timings = data?.wordTimings;
  const [sample, setSample] = useState<{ track: TimedLines; ms: number } | null>(null);

  useLayoutEffect(() => {
    if (!playing || !audio || !element || !data || !timings) {
      setSample(null);
      return;
    }
    let lastSentence = -2;
    let lastWord: ReadAlongWordTiming | undefined;
    let lastRawPhraseActive = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const draw = () => {
      clearTimeout(timer);
      if (document.hidden || audio.state.edition?.id !== data.audioEditionId || audio.state.track !== data.track) return;
      const { seconds, advanceForMs } = audioDisplayClock(element);
      const ms = seconds * 1000;
      const sentence = sentenceIndexAt(sentences, ms);
      const rawPhraseEnd = raw ? sentences[sentence]?.endMs : undefined;
      const rawPhraseActive = rawPhraseEnd !== undefined && ms < rawPhraseEnd;
      const words = timings[sentence];
      const word = wordAt(words, ms);
      if (sentence !== lastSentence || word !== lastWord || rawPhraseActive !== lastRawPhraseActive) {
        lastSentence = sentence;
        lastWord = word;
        lastRawPhraseActive = rawPhraseActive;
        setSample({ track: data, ms });
      }
      if (advanceForMs === 0) return;
      let nextMs = sentences[sentence + 1]?.startMs ?? Infinity;
      if (rawPhraseEnd !== undefined && rawPhraseActive) nextMs = Math.min(nextMs, rawPhraseEnd);
      for (const [, , from, to] of words ?? []) {
        if (from > ms) nextMs = Math.min(nextMs, from);
        if (to > ms) nextMs = Math.min(nextMs, to);
      }
      const waitMs = (nextMs - ms) / element.playbackRate;
      // Recheck after a media event when the next edge is beyond the native interpolation window.
      if (Number.isFinite(waitMs) && waitMs <= advanceForMs) timer = setTimeout(draw, Math.max(8, Math.ceil(waitMs)));
    };
    const signals = ['timeupdate', 'seeking', 'seeked', 'native-seeking', 'playing', 'ratechange', 'native-ratechange'] as const;
    for (const signal of signals) element.addEventListener(signal, draw);
    document.addEventListener('visibilitychange', draw);
    draw();
    return () => {
      for (const signal of signals) element.removeEventListener(signal, draw);
      document.removeEventListener('visibilitychange', draw);
      clearTimeout(timer);
    };
  }, [playing, audio, element, data, timings, sentences, raw]);

  return playing && !element?.seeking && sample?.track === data && sample ? sample.ms : observedMs;
}

const SentenceLine = memo(function SentenceLine({ line, current, large, word, seek }: { line: NarratedLine; current: boolean; large: boolean; word?: ReadAlongWordTiming; seek?: (seconds: number) => void }) {
  const offset = word?.[0] ?? 0;
  const end = offset + (word?.[1] ?? 0);
  return (
    <li>
      <button
        type="button"
        className={`readalong-line${current ? ' is-current' : large ? ' is-large' : ''}`}
        aria-current={current ? 'true' : undefined}
        disabled={!seek}
        onClick={seek ? () => seek(line.startMs / 1000) : undefined}
        data-testid={current ? 'readalong-current' : 'readalong-line'}
      >
        {word ? <>{line.text.slice(0, offset)}<mark className="readalong-word" data-testid="readalong-word">{line.text.slice(offset, end)}</mark>{line.text.slice(end)}</> : line.text}
      </button>
    </li>
  );
});

const SentenceLines = memo(function SentenceLines({ lines, current, large, word, seek }: { lines: readonly NarratedLine[]; current: number | null; large?: number | null; word?: ReadAlongWordTiming; seek?: (seconds: number) => void }) {
  return (
    <ol className="readalong-lines">
      {lines.map((line) => (
        <SentenceLine key={line.index} line={line} current={line.index === current} large={line.index === large} word={line.index === current ? word : undefined} seek={seek} />
      ))}
    </ol>
  );
});

/** The current line stays close at hand. The expanded view follows it or lets you browse this track (D240). */
export function ReadAlongPanel({ bookId, edition, track, ms: observedMs, onSeek, onOpenBook, inBook = false }: { bookId: string; edition: Edition; track: number; ms: number; onSeek?: (seconds: number) => void; onOpenBook?: () => void; inBook?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const audio = useAudioMaybe();
  const element = audio?.element;
  const aligned = useReadAlong(edition.readAlong ? edition.id : undefined, track, expanded);
  const { data } = aligned;
  const alignedSentences = useMemo(() => sentencesOf(data), [data]);
  const raw = !edition.readAlong && !!edition.hasTranscript;
  const duration = raw ? edition.tracks[track]?.durationMs ?? 0 : 0;
  const maxWindow = Math.max(0, Math.ceil(duration / SPOKEN_WORDS_WINDOW_MS) - 1);
  const playbackWindow = spokenWindowAt(observedMs, maxWindow);
  const playbackWindowRef = useRef(playbackWindow);
  playbackWindowRef.current = playbackWindow;
  const trackKey = `${edition.id}:${track}:${raw ? 'transcript' : 'aligned'}`;
  const [browsing, setBrowsing] = useState<{ trackKey: string; window: number; page: number | 'last' } | null>(null);
  const lastFollowingWindow = useRef<{ trackKey: string; window: number; lines: readonly NarratedLine[] } | null>(null);
  // D314: Playback can reach a new window while the listener is reading an earlier page.
  const browsed = browsing?.trackKey === trackKey ? browsing : null;
  const requestedWindow = browsed?.window ?? playbackWindow;
  const atPlaybackWindow = requestedWindow === playbackWindow;
  const nextNear = atPlaybackWindow && requestedWindow < maxWindow && observedMs >= (requestedWindow + 1) * SPOKEN_WORDS_WINDOW_MS - 12_000;
  const spoken = useSpokenWords(raw && expanded ? edition.id : undefined, track, requestedWindow, nextNear);
  const requestedLines = useMemo(() => spoken.data?.lines.map(({ text, startMs, endMs }, index) => ({ index, text, startMs, endMs })) ?? [], [spoken.data]);
  const timed = useMemo(() => spoken.data ? {
    audioEditionId: spoken.data.audioEditionId,
    track: spoken.data.track,
    wordTimings: spoken.data.lines.map((line) => line.words),
  } : data, [data, spoken.data]);
  const ms = useNarrationTime(audio, expanded && atPlaybackWindow ? timed : undefined, raw ? requestedLines : alignedSentences, observedMs, raw);
  // D330: Keep the rendered page until speech starts in a ready adjacent window.
  const previous = lastFollowingWindow.current;
  const nextStart = requestedLines[0]?.startMs;
  const ownsAudio = audio?.state.edition?.id === edition.id && audio.state.track === track;
  const waitingForSpeech = raw && expanded && !browsed && ownsAudio && !element?.seeking && previous?.trackKey === trackKey &&
    previous.window + 1 === requestedWindow && nextStart !== undefined && ms < nextStart;
  const window = waitingForSpeech ? previous.window : requestedWindow;
  const listKey = raw ? `${trackKey}:${window}` : trackKey;
  const spokenLines = waitingForSpeech ? previous.lines : requestedLines;
  const sentences = raw ? spokenLines : alignedSentences;
  useLayoutEffect(() => {
    lastFollowingWindow.current = raw && expanded && !browsed && ownsAudio && spoken.data && spokenLines.length > 0
      ? { trackKey, window, lines: spokenLines } : null;
  }, [raw, expanded, browsed, ownsAudio, spoken.data, spokenLines, trackKey, window]);
  const narration = narrationAt(data, alignedSentences, ms);
  const lastAligned = alignedSentences.at(-1);
  const pastText = narration.state === 'after' || (!expanded && data?.finalTextTrack && lastAligned && ms >= lastAligned.endMs);
  const spokenIndex = raw && atPlaybackWindow ? sentenceIndexAt(spokenLines, ms) : -1;
  const spokenLine = spokenLines[spokenIndex];
  const current = raw ? (spokenLine && ms < spokenLine.endMs ? spokenIndex : null) : !pastText && narration.state === 'reading' ? narration.sentence.index : null;
  // D328: Keep the last spoken phrase's page in a gap while clearing its active marker.
  const pageAnchor = spokenLine?.index ?? current;
  const pageCount = Math.max(1, Math.ceil(sentences.length / WORDS_PAGE_SIZE));
  const heldPage = browsed?.page === 'last' ? pageCount - 1 : browsed?.page;
  const holding = heldPage !== undefined && (raw || heldPage < pageCount);
  const page = holding ? Math.min(heldPage, pageCount - 1) : Math.floor((pageAnchor ?? 0) / WORDS_PAGE_SIZE);
  const start = page * WORDS_PAGE_SIZE;
  const following = !holding;
  const followingIndex = following ? current : null;
  const titleId = useId();
  const wordsId = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusedControl = useRef<HTMLElement | null>(null);
  const onSeekRef = useRef(onSeek);
  onSeekRef.current = onSeek;
  const seek = useCallback((seconds: number) => {
    const view = scroller.current;
    if (view?.contains(document.activeElement)) view.focus({ preventScroll: true });
    setBrowsing(null);
    onSeekRef.current?.(seconds);
  }, []);
  const first = expanded ? start : Math.max(0, (current ?? 0) - 1);
  const end = expanded ? start + WORDS_PAGE_SIZE : current !== null ? current + 2 : pastText ? 0 : 1;
  const lines = useMemo(() => sentences.slice(first, end), [sentences, first, end]);
  const activeLine = current !== null && current >= first && current < end ? current : null;
  // The track's word array stays stable across time updates. Only a different match redraws a row.
  const activeWord = expanded && activeLine !== null ? wordAt(timed?.wordTimings?.[activeLine], ms) : undefined;
  const showWords = expanded && (raw || lines.length > 0 || !data);
  const canToggleWords = raw || sentences.length > 0 || showWords;
  // D340: An initial aligned request can fail without taking away audio or any cached sentences.
  const alignedStatus = raw || data ? null
    : aligned.isPaused ? 'Reading along will resume when you’re back online.'
    : aligned.isError ? 'Reading along could not load.'
    : null;
  const transcriptStatus = !raw || lines.length > 0 ? null
    : spoken.isPaused ? 'Transcript available when you’re back online.'
    : spoken.isError ? 'The transcript could not load.'
    : spoken.isPending ? 'Loading audiobook words…'
    : spoken.data ? 'No words in this part of the track.' : 'No transcript for this track.';
  const canBrowse = !transcriptStatus || (raw && !!spoken.data);
  const earlier = canBrowse && (page > 0 || (raw && window > 0));
  const later = canBrowse && (page < pageCount - 1 || (raw && window < maxWindow));
  const follow = !following;

  useLayoutEffect(() => {
    // D342: A file change can remove the focused sentence or the words toggle.
    const last = focusedControl.current;
    if (last && !last.isConnected && document.activeElement === document.body) {
      (scroller.current ?? heading.current)?.focus({ preventScroll: true });
    }
  }, [lines, showWords, canToggleWords]);

  useEffect(() => {
    setBrowsing((was) => was && (was.trackKey !== trackKey || (!raw && typeof was.page === 'number' && was.page >= pageCount)) ? null : was);
  }, [raw, trackKey, pageCount]);

  useEffect(() => {
    if (!raw || !expanded || !audio || !element) return;
    const onSeek = () => {
      if (audio.state.edition?.id !== edition.id || audio.state.track !== track) return;
      const target = spokenWindowAt(element.currentTime * 1000, maxWindow);
      if (target !== lastFollowingWindow.current?.window) lastFollowingWindow.current = null;
      if (target !== playbackWindowRef.current) setBrowsing(null);
    };
    element.addEventListener('seeking', onSeek);
    element.addEventListener('native-seeking', onSeek);
    element.addEventListener('native-handoff', onSeek);
    return () => {
      element.removeEventListener('seeking', onSeek);
      element.removeEventListener('native-seeking', onSeek);
      element.removeEventListener('native-handoff', onSeek);
    };
  }, [raw, expanded, audio, element, edition.id, track, maxWindow]);

  const holdPage = () => {
    if (following && !transcriptStatus) setBrowsing({ trackKey, window, page });
  };
  const browsePage = (next: number) => {
    scroller.current?.focus({ preventScroll: true });
    // D316: Load the adjacent window at the edge of its rendered pages.
    if (raw && next < 0) setBrowsing({ trackKey, window: window - 1, page: 'last' });
    else if (raw && next >= pageCount) setBrowsing({ trackKey, window: window + 1, page: 0 });
    else setBrowsing({ trackKey, window, page: next });
    scroller.current?.scrollTo({ top: 0, behavior: 'instant' });
  };
  const followNarrator = () => {
    scroller.current?.focus({ preventScroll: true });
    lastFollowingWindow.current = null;
    setBrowsing(null);
  };

  useEffect(() => {
    const view = scroller.current;
    if (!view || !showWords || !following) return;
    if (followingIndex === null) {
      if (pageAnchor === null && view.scrollTop > 0) view.scrollTo({ top: 0, behavior: 'instant' });
      return;
    }
    const row = view.querySelector('[aria-current="true"]');
    if (!row) return;
    const center = () => {
      const line = row.getBoundingClientRect();
      const bounds = view.getBoundingClientRect();
      const focus = line.height > view.clientHeight ? row.querySelector('mark')?.getBoundingClientRect() ?? line : line;
      const target = view.scrollTop + focus.top - bounds.top - Math.max(0, (bounds.height - focus.height) / 2);
      const top = Math.max(0, Math.min(view.scrollHeight - view.clientHeight, target));
      if (Math.abs(view.scrollTop - top) > 1) view.scrollTo({ top });
    };
    center();
    if (typeof ResizeObserver === 'undefined') return;
    const size = new ResizeObserver(center);
    size.observe(view);
    size.observe(row);
    return () => size.disconnect();
  }, [showWords, following, followingIndex, pageAnchor, page, listKey]);

  // A sentence can extend beyond the viewport. Follow the word within it as well as the sentence.
  useLayoutEffect(() => {
    const view = scroller.current;
    if (!view || !following || !activeWord) return;
    const mark = view.querySelector('mark');
    if (!mark) return;
    const word = mark.getBoundingClientRect();
    const top = view.getBoundingClientRect().top + view.clientTop;
    const bottom = top + view.clientHeight;
    const delta = word.bottom > bottom ? word.bottom - bottom : Math.min(0, word.top - top);
    if (delta) view.scrollBy({ top: delta, behavior: 'instant' });
  }, [activeWord, following]);

  if (!edition.readAlong && !raw) return null;
  return (
    <section
      className="readalong"
      aria-labelledby={titleId}
      data-testid="readalong"
      data-state={raw ? 'transcript' : pastText ? 'after' : narration.state}
      data-sentence={current ?? ''}
      onFocusCapture={(event) => {
        focusedControl.current = event.target;
        const view = scroller.current;
        if (view && event.target !== view && view.contains(event.target)) holdPage();
      }}
      onBlurCapture={(event) => {
        const previous = focusedControl.current;
        const panel = event.currentTarget;
        queueMicrotask(() => {
          if (previous?.isConnected && focusedControl.current === previous && !panel.contains(document.activeElement)) focusedControl.current = null;
        });
      }}
    >
      <div className="readalong-heading">
        <h2 id={titleId} className="section-title" ref={heading} tabIndex={-1}>{raw ? 'Audiobook transcript' : 'Reading along'}</h2>
        {canToggleWords ? (
          <button type="button" className="btn btn-small btn-ghost" aria-expanded={raw ? expanded : showWords} aria-controls={showWords ? wordsId : undefined} onClick={() => {
            setExpanded(!expanded);
            setBrowsing(null);
          }}>
            {expanded ? 'Hide words' : 'Show words'}
          </button>
        ) : null}
      </div>
      {!raw ? <p className={alignedStatus ? 'small muted' : 'visually-hidden'} role="status">{alignedStatus}</p> : null}
      {alignedStatus && aligned.isError && !aligned.isPaused ? (
        <button type="button" className="btn btn-small btn-ghost" disabled={aligned.isFetching} onClick={() => {
          heading.current?.focus({ preventScroll: true });
          void aligned.refetch();
        }}>Try again</button>
      ) : null}
      {raw || alignedStatus ? null : narration.state === 'before' ? (
        <p className="small muted" data-testid="readalong-before">
          {narration.next ? 'Before the text: it begins with' : 'Before the text: it begins in a later track.'}
        </p>
      ) : pastText ? (
        <p className="small muted" data-testid="readalong-after">Past the end of the text.</p>
      ) : narration.state === 'loading' ? (
        <p className="small muted">…</p>
      ) : null}
      {showWords ? (
        <>
          <div
            className="readalong-words"
            ref={scroller}
            id={wordsId}
            role="region"
            aria-label="Narrated words"
            aria-busy={raw && spoken.isPending && !spoken.isPaused || undefined}
            tabIndex={0}
            onWheel={holdPage}
            onTouchMove={holdPage}
            onPointerDown={(event) => { if (event.target === event.currentTarget) holdPage(); }}
            onKeyDown={(event) => { if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key)) holdPage(); }}
          >
            {transcriptStatus ? (
              <>
                <p className="small muted" role="status">{transcriptStatus}</p>
                {spoken.isError ? <button type="button" className="btn btn-small btn-ghost" onClick={() => {
                  scroller.current?.focus({ preventScroll: true });
                  void spoken.refetch();
                }}>Try again</button> : null}
              </>
            ) : <SentenceLines key={listKey} lines={lines} current={activeLine} large={raw ? pageAnchor : null} word={activeWord} seek={onSeek ? seek : undefined} />}
          </div>
          {/* Transcript navigation keeps its space and focus while the next window loads. */}
          {raw || pageCount > 1 || !following ? (
            <div className="readalong-navigation" role="group" aria-label="Browse narrated words">
              {raw || pageCount > 1 ? (
                <button type="button" className="btn btn-small btn-ghost" disabled={!raw && !earlier} aria-disabled={raw && !earlier || undefined} onClick={() => { if (earlier) browsePage(page - 1); }}>
                  Earlier sentences
                </button>
              ) : null}
              {raw || !following ? (
                <button type="button" className="btn btn-small btn-ghost" aria-disabled={raw && !follow || undefined} onClick={() => { if (follow) followNarrator(); }}>
                  Follow narrator
                </button>
              ) : null}
              {raw || pageCount > 1 ? (
                <button type="button" className="btn btn-small btn-ghost" disabled={!raw && !later} aria-disabled={raw && !later || undefined} onClick={() => { if (later) browsePage(page + 1); }}>
                  Later sentences
                </button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : lines.length > 0 ? <SentenceLines lines={lines} current={activeLine} seek={onSeek ? seek : undefined} /> : null}
      {/* The book under the sheet is already following (D194). */}
      {inBook || !edition.readAlong ? null : (
        <Link
          className="btn btn-small"
          to={`/books/${bookId}/read?edition=${edition.readAlong.textEditionId}`}
          onClick={(event) => {
            if (!onOpenBook || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
            event.preventDefault();
            onOpenBook();
          }}
          data-testid="readalong-open"
        >
          Follow in the book
        </Link>
      )}
    </section>
  );
}
