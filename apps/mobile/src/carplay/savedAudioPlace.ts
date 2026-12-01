import { AudioLocatorSchema } from '@bookclub/shared';
import { type LiveAudioPlace } from '../audio/NativeAudioEngine';

const MAX_PLACE_RETRY_DRIFT_MS = 1_000;
type SavedAudioProgress = { mine?: { editionId?: unknown; locator?: unknown } | null };

export async function readSavedAudioProgress(fetcher: typeof fetch, bookUrl: string, request: RequestInit): Promise<SavedAudioProgress | null> {
  try {
    const response = await fetcher(`${bookUrl}/progress`, request);
    return response.ok ? await response.json() as SavedAudioProgress | null : null;
  } catch {
    return null;
  }
}

/** Match the saved locator exactly, without following a seek, track change or edition change (D245, D349). */
export function nearbySavedAudioLocator(here: LiveAudioPlace, progress: SavedAudioProgress | null): LiveAudioPlace['locator'] | null {
  const mine = progress?.mine;
  if (mine?.editionId !== here.editionId) return null;
  const saved = AudioLocatorSchema.safeParse(mine.locator);
  if (!saved.success || saved.data.track !== here.locator.track || Math.abs(here.locator.ms - saved.data.ms) > MAX_PLACE_RETRY_DRIFT_MS) return null;
  return saved.data;
}
