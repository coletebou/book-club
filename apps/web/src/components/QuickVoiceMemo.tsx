import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { type Locator } from '@bookclub/shared';
import { ApiError, api, newClientId } from '../lib/api';
import { microphoneErrorMessage, stopCaptureOnCarPlay, stopCaptureWhenHidden, suggestedFilename, supportsVoiceRecording } from '../lib/media-capture';
import { currentUser } from '../lib/outbox';
import { keys, mergeComment, useSession } from '../lib/queries';
import { openVoiceRecorder } from '../lib/voice-recorder';
import { useAudio } from '../player/AudioProvider';
import { listeningCaptureAllowed, useListeningCaptureAllowed } from '../player/native-bridge';
import { usePauseAudiobookWhile } from '../player/pauseWhile';
import { Icon } from './Icon';
import { useToast } from './Toasts';

type Anchor = { editionId: string; locator: Locator };
type Capture = { stream?: MediaStream; recorder?: MediaRecorder; timer?: number };
type Memo = { anchor: Anchor; owner: string; file: Blob; clientId: string; mediaId?: string };
type Phase = 'idle' | 'opening' | 'recording' | 'saving' | 'retry';

const MAX_RECORDING_MS = 120_000;
// The dock and the reader bar can both be present. Only one capture may own the microphone.
let liveCapture: Capture | undefined;

function closeCapture(capture: Capture) {
  if (liveCapture === capture) liveCapture = undefined;
  window.clearTimeout(capture.timer);
  capture.stream?.getTracks().forEach((track) => track.stop());
}

export function AudioVoiceMemo({ bookId, onSaved, testId }: { bookId: string; onSaved: (id: string) => void; testId: string }) {
  const audio = useAudio();
  return <QuickVoiceMemo bookId={bookId} testId={testId} onSaved={onSaved} anchor={() => {
    const { book, edition } = audio.state;
    const locator = audio.locator();
    return book?.id === bookId && edition && locator ? { editionId: edition.id, locator } : null;
  }} />;
}

/**
 * The readers' one microphone (D369). While this book's audiobook is playing, a memo is of what is
 * being heard: it is pinned to the narrator's moment in the audiobook, as the dock's own button
 * pinned it before the two became one. Otherwise it is pinned to the page (`page`).
 */
export function ReaderVoiceMemo({ bookId, page, onSaved, testId }: { bookId: string; page: () => Anchor | null; onSaved: (id: string) => void; testId: string }) {
  const audio = useAudio();
  return <QuickVoiceMemo bookId={bookId} testId={testId} onSaved={onSaved} anchor={() => {
    const { book, edition, playing } = audio.state;
    const heard = playing && book?.id === bookId && edition ? audio.locator() : null;
    return heard && edition ? { editionId: edition.id, locator: heard } : page();
  }} />;
}

