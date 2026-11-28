import { createContext, type ReactNode, useContext, useMemo } from 'react';
import { type AudioState, useAudioState } from '../player/AudioProvider';

interface ReaderAudio {
  readonly matching: AudioState | null;
  readonly playing: boolean;
}

const ReaderAudioContext = createContext<ReaderAudio>({ matching: null, playing: false });

/** Keep an unrelated audiobook's clock out of the document reader (D315). */
export function ReaderAudioScope({ bookId, children }: { bookId: string; children: ReactNode }) {
  const state = useAudioState();
  const matching = state.book?.id === bookId ? state : null;
  const playing = state.playing;
  const value = useMemo(() => ({ matching, playing }), [matching, playing]);
  return <ReaderAudioContext.Provider value={value}>{children}</ReaderAudioContext.Provider>;
}

export function useReaderAudioState(): ReaderAudio {
  return useContext(ReaderAudioContext);
}
