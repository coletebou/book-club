import { ONE_MOMENT_MP3 } from '@bookclub/shared';

/**
 * The wait cue (D355) as a Blob to play, made when it is needed: the one "one moment" recording the CarPlay path also plays
 * (`ONE_MOMENT_MP3` in `@bookclub/shared`). Played from a blob URL, as the page's content security policy allows media from
 * `blob:` and not from `data:`.
 */
export function oneMomentBlob(): Blob {
  const binary = atob(ONE_MOMENT_MP3);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: 'audio/mpeg' });
}