/** D347: Record directly at the captured place, then save an author-only note without a composer. */
export function QuickVoiceMemo({ bookId, anchor, onSaved, testId }: {
  bookId: string;
  anchor: () => Anchor | null;
  onSaved: (id: string) => void;
  testId: string;
}) {
  const session = useSession().data;
  const owner = session?.user?.id;
  const allowed = useListeningCaptureAllowed();
  const qc = useQueryClient();
  const toast = useToast();
  const capture = useRef<Capture | null>(null);
  const pending = useRef<Memo | null>(null);
  const scope = useRef({ bookId, owner, onSaved });
  scope.current = { bookId, owner, onSaved };
  const mounted = useRef(false);
  const [phase, setPhase] = useState<Phase>('idle');
  usePauseAudiobookWhile(phase === 'opening' || phase === 'recording');

  useEffect(() => {
    mounted.current = true;
    setPhase('idle');
    const cancel = () => {
      const active = capture.current;
      if (!active) return;
      capture.current = null;
      if (active.recorder) {
        active.recorder.onstop = null;
        active.recorder.ondataavailable = null;
        active.recorder.onerror = null;
        if (active.recorder.state !== 'inactive') active.recorder.stop();
      }
      closeCapture(active);
      if (mounted.current) setPhase('idle');
    };
    const unsubscribeCar = stopCaptureOnCarPlay(cancel);
    const unsubscribeHidden = stopCaptureWhenHidden(cancel);
    return () => {
      mounted.current = false;
      unsubscribeCar();
      unsubscribeHidden();
      cancel();
      pending.current = null;
    };
  }, [bookId, owner]);

  const save = async (memo: Memo) => {
    if (pending.current !== memo) return;
    setPhase('saving');
    const stillHere = () => mounted.current && pending.current === memo
      && scope.current.bookId === bookId && scope.current.owner === memo.owner && currentUser() === memo.owner;
    try {
      if (currentUser() !== memo.owner) throw new Error('The signed-in account changed.');
      if (!memo.mediaId) {
        const upload = await api.uploadNoteMedia(bookId, 'voice', memo.file, suggestedFilename('voice', memo.file.type));
        if (upload.status !== 'ready') throw new Error(upload.error ?? 'Could not save this recording.');
        memo.mediaId = upload.id;
      }
      if (!stillHere()) return;
      const saved = await api.createComment(bookId, { ...memo.anchor, visibility: 'private', mediaIds: [memo.mediaId], clientId: memo.clientId });
      if (!stillHere()) return;
      mergeComment(qc, bookId, saved);
      void qc.invalidateQueries({ queryKey: keys.comments(bookId) });
      pending.current = null;
      setPhase('idle');
      scope.current.onSaved(saved.id);
    } catch (error) {
      if (!stillHere()) return;
      if (error instanceof ApiError && error.code === 'media_gone') delete memo.mediaId;
      setPhase('retry');
      toast.show(error instanceof Error ? error.message : 'Could not save your voice note.', 'error');
    }
  };

  const start = async () => {
    if (!owner || !listeningCaptureAllowed() || document.hidden) return;
    const place = anchor();
    if (!place) return;
    if (liveCapture) {
      toast.show('A voice note is already recording.', 'error');
      return;
    }
    const active: Capture = {};
    capture.current = active;
    liveCapture = active;
    setPhase('opening');
    const fail = (error?: unknown) => {
      if (capture.current !== active) return;
      capture.current = null;
      closeCapture(active);
      setPhase('idle');
      toast.show(microphoneErrorMessage(error, 'Could not record. Check microphone permission and try again.'), 'error');
    };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (capture.current !== active || !listeningCaptureAllowed() || document.hidden) {
        stream.getTracks().forEach((track) => track.stop());
        if (capture.current === active) {
          capture.current = null;
          closeCapture(active);
          setPhase('idle');
        }
        return;
      }
      active.stream = stream;
      const voice = openVoiceRecorder(stream, 'recorder-first');
      const recorder = voice.recorder;
      active.recorder = recorder;
      const chunks: Blob[] = [];
      recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
      recorder.onerror = () => fail();
      recorder.onstop = () => {
        if (capture.current !== active) return;
        capture.current = null;
        closeCapture(active);
        const file = new Blob(chunks, { type: voice.blobType() });
        if (!file.size || !listeningCaptureAllowed() || currentUser() !== owner) {
          setPhase('idle');
          return;
        }
        const memo = { file, anchor: place, owner, clientId: newClientId() };
        pending.current = memo;
        void save(memo);
      };
      recorder.start();
      active.timer = window.setTimeout(() => {
        if (capture.current === active && recorder.state === 'recording') recorder.stop();
      }, MAX_RECORDING_MS);
      setPhase('recording');
    } catch (error) {
      fail(error);
    }
  };

  if (!owner || session?.privateNotes !== true || !allowed || !supportsVoiceRecording()) return null;
  const label = phase === 'retry' ? 'Retry saving private voice note'
    : phase === 'opening' ? 'Opening the microphone'
    : phase === 'saving' ? 'Saving private voice note'
    : phase === 'recording' ? 'Stop and save private voice note' : 'Record a private voice note';
  return (
    <button type="button" className={`icon-btn quick-voice-memo${phase === 'recording' ? ' is-recording' : ''}`}
      aria-label={label} title={label} disabled={phase === 'opening' || phase === 'saving'}
      data-testid={testId} data-state={phase} onClick={() => {
        if (phase === 'retry' && pending.current) void save(pending.current);
        else if (phase === 'recording') {
          const active = capture.current;
          if (active?.recorder?.state === 'recording') active.recorder.stop();
        } else void start();
      }}>
      <Icon name={phase === 'recording' ? 'stop' : 'mic'} size={18} />
    </button>
  );
}
